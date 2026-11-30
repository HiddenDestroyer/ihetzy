// free signals: https://194-242-56-10.sslip.io/m/gh
// The trader: the capture loop (network -> log -> machine -> actions) with a trading machine and an executor.
//   node src/core/trader.ts [--config config/trader.json] [--live] [--minutes N]
// Config (JSON, see config/trader.json): venue (a registered adapter, default 'agara'), executor none | paper | live,
// strategy {name, cfg} or strategies [{name, cfg}, ...]
// (several strategies in one machine, in priority order, sharing the risk gate; at most one of each), risk, state, paper
// {latencyMs, jitterMs, seed, consume}, logDir, stateDir, killFile, makerMarkets (required where the venue's adapter says
// trader.makerMarkets 'required': Agara), base, maxGb, exitWhenFinished.
//
// Safety:
//   - executor "live" needs BOTH "executor": "live" in the config AND --live on the command line. Credentials are read
//     from the environment by the venue adapter (live.loadEnv; Agara: names in src/exchange/config.ts) only in live
//     mode; .env files are never read; every string written to the log is scrubbed of the credential values
//     (adapter.secretEnvVars and the loaded credentials, src/core/net/redact.ts).
//   - the venue adapter (src/venue-api/registry.ts) supplies the recorder (recording.start), the credentials, the live
//     executor and the paper executor (orders.createPaperExecutor). A venue without an in-process recorder, without a
//     paper executor for executor "paper", or without `live` for executor "live", is refused at config validation.
//   - the market maker's markets (config/markets.json; required on a venue whose taker shares the maker's account) are
//     passed to the machine's gate and the executor as blocked.
//   - kill switch: while the file `killFile` exists no new order is sent (checked every 200 ms -> the machine stops
//     placing and cancels its own resting orders; the live executor also checks the file right before each send).
//   - any halt (loss stop, fee, unexpected rejection, unresolved order) is written to <stateDir>/latch.json; while that
//     file exists the trader starts halted. Only an operator clears it (delete the file after review).
//   - own realized P&L and open positions are kept in <stateDir>/ledger.json across runs (tagged with the executor,
//     venue and wallet; a mismatch or a malformed file refuses the start) and count toward the loss stop; delete it
//     only as a deliberate reset of the loss budget. <stateDir>/trader.lock: one trader per state directory.
//   - live: every placement and cancel is appended (fsync'd) to <stateDir>/orders.jsonl before it leaves.
//   - graceful stop (SIGTERM / SIGINT / --minutes / strategy finished): stop placing, cancel ONLY our own resting
//     orders, wait for every order of ours to finish, confirm against the venue, exit 0 (4 = not confirmed, 3 =
//     stopped by a latched halt, 2 = configuration error). Nothing here can cancel an order this process did not place.
import { randomBytes } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import type { Executor, ExecCtx } from './exec.ts';
import { NoneExecutor } from './exec.ts';
import type { Event } from './events.ts';
import { EventLog, gzLines, listLogFiles } from './log.ts';
import { Decoder, State } from '../sm/state.ts';
import { TraderMachine, type StrategySpec, type TraderBootCfg } from './machines/trader.ts';
import { scrubbingLog, secretValues } from './net/redact.ts';
import { DEFAULT_VENUE } from '../sm/machine.ts';
import { getVenue, hasVenue, venueNames } from '../venue-api/registry.ts';
import { VenueConfigError, type LiveEnv } from '../venue-api/types.ts';
import { MOMENTUM_DEFAULTS } from '../sm/strategy/momentum.ts';
import { PLACE_CANCEL } from '../sm/strategy/place-cancel.ts';
import { BTC_LEAD_FROZEN, LEAD_PRESETS } from '../sm/strategy/btc-lead.ts';
import { CLOSE_FAV_FROZEN, CLOSE_FAV_SYMS } from '../sm/strategy/close-fav.ts';
import { makeStrategy } from '../sm/strategy/index.ts';
import { STALE_QUOTE_CAPPED } from '../sm/strategy/stale-quote.ts';
import { VolEdge, VOL_EDGE_FROZEN, type VolEdgeRestart } from '../sm/strategy/vol-edge.ts';
import { parseQ90Table, REVERSAL_FROZEN, REVERSAL_COINS, utcDay } from '../sm/strategy/reversal.ts';

export interface TraderConfig {
  venue?: string; // registered venue adapter (default 'agara'); written to the boot event's trader.venue when given
  executor: 'none' | 'paper' | 'live';
  base: string;
  logDir: string; stateDir: string; killFile: string;
  makerMarkets?: string; // the market maker's markets file: required where the venue says so (adapter.trader, Agara)
  maxGb?: number;
  strategy?: StrategySpec; // one strategy, or ...
  strategies?: StrategySpec[]; // ... several (exactly one of the two keys)
  risk?: Record<string, unknown>;
  state?: Record<string, unknown>;
  paper?: { latencyMs?: number; jitterMs?: number; seed?: number; consume?: 'change' | 'episode' };
  exitWhenFinished?: boolean;
  shutdownTimeoutMs?: number;
  warmupDir?: string; // optional local capture log: replay relay only, before any network starts
  stockFeeds?: boolean; // also connect the stock perpetual feeds (the fast price for stock cycles)
}

