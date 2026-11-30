// free signals: https://194-242-56-10.sslip.io/m/gh
// The maker's live process on the event-sourced core (overview: src/mm/README.md; contract: src/mm/types.ts).
//   node src/mm/run.ts --config config/mm.shadow.json [--live] [--minutes N]
// Everything the process sees or does is appended to one event log before anything acts on it; the machine
// (src/mm/machine.ts) turns events into actions; the executor (src/mm/exec.ts) carries them out; replaying the log
// with the same machine reproduces every action.
//
// Inputs, all logged:
//   - boot (cfg.mm: profile, executor, shadow, cidPrefix, config file; no secrets);
//   - config documents maker / fairs / markets (+ profile.docs) as ctl `doc`, at boot and on every valid change (5 s);
//   - market stream order books of machine.subscriptions() (agara-mkt-N, <= 64 per socket, resubscribed on change);
//   - the account stream agara-acct (shadow and live; the paper venue writes paper-acct instead);
//   - a timer every second;
//   - REST through src/venue/agara.ts (unchanged): discovery -> ctl `markets`, account resync -> ctl `account` /
//     `account_failed`, every HTTP request and response as `req` / `res` (fetch wrapper: src/mm/edge/fetch.ts);
//   - the realized-P&L checkpoint (src/ops/pnl.ts PnlBook) every 10 s -> ctl `pnl`;
//   - executor results -> ctl `placed` / `cancelled` / `cancel_all_done` / `refused`; the kill file -> ctl `kill`.
//
// Safety:
//   - executor "live" needs BOTH "executor": "live" in the config AND --live on the command line;
//   - shadow ("none"): the venue adapter is read-only (no signer), the executor holds no venue, and the fetch guard
//     refuses every non-read request (a PAT alone can cancel: those requests never leave either). The shadow unit
//     should also remove the signing key from the environment (UnsetEnvironment=). Paper reads public data only, with no
//     credentials at all;
//   - kill file <stateDir>/KILL (checked every 200 ms): ctl `kill`, no placement leaves after it (checked again
//     right before each request); one process per state directory (<stateDir>/mm.lock);
//   - the fetch guard (the last check before a request leaves) also refuses placements while the machine is halted,
//     stopped, account-blind or on hold AT THAT MOMENT (placementBlock): a placement queued in the venue adapter
//     before a hold / blind cancel-all never leaves; it comes back on ctl as not placed. Cancels always pass;
//   - per market: the live executor holds placements and hands them to the adapter only when its pacer
//     slot is due, checking each again then (placementPermission: market still managed, before its quote cutoff, book
//     known, GTD still signable as GTD with the logged expiry); the fetch guard checks every order of the request body
//     once more (sendGuard). A refused order is answered `placed` ok:false (certainly not sent) and the machine re-plans;
//     an order decided as GTD never leaves as GTC;
//   - every string in the event log is scrubbed of the PAT, the private key and anything shaped like an order
//     signature (src/core/net/redact.ts, src/mm/edge/secrets.ts); config documents are redacted by key before they
//     are pushed (src/mm/edge/docs.ts); every operator record (src/log.ts) is scrubbed with the same secret list;
//   - shutdown confirms flat only with no placement unresolved: a drain timeout with placements in flight is exit 4.
//
// Exit codes: 0 clean (confirmed), 4 shutdown not confirmed, 3 loss stop or P&L book refused,
// 5 P&L book not openable for a temporary reason (restarted by the unit), 2 configuration error (bad config, switches,
// credentials, lock held), 1 crash. A refused start (P&L book refused,
// loss-stop latch open) still sweeps the account, cancellation only, before exit 3; a stop asked during
// the start sweeps too and exits 0 / 4. `--cancel-only <why>` only sweeps (exit 0 confirmed / 4 not / 2 refused).
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { EventLog, now as monoNow } from '../core/log.ts';
import { counter } from '../core/net/http.ts';
import { AccountStream } from '../core/net/account.ts';
import type { WsCtor } from '../core/net/ws.ts';
import { VENUES, loadExchangeEnv } from '../exchange/config.ts';
import type { ExchangeEnv, VenueName } from '../exchange/config.ts';
import type { Hex } from '../exchange/units.ts';
import { log as rootLog } from '../log.ts';
import { pingSystemdWatchdog, writeHeartbeat } from '../ops/heartbeat.ts';
import { PnlBook, parseCheckpoint } from '../ops/pnl.ts';
import { acquirePidLock, alive as pidAlive } from '../ops/statefile.ts';
import { AgaraVenue } from '../venue/agara.ts';
import { DocWatcher } from './edge/docs.ts';
import { installFetch, loggedFetch, writePolicy } from './edge/fetch.ts';
import { startLoop } from './edge/loop.ts';
import { MarketBooks } from './edge/market.ts';
import { RestReads, venueAccount } from './edge/reads.ts';
import { addSecrets, credentialSecrets, isSignatureShape, operatorLog, scrubLine, secretSafeLog } from './edge/secrets.ts';
import { LiveMmExecutor, PaperMmExecutor, ShadowExecutor, type MmExecutor, type VenueWrites } from './exec.ts';
import type { CtlIn, MakerMachineLike, MakerProfile, MmAction, MmMarket, Mode, MmOrder, Note } from './types.ts';

export interface MmConfig {
  profile: string;
  executor: 'none' | 'paper' | 'live';
  venue: VenueName;
  logDir: string;
  stateDir: string;
  configDir?: string;
  maxGb?: number;
  discoveryMs?: number;
  resyncMs?: number;
  pnlEveryMs?: number;
  heartbeatEveryMs?: number;
  docEveryMs?: number;
  killEveryMs?: number;
  restLagMs?: number;
  stopConfirmGapMs?: number;
  shutdownTimeoutMs?: number;
  paper?: { cash?: number; latencyMs?: number };
}

/** The machine as the edge uses it (src/mm/machine.ts MakerMachine has this shape). */
export interface MakerLike extends MakerMachineLike {
  subscriptions(): string[];
  coverage(): { markets: number; twoSided: number; oneSided: string[]; dark: string[]; orders: number };
  readonly halted: string | null;
  openOrders(): MmOrder[];
  /** src/mm/state.ts MakerState: the per-market reads the last placement checks use (placementPermission). */
  readonly st: { readonly mode: Mode; market?(id: string): MmMarket | undefined; book?(id: string): unknown; doc?(name: string): unknown };
  /** src/mm/machine.ts MakerMachine: the P&L guard ('hold' = nothing placed) and account blindness. */
  readonly guard?: string;
  readonly blind?: boolean;
  /** Markets that want an authoritative REST book now (stream book unknown or silent). */
  bookWanted?(now: number): string[];
  /** Why the machine would place nothing right now (halted, stopped, account blind, on hold), or null. */
  placeBlock?(): string | null;
}

/** Why a placement must not leave right now, or null: the executor's sticky inhibit (kill, halt, shutdown), the kill
 * file, or the machine's current state (halted, stopped, account-blind, on hold; reversible ones lift by themselves).
 * Read by the fetch guard right before each request leaves. */
export function placementBlock(machine: Pick<MakerLike, 'halted' | 'st' | 'guard' | 'blind' | 'placeBlock'>, exec: Pick<MmExecutor, 'inhibited'>, killFile: string): () => string | null {
  return () => {
    if (exec.inhibited) return `inhibited:${exec.inhibited}`;
    if (existsSync(killFile)) return 'kill_file';
    if (machine.placeBlock) { const why = machine.placeBlock(); if (why) return why; return null; } // the machine's own rule, one copy
    if (machine.halted) return `halted:${machine.halted}`;
    if (machine.st.mode === 'stopped') return 'mode_stopped';
    if (machine.blind) return 'account_blind';
    if (machine.guard === 'hold') return 'guard_hold';
    return null;
  };
}

type PlaceAction = Extract<MmAction, { type: 'place' }>;

/**
 * May the machine still place this order there NOW? The global block (placementBlock), then the
 * market: still managed (an active market, the token one of its two), not past its quote cutoff (the maker
 * document's quoteCutoffMs), its book known, and an order decided as GTD still expiring at the market's close. Read by
 * the live executor right before each hand-over and by the fetch guard right before the request leaves. A machine
 * without these reads gets nothing placed (fail closed).
 */
export function placementPermission(machine: Pick<MakerLike, 'halted' | 'st' | 'guard' | 'blind' | 'placeBlock'>, exec: Pick<MmExecutor, 'inhibited'>, killFile: string): (a: PlaceAction, now: number) => string | null {
  const global = placementBlock(machine, exec, killFile);
  return (a, now) => {
    const g = global();
    if (g) return g;
    const st = machine.st;
    if (typeof st.market !== 'function' || typeof st.book !== 'function' || typeof st.doc !== 'function') return 'no_market_view';
    const m = st.market(a.market);
    if (!m) return 'market_not_managed';
    if (a.token !== m.yesToken && a.token !== m.noToken) return 'token_not_in_market';
    const cutoff = (st.doc('maker') as { quoteCutoffMs?: unknown } | null | undefined)?.quoteCutoffMs;
    if (!(typeof cutoff === 'number' && Number.isFinite(cutoff) && cutoff >= 0)) return 'no_quote_cutoff';
    if (m.closeAt !== null && now >= m.closeAt - cutoff) return 'past_quote_cutoff';
    if (st.book(m.id) == null) return 'book_unknown';
    if (a.tif === 'GTD' && (m.closeAt === null || a.expiresAt !== m.closeAt)) return 'gtd_expiry_changed';
    return null;
  };
}

type MergeAction = Extract<MmAction, { type: 'merge' }>;

/**
 * May the machine's merge still go out NOW? Refused exactly where placements are (placementBlock: inhibited, kill file,
 * halted, stopped, account-blind, on hold), then the market: still managed and not past its quote cutoff. Read by the
 * live executor right before the call and by the fetch guard right before the request leaves.
 */
export function mergePermission(machine: Pick<MakerLike, 'halted' | 'st' | 'guard' | 'blind' | 'placeBlock'>, exec: Pick<MmExecutor, 'inhibited'>, killFile: string): (a: MergeAction, now: number) => string | null {
  const global = placementBlock(machine, exec, killFile);
  return (a, now) => {
    const g = global();
    if (g) return g;
    const st = machine.st;
    if (typeof st.market !== 'function' || typeof st.doc !== 'function') return 'no_market_view';
    const m = st.market(a.market);
    if (!m) return 'market_not_managed';
    const cutoff = (st.doc('maker') as { quoteCutoffMs?: unknown } | null | undefined)?.quoteCutoffMs;
    if (!(typeof cutoff === 'number' && Number.isFinite(cutoff) && cutoff >= 0)) return 'no_quote_cutoff';
    if (m.closeAt !== null && now >= m.closeAt - cutoff) return 'past_quote_cutoff';
    return null;
  };
}

/** The fetch guard's merge rule in the live process: the global block, then the executor's check of the body. */
export function mergeGuard(machine: Pick<MakerLike, 'halted' | 'st' | 'guard' | 'blind' | 'placeBlock'>, exec: Pick<MmExecutor, 'inhibited'> & { mergeCheck?(body: string | undefined): string | null }, killFile: string): (body?: string) => string | null {
  const global = placementBlock(machine, exec, killFile);
  return (body) => global() ?? (typeof exec.mergeCheck === 'function' ? exec.mergeCheck(body) : 'no_merge_check');
}

/**
 * The fetch guard's placement rule in the live process: the global block, then the executor's check of the request
 * body itself (every order handed over by it, each still permitted, GTD kept). Cancels never reach this.
 */
export function sendGuard(machine: Pick<MakerLike, 'halted' | 'st' | 'guard' | 'blind' | 'placeBlock'>, exec: Pick<MmExecutor, 'inhibited'> & { sendCheck?(body: string | undefined): string | null }, killFile: string): (body?: string) => string | null {
  const global = placementBlock(machine, exec, killFile);
  return (body) => global() ?? (typeof exec.sendCheck === 'function' ? exec.sendCheck(body) : 'no_send_check');
}