/** The market maker's condition ids and token ids (config/markets.json `markets`). */
export function makerMarkets(path: string): { conds: string[]; tokens: string[] } {
  const d = JSON.parse(readFileSync(path, 'utf8'));
  if (!Array.isArray(d?.markets) || !d.markets.length) throw new Error(`${path}: no markets list`);
  const conds: string[] = [], tokens: string[] = [];
  for (const m of d.markets) {
    if (typeof m.condition_id !== 'string') throw new Error(`${path}: market without condition_id`);
    conds.push(m.condition_id.toLowerCase());
    for (const k of ['yes_token_id', 'no_token_id']) if (typeof m[k] === 'string') tokens.push(m[k]);
  }
  return { conds: conds.sort(), tokens: tokens.sort() };
}

/** Calls `onKill` once, within `everyMs` of `path` appearing. Returns a function that stops watching. */
export function watchKillFile(path: string, onKill: () => void, everyMs = 200): () => void {
  let fired = false;
  const t = setInterval(() => { if (!fired && existsSync(path)) { fired = true; onKill(); } }, everyMs);
  return () => clearInterval(t);
}

/** Atomic replace (temp file + rename). `durable` also syncs the file and its directory (about 7 ms):
 * used for the latch and the final stop only, never on the order path. A process crash loses nothing
 * without it (the page cache survives); only a power loss or kernel crash can, as before this change. */