/**
 * The code that runs, for the boot event (a replay needs it): `git rev-parse --short HEAD` in a git checkout, else the
 * VERSION file next to package.json (a deploy script can write it into the shipped copy), else
 * "unknown". Read once at start.
 */
export function codeVersion(root: string = fileURLToPath(new URL('../../', import.meta.url))): string {
  if (existsSync(join(root, '.git'))) {
    try {
      const out = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5_000 }).trim();
      if (/^[0-9a-f]{4,64}$/.test(out)) return out;
    } catch { /* not usable: fall through */ }
  }
  try {
    const v = readFileSync(join(root, 'VERSION'), 'utf8').trim();
    if (/^[A-Za-z0-9._+-]{1,64}$/.test(v)) return v;
  } catch { /* none */ }
  return 'unknown';
}
export type MachineFactory = (profile: MakerProfile, cfg: { cidPrefix: string; shadow: boolean; latched: string | null }) => MakerLike;

/** The venue adapter's placement pacer interval (src/venue/agara.ts default: 1 s, the prod PlaceBatch refill); the
 * live executor hands over one batch per slot of the same length. */
const VENUE_BATCH_MS = 1_000;
/** The maker's cancel pacing (one cancel per 125 ms, used earlier, queued a requote's cancels for seconds):
 * up to 40 cancels start at once, then one per 50 ms (20/s). The venue allows 200 burst and 25/s on its Cancel bucket;
 * each cancel also spends one of the account's 100 Read tokens (refill 50/s), which the account reads share, hence 40.
 * The adapter's pacer releases starts in order against the clock at each release, so a stalled process cannot send a
 * backlog together; a 429 stops cancels for the venue's Retry-After, then removes the burst and halves the rate for 10 s. */
const VENUE_CANCEL_MS = 50;
const VENUE_CANCEL_BURST = 40;

/** Profiles by name: module (relative to this file) and export. */
const PROFILES: Record<string, [string, string]> = { v2: ['./quoters/v2.ts', 'V2_PROFILE'] };

const NUM_KEYS = ['maxGb', 'discoveryMs', 'resyncMs', 'pnlEveryMs', 'heartbeatEveryMs', 'docEveryMs', 'killEveryMs', 'restLagMs', 'stopConfirmGapMs', 'shutdownTimeoutMs'] as const;
const KEYS = new Set<string>(['_doc', 'profile', 'executor', 'venue', 'logDir', 'stateDir', 'configDir', 'paper', ...NUM_KEYS]);

/** Problems with a config (empty = fine). Unknown keys are errors: a typo must never switch something off. */
export function validateConfig(cfg: MmConfig): string[] {
  const bad: string[] = [];
  if (!cfg || typeof cfg !== 'object') return ['config must be an object'];
  for (const k of Object.keys(cfg)) if (!KEYS.has(k)) bad.push(`unknown key ${k}`);
  if (typeof cfg.profile !== 'string' || !cfg.profile) bad.push('profile must be a string');
  if (!['none', 'paper', 'live'].includes(cfg.executor)) bad.push('executor must be none | paper | live');
  if (cfg.venue !== 'prod' && cfg.venue !== 'sandbox') bad.push('venue must be prod | sandbox');
  for (const k of ['logDir', 'stateDir'] as const) if (typeof cfg[k] !== 'string' || !cfg[k]) bad.push(`${k} must be a string`);
  if (cfg.configDir !== undefined && (typeof cfg.configDir !== 'string' || !cfg.configDir)) bad.push('configDir must be a string');
  for (const k of NUM_KEYS) { const v = cfg[k]; if (v !== undefined && !(typeof v === 'number' && Number.isFinite(v) && v > 0)) bad.push(`${k} must be a number > 0`); }
  if (cfg.paper !== undefined) {
    if (!cfg.paper || typeof cfg.paper !== 'object') bad.push('paper must be an object');
    else {
      for (const k of Object.keys(cfg.paper)) if (k !== 'cash' && k !== 'latencyMs') bad.push(`unknown key paper.${k}`);
      for (const k of ['cash', 'latencyMs'] as const) { const v = cfg.paper[k]; if (v !== undefined && !(typeof v === 'number' && Number.isFinite(v) && v >= 0)) bad.push(`paper.${k} must be a number >= 0`); }
    }
  }
  return bad;
}

/**
 * Is `pid` (the pid in an mm.lock) a running maker process? Alive by signal 0 (EPERM = alive: a maker started by another
 * user still counts), and, where /proc shows its command line (Linux), that command line runs src/mm/run.ts: after a
 * reboot the old pid can belong to an unrelated process, and that must not keep the maker from starting.
 */
export function makerAlive(pid: number, proc = '/proc'): boolean {
  if (!pidAlive(pid)) return false;
  let cmd: string;
  try { cmd = readFileSync(join(proc, String(pid), 'cmdline'), 'utf8'); } catch { return true; } // no /proc (macOS) or unreadable: alive
  return cmd.split('\0').some((a) => a.endsWith('mm/run.ts'));
}

/**
 * One process per state directory (<stateDir>/mm.lock). Returns the release function; throws when a running maker holds
 * it. The lock file appears atomically with its pid (src/ops/statefile.ts acquirePidLock), so a contender never reads an
 * empty lock; a stale lock (dead pid, or a pid that is not a maker) is taken over; release removes only our own lock.
 */
export function takeLock(stateDir: string, opts: { holderAlive?: (pid: number) => boolean } = {}): () => void {
  mkdirSync(stateDir, { recursive: true });
  const file = join(stateDir, 'mm.lock');
  let lock: { release(): void };
  try { lock = acquirePidLock(file, process.pid, { holderAlive: opts.holderAlive ?? ((p) => makerAlive(p)) }); } catch (err) {
    throw new Error(`another maker process holds ${file}, or it cannot be taken: ${(err as Error).message}`);
  }
  return () => lock.release();
}

/** Credentials per executor: live = all of them; shadow = the PAT (reads, account stream) and the wallet (P&L book), never
 * the key; paper = none at all (public data only). Throws with names only, never values. */
export function venueEnv(executor: MmConfig['executor'], venue: VenueName, env: Record<string, string | undefined>): ExchangeEnv {
  const v = VENUES[venue];
  if (executor === 'paper') return { venue: v, orderRoute: v.defaultOrderRoute, pat: undefined as unknown as string, privateKey: '' as Hex, depositWallet: '' as Hex };
  if ((env.AGARA_VENUE ?? 'sandbox') !== venue) throw new Error(`AGARA_VENUE is not "${venue}" (the config's venue)`);
  if (executor === 'live') {
    const key = env.AGARA_PRIVATE_KEY?.trim();
    const e = { ...env, AGARA_PRIVATE_KEY: key && /^[0-9a-fA-F]{64}$/.test(key) ? `0x${key}` : key };
    return loadExchangeEnv(e);
  }
  const pat = env.AGARA_PAT ?? '';
  if (!pat.startsWith('agt_')) throw new Error('AGARA_PAT missing or not an agt_ token');
  const wallet = env.AGARA_DEPOSIT_WALLET ?? '';
  if (!/^0x[0-9a-fA-F]{40}$/.test(wallet)) throw new Error('AGARA_DEPOSIT_WALLET missing or malformed');
  return { venue: v, orderRoute: (env.AGARA_ORDER_ROUTE as ExchangeEnv['orderRoute']) ?? v.defaultOrderRoute, pat, privateKey: '' as Hex, depositWallet: wallet as Hex };
}

export interface MmDeps {
  env?: Record<string, string | undefined>;
  WebSocket?: WsCtor;
  /** The real network fetch (default: the global fetch at start). The process installs its logging wrapper around it. */
  fetch?: typeof fetch;
  machine?: MachineFactory;
  profile?: MakerProfile;
  sleep?: (ms: number) => Promise<void>;
  /** The code version for the boot event (default: codeVersion()). */
  codeVersion?: string;
  /** Retries of the P&L book's open (20 x 3 s). */
  pnlOpen?: { tries: number; waitMs: number };
  /** A stop asked for (SIGTERM / SIGINT) before startMaker returned: the reason, else null (main installs the handlers
   * before the start). */
  stopRequested?: () => string | null;
}

/**
 * Cancellation only: nothing is placed (a fresh live executor, inhibited at once, whose placements the
 * fetch guard refuses too), the account is swept with cancel-all, the REST lag is waited out (a dead process's last
 * placement may still land), then the executor's confirmed flat check (two empty reads, final sweep). Never touches
 * the P&L ledger or its loss-stop latch. True when confirmed flat.
 */
export async function sweepAccount(o: { venue: VenueWrites; killFile: string; why: string; restLagMs: number; confirmGapMs: number; sleep: (ms: number) => Promise<void>; log: ReturnType<typeof operatorLog> }): Promise<boolean> {
  const x = new LiveMmExecutor({ emit: () => {}, venue: o.venue, killFile: o.killFile, orderOf: () => undefined, now: monoNow });
  x.inhibit(`cancel_only:${o.why}`);
  const sleep = (ms: number) => { pingSystemdWatchdog(); return o.sleep(ms); };
  o.log.warn('cancel_only_start', { why: o.why });
  let confirmed = false;
  try {
    try { await o.venue.cancelAll(); } catch (err) { o.log.warn('cancel_all_failed', { err: String((err as Error)?.message ?? err) }); }
    await sleep(o.restLagMs);
    confirmed = await x.confirmFlat({ restLagMs: o.restLagMs, confirmGapMs: o.confirmGapMs, alwaysGap: true, sleep, note: (level, event, fields) => o.log[level](event, fields) });
  } catch (err) { o.log.error('cancel_only_failed', { err: String((err as Error)?.message ?? err) }); }
  await x.stop();
  o.log[confirmed ? 'info' : 'error']('cancel_only_done', { why: o.why, confirmed });
  return confirmed;
}

export interface Running {
  emit: ReturnType<typeof startLoop>['emit'];
  ctl(c: CtlIn): void;
  machine: MakerLike;
  exec: MmExecutor;
  reads: RestReads;
  books: MarketBooks;
  cidPrefix: string;
  /** Graceful stop; resolves with the exit code (the same promise as `done`). */
  stop(why: string, code?: number | null): Promise<number>;
  done: Promise<number>;
}

async function loadProfile(name: string): Promise<MakerProfile> {
  const p = PROFILES[name];
  if (!p) throw new Error(`unknown profile ${name} (known: ${Object.keys(PROFILES).join(', ')})`);
  const mod = await import(new URL(p[0], import.meta.url).href);
  const prof = mod[p[1]] as MakerProfile | undefined;
  if (!prof) throw new Error(`${p[0]} does not export ${p[1]}`);
  return prof;
}

async function loadMachine(): Promise<MachineFactory> {
  const mod = await import(new URL('./machine.ts', import.meta.url).href);
  return (profile, cfg) => new mod.MakerMachine(profile, cfg) as MakerLike;
}

const readJson = (path: string): any => { try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return null; } };
const num = (...xs: unknown[]): number | undefined => xs.find((x): x is number => typeof x === 'number' && Number.isFinite(x) && x > 0);