const writeAtomic = (p: string, v: unknown, durable = true): void => {
  mkdirSync(dirname(p), { recursive: true });
  const fd = openSync(p + '.tmp', 'w', 0o600);
  try { writeFileSync(fd, JSON.stringify(v, null, 2) + '\n'); if (durable) fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(p + '.tmp', p);
  if (!durable) return;
  const dirFd = openSync(dirname(p), 'r');
  try { fsyncSync(dirFd); } finally { closeSync(dirFd); }
};
const writeFast = (p: string, v: unknown): void => writeAtomic(p, v, false);

/** Server layout (infra/systemd/trader.service): data and state live outside the read-only release. The one place
 * the TRADER_LOG_DIR / TRADER_STATE_DIR / TRADER_KILL_FILE overrides are applied: by the trader, by
 * scripts/validate-config.ts and by scripts/preflight.sh's latch check, so all three see the same effective paths. */
export function applyEnvOverrides(cfg: TraderConfig, env: NodeJS.ProcessEnv = process.env): TraderConfig {
  if (env.TRADER_LOG_DIR) cfg.logDir = env.TRADER_LOG_DIR;
  if (env.TRADER_STATE_DIR) { cfg.stateDir = env.TRADER_STATE_DIR; cfg.killFile = join(cfg.stateDir, 'KILL'); }
  if (env.TRADER_KILL_FILE) cfg.killFile = env.TRADER_KILL_FILE;
  return cfg;
}

const TOP_KEYS = ['venue', 'executor', 'base', 'logDir', 'stateDir', 'killFile', 'makerMarkets', 'maxGb', 'strategy', 'strategies', 'risk', 'state', 'paper', 'exitWhenFinished', 'shutdownTimeoutMs', 'warmupDir', 'stockFeeds'];

/** Problems with a trader config (empty = fine). Limits must be real numbers: a typo must never switch a cap off.
 * Unknown keys are refused (a misspelt key would silently leave its setting at the default); keys starting with `_`
 * are comments. When everything else passes, every strategy is also constructed, so its own cross-field checks
 * (e.g. close-fav's 51 <= minPx <= maxPx <= 99) fail here and not at the machine's first boot. */
export function validateConfig(cfg: TraderConfig): string[] {
  const bad: string[] = [];
  for (const k of Object.keys(cfg ?? {})) if (!TOP_KEYS.includes(k) && !k.startsWith('_')) bad.push(`unknown config key ${k}`);
  const num = (v: unknown, k: string, opt = true) => { if (v === undefined ? !opt : !(typeof v === 'number' && Number.isFinite(v) && v >= 0)) bad.push(`${k} must be a finite number >= 0`); };
  if (!['none', 'paper', 'live'].includes(cfg.executor)) bad.push('executor must be none | paper | live');
  const venueOk = cfg.venue === undefined || (typeof cfg.venue === 'string' && hasVenue(cfg.venue));
  if (!venueOk) bad.push(`venue must be a registered venue (${venueNames().join(' | ')})`);
  const v = venueOk ? getVenue(cfg.venue ?? DEFAULT_VENUE) : null;
  if (v) {
    if (!v.recording.start) bad.push(`venue ${v.name} has no in-process recorder (recording.start): the trader cannot run on it`);
    if (cfg.executor === 'live' && !v.live) bad.push(`venue ${v.name} has no live trading through the trader (adapter.live)`);
    if (cfg.executor === 'paper' && !v.orders.createPaperExecutor) bad.push(`venue ${v.name} has no paper executor (orders.createPaperExecutor)`);
  }
  for (const k of ['base', 'logDir', 'stateDir', 'killFile'] as const) if (typeof cfg[k] !== 'string' || !cfg[k]) bad.push(`${k} must be a string`);
  // the market maker's markets: required where the taker shares the maker's account (adapter.trader, Agara), else optional
  if ((cfg.makerMarkets !== undefined || !v || v.trader?.makerMarkets === 'required') && (typeof cfg.makerMarkets !== 'string' || !cfg.makerMarkets)) bad.push('makerMarkets must be a string');
  if ((cfg.strategy === undefined) === (cfg.strategies === undefined)) bad.push('give exactly one of strategy or strategies');
  else if (cfg.strategies !== undefined && !(Array.isArray(cfg.strategies) && cfg.strategies.length)) bad.push('strategies must be a non-empty list');
  else {
    const list = cfg.strategies ?? [cfg.strategy!], names = new Set<string>();
    list.forEach((s, i) => {
      const at = cfg.strategies ? `strategies[${i}]` : 'strategy';
      for (const p of validateStrategy(s, at)) bad.push(p);
      // tags (and momentum's own fill bookkeeping) are keyed by strategy name: two of the same would claim each other's fills
      if (names.has(s?.name)) bad.push(`${at}: strategy ${s.name} given twice`);
      names.add(s?.name);
    });
  }
  const r = (cfg.risk ?? {}) as Record<string, unknown>;
  const NUMS = ['maxCycleUsd', 'maxSymbolUsd', 'maxTotalUsd', 'maxActionsPerSec', 'maxSharesPerOrder', 'maxOrdersPerMin', 'maxOrdersPerHour', 'maxOpenOrders', 'lossStopUsd', 'armAfterMs', 'minNotionalUsd', 'halfSizeDdUsd', 'quarterSizeDdUsd', 'trailStopUsd', 'ddHaltUsd', 'maxLosingCycles'];
  const BOOLS = ['haltOnFee', 'lossBudget', 'lossBudgetProfit', 'requireSync', 'knownCyclesOnly', 'cryptoOnly', 'stocksOnly'];
  for (const k of Object.keys(r)) if (!NUMS.includes(k) && !BOOLS.includes(k) && k !== 'expectedRejects' && k !== 'symbols') bad.push(`unknown risk key ${k}`);
  if (r.symbols !== undefined && !(Array.isArray(r.symbols) && r.symbols.every((x) => typeof x === 'string'))) bad.push('risk.symbols must be a list of strings');
  for (const k of NUMS) num(r[k], `risk.${k}`);
  for (const k of BOOLS) if (r[k] !== undefined && typeof r[k] !== 'boolean') bad.push(`risk.${k} must be true or false`);
  if (r.expectedRejects !== undefined && !(Array.isArray(r.expectedRejects) && r.expectedRejects.every((x) => typeof x === 'string'))) bad.push('risk.expectedRejects must be a list of strings');
  if (cfg.executor === 'live') {
    for (const k of ['maxSharesPerOrder', 'maxCycleUsd', 'maxTotalUsd', 'maxOrdersPerMin', 'maxOrdersPerHour', 'maxOpenOrders', 'lossStopUsd']) num(r[k], `risk.${k} (required live)`, false);
    // haltOnFee: a zero-fee venue (Agara) halts on any fee, because a fee there means our model is wrong; a fee-charging
    // venue charges one on every fill, so there it is not required (its riskDefaults() turn it off)
    for (const k of ['lossBudget', 'requireSync', 'knownCyclesOnly', ...(v && v.caps.fee.kind !== 'zero' ? [] : ['haltOnFee'])]) if (r[k] !== true) bad.push(`risk.${k} must be true live`);
  }
  for (const k of ['maxOrdersPerMin', 'maxOrdersPerHour', 'maxOpenOrders', 'maxActionsPerSec']) if (r[k] !== undefined && !Number.isInteger(r[k])) bad.push(`risk.${k} must be an integer`);
  const p = (cfg.paper ?? {}) as Record<string, unknown>;
  for (const k of Object.keys(p)) if (!['latencyMs', 'jitterMs', 'seed', 'consume'].includes(k)) bad.push(`unknown paper key ${k}`);
  for (const k of ['latencyMs', 'jitterMs', 'seed']) num(p[k], `paper.${k}`);
  if (p.consume !== undefined && p.consume !== 'change' && p.consume !== 'episode') bad.push('paper.consume must be change | episode');
  // the state overrides a trader config may carry: which exchange feed leads, the stock perpetual leads, and the
  // venue-neutral lead map and crypto symbol prefixes
  const STOCK_NUMS = ['stockBasisAlpha', 'stockLeadLagMs', 'stockRebaseBp', 'stockBasisMaxAgeMs', 'stockLeadMaxAgeMs', 'stockLeadMaxSpreadBp', 'stockLeadMaxDelayMs'];
  for (const [k, v] of Object.entries(cfg.state ?? {})) {
    if (k === 'lead') { if (v !== 'bybit' && v !== 'binance-fut') bad.push('state.lead must be bybit | binance-fut'); }
    else if (k === 'stockLead') { if (!v || typeof v !== 'object' || Array.isArray(v) || !Object.values(v).every((x) => typeof x === 'string' && /^stk-(bybit|binance):[A-Z0-9]+$/.test(x))) bad.push('state.stockLead must map price symbols to stk-bybit:<instrument> or stk-binance:<instrument>'); }
    else if (STOCK_NUMS.includes(k)) num(v, `state.${k}`);
    // venue-neutral State fields a venue's stateDefaults() sets and a config may override: the lead map and which price
    // symbols are crypto (the taker hold rule of the paper executor and the simulator)
    else if (k === 'bybitOf') { if (!v || typeof v !== 'object' || Array.isArray(v) || !Object.entries(v).every(([sym, x]) => sym && typeof x === 'string' && x)) bad.push('state.bybitOf must map price symbols to lead symbols (strings)'); }
    else if (k === 'cryptoSymPrefixes') { if (!Array.isArray(v) || !v.every((x) => typeof x === 'string' && x)) bad.push('state.cryptoSymPrefixes must be a list of non-empty strings'); }
    else bad.push(`state.${k}: not supported in trader configs`);
  }
  if (Object.keys((cfg.state?.stockLead as object | undefined) ?? {}).length && cfg.stockFeeds !== true) bad.push('state.stockLead needs stockFeeds: true (the perpetual feeds must be connected)');
  if (cfg.warmupDir !== undefined && !(typeof cfg.warmupDir === 'string' && cfg.warmupDir)) bad.push('warmupDir must be a non-empty local log path');
  num(cfg.maxGb, 'maxGb'); num(cfg.shutdownTimeoutMs, 'shutdownTimeoutMs');
  if (!bad.length) for (const s of cfg.strategies ?? [cfg.strategy!]) {
    try { makeStrategy(s.name, s.cfg ?? {}); } catch (err) { bad.push(`strategy ${s.name}: ${(err as Error).message}`); }
  }
  return bad;
}

const STRATEGY_DEFAULTS = { 'stale-quote': STALE_QUOTE_CAPPED, momentum: MOMENTUM_DEFAULTS, 'place-cancel': PLACE_CANCEL, 'btc-lead': BTC_LEAD_FROZEN, 'close-fav': { ...CLOSE_FAV_FROZEN, symPrefixes: CLOSE_FAV_SYMS }, 'eth-lead': { ...BTC_LEAD_FROZEN, ...LEAD_PRESETS['eth-lead'] }, 'sol-lead': { ...BTC_LEAD_FROZEN, ...LEAD_PRESETS['sol-lead'] }, 'vol-edge': VOL_EDGE_FROZEN, reversal: REVERSAL_FROZEN } as unknown as Record<string, Record<string, unknown>>;

/** Problems with one strategy entry {name, cfg}: known keys only, each with its default's type; numbers finite and
 * non-negative; intervals positive. `at` names the entry in the messages ("strategy" or "strategies[1]"). */
export function validateStrategy(s: StrategySpec, at = 'strategy'): string[] {
  const bad: string[] = [];
  if (!s || typeof s !== 'object' || Array.isArray(s)) return [`${at} must be an object {name, cfg}`];
  for (const k of Object.keys(s)) if (k !== 'name' && k !== 'cfg') bad.push(`unknown ${at} key ${k}`);
  if (!Object.hasOwn(STRATEGY_DEFAULTS, s.name)) { bad.push(`${at}.name must be stale-quote | momentum | place-cancel | btc-lead | eth-lead | sol-lead | close-fav | vol-edge | reversal`); return bad; }
  if (s.cfg !== undefined && (!s.cfg || typeof s.cfg !== 'object' || Array.isArray(s.cfg))) return [...bad, `${at}.cfg must be an object`];
  const defaults = STRATEGY_DEFAULTS[s.name], sc = (s.cfg ?? {}) as Record<string, unknown>;
  for (const [k, v] of Object.entries(sc)) {
    if (!Object.hasOwn(defaults, k)) { bad.push(`unknown ${at}.cfg key ${k}`); continue; }
    if (typeof v !== typeof defaults[k]) bad.push(`${at}.cfg.${k} must be a ${typeof defaults[k]}`);
    else if (typeof v === 'number' && !(Number.isFinite(v) && (v >= 0 || k === 'minGapCents'))) bad.push(`${at}.cfg.${k} must be finite and >= 0`);
  }
  for (const k of ['gridMs', 'window', 'minPoints', 'lookbackMs', 'size']) if (k in sc && !((sc[k] as number) > 0)) bad.push(`${at}.cfg.${k} must be > 0`);
  const sibling = s.name === 'eth-lead' || s.name === 'sol-lead';
  if (sibling) {
    for (const k of ['ethBeta', 'solBeta']) if (k in sc) bad.push(`${at}.cfg.${k} is ignored by lead siblings; use betas`);
    const source = s.name === 'eth-lead' ? 'ETHUSDT' : 'SOLUSDT';
    if ('source' in sc && /^(BTC|ETH|SOL)USDT$/.test(String(sc.source)) && sc.source !== source) bad.push(`${at}.cfg.source must be ${source} for ${s.name}`);
  }
  if ('betas' in sc || sibling) { // validate the effective map, including an omitted sibling preset
    const b = (Object.hasOwn(sc, 'betas') ? sc.betas : defaults.betas) as Record<string, unknown>, src = (sc.source ?? defaults.source) as string;
    if (!b || Array.isArray(b) || !Object.keys(b).length || Object.entries(b).some(([sym, v]) => !/^(BTC|ETH|SOL)USDT$/.test(sym) || sym === src || !(typeof v === 'number' && Number.isFinite(v) && v > 0 && v <= 2))) bad.push(`${at}.cfg.betas must map BTCUSDT / ETHUSDT / SOLUSDT (not the source) to a beta in (0, 2]`);
  }
  if ('source' in sc && !/^(BTC|ETH|SOL)USDT$/.test(String(sc.source))) bad.push(`${at}.cfg.source must be BTCUSDT | ETHUSDT | SOLUSDT`);
  if (s.name === 'place-cancel') {
    if ('mode' in sc && sc.mode !== 'fak' && sc.mode !== 'rest') bad.push(`${at}.cfg.mode must be fak | rest`);
    if ('price' in sc && !(Number.isInteger(sc.price) && (sc.price as number) >= 1 && (sc.price as number) <= 99)) bad.push(`${at}.cfg.price must be an integer 1..99`);
  }
  return bad;
}

/** reversal: replace `cfg.q90File` of each reversal strategy entry by the validated threshold table it names. The table is
 * read here, never by the strategy, and travels in the boot event (a replay needs no file). A table without a usable
 * row for every traded coin today refuses the live start. `now = null` loads an offline table without requiring
 * wall-date coverage: Reversal still checks each captured cycle's day and validates every threshold window. */
export function resolveQ90Files(cfg: Pick<TraderConfig, 'strategy' | 'strategies'>, now: number | null = Date.now()): void {
  for (const s of cfg.strategies ?? (cfg.strategy ? [cfg.strategy] : [])) {
    if (s?.name !== 'reversal' || !s.cfg || !('q90File' in s.cfg)) continue;
    const { q90File, ...rest } = s.cfg;
    if (typeof q90File !== 'string' || !q90File) throw new Error('reversal cfg.q90File must be a path');
    if ('q90' in rest) throw new Error('reversal: give cfg.q90File or cfg.q90, not both');
    const q90 = JSON.parse(readFileSync(q90File, 'utf8'));
    const table = parseQ90Table(q90, typeof rest.maxWindowAgeMs === 'number' ? rest.maxWindowAgeMs : 0); // throws on anything malformed
    const syms = Array.isArray(rest.symbols) ? rest.symbols as string[] : REVERSAL_FROZEN.symbols;
    if (now !== null) {
      const missing = REVERSAL_COINS.filter((c) => syms.includes(`Crypto.${c}/USD`) && !table.has(`${utcDay(now)}:${c}`));
      if (missing.length) throw new Error(`reversal: ${q90File} has no usable threshold for ${utcDay(now)} (${missing.join(', ')})`);
    }
    s.cfg = { ...rest, q90 };
  }
}

/** One trader per state directory: two copies would each spend the same budget. Returns the release function. */
export function takeLock(stateDir: string): () => void {
  mkdirSync(stateDir, { recursive: true });
  const file = join(stateDir, 'trader.lock');
  if (existsSync(file)) {
    const pid = Number(readFileSync(file, 'utf8'));
    let alive = false;
    try { if (pid > 0) { process.kill(pid, 0); alive = true; } } catch { /* stale */ }
    if (alive) throw new Error(`another trader (pid ${pid}) holds ${file}`);
    unlinkSync(file);
  }
  writeFileSync(file, String(process.pid), { flag: 'wx' }); // exclusive create: a racing second copy fails here
  return () => { try { unlinkSync(file); } catch { /* gone */ } };
}

/** The persisted own ledger: realized P&L and open positions of earlier runs, for ONE executor / venue / wallet. */
interface Ledger { identity: string; realizedUsd: number; open: NonNullable<TraderBootCfg['restore']>; at: string; volEdge?: VolEdgeRestart; peakUsd?: number } // peakUsd: highest realized ledger so far (trailing protection)

/** Read persisted safety state. A file that exists but cannot be read or validated is an error (fails closed). */
export function loadPersisted(stateDir: string, identity: string): { latch: string | null; ledger: Ledger } {
  const latchFile = join(stateDir, 'latch.json'), ledgerFile = join(stateDir, 'ledger.json');
  let latch: string | null = null;
  if (existsSync(latchFile)) { // its presence latches, whatever is inside
    latch = 'latch file present';
    try { const r = JSON.parse(readFileSync(latchFile, 'utf8'))?.reason; if (typeof r === 'string' && r) latch = r; } catch { /* still latched */ }
  }
  let ledger: Ledger = { identity, realizedUsd: 0, open: [], at: '' };
  if (existsSync(join(stateDir, 'pnl.json')) && !existsSync(ledgerFile)) throw new Error(`${join(stateDir, 'pnl.json')} is an older P&L file: review it and carry its loss into ledger.json, or use a fresh stateDir`);
  if (existsSync(ledgerFile)) {
    const d = JSON.parse(readFileSync(ledgerFile, 'utf8')); // throws on garbage: refuse to start
    if (!d || typeof d !== 'object' || d.identity !== identity) throw new Error(`${ledgerFile} belongs to ${d?.identity ?? 'nothing'}, not ${identity}: use another stateDir`);
    if (typeof d.realizedUsd !== 'number' || !Number.isFinite(d.realizedUsd) || !Array.isArray(d.open)) throw new Error(`${ledgerFile} is malformed`);
    if (d.peakUsd !== undefined && !(typeof d.peakUsd === 'number' && Number.isFinite(d.peakUsd))) throw new Error(`${ledgerFile} has a malformed peakUsd`);
    const fin = (x: unknown) => typeof x === 'number' && Number.isFinite(x);
    for (const r of d.open) {
      if (!r || typeof r.cond !== 'string' || typeof r.up !== 'string' || typeof r.down !== 'string' || typeof r.series !== 'string' || typeof r.sym !== 'string'
        || !fin(r.cost) || !fin(r.refAt) || !fin(r.obsAt) || !(fin(r.reserve) && r.reserve >= 0) || !r.positions || typeof r.positions !== 'object'
        || !Object.entries(r.positions).every(([k, x]) => (k === r.up || k === r.down) && fin(x) && (x as number) >= -1e-9)) throw new Error(`${ledgerFile} has a malformed open position`);
    }
    // d.volEdge (vol-edge price history) is a cache: warmVolEdge validates it and falls back to a cold start; it never blocks a start
    ledger = d;
  }
  return { latch, ledger };
}

/** Replay only received relay prints into the feature history: no books, account state, desired(), or actions. */
export function warmVolEdge(spec: StrategySpec, saved: VolEdgeRestart | undefined, path: string | undefined, now: number, clock?: () => number): VolEdgeRestart {
  // The history is only a cache. Whatever goes wrong (malformed or incompatible saved state, unreadable capture,
  // clock oddities), the answer is the old cold start: empty history, and every already-started cycle excluded.
  const cold = (why: string): VolEdgeRestart => {
    console.error(`vol-edge warm start unavailable (${why}): cold history, about two hours of warm-up`);
    const c = new VolEdge(spec.cfg);
    c.skipCyclesBefore(Math.max(now, clock ? clock() : now));
    return c.restartState();
  };
  try {
    const v = new VolEdge(spec.cfg), dec = new Decoder(), empty = new State(); // vol-edge reads Agara's Pyth relay prints: Agara's decoder
    if (saved !== undefined) {
      // restoreRestart validates before it applies anything, so a throw leaves v fresh
      try { v.restoreRestart(saved, now); }
      catch (err) { console.error(`saved vol-edge history discarded (${(err as Error).message})`); }
    }
    // lastSent is shared across strategies, but zero-fill attempts leave no exposure ledger row.
    // Conservatively exclude every already-started cycle on every restart, not just the first migration.
    v.skipCyclesBefore(now);
    if (path) {
      // Rebuild history to cover downtime; keep the persisted attempt tombstones.
      v.minutes.clear();
      const from = now - (v.cfg.historyMin + 2) * 60000, directory = statSync(path).isDirectory();
      const files = () => directory ? listLogFiles(path).filter((f) => f.start + 3600000 > from
        && (clock !== undefined || f.start < now)).map((f) => f.path) : [path];
      const seen = new Set<string>();
      const read = (file: string) => {
        seen.add(file);
        for (const line of gzLines(file)) {
          // relay prints are about 1 % of a capture file: skip everything else before parsing (time and memory)
          if (!line.includes('"c":"pyth"')) continue;
          let e: Event;
          try { e = JSON.parse(line) as Event; } catch { continue; }
          const cutoff = clock ? clock() : now;
          if (!(e.t >= from) || e.t >= cutoff || e.k !== 'in' || e.c !== 'pyth') continue;
          for (const u of dec.decode(e)) if (u.u === 'px' && Number.isFinite(u.p) && u.p > 0
            && Number.isSafeInteger(u.pt) && u.pt >= from - v.cfg.minuteStaleMs
            && u.pt <= e.t && u.pt <= cutoff) v.after(empty, u);
        }
      };
      for (const file of files()) read(file);
      // One bounded follow-up discovers a new hour/part created while the first pass ran.
      // A file still being written contributes only its available complete lines; missing boundaries stay missing.
      if (clock && directory) for (const file of files()) if (!seen.has(file)) read(file);
    }
    if (clock) {
      const cutoff = clock();
      v.restoreRestart(v.restartState(), cutoff); // validate the causal bounds of the completed preload
      v.skipCyclesBefore(cutoff);
    }
    return v.restartState();
  } catch (err) { return cold((err as Error)?.message ?? String(err)); }
}

/** Financial/attempt changes are written at once (as before the warm-restart change: atomic, not synced);
 * price-only history at most once a minute; only the forced final checkpoint is synced to disk.
 * A crash may lose the last minute of features; warmupDir reconstructs it if the recorder saw those minutes. */
export class LedgerCheckpoint {
  private financial: string;
  private attempts: string;
  private historyAt = -Infinity;
  private savedVol: VolEdgeRestart | undefined;
  /** Highest realized ledger so far; set by the caller before persist(). Written (and compared) only when defined. */
  peakUsd: number | undefined;
  constructor(saved: Pick<Ledger, 'realizedUsd' | 'open' | 'volEdge'> & { peakUsd?: number }) {
    this.peakUsd = saved.peakUsd;
    this.financial = JSON.stringify([saved.realizedUsd, saved.open, saved.peakUsd]);
    this.attempts = JSON.stringify([saved.volEdge?.notBefore ?? -Infinity, saved.volEdge?.used ?? []]);
    this.savedVol = saved.volEdge;
  }
  persist(path: string, identity: string, realizedUsd: number, open: Ledger['open'], vol: VolEdge | undefined,
    now: number, force = false, write: (p: string, v: unknown) => void = force ? writeAtomic : writeFast): boolean {
    const financial = JSON.stringify([realizedUsd, open, this.peakUsd]), attempts = vol?.restartAttemptKey() ?? this.attempts;
    if (!force && financial === this.financial && attempts === this.attempts
      && (!vol || now - this.historyAt < 60000)) return false;
    const volEdge = vol?.restartState() ?? this.savedVol;
    write(path, { identity, realizedUsd, open, volEdge, at: new Date(now).toISOString(), ...(this.peakUsd === undefined ? {} : { peakUsd: this.peakUsd }) } satisfies Ledger);
    // Advance only after rename + directory sync succeeded. Failure must remain retryable and inhibit sending.
    this.financial = financial; this.attempts = attempts; this.historyAt = now; this.savedVol = volEdge;
    return true;
  }
}

export async function main(argv = process.argv.slice(2)): Promise<number> {
  const { values: a } = parseArgs({ args: argv, options: { config: { type: 'string', default: 'config/trader.json' }, live: { type: 'boolean', default: false }, minutes: { type: 'string' } } });
  const cfg = JSON.parse(readFileSync(a.config!, 'utf8')) as TraderConfig;
  applyEnvOverrides(cfg); // server layout: data and state live outside the read-only release
  try { resolveQ90Files(cfg); } catch (err) { console.error(`config ${a.config}: ${(err as Error).message}`); return 2; }
  const problems = validateConfig(cfg);
  if (problems.length) { console.error(`config ${a.config}:\n  ${problems.join('\n  ')}`); return 2; }
  if (cfg.executor === 'live' && !a.live) { console.error('executor "live" also needs --live on the command line'); return 2; }
  if (cfg.executor !== 'live' && a.live) { console.error('--live given but the config executor is not "live"'); return 2; }
  if (a.minutes !== undefined && !(Number(a.minutes) > 0)) { console.error('--minutes must be a positive number'); return 2; }

  const maker = cfg.makerMarkets ? makerMarkets(cfg.makerMarkets) : { conds: [], tokens: [] }; // validateConfig: required where the venue says so
  const base = cfg.base.replace(/\/+$/, '');
  const adapter = getVenue(cfg.venue ?? DEFAULT_VENUE);
  let env: LiveEnv | null = null;
  if (cfg.executor === 'live') {
    // throws (names only, never values) when a credential is missing or malformed; a VenueConfigError is a config problem
    try { env = adapter.live!.loadEnv({ base, env: process.env }); }
    catch (err) { if (err instanceof VenueConfigError) { console.error(err.message); return 2; } throw err; }
  }
  // persisted state belongs to one executor, venue and wallet: paper P&L can never become live loss headroom
  // (Agara's paper / shadow identity keeps its old form without the venue name, so existing state directories still match)
  const identity = env ? env.identity : adapter.name === DEFAULT_VENUE ? `${cfg.executor}:${base}` : `${cfg.executor}:${adapter.name}:${base}`;
  const unlock = takeLock(cfg.stateDir);
  let persisted: ReturnType<typeof loadPersisted>;
  try { persisted = loadPersisted(cfg.stateDir, identity); } catch (err) { unlock(); console.error(`refusing to start: ${(err as Error).message}`); return 2; }
  const { latch, ledger } = persisted;
  const volSpec = (cfg.strategies ?? (cfg.strategy ? [cfg.strategy] : [])).find((s) => s.name === 'vol-edge');
  let volEdge = ledger.volEdge;
  if (volSpec) volEdge = warmVolEdge(volSpec, volEdge, cfg.warmupDir, Date.now(), Date.now); // never throws: falls back to cold history
  const latchFile = join(cfg.stateDir, 'latch.json'), ledgerFile = join(cfg.stateDir, 'ledger.json');
  if (latch) console.error(`latched halt from an earlier run (${latch}): starting halted; delete ${latchFile} after review to clear`);
  if (ledger.open.length) console.error(`restoring ${ledger.open.length} open position(s) of an earlier run (still at risk until they settle)`);

  const session = `${Math.floor(Date.now() / 1000).toString(36)}${randomBytes(3).toString('hex')}`;
  const risk = { ...cfg.risk, blockedConds: maker.conds, blockedTokens: maker.tokens };
  const boot: TraderBootCfg & Record<string, unknown> = {
    trader: { ...(cfg.venue !== undefined ? { venue: cfg.venue } : {}), ...(cfg.strategies ? { strategies: cfg.strategies } : { strategy: cfg.strategy }), risk, state: cfg.state as TraderBootCfg['trader']['state'], cidPrefix: `t${session}.` },
    latched: latch, priorRealizedUsd: ledger.realizedUsd, priorPeakUsd: Math.max(ledger.realizedUsd, ledger.peakUsd ?? -Infinity), restore: ledger.open, volEdge,
    executor: cfg.executor, paper: cfg.paper ?? null, killFile: cfg.killFile, config: a.config, venue: env?.label ?? null, identity,
  };

  const secrets = [...secretValues(...(adapter.secretEnvVars ?? []).map((k) => process.env[k])), ...(env?.secrets ?? [])];
  const base0 = secrets.length;
  // every signature of the run stays scrubbed (a few hundred at most), in both hex casings
  const addSecret = (sig: string) => { const h = sig.replace(/^0x/, ''); secrets.push(h.toLowerCase(), h.toUpperCase()); if (secrets.length > base0 + 200_000) throw new Error('too many signatures to scrub'); };
  const raw = new EventLog(cfg.logDir, { maxGb: cfg.maxGb ?? 5 });
  const log = scrubbingLog(raw, secrets);
  const machine = new TraderMachine((line) => process.stderr.write(`${line}\n`));
  const blocked = new Set(maker.tokens);
  const makeExec = (ctx: ExecCtx): Executor => {
    if (cfg.executor === 'paper') return adapter.orders.createPaperExecutor!({ ctx, latencyMs: cfg.paper?.latencyMs ?? 15, jitterMs: cfg.paper?.jitterMs ?? 0, seed: cfg.paper?.seed ?? 1, consume: cfg.paper?.consume, blockedTokens: blocked, restore: ledger.open });
    if (cfg.executor === 'live') return env!.createExecutor({ ctx, base, killFile: cfg.killFile, blockedTokens: blocked, maxInFlight: typeof cfg.risk?.maxOpenOrders === 'number' && Number.isFinite(cfg.risk.maxOpenOrders) ? cfg.risk.maxOpenOrders : 1, onSecret: addSecret, journal: join(cfg.stateDir, 'orders.jsonl') });
    return new NoneExecutor();
  };

  let stopping = false, latchWritten = !!latch;
  const checkpoint = new LedgerCheckpoint(ledger);
  let shutdown: (why: string) => Promise<void> = async () => {};
  let exec: Executor | null = null;
  let lastPresign = 0;
  const afterDrain = (skipPresign = false, forceCheckpoint = false) => {
    const m = machine.inner;
    if (!m) return;
    if (m.halted || m.killed) exec?.inhibit?.(m.halted ?? 'killed'); // nothing still being signed may leave after this
    try {
      if (m.halted && !latchWritten) {
        writeAtomic(latchFile, { reason: m.halted, at: new Date().toISOString(), log: cfg.logDir });
        latchWritten = true;
        console.error(`HALTED: ${m.halted} (latched in ${latchFile})`);
      }
      const realized = Math.round(m.pnl().realized * 1e6) / 1e6, open = m.st.openRows();
      const vol = m.strategies.find((s) => s.name === 'vol-edge') as VolEdge | undefined;
      checkpoint.peakUsd = Math.round(Math.max(m.peakUsd, realized) * 1e6) / 1e6;
      checkpoint.persist(ledgerFile, identity, realized, open, vol, Date.now(), forceCheckpoint);
    } catch (err) {
      m.halted ??= 'persistence_failed';
      exec?.inhibit?.(m.halted); // no pending signature may leave; persist the latch if storage recovers
      throw err;
    }
    if (cfg.exitWhenFinished && !stopping && m.finished()) setImmediate(() => void shutdown('finished'));
    const t = Date.now();
    if (!skipPresign && exec?.presign && t - lastPresign >= 100) { lastPresign = t; exec.presign(m.candidates(t)); }
  };
  const timerPhaseMs = volSpec ? Number(volSpec.cfg?.gridPhaseMs ?? VOL_EDGE_FROZEN.gridPhaseMs) % 1000 : undefined;
  const cap = adapter.recording.start!({ log, machine, base, cfg: boot, executor: makeExec, timerPhaseMs, afterDrain, beforePlace: () => afterDrain(true), feeds: { binance: cfg.state?.lead === 'binance-fut' ? 'fut' : false, stocks: cfg.stockFeeds === true } });
  exec = cap.executor;

  const stopKillWatch = watchKillFile(cfg.killFile, () => { exec?.inhibit?.('kill_file'); cap.emit({ k: 'in', c: 'ctl', d: JSON.stringify({ op: 'kill', why: 'kill_file' }) }); console.error('kill file seen: no new orders'); });

  return await new Promise<number>((done) => {
    shutdown = async (why: string) => {
      if (stopping) return;
      stopping = true;
      console.error(`stopping (${why}): cancelling our own resting orders`);
      exec?.inhibit?.(`shutdown:${why}`);
      cap.emit({ k: 'in', c: 'ctl', d: JSON.stringify({ op: 'kill', why: `shutdown:${why}` }) });
      const until = Date.now() + (cfg.shutdownTimeoutMs ?? 30_000);
      while (Date.now() < until && !((machine.inner?.st.orders.size ?? 0) === 0 && (cap.executor.idle?.() ?? true))) await new Promise((r) => setTimeout(r, 100));
      let flat = false;
      try { flat = await cap.executor.confirmFlat?.() ?? true; } catch (err) { console.error('confirm failed:', (err as Error)?.message ?? err); }
      stopKillWatch();
      afterDrain(true, true); // persist final prices, attempts and financial state
      await cap.stop();
      await raw.close();
      unlock();
      const halted = machine.inner?.halted;
      if (!flat && !existsSync(latchFile)) writeAtomic(latchFile, { reason: 'unconfirmed_shutdown', at: new Date().toISOString(), log: cfg.logDir }); // an order of ours may rest: look before the next start
      console.error(flat ? `stopped: all our orders finished${halted ? ` (halted: ${halted})` : ''}` : 'stopped WITHOUT confirming that none of our orders rests: check them');
      done(!flat ? 4 : halted ? 3 : 0);
    };
    process.on('SIGTERM', () => void shutdown('SIGTERM'));
    process.on('SIGINT', () => void shutdown('SIGINT'));
    if (a.minutes) setTimeout(() => void shutdown('duration'), Number(a.minutes) * 60_000);
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then((code) => process.exit(code), (err) => { console.error('fatal:', (err as Error)?.message ?? err); process.exit(1); });
}