/** Start the process. Returns a running handle, or an exit code when it refuses to start. */
export async function startMaker(a: { cfg: MmConfig; configPath: string; live: boolean; minutes?: number }, deps: MmDeps = {}): Promise<Running | number> {
  const env = deps.env ?? process.env;
  // one secret list for the event log and the operator log, from the very first line (it grows with the venue config)
  const secrets = credentialSecrets(env);
  const log = operatorLog(secrets);
  const cfg: MmConfig = { ...a.cfg };
  const problems = validateConfig(cfg);
  if (problems.length) { log.error('config_invalid', { config: a.configPath, problems }); return 2; }
  if (cfg.executor === 'live' && !a.live) { log.error('config_invalid', { problems: ['executor "live" also needs --live on the command line'] }); return 2; }
  if (cfg.executor !== 'live' && a.live) { log.error('config_invalid', { problems: ['--live given but the config executor is not "live"'] }); return 2; }
  if (a.minutes !== undefined && !(a.minutes > 0)) { log.error('config_invalid', { problems: ['--minutes must be a positive number'] }); return 2; }
  // server layout (infra/README.md): data, state and the followed config live outside the read-only release
  if (env.MM_LOG_DIR) cfg.logDir = env.MM_LOG_DIR;
  if (env.MM_STATE_DIR) cfg.stateDir = env.MM_STATE_DIR;
  if (env.MM_CONFIG_DIR) cfg.configDir = env.MM_CONFIG_DIR;
  const configDir = cfg.configDir ?? 'config';
  const killFile = join(cfg.stateDir, 'KILL');
  const shadow = cfg.executor === 'none';
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

  let venueCfg: ExchangeEnv;
  try { venueCfg = venueEnv(cfg.executor, cfg.venue, env); } catch (err) { log.error('credentials_invalid', { err: (err as Error).message }); return 2; }
  let profile: MakerProfile, factory: MachineFactory;
  try {
    profile = deps.profile ?? await loadProfile(cfg.profile);
    factory = deps.machine ?? await loadMachine();
  } catch (err) { log.error('machine_unavailable', { err: (err as Error).message }); return 2; }
  const makerDoc = readJson(join(configDir, 'maker.json'));
  const limitUsd = makerDoc?.limits?.realizedStop;
  if (cfg.executor !== 'paper' && !(typeof limitUsd === 'number' && limitUsd > 0)) { log.error('config_invalid', { problems: [`${join(configDir, 'maker.json')}: limits.realizedStop missing`] }); return 2; }

  let unlock: () => void;
  try { unlock = takeLock(cfg.stateDir); } catch (err) { log.error('lock_held', { err: (err as Error).message }); return 2; }

  // ---- the log and the queue
  addSecrets(secrets, venueCfg.pat, venueCfg.privateKey || undefined);
  const base0 = secrets.length;
  const addSecret = (s: string): void => { // an order signature that is NOT 65 bytes (those are scrubbed by shape, all run long)
    if (isSignatureShape(s)) return;
    const h = s.replace(/^0x/, '');
    if (h.length < 8) return;
    secrets.push(s, h.toLowerCase(), h.toUpperCase());
    if (secrets.length > base0 + 6_000) secrets.splice(base0, 3_000);
  };
  const code = deps.codeVersion ?? codeVersion();
  const raw = new EventLog(cfg.logDir, { maxGb: cfg.maxGb ?? 5 });
  const evlog = secretSafeLog(raw, secrets);
  const session = `${Math.floor(Date.now() / 1000).toString(36)}${randomBytes(3).toString('hex')}`;
  const cidPrefix = `${profile.name}${session}.`;
  const machine = factory(profile, { cidPrefix, shadow, latched: null });
  let exec: MmExecutor = new ShadowExecutor(); // replaced right after boot
  let reads: RestReads | null = null;
  let books: MarketBooks | null = null;
  // order books of the machine's markets, plus their public trades (logged for the simulator; the machine ignores them)
  const subscriptions = (): string[] => [...machine.subscriptions(), ...[...((machine.st as { markets?: () => Iterable<{ id: string }> }).markets?.() ?? [])].map((m) => `trades:${m.id}`)];
  let stopping = false, killSent = false;
  let shutdown: (why: string, code?: number | null) => Promise<number> = async () => 1;
  const noteLine = (n: Note): void => log[n.level](n.event, n.fields);
  // Actions decided before the edge is ready (the machine's boot cancel-all comes on the boot event itself) wait until
  // the P&L book has opened and the executor exists, so the book is open before anything is cancelled.
  // A refused start drops them: nothing is sent.
  let ready = false;
  const held: MmAction[] = [];
  const dispatch = (act: MmAction): void => {
    if (!ready) { held.push(act); return; }
    if (act.type === 'resync') { if (!stopping) void reads?.resync(); return; }
    exec.execute(act);
  };
  const loop = startLoop({
    log: evlog,
    machine,
    observe: (e) => exec.observe?.(e),
    dispatch,
    note: noteLine,
    afterDrain: () => {
      books?.set(subscriptions());
      const h = machine.halted;
      if (h) exec.inhibit(h); // nothing still queued may leave after a halt
      if (h && !killSent && !stopping) setImmediate(() => void shutdown(`halted:${h}`, 3)); // the loss stop: final, as today
    },
    onError: (what, err) => log.error('edge_error', { what, err: String((err as Error)?.stack ?? err) }),
  });
  const ctl = (c: CtlIn): void => loop.ctl(c);

  loop.emit({ k: 'boot', v: 1, cfg: { mm: { profile: profile.name, executor: cfg.executor, shadow, cidPrefix, config: a.configPath }, code, venue: cfg.venue, base: venueCfg.venue.baseUrl, configDir, node: process.version, minutes: a.minutes ?? null } });
  log.info('boot', { cmd: 'mm', profile: profile.name, executor: cfg.executor, venue: cfg.venue, cidPrefix, code });

  // ---- config documents
  // A new markets document re-runs discovery at once (discovery reads the ACCEPTED copy).
  const docs = new DocWatcher({ dir: configDir, extra: profile.docs, ctl: (c) => { ctl(c); if (c.op === 'doc' && c.name === 'markets' && ready && !stopping) void reads?.discover(); }, warn: (ev, f) => log.warn(ev, f) });
  const missing = docs.check();
  const cleanupEarly = async (code: number): Promise<number> => { await raw.close(); unlock(); return code; };
  if (missing.some((d) => d === 'maker' || d === 'fairs' || d === 'markets')) { log.error('config_invalid', { problems: [`unreadable documents: ${missing.join(', ')}`] }); return cleanupEarly(2); }

  // ---- HTTP: one request-id sequence, every request logged and guarded; installed before the adapter exists
  const nextReqId = counter();
  // `exec` is read at request time (the real executor replaces the placeholder below)
  // a placement request leaves only if every order in it is still permitted for its market now
  const execView = {
    get inhibited() { return exec.inhibited; },
    sendCheck: (body: string | undefined) => (exec instanceof LiveMmExecutor ? exec.sendCheck(body) : 'no_live_executor'),
    mergeCheck: (body: string | undefined) => (exec instanceof LiveMmExecutor ? exec.mergeCheck(body) : 'no_live_executor'),
  };
  const guard = writePolicy(cfg.executor, sendGuard(machine, execView, killFile), mergeGuard(machine, execView, killFile));
  const restoreFetch = installFetch(loggedFetch({ emit: loop.emit, nextReqId, inner: deps.fetch ?? globalThis.fetch, guard, onSecret: addSecret }));
  // Discovery reads the machine's last ACCEPTED markets document, never the raw file: a refused edit keeps the
  // accepted markets quoted, and before one is accepted nothing is discovered.
  const acceptedRows = () => { const d = machine.st.doc?.('markets') as { markets?: unknown } | undefined; return Array.isArray(d?.markets) ? (d!.markets as never[]) : null; };
  const venue = new AgaraVenue({ env: venueCfg, marketsFile: join(configDir, 'markets.json'), seedRows: profile.marketsDocRequired ? acceptedRows : undefined, readOnly: cfg.executor !== 'live', bookMaxAgeMs: 0, batchIntervalMs: VENUE_BATCH_MS, cancelIntervalMs: VENUE_CANCEL_MS, cancelBurst: VENUE_CANCEL_BURST }); // its start() is never called: this process owns the account stream; books are never served from its cache (a REST book input carries the time its read started)

  // Orders a dead process left are pulled at once, before the P&L book's retries (up to minutes), not only
  // by the machine's boot cancel-all once the book is open. Cancellation only; nothing can be placed yet.
  if (cfg.executor === 'live') {
    try { await venue.cancelAll(); log.info('start_cancel_all', {}); } catch (err) { log.warn('start_cancel_all_failed', { err: String((err as Error)?.message ?? err) }); }
  }

  // ---- realized P&L book (shadow and live) 
  let book: PnlBook | null = null;
  let pnlOk = true, lineage: number | null = null;
  const checkpoint = async () => parseCheckpoint(await venue.rest.getRealizedPnl('hour', '1d'));
  const runId = randomUUID();
  const startedAt = Date.now();
  if (cfg.executor !== 'paper') {
    book = new PnlBook({ stateDir: cfg.stateDir, account: venueCfg.depositWallet, venue: venueCfg.venue.name, limitUsd });
    const tries = deps.pnlOpen?.tries ?? 20, waitMs = deps.pnlOpen?.waitMs ?? 3000;
    let opened: ReturnType<PnlBook['open']> = { ok: false, reason: 'not read', retryable: true };
    let stopAsked: string | null = null;
    let localFail = false; // the latest local open threw (the book itself, not the checkpoint read); cleared only by one that did not
    for (let i = 0; i <= tries; i++) {
      if ((stopAsked = deps.stopRequested?.() ?? null)) break;
      pingSystemdWatchdog(); // the retries can outlast the unit's watchdog window
      if (i) await sleep(waitMs);
      if ((stopAsked = deps.stopRequested?.() ?? null)) break;
      // Only the REMOTE checkpoint read is a temporary failure (exit 5, restarted). An exception from
      // opening the local book (a corrupt ledger or baseline file) is retried here like any other (an I/O error may pass),
      // but if it is still the reason at the end it is permanent: exit 3, an operator must repair the file. It stays the
      // reason through later remote failures: only a local open that does not throw clears it.
      let cp: Awaited<ReturnType<typeof checkpoint>>;
      try { cp = await checkpoint(); } catch (err) { opened = { ok: false, reason: `checkpoint unreadable: ${(err as Error).message}`, retryable: true }; continue; }
      try { opened = book.open(cp, runId); localFail = false; } catch (err) { opened = { ok: false, reason: `local P&L book unreadable: ${(err as Error).message}`, retryable: true }; localFail = true; }
      if (opened.ok || !opened.retryable) break;
    }
    if (!opened.ok && localFail) opened = { ...opened, retryable: false };
    const openedRun = opened.ok; // the ledger has this run: its stop is recorded below
    if (stopAsked && opened.ok) opened = { ok: false, reason: `stop asked (${stopAsked}) during start`, retryable: false };
    if (!opened.ok) {
      log.error(stopAsked ? 'start_stopped' : 'pnl_open_refused', { reason: stopAsked ? `stop asked (${stopAsked}) during start` : opened.reason });
      // Orders a dead process left must not rest unmanaged because this start is refused (loss-stop latch
      // open, ledger unreadable, a stop asked during the start). Cancellation only; the latch is left as it is.
      let flat = false;
      if (cfg.executor === 'live') {
        flat = await sweepAccount({ venue, killFile, why: stopAsked ? `stop:${stopAsked}` : 'pnl_open_refused', sleep, log,
          restLagMs: num(cfg.restLagMs, makerDoc?.restLagMs) ?? 35_000, confirmGapMs: num(cfg.stopConfirmGapMs, makerDoc?.stopConfirmGapMs) ?? 5_000 });
      }
      // A temporary reason (checkpoint unreadable, stale, pending operations: `retryable`) exits 5, which the persistent
      // unit restarts; the loss-stop latch, identity, ledger refusals and a local book that cannot be read
      // (corrupt ledger or baseline) keep 3 (never restarted).
      const exitCode = stopAsked ? (flat ? 0 : 4) : opened.retryable ? 5 : 3;
      if (openedRun) book.recordStop(flat, flat ? 0 : null, exitCode);
      restoreFetch();
      return cleanupEarly(exitCode);
    }
    lineage = opened.lineageUsd;
    ctl({ op: 'pnl', lineageUsd: lineage, status: 'ok' });
  } else ctl({ op: 'pnl', lineageUsd: null, status: 'ok' }); // paper: no venue-side realized figure

  // ---- executor
  if (cfg.executor === 'paper') exec = new PaperMmExecutor({ emit: loop.emit, nextReqId, cash: cfg.paper?.cash ?? 100, latencyMs: cfg.paper?.latencyMs ?? 50 });
  else if (cfg.executor === 'live') {
    exec = new LiveMmExecutor({
      emit: loop.emit, venue, killFile, orderOf: (cid) => machine.openOrders().find((o) => o.cid === cid),
      now: monoNow, // the event log's clock (monotonic): the placement deadline and every lag are durations on the machine's own time base
      allow: placementPermission(machine, execView, killFile), batchIntervalMs: VENUE_BATCH_MS, // the adapter's pacer (constructed above with it)
      // merges (only when the maker document switches them on: the machine sends none otherwise)
      merges: { merge: (conditionId, sharesMicro) => venue.rest.mergePosition(conditionId, sharesMicro), batch: (h) => venue.rest.getBatch(h) },
      allowMerge: mergePermission(machine, execView, killFile),
    });
  }
  exec.start?.();
  const paper = exec instanceof PaperMmExecutor ? exec : null;

  // ---- connections and reads
  books = new MarketBooks({ base: venueCfg.venue.baseUrl, emit: loop.emit, WebSocket: deps.WebSocket });
  const acct = cfg.executor === 'paper' ? null : new AccountStream({ base: venueCfg.venue.baseUrl, pat: venueCfg.pat, emit: loop.emit, WebSocket: deps.WebSocket, onSubscribed: () => {} });
  reads = new RestReads({
    src: { listMarkets: () => venue.listMarkets(), readAccount: paper ? () => paper.account() : () => venueAccount(venue) },
    ctl, warn: (ev, f) => log.warn(ev, f), rev: () => (machine.st as { marketsRev?: number }).marketsRev ?? 0,
  });
  acct?.start();
  books.set(subscriptions());
  void reads.discover();
  void reads.resync();
  ready = true;
  for (const act of held.splice(0)) try { dispatch(act); } catch (err) { log.error('edge_error', { what: `dispatch ${act.type}`, err: String(err) }); }

  const timers: ReturnType<typeof setInterval>[] = [];
  const every = (ms: number, fn: () => void) => timers.push(setInterval(fn, ms));
  every(1_000, () => loop.emit({ k: 'timer' }));
  every(num(cfg.discoveryMs, makerDoc?.discoveryMs) ?? 60_000, () => void reads!.discover());
  const resyncMs = num(cfg.resyncMs, makerDoc?.resyncMs) ?? 30_000;
  every(Math.min(resyncMs, 5_000), () => reads!.resyncIfStale(resyncMs)); // a floor under the machine's own resync requests
  docs.start(cfg.docEveryMs ?? 5_000);
  // REST book for a market whose stream book is unknown or has been silent (machine.bookWanted): the authoritative
  // fallback when the stream is down or has dropped a delta. At most two reads a second, round robin.
  let bookBusy = false, bookAt = 0;
  every(1_000, () => {
    if (bookBusy || stopping) return;
    const want = machine.bookWanted?.(monoNow()) ?? []; // event-time clock
    if (!want.length) return;
    bookBusy = true;
    void (async () => {
      try {
        for (let i = 0; i < Math.min(2, want.length); i++) {
          const marketId = want[(bookAt++) % want.length]!;
          const reqT = monoNow(); // compared with stream event times: the same clock
          try {
            const b = await venue.getBook(marketId);
            if (!stopping) ctl({ op: 'book', marketId, reqT, bids: b.bids, asks: b.asks });
          } catch { /* stays wanted: tried again on a later second */ }
        }
      } finally { bookBusy = false; }
    })();
  });
  const killTimer = setInterval(() => {
    if (killSent || !existsSync(killFile)) return;
    killSent = true;
    exec.inhibit('kill_file');
    ctl({ op: 'kill', why: 'kill_file' });
    log.warn('kill_file_seen', { file: killFile });
  }, cfg.killEveryMs ?? 200);
  if (book) {
    every(cfg.pnlEveryMs ?? 10_000, async () => {
      if (stopping) return;
      try {
        const o = book!.observe(await checkpoint());
        lineage = o.lineageUsd;
        pnlOk = o.status !== 'invalid';
        if (!stopping) ctl({ op: 'pnl', lineageUsd: o.lineageUsd, status: o.status });
        if (o.status === 'tripped') void shutdown('realized_loss_stop', 3);
      } catch (err) {
        pnlOk = false;
        log.warn('pnl_checkpoint_failed', { err: String((err as Error)?.message ?? err) });
        if (!stopping) ctl({ op: 'pnl', lineageUsd: lineage, status: 'invalid' }); // the machine derives the guard (shrink, then hold)
      }
    });
  } else every(cfg.pnlEveryMs ?? 10_000, () => { if (!stopping) ctl({ op: 'pnl', lineageUsd: null, status: 'ok' }); });
  every(cfg.heartbeatEveryMs ?? 15_000, () => {
    const c = machine.coverage(), mode = machine.st.mode;
    writeHeartbeat(cfg.stateDir, {
      at: Date.now(), runId, pid: process.pid, startedAt, activeMarkets: c.twoSided + c.oneSided.length, openOrders: c.orders,
      guard: { mode, reason: mode === 'normal' ? null : 'account_guard', complete: pnlOk }, pause: null,
    });
    pingSystemdWatchdog();
  });
  let minutesTimer: ReturnType<typeof setTimeout> | undefined;
  if (a.minutes) minutesTimer = setTimeout(() => void shutdown('duration'), a.minutes * 60_000);

  let finish!: (code: number) => void;
  const done = new Promise<number>((r) => { finish = r; });
  let stopped: Promise<number> | null = null;
  shutdown = (why: string, code: number | null = null): Promise<number> => {
    if (stopped) return stopped;
    stopping = true;
    stopped = (async () => {
      log.info('shutdown', { why, executor: cfg.executor });
      for (const t of timers) clearInterval(t);
      clearInterval(killTimer);
      clearTimeout(minutesTimer);
      docs.stop();
      exec.inhibit(`shutdown:${why}`);
      killSent = true;
      ctl({ op: 'kill', why: `shutdown:${why}` });
      // in-flight placements first (Engine.stop: wait for every busy market). Still unresolved at the timeout: the
      // sweeps below still run, but the stop is not confirmed (an answer can still come to rest after them).
      for (const until = Date.now() + (cfg.shutdownTimeoutMs ?? 30_000); exec.inFlight() > 0 && Date.now() < until;) await sleep(50);
      const drained = exec.inFlight() === 0;
      if (!drained) log.error('shutdown_drain_timeout', { inFlight: exec.inFlight() });
      let clean = false;
      try {
        const flat = await exec.confirmFlat({
          restLagMs: num(cfg.restLagMs, makerDoc?.restLagMs) ?? 35_000,
          confirmGapMs: num(cfg.stopConfirmGapMs, makerDoc?.stopConfirmGapMs) ?? 5_000,
          sleep, note: (level, event, fields) => log[level](event, fields),
        });
        clean = flat && drained;
      } catch (err) { log.error('confirm_failed', { err: String((err as Error)?.message ?? err) }); }
      const exitCode = code ?? (clean ? 0 : 4);
      book?.recordStop(clean, clean ? 0 : null, exitCode);
      reads!.stop();
      books!.stop();
      acct?.stop();
      await exec.stop?.();
      await sleep(0);
      await raw.close();
      restoreFetch();
      unlock();
      log.info('stopped', { why, exitCode, confirmed: clean });
      finish(exitCode);
      return exitCode;
    })();
    return stopped;
  };

  return { emit: loop.emit, ctl, machine, exec, reads, books, cidPrefix, stop: (why, code) => shutdown(why, code), done };
}

/**
 * `--cancel-only <why>` (infra/maker-run.sh, when it refuses a start for the KILL file or the loss-stop latch): with
 * the live config and --live, take the state directory's lock (held: exit 2, nothing sent: the holder manages the account), sweep the account (sweepAccount) and exit 0 confirmed flat / 4 not confirmed. No event
 * log, no machine, no P&L book, nothing placed; the latch and the KILL file are left as they are.
 */
export async function cancelOnly(a: { cfg: MmConfig; configPath: string; live: boolean; why: string }, deps: MmDeps = {}): Promise<number> {
  const env = deps.env ?? process.env;
  const log = operatorLog(credentialSecrets(env));
  const cfg: MmConfig = { ...a.cfg };
  const problems = validateConfig(cfg);
  if (cfg.executor !== 'live' || !a.live) problems.push('cancel-only needs the live config and --live');
  if (problems.length) { log.error('config_invalid', { config: a.configPath, problems }); return 2; }
  if (env.MM_STATE_DIR) cfg.stateDir = env.MM_STATE_DIR;
  if (env.MM_CONFIG_DIR) cfg.configDir = env.MM_CONFIG_DIR;
  const configDir = cfg.configDir ?? 'config';
  let venueCfg: ExchangeEnv;
  try { venueCfg = venueEnv('live', cfg.venue, env); } catch (err) { log.error('credentials_invalid', { err: (err as Error).message }); return 2; }
  let unlock: () => void;
  try { unlock = takeLock(cfg.stateDir); } catch (err) { log.error('lock_held', { err: (err as Error).message }); return 2; }
  const makerDoc = readJson(join(configDir, 'maker.json'));
  // every write but a cancel is refused at the last point; requests are not event-logged (no machine runs)
  const restoreFetch = installFetch(loggedFetch({ emit: () => {}, nextReqId: counter(), inner: deps.fetch ?? globalThis.fetch, guard: writePolicy('live', () => 'cancel_only', () => 'cancel_only') }));
  try {
    const venue = new AgaraVenue({ env: venueCfg, marketsFile: join(configDir, 'markets.json'), readOnly: false, bookMaxAgeMs: 0, batchIntervalMs: VENUE_BATCH_MS, cancelIntervalMs: VENUE_CANCEL_MS, cancelBurst: VENUE_CANCEL_BURST });
    const flat = await sweepAccount({ venue, killFile: join(cfg.stateDir, 'KILL'), why: a.why, sleep: deps.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms))), log,
      restLagMs: num(cfg.restLagMs, makerDoc?.restLagMs) ?? 35_000, confirmGapMs: num(cfg.stopConfirmGapMs, makerDoc?.stopConfirmGapMs) ?? 5_000 });
    return flat ? 0 : 4;
  } finally { restoreFetch(); unlock(); }
}

export async function main(argv = process.argv.slice(2), deps: MmDeps = {}): Promise<number> {
  const log = operatorLog(credentialSecrets(deps.env ?? process.env));
  let a;
  try { a = parseArgs({ args: argv, options: { config: { type: 'string', default: 'config/mm.shadow.json' }, live: { type: 'boolean', default: false }, minutes: { type: 'string' }, 'cancel-only': { type: 'string' } } }).values; } catch (err) { log.error('usage', { err: (err as Error).message }); return 2; }
  let cfg: MmConfig;
  try { cfg = JSON.parse(readFileSync(a.config!, 'utf8')); } catch (err) { log.error('config_invalid', { config: a.config, err: (err as Error).message }); return 2; }
  if (a['cancel-only'] !== undefined) return cancelOnly({ cfg, configPath: a.config!, live: !!a.live, why: a['cancel-only'] || 'operator' }, deps);
  // The handlers go in BEFORE the start: a stop asked while the P&L book opens ends the start with a
  // cancellation-only pass instead of the default kill.
  let running: Running | null = null;
  let early: string | null = null;
  const onSignal = (sig: string) => () => { if (running) void running.stop(sig); else early ??= sig; };
  process.on('SIGTERM', onSignal('SIGTERM'));
  process.on('SIGINT', onSignal('SIGINT'));
  process.on('unhandledRejection', (err) => log.error('unhandled_rejection', { err: String((err as Error)?.message ?? err) }));
  const r = await startMaker({ cfg, configPath: a.config!, live: !!a.live, minutes: a.minutes === undefined ? undefined : Number(a.minutes) }, { ...deps, stopRequested: () => early });
  if (typeof r === 'number') return r;
  running = r;
  if (early) void r.stop(early);
  return r.done;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // The final sink of this process: every operator line, including those written through src/log.ts directly by the
  // venue adapter or the core, is scrubbed of the credentials and signature shapes before it reaches stdout.
  const secrets = credentialSecrets(process.env);
  rootLog.setSink((line) => void process.stdout.write(scrubLine(line, secrets) + '\n'));
  const log = operatorLog(secrets);
  main().then((code) => process.exit(code), (err) => { log.error('fatal', { err: String((err as Error)?.message ?? err) }); process.exit(1); });
}
