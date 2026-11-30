// free signals: https://194-242-56-10.sslip.io/m/gh
// The cycle maker: small two-sided quotes on the venue's rolling Up/Down cycle markets (stocks, commodities and the
// crypto cycles of the configured lengths; a few dollars a side, a few levels). Rules and commands: src/cyc/README.md.
//
//   node src/cyc/run.ts --config config/cyc.example.json      dry: reads only, logs what it would quote
//   node src/cyc/run.ts --config <live cyc config> --live      places and cancels real orders
//
// It is a separate process from the rewards maker (src/mm) on the SAME account and shares nothing with it but the
// venue: the rewards maker ignores orders, fills and positions on tokens outside its market list (src/mm/state.ts),
// and this process touches cycle tokens only. What keeps the two apart and the money small:
//   - it never sends cancel-all (the fetch guard refuses it); it cancels its own orders one by one;
//   - every order is a post-only BUY that expires by itself (GTD, gtdSeconds): if this process dies or hangs,
//     its quotes leave the book without anyone's help; a live order is renewed before it expires;
//   - a level closer to fair than the safe distance is cancelled at once (cancels are cheap and fast); new levels are
//     placed at most one batch per `batchMs`, so the rewards maker keeps most of the placement allowance;
//   - a fill does not stop a cycle: each token of a cycle may cost at most limits.cycleSideCap, held and resting
//     together, so a side shrinks as it fills and stops at the cap; positions are held to the result
//     (limits.cycleSideCap absent or 0: the first fill stops the cycle);
//   - the day's result (UTC day), estimated from the relay price at the observe time, less the cost of the positions
//     still open, stops all cycle quoting for the rest of the day at -limits.dayLossStop.
// Credentials come from the environment (the unit's EnvironmentFile) and are never printed.
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { AgaraError, AgaraRestClient, OrderSigner } from '../exchange/index.ts';
import type { ExchangeEnv, PlacementResult, SignedOrderEntry } from '../exchange/index.ts';
import { PythPriceStream } from '../exchange/prices.ts';
import type { PricePoint } from '../exchange/prices.ts';
import { log as rootLog } from '../log.ts';
import { classify, installFetch } from '../mm/edge/fetch.ts';
import { credentialSecrets, operatorLog, scrubLine } from '../mm/edge/secrets.ts';
import { venueEnv } from '../mm/run.ts';
import { openTrip, readLedger } from '../ops/pnl.ts';
import { Pacer } from '../venue/agara.ts';
import { Vol, eligible, fair, ladder, parseCycle, settle, trim, unsafe } from './model.ts';
import type { Cycle, FairOut, Ladder, QuoteCfg, SeriesRule, Want } from './model.ts';

export interface CycCfg {
  executor: 'none' | 'live';
  venue: 'prod' | 'sandbox';
  stateDir: string;
  rule: SeriesRule;
  quote: QuoteCfg;
  sigPrior: Record<string, number>; // typical volatility per sqrt-second by symbol prefix (longest match), 'default' otherwise
  sigBlendSeconds: number; // with this long or less to go the realized volatility is used; with more, it is mixed with the typical one
  sigFloor: number; // the volatility used is never under this fraction of the typical one
  startDelayMs: number; // no quote this soon after the reference time
  cutoffMs: number; // no quote this close to the observe time
  stalePxMs: number; // a relay print older than this stops quoting
  gtdSeconds: number; // lifetime of an order
  renewSeconds: number; // an order with less than this left is replaced
  requoteMs: number; // a market's levels are re-laid at most this often (safety cancels are immediate)
  tickMs: number;
  batchMs: number; // one placement batch per this long
  batchMax: number; // orders per batch (venue maximum 32)
  cancelMs: number;
  readMs: number;
  discoveryMs: number;
  accountMs: number;
  bookMs: number;
  foreignShares: number; // another maker is present when others rest at least this much on BOTH sides
  foreignHoldMs: number; // ... and the market is left alone this long after it was last seen
  heartbeatMs: number;
  // cycleSideCap: most one token of one cycle may cost, held plus resting (0 or absent: a cycle stops at its first fill)
  limits: { dayLossStop: number; openCostCap: number; maxMarkets: number; restingCap: number; cycleSideCap?: number };
}

type OrdState = 'pending' | 'live' | 'unknown' | 'cancelling';
interface Ord {
  uid: number;
  key: string; // cond|token|price
  cond: string;
  token: 'up' | 'down';
  tokenId: string;
  price: number; // the token's own cents
  size: number;
  state: OrdState;
  id: string | null;
  hash: string | null;
  expiresAt: number; // ms
  ackAt: number; // ms the venue first confirmed it resting (0: not yet)
  missed: number; // when an account read first failed to show it (0: shown by the latest read)
  retryAt?: number; // no new cancel attempt before this (after a failed one)
}

interface CycleState {
  c: Cycle;
  listedAt: number; // last discovery that listed it as orderable
  closePx: number | null; // last relay price published at or before the observe time
  closePt: number; // ... and its publish time
  bookAt: number; // last book read (0: never)
  foreign: { bid?: number; ask?: number };
  foreignUntil: number;
  nextRequote: number;
  lastServed: number;
  why: string; // why it is not quoted now ('' when it is)
  // Orders of ours that vanished without a confirmed cancel (the cancel said "not found", or the venue closed them at
  // once): they may have filled before the position read shows it. Their cost stays reserved for 40 s.
  suspect: { token: 'up' | 'down'; usd: number; until: number }[];
  f: FairOut | null;
  lad: Ladder | null;
}

interface Latch { series: string; sym: string; ref: number; obsAt: number; up: number; down: number; cost: number; costUp?: number; costDown?: number; closePx: number | null; closePt?: number; settled: boolean; pnl?: number; at: number }
interface Persisted { running?: boolean; day: { key: string; realized: number; cost: number; fills: number; stopped?: boolean }; latched: Record<string, Latch>; sig: Record<string, { sig: number; t: number }> }

const MICRO = 1_000_000;
const TERMINAL = /CANCEL|FILLED|EXPIRED|REJECT|FAILED/i;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const dayKey = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
const round = (x: number, d = 4): number => (Number.isFinite(x) ? Number(x.toFixed(d)) : x);

export function loadCfg(path: string): CycCfg {
  const c = JSON.parse(readFileSync(path, 'utf8')) as CycCfg;
  const pos = (v: unknown, name: string) => { if (typeof v !== 'number' || !(v > 0)) throw new Error(`config: ${name} must be a positive number`); };
  if (c.executor !== 'none' && c.executor !== 'live') throw new Error('config: executor must be "none" or "live"');
  for (const k of ['startDelayMs', 'cutoffMs', 'stalePxMs', 'gtdSeconds', 'renewSeconds', 'requoteMs', 'tickMs', 'batchMs', 'batchMax', 'cancelMs', 'readMs', 'discoveryMs', 'accountMs', 'bookMs', 'foreignShares', 'foreignHoldMs', 'heartbeatMs', 'sigBlendSeconds', 'sigFloor'] as const) pos(c[k], k);
  for (const k of ['levels', 'stepTicks', 'shares', 'sideUsd', 'minHalfTicks', 'kHalf', 'maxHalfTicks', 'minSafeTicks', 'kSafe', 'minTick', 'maxTick', 'minNotional'] as const) pos(c.quote?.[k], `quote.${k}`);
  for (const k of ['dayLossStop', 'openCostCap', 'maxMarkets', 'restingCap'] as const) pos(c.limits?.[k], `limits.${k}`);
  if (c.limits.cycleSideCap !== undefined && (typeof c.limits.cycleSideCap !== 'number' || !(c.limits.cycleSideCap >= 0) || c.limits.cycleSideCap > 20)) throw new Error('config: limits.cycleSideCap must be a number from 0 to 20');
  pos(c.sigPrior?.default, 'sigPrior.default');
  if (!Array.isArray(c.rule?.cryptoCycleSeconds) || !Array.isArray(c.rule?.excludeSeries)) throw new Error('config: rule');
  if (c.batchMax > 32) throw new Error('config: batchMax above the venue maximum of 32');
  if (c.gtdSeconds < 60 || c.renewSeconds < 35 || c.renewSeconds >= c.gtdSeconds - 20) throw new Error('config: gtdSeconds >= 60 and 35 <= renewSeconds < gtdSeconds - 20');
  if (c.cutoffMs < 45_000) throw new Error('config: cutoffMs under 45 s (an order must be able to live 35 s)');
  if (c.quote.shares !== Math.floor(c.quote.shares) || c.quote.minTick < 1 || c.quote.maxTick > 99) throw new Error('config: quote.shares whole, ticks within 1..99');
  // Hard ceilings that keep this maker small: a config edit cannot raise them.
  if (c.quote.sideUsd > 10 || c.quote.shares * c.quote.levels > 40 || c.limits.dayLossStop > 50 || c.limits.openCostCap > 100 || c.limits.restingCap > 200 || c.limits.maxMarkets > 40) throw new Error('config: above the built-in ceilings (side 10 USD, 40 shares a side, day stop 50, open cost 100, resting 200, 40 markets)');
  return c;
}

class CycleMaker {
  private cfg: CycCfg;
  private live: boolean;
  private env: ExchangeEnv;
  private log: ReturnType<typeof operatorLog>;
  private rest: AgaraRestClient;
  private signer: OrderSigner | null;
  private stream: PythPriceStream;
  private cancelPacer: Pacer;
  private readPacer: Pacer;
  private cycles = new Map<string, CycleState>();
  private orders = new Map<number, Ord>();
  private uid = 0;
  private vols = new Map<string, Vol>();
  private cooldown = new Map<string, number>(); // order key -> no placement before
  private gone = new Map<string, number>(); // order id -> when its cancel was confirmed (an account read may still list it for a moment)
  private st: Persisted;
  private stateFile: string;
  private dirty = false;
  private stopping = false;
  private placing = false;
  private placeHoldUntil = 0;
  private lastBatch = 0;
  private busy = { discovery: false, account: false, book: false };
  private last = { discovery: 0, account: 0, heartbeat: 0, save: 0, accountOk: 0, discoveryOk: 0 };
  private count = { placed: 0, rejected: 0, cancelled: 0, unknown: 0, batches: 0 };
  private haltWhy = '';
  private bookHold = 0; // no book read before this (after a failed one)
  private stateDir: string;
  private mmStateDir: string | null; // the rewards maker's state directory: its KILL file and loss-stop latch stop this process too
  private mmConfigDir: string | null; // ... and its documents: a condition in its markets list is never a cycle of ours
  private outside = { at: 0, why: '' };

  constructor(cfg: CycCfg, live: boolean, env: ExchangeEnv, log: ReturnType<typeof operatorLog>, stateDir: string, mmStateDir: string | null = null, mmConfigDir: string | null = null) {
    this.stateDir = stateDir;
    this.mmStateDir = mmStateDir;
    this.mmConfigDir = mmConfigDir;
    this.cfg = cfg;
    this.live = live;
    this.env = env;
    this.log = log;
    this.rest = new AgaraRestClient({ baseUrl: env.venue.baseUrl, apiUrl: env.venue.apiUrl, token: env.pat, orderRoute: env.orderRoute });
    this.signer = live ? new OrderSigner({ privateKey: env.privateKey, depositWallet: env.depositWallet, domain: env.venue.domain }) : null;
    this.stream = new PythPriceStream({ apiUrl: env.venue.apiUrl, onPrice: (p) => this.onPrice(p), onState: (s) => { if (!s.connected) this.log.warn('relay_down', { err: String(s.error ?? '').slice(0, 120) }); } });
    this.cancelPacer = new Pacer(cfg.cancelMs, 10);
    this.readPacer = new Pacer(cfg.readMs, 4);
    mkdirSync(stateDir, { recursive: true });
    this.stateFile = join(stateDir, 'cyc-state.json');
    this.st = this.load();
  }

  private load(): Persisted {
    const empty: Persisted = { day: { key: dayKey(Date.now()), realized: 0, cost: 0, fills: 0 }, latched: {}, sig: {} };
    try {
      const p = JSON.parse(readFileSync(this.stateFile, 'utf8')) as Persisted;
      if (!p || typeof p !== 'object' || !p.day || typeof p.day.key !== 'string' || typeof p.day.realized !== 'number' || !p.latched || typeof p.latched !== 'object') throw new Error('malformed');
      return { running: p.running === true, day: p.day, latched: p.latched, sig: p.sig ?? {} };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        // A state file that cannot be read must not silently forget the day's loss: refuse to quote today.
        this.log.error('state_unreadable', { err: String((err as Error).message) });
        this.haltWhy = 'state_unreadable';
      }
      return empty;
    }
  }

  private save(force = false): void {
    const now = Date.now();
    // A file that could not be read is left as it is (it may hold the day's loss): nothing is written over it.
    if (!this.dirty || this.haltWhy === 'state_unreadable' || (!force && now - this.last.save < 1000)) return;
    this.last.save = now;
    try {
      writeFileSync(this.stateFile + '.tmp', JSON.stringify(this.st));
      renameSync(this.stateFile + '.tmp', this.stateFile);
      this.dirty = false;
    } catch (err) {
      // The day's result would not survive a restart: place nothing more (the write is tried again every second).
      if (this.haltWhy !== 'state_write_failed') this.log.error('state_write_failed', { err: String((err as Error).message) });
      this.haltWhy = 'state_write_failed';
    }
  }

  // ---- prices -------------------------------------------------------------------------------------------------------
  /** The typical volatility of a symbol (the config table). */
  private typical(sym: string): number {
    const keys = Object.keys(this.cfg.sigPrior).filter((k) => k !== 'default' && sym.startsWith(k)).sort((a, b) => b.length - a.length);
    return keys.length ? this.cfg.sigPrior[keys[0]!]! : this.cfg.sigPrior.default!;
  }

  private vol(sym: string): Vol {
    let v = this.vols.get(sym);
    if (!v) {
      const saved = this.st.sig[sym], conf = this.typical(sym);
      // The last run's realized estimate, if recent, is a better start than the table (kept within 0.5x..2x of it).
      const prior = saved && Date.now() - saved.t < 3_600_000 && saved.sig > 0 ? Math.min(2 * conf, Math.max(saved.sig, 0.5 * conf)) : conf;
      this.vols.set(sym, (v = new Vol(prior, { floor: 0 })));
    }
    return v;
  }

  /**
   * The volatility the fair uses with `left` seconds to go. The last ten minutes of the relay say little about the
   * hours ahead (a quiet midday reads half a normal day), so beyond sigBlendSeconds the realized variance is mixed
   * with the typical one in proportion to the time; and it is never under sigFloor x typical.
   */
  private sigFor(sym: string, left: number): number {
    const conf = this.typical(sym), real = this.vol(sym).sig();
    const w = Math.min(1, this.cfg.sigBlendSeconds / Math.max(left, 1));
    return Math.max(Math.sqrt(w * real * real + (1 - w) * conf * conf), this.cfg.sigFloor * conf);
  }

  private onPrice(p: PricePoint): void {
    this.vol(p.symbol).add(p.publishTimeMs, p.price);
    for (const cs of this.cycles.values()) if (cs.c.sym === p.symbol && p.publishTimeMs <= cs.c.obsAt) { cs.closePx = p.price; cs.closePt = p.publishTimeMs; }
    for (const l of Object.values(this.st.latched)) if (!l.settled && l.sym === p.symbol && p.publishTimeMs <= l.obsAt) { l.closePx = p.price; l.closePt = p.publishTimeMs; }
  }

  // ---- discovery ----------------------------------------------------------------------------------------------------
  private async discover(): Promise<void> {
    const now = Date.now();
    await this.readPacer.wait();
    const rows = await this.rest.listAllMarkets({ state: 'ACTIVE' });
    // The rewards maker's conditions, read from its own markets document each time: never ours, whatever a row says.
    // An unreadable document fails this discovery (and, repeated, stops quoting as 'discovery_stale').
    const theirs = new Set<string>();
    if (this.mmConfigDir) {
      const doc = JSON.parse(readFileSync(join(this.mmConfigDir, 'markets.json'), 'utf8')) as { markets?: { condition_id?: unknown }[] };
      if (!Array.isArray(doc.markets)) throw new Error('rewards maker markets.json: no markets list');
      for (const r of doc.markets) if (typeof r?.condition_id === 'string') theirs.add(r.condition_id.toLowerCase());
    }
    let n = 0;
    for (const raw of rows) {
      const c = parseCycle(raw);
      if (!c || theirs.has(c.cond) || !eligible(c, this.cfg.rule) || now >= c.obsAt) continue;
      n++;
      const cs = this.cycles.get(c.cond);
      if (cs) { cs.listedAt = now; continue; }
      if (this.cycles.size >= 4 * this.cfg.limits.maxMarkets) continue;
      this.cycles.set(c.cond, { c, listedAt: now, closePx: null, closePt: 0, bookAt: 0, foreign: {}, foreignUntil: 0, nextRequote: 0, lastServed: 0, why: 'new', suspect: [], f: null, lad: null });
      this.log.info('cycle_added', { series: c.series, sym: c.sym, ref: c.ref, refAt: new Date(c.refAt).toISOString(), obsAt: new Date(c.obsAt).toISOString() });
    }
    // Ended cycles leave once nothing of ours can rest there and their result (if we held anything) is booked.
    for (const [cond, cs] of this.cycles) {
      if (now < cs.c.obsAt + 180_000) continue;
      if ([...this.orders.values()].some((o) => o.cond === cond)) continue;
      const l = this.st.latched[cond];
      if (l && !l.settled) continue;
      this.cycles.delete(cond);
    }
    for (const [cond, l] of Object.entries(this.st.latched)) if (l.settled && now > l.obsAt + 6 * 3_600_000) { delete this.st.latched[cond]; this.dirty = true; }
    const syms = new Set<string>();
    for (const cs of this.cycles.values()) syms.add(cs.c.sym);
    for (const l of Object.values(this.st.latched)) if (!l.settled) syms.add(l.sym);
    this.stream.setSymbols(syms);
    this.last.discoveryOk = now;
    if (n === 0 && this.cycles.size === 0) this.log.debug('no_cycles', {});
  }

  // ---- the quote decision per cycle -------------------------------------------------------------------------------------
  /** What the open positions can still lose: their cost less what they pay whichever way the cycle ends (an Up share
   * and a Down share together pay a dollar). */
  private openCost(): number {
    let s = 0;
    for (const l of Object.values(this.st.latched)) if (!l.settled) s += Math.max(0, l.cost - Math.min(l.up, l.down));
    return s;
  }

  /** The operator's stops, read every 5 s: this process's own KILL file, and the rewards maker's KILL file and loss stop
   * (the account's loss limit is the rewards maker's; once it trips, nothing of ours may rest either). */
  private outsideStop(now: number): string {
    if (now - this.outside.at < 5000) return this.outside.why;
    let why = '';
    try {
      if (existsSync(join(this.stateDir, 'KILL'))) why = 'kill_file';
      else if (this.mmStateDir) {
        if (existsSync(join(this.mmStateDir, 'KILL'))) why = 'rewards_maker_kill_file';
        else {
          if (existsSync(join(this.mmStateDir, 'pnl-ledger.jsonl')) && openTrip(readLedger(this.mmStateDir).rows)) why = 'account_loss_stop';
          // The account's loss stop is watched by the rewards maker: while it is not running (its heartbeat file is
          // written every 15 s), nobody watches it, so nothing of ours rests.
          else if (now - statSync(join(this.mmStateDir, 'heartbeat.json')).mtimeMs > 120_000) why = 'rewards_maker_down';
        }
      }
    } catch (err) { why = 'stop_check_failed'; this.log.warn('stop_check_failed', { err: String((err as Error)?.message ?? err).slice(0, 200) }); }
    if (why !== this.outside.why) this.log.warn('outside_stop', { why: why || 'cleared' });
    this.outside = { at: now, why };
    return why;
  }

  /** Why nothing may be quoted anywhere right now ('' = quoting allowed). */
  private halted(now: number): string {
    // The UTC day turns whatever else holds (a KILL file over midnight must not carry a result into the wrong day).
    if (this.st.day.key !== dayKey(now)) { this.st.day = { key: dayKey(now), realized: 0, cost: 0, fills: 0 }; this.dirty = true; this.log.info('day_rolled', { day: this.st.day.key }); }
    if (this.stopping) return 'stopping';
    if (this.haltWhy) return this.haltWhy;
    const out = this.outsideStop(now);
    if (out) return out;
    const open = this.openCost();
    // Sticky for the day once the booked result reaches the limit; before that, the cost of the positions still open
    // counts as lost (quoting comes back if they win).
    if (!this.st.day.stopped && this.st.day.realized <= -this.cfg.limits.dayLossStop) { this.st.day.stopped = true; this.dirty = true; this.log.warn('day_loss_stop', { realized: round(this.st.day.realized, 2) }); }
    if (this.st.day.stopped) return 'day_loss_stop';
    if (this.st.day.realized - open <= -this.cfg.limits.dayLossStop) return 'day_loss_reserve';
    if (open >= this.cfg.limits.openCostCap) return 'open_cost_cap';
    if (now - this.last.accountOk > 20_000) return 'account_unread'; // fills cannot be seen: quote nothing
    if (now - this.last.discoveryOk > 5 * this.cfg.discoveryMs) return 'discovery_stale';
    return '';
  }

  /** What a token of a cycle has cost as far as it can be known: the position's cost plus orders that may have filled. */
  private spent(cs: CycleState, token: 'up' | 'down', now: number): number {
    const l = this.st.latched[cs.c.cond];
    let usd = l ? (token === 'up' ? l.costUp : l.costDown) ?? l.cost : 0;
    for (const x of cs.suspect) if (x.token === token && x.until > now) usd += x.usd;
    return usd;
  }

  private doubt(o: Ord): void {
    this.cycles.get(o.cond)?.suspect.push({ token: o.token, usd: (o.size * o.price) / 100, until: Date.now() + 40_000 });
  }

  private evaluate(cs: CycleState, now: number, halt: string): void {
    const { c } = cs;
    cs.f = null;
    cs.lad = null;
    const set = (why: string) => { cs.why = why; };
    if (halt) return set(halt);
    const held = this.st.latched[c.cond];
    const sideCap = this.cfg.limits.cycleSideCap ?? 0;
    if (held && !(sideCap > 0)) return set('filled');
    if (now < c.refAt + this.cfg.startDelayMs) return set('not_started');
    if (now >= c.obsAt - this.cfg.cutoffMs) return set('cutoff');
    if (now - cs.listedAt > 3 * this.cfg.discoveryMs + 5000) return set('unlisted');
    if (now < cs.foreignUntil) return set('other_maker');
    if (cs.bookAt === 0) return set('book_unread');
    const px = this.stream.latest(c.sym);
    if (!px) return set('no_price');
    if (now - px.receivedAtMs > this.cfg.stalePxMs || now - px.publishTimeMs > this.cfg.stalePxMs + 1500 || px.publishTimeMs - now > 2000) return set('price_stale');
    if (px.publishTimeMs < c.refAt) return set('price_before_ref');
    const f = fair(px.price, c.ref, this.sigFor(c.sym, (c.obsAt - now) / 1000), (c.obsAt - now) / 1000);
    if (!Number.isFinite(f.p)) return set('no_fair');
    cs.f = f;
    cs.lad = ladder(f, this.cfg.quote, cs.foreign);
    // A cycle that holds shares keeps quoting; each token buys only what its budget still allows (a position read
    // without its cost split counts the whole cost against both tokens).
    if (cs.suspect.length) cs.suspect = cs.suspect.filter((x) => x.until > now);
    if (sideCap > 0) cs.lad.want = trim(cs.lad.want, { up: sideCap - this.spent(cs, 'up', now), down: sideCap - this.spent(cs, 'down', now) });
    // The 1-cent bid of a tail is for show: once the cycle has paid half a dollar for that token, no more of them.
    if (held) cs.lad.want = cs.lad.want.filter((w) => w.price > 1 || (w.token === 'up' ? held.costUp ?? held.cost : held.costDown ?? held.cost) < 0.5);
    set(cs.lad.want.length ? '' : held ? 'filled' : 'nothing_quotable');
  }

  private ordersOf(cond: string): Ord[] {
    const out: Ord[] = [];
    for (const o of this.orders.values()) if (o.cond === cond) out.push(o);
    return out;
  }

  // ---- cancels ----------------------------------------------------------------------------------------------------------
  private cancel(o: Ord, why: string): void {
    if (o.state === 'cancelling' || o.state === 'pending') return; // a pending order is dealt with when its reply is in
    if (Date.now() < (o.retryAt ?? 0)) return;
    if (!this.live) { this.orders.delete(o.uid); return; }
    if (!o.id && !o.hash) { this.orders.delete(o.uid); return; }
    const was = o.state;
    o.state = 'cancelling';
    void (async () => {
      await this.cancelPacer.wait();
      try {
        const r = o.id ? await this.rest.cancelOrder(o.id) : await this.rest.cancelOrderByHash(o.hash!);
        if (r.outcomeUnknown) { o.state = was; o.retryAt = Date.now() + 1000; return; }
        this.orders.delete(o.uid);
        if (o.id) this.gone.set(o.id, Date.now());
        this.count.cancelled++;
      } catch (err) {
        const e = err instanceof AgaraError ? err : null;
        // gone already. Not for an order whose placement reply never came (no id): "not found" by hash does not rule out
        // that it is accepted a moment later, so it stays counted as resting until it is seen or expires.
        if (o.id && (e?.status === 404 || (e?.status === 409 && !/PLACE_|PENDING|UNKNOWN/i.test(e.code ?? '')))) { this.orders.delete(o.uid); this.gone.set(o.id, Date.now()); this.doubt(o); return; }
        if (e?.status === 429) this.cancelPacer.penalize(10_000, Math.max(0, (e.retryAfterSeconds ?? 0) * 1000));
        o.state = was; // tried again after a pause
        o.retryAt = Date.now() + (o.id ? 2000 : 5000);
        this.log.warn('cancel_failed', { status: e?.status ?? null, code: e?.code ?? null, why });
      }
    })();
  }

  // ---- placements ---------------------------------------------------------------------------------------------------
  private resting(o: Ord): boolean { return o.state === 'pending' || o.state === 'live' || o.state === 'unknown'; }

  private serve(now: number): void {
    if (this.placing || now < this.placeHoldUntil || now - this.lastBatch < this.cfg.batchMs) return;
    const quoted = [...this.cycles.values()].filter((cs) => cs.why === '' && cs.lad).sort((a, b) => a.lastServed - b.lastServed);
    const batch: { cs: CycleState; w: Want }[] = [];
    let served = 0;
    for (const cs of quoted) {
      if (batch.length >= this.cfg.batchMax || served >= this.cfg.limits.maxMarkets) break;
      const ords = this.ordersOf(cs.c.cond);
      const want = new Map(cs.lad!.want.map((w) => [`${cs.c.cond}|${w.token}|${w.price}`, w]));
      const has = (t: 'up' | 'down') => ords.some((o) => o.token === t && this.resting(o));
      const emptySide = (['up', 'down'] as const).some((t) => cs.lad!.want.some((w) => w.token === t) && !has(t));
      if (!(now >= cs.nextRequote || (emptySide && now - cs.lastServed >= 1000))) continue;
      // levels that are no longer wanted leave now (safe, but too far out or off the side's budget)
      for (const o of ords) if ((o.state === 'live' || o.state === 'unknown') && !want.has(o.key)) this.cancel(o, 'requote');
      const fresh = (o: Ord) => this.resting(o) && o.expiresAt - now > this.cfg.renewSeconds * 1000;
      // The cap counts everything that can still become a position: what the token has cost, what may have filled
      // unseen, and every order of ours not yet confirmed gone (resting, being placed, being cancelled) plus this
      // batch. A renewal that does not fit beside the order it replaces waits: the old one is cancelled first.
      const sideCap = this.cfg.limits.cycleSideCap ?? 0;
      const out = { up: 0, down: 0 };
      for (const o of ords) out[o.token] += (o.size * o.price) / 100;
      let tight = false;
      for (const [key, w] of want) {
        if (batch.length >= this.cfg.batchMax) break;
        if ((this.cooldown.get(key) ?? 0) > now) continue;
        if (ords.some((o) => o.key === key && (fresh(o) || o.state === 'pending'))) continue;
        const cost = (w.size * w.price) / 100;
        if (sideCap > 0 && this.spent(cs, w.token, now) + out[w.token] + cost > sideCap + 1e-9) {
          for (const o of ords) if (o.key === key && (o.state === 'live' || o.state === 'unknown')) this.cancel(o, 'renew_room');
          tight = true;
          continue;
        }
        out[w.token] += cost;
        batch.push({ cs, w });
      }
      cs.lastServed = now;
      cs.nextRequote = now + (tight ? 1000 : this.cfg.requoteMs);
      served++;
    }
    if (!batch.length) return;
    this.lastBatch = now;
    if (!this.live) return; // dry: nothing is sent, nothing is kept
    this.placing = true;
    void this.send(batch).catch((err) => this.log.error('place_crashed', { err: String((err as Error)?.message ?? err) })).finally(() => { this.placing = false; });
  }

  private async send(batch: { cs: CycleState; w: Want }[]): Promise<void> {
    const nowS = Math.floor(Date.now() / 1000);
    const entries: SignedOrderEntry[] = [];
    const ords: Ord[] = [];
    for (const { cs, w } of batch) {
      // never past the cutoff: in the last seconds before it an order could not live 35 s and is not sent
      const exp = Math.min(nowS + this.cfg.gtdSeconds, Math.floor((cs.c.obsAt - this.cfg.cutoffMs) / 1000));
      if (exp < nowS + 35) continue;
      const tokenId = w.token === 'up' ? cs.c.up : cs.c.down;
      const e = await this.signer!.signEntry({ tokenId, side: 'BUY', priceMicro: BigInt(w.price * 10_000), sharesMicro: BigInt(w.size * MICRO), timeInForce: 'GTD', postOnly: true, expirationUnixSeconds: exp, route: this.env.orderRoute, nowSeconds: nowS, gtdRule: 'now' });
      // Checked again after the signing wait, right before the request: a stop, a fill in this cycle or a level that
      // became unsafe meanwhile is not sent.
      const t = Date.now();
      if (cs.why !== '') continue; // the tick withdrew this market meanwhile
      this.evaluate(cs, t, this.halted(t));
      if (cs.why !== '' || !cs.f || !cs.lad || unsafe(w.token, w.price, cs.f, cs.lad.safe)) continue;
      if (!cs.lad.want.some((x) => x.token === w.token && x.price === w.price && x.size === w.size)) continue; // no longer wanted (the budget shrank, fair moved)
      const o: Ord = { uid: ++this.uid, key: `${cs.c.cond}|${w.token}|${w.price}`, cond: cs.c.cond, token: w.token, tokenId, price: w.price, size: w.size, state: 'pending', id: null, hash: e.signed.orderHash, expiresAt: exp * 1000, ackAt: 0, missed: 0 };
      this.orders.set(o.uid, o);
      entries.push(e);
      ords.push(o);
    }
    if (!entries.length) return;
    if (this.stopping) { for (const o of ords) this.orders.delete(o.uid); return; }
    this.count.batches++;
    let res: PlacementResult[] | null = null;
    try {
      res = (await this.rest.placeOrders(entries)).results;
    } catch (err) {
      const e = err instanceof AgaraError ? err : null;
      const notSent = !!e && (e.notSent || (e.status >= 400 && e.status < 500 && e.status !== 408));
      if (e?.status === 429) this.placeHoldUntil = Date.now() + Math.max(15_000, (e.retryAfterSeconds ?? 0) * 1000);
      else this.placeHoldUntil = Date.now() + 3000;
      this.log.warn('place_batch_failed', { status: e?.status ?? null, code: e?.code ?? null, notSent, n: entries.length, err: e ? undefined : String((err as Error)?.message ?? err).slice(0, 200) });
      if (notSent) { for (const o of ords) this.orders.delete(o.uid); return; }
    }
    const reasons: Record<string, number> = {};
    // Unknown outcomes are asked for by hash, all at once: one slow lookup must not keep the others pending.
    const looked = await Promise.all(ords.map(async (_, i) => {
      const r = res?.[i] ?? null;
      if (r && r.outcome !== 'unknown') return r;
      try { await this.readPacer.wait(); return (await this.rest.lookupPlacement(entries[i]!.signed.orderHash, i)) ?? r; } catch { return r; }
    }));
    for (let i = 0; i < ords.length; i++) {
      const o = ords[i]!;
      const r = looked[i] ?? null;
      if (r?.outcome === 'accepted' && r.orderId && !(r.status && TERMINAL.test(r.status))) { o.state = 'live'; o.id = r.orderId; o.ackAt = Date.now(); this.count.placed++; }
      else if (r?.outcome === 'accepted') { this.orders.delete(o.uid); this.doubt(o); } // already closed (it may have filled first)
      else if (r?.outcome === 'rejected') {
        const why = r.failure?.code ?? r.code ?? 'rejected';
        reasons[why] = (reasons[why] ?? 0) + 1;
        this.orders.delete(o.uid);
        this.cooldown.set(o.key, Date.now() + 15_000);
        this.count.rejected++;
      } else { o.state = 'unknown'; this.count.unknown++; } // counted as resting until its expiry or an account read settles it
    }
    if (Object.keys(reasons).length) this.log.warn('place_rejected', { reasons });
  }

  // ---- account: our open orders and positions on cycle tokens ---------------------------------------------------------
  private async account(): Promise<void> {
    const t0 = Date.now();
    await this.readPacer.wait();
    const open = await this.rest.listOpenOrders();
    await this.readPacer.wait();
    const pos = await this.rest.listPositions();
    const tokens = new Map<string, { cs: CycleState; token: 'up' | 'down' }>();
    for (const cs of this.cycles.values()) { tokens.set(cs.c.up, { cs, token: 'up' }); tokens.set(cs.c.down, { cs, token: 'down' }); }
    const byId = new Map<string, Ord>(), byHash = new Map<string, Ord>();
    for (const o of this.orders.values()) { if (o.id) byId.set(o.id, o); if (o.hash) byHash.set(o.hash.toLowerCase(), o); }
    const seen = new Set<number>();
    for (const r of open) {
      const tk = tokens.get(r.tokenId);
      if (!tk) continue; // not a cycle token of ours: the rewards maker's order, never touched
      // Only orders this process placed (known by id or hash) are ours. Anything else on a cycle token (a manual
      // order, an order of an earlier run, which expires by itself) is never adopted and never cancelled.
      const o = byId.get(r.orderId) ?? (r.orderHash ? byHash.get(r.orderHash.toLowerCase()) : undefined);
      if (!o) continue;
      if (o.state === 'unknown' || o.state === 'pending') {
        if (o.state === 'unknown') { o.state = 'live'; o.ackAt = t0; }
        o.id = o.id ?? r.orderId;
      }
      seen.add(o.uid);
    }
    const now = Date.now();
    for (const o of [...this.orders.values()]) {
      if (now > o.expiresAt + 5000 && o.state !== 'pending') { this.orders.delete(o.uid); continue; } // expired by itself
      if (seen.has(o.uid)) { o.missed = 0; continue; }
      // A live order the venue confirmed and the list has not shown for 35 s (the list can run up to about 30 s
      // behind): filled, expired or cancelled by someone else. Until then it stays counted as resting.
      if (o.state !== 'live' || !(o.ackAt > 0 && o.ackAt < t0 - 1500)) continue;
      if (!o.missed) o.missed = t0;
      else if (t0 - o.missed >= 35_000) this.orders.delete(o.uid);
    }
    // positions: the shares and cost held per cycle (they stop the cycle, or count against its budget: evaluate)
    const held = new Map<string, { cs: CycleState; up: number; down: number; cost: number; costUp: number; costDown: number }>();
    for (const r of pos) {
      const tk = tokens.get(r.tokenId);
      const shares = Number(r.sharesMicro) / MICRO;
      if (!tk || !(shares > 0)) continue;
      const h = held.get(tk.cs.c.cond) ?? { cs: tk.cs, up: 0, down: 0, cost: 0, costUp: 0, costDown: 0 };
      const paid = shares * (r.avgPriceMicro !== null ? Number(r.avgPriceMicro) / MICRO : 1);
      h[tk.token] += shares;
      h.cost += paid;
      h[tk.token === 'up' ? 'costUp' : 'costDown'] += paid;
      held.set(tk.cs.c.cond, h);
    }
    for (const [cond, h] of held) {
      const l = this.st.latched[cond];
      if (l?.settled) continue; // (a fill seen after the observe time still counts, until the result is booked)
      if (!l) {
        this.st.latched[cond] = { series: h.cs.c.series, sym: h.cs.c.sym, ref: h.cs.c.ref, obsAt: h.cs.c.obsAt, up: h.up, down: h.down, cost: h.cost, costUp: h.costUp, costDown: h.costDown, closePx: h.cs.closePx, closePt: h.cs.closePt, settled: false, at: now };
        this.st.day.fills++;
        this.st.day.cost += h.cost;
        this.dirty = true;
        this.log.info('fill_latch', { series: h.cs.c.series, up: h.up, down: h.down, cost: round(h.cost), fair: h.cs.f ? round(h.cs.f.p) : null });
      } else if (Math.abs(l.up - h.up) > 1e-9 || Math.abs(l.down - h.down) > 1e-9) {
        this.st.day.cost += h.cost - l.cost;
        Object.assign(l, { up: h.up, down: h.down, cost: h.cost, costUp: h.costUp, costDown: h.costDown });
        this.dirty = true;
        this.log.info('fill_more', { series: l.series, up: h.up, down: h.down, cost: round(h.cost) });
      }
    }
    this.last.accountOk = t0;
  }

  private settleEnded(now: number): void {
    for (const [cond, l] of Object.entries(this.st.latched)) {
      // 20 s after the observe time: several account reads have then shown every fill made before it.
      if (l.settled || now < l.obsAt + 20_000) continue;
      // The fixing is the last print published in the 5 s up to the observe time; an older one is no fixing at all.
      const cs = this.cycles.get(cond);
      const cand = (l.closePt ?? 0) >= (cs?.closePt ?? 0) ? { px: l.closePx, pt: l.closePt ?? 0 } : { px: cs!.closePx, pt: cs!.closePt };
      const px = cand.px !== null && cand.pt >= l.obsAt - 5000 ? cand.px : null;
      if (px === null && now < l.obsAt + 120_000) continue;
      // No relay print at the observe time (feed or process down): booked as the worst it can be (only the pairs pay).
      const r = px === null ? { outcome: 'unknown', pnl: Math.min(l.up, l.down) - l.cost } : settle(l.up, l.down, l.cost, px, l.ref);
      l.settled = true;
      l.pnl = r.pnl;
      this.st.day.realized += r.pnl;
      this.dirty = true;
      this.log.info('cycle_result', { series: l.series, outcome: r.outcome, up: l.up, down: l.down, cost: round(l.cost), pnl: round(r.pnl), dayRealized: round(this.st.day.realized), estimated: true });
    }
  }

  // ---- books: who else quotes this market ---------------------------------------------------------------------------
  private async readBook(now: number): Promise<void> {
    const cand = [...this.cycles.values()]
      .filter((cs) => now >= cs.c.refAt && now < cs.c.obsAt - this.cfg.cutoffMs && ((this.cfg.limits.cycleSideCap ?? 0) > 0 || !this.st.latched[cs.c.cond]) && now - cs.bookAt > this.cfg.bookMs)
      .sort((a, b) => a.bookAt - b.bookAt)[0];
    if (!cand) return;
    await this.readPacer.wait();
    const ob = await this.rest.getOrderbook(cand.c.up);
    const mine = { bid: new Map<number, number>(), ask: new Map<number, number>() };
    for (const o of this.ordersOf(cand.c.cond)) {
      const side = o.token === 'up' ? mine.bid : mine.ask, px = o.token === 'up' ? o.price : 100 - o.price;
      side.set(px, (side.get(px) ?? 0) + o.size);
    }
    const rest = (ls: typeof ob.bids, own: Map<number, number>) => ls.map((l) => { const price = Math.round(Number(l.priceMicro) / 10_000); return { price, size: Number(l.sizeMicro) / MICRO - (own.get(price) ?? 0) }; }).filter((l) => l.size >= 0.5);
    const fb = rest(ob.bids, mine.bid), fa = rest(ob.asks, mine.ask);
    cand.foreign = {};
    if (fb.length) cand.foreign.bid = Math.max(...fb.map((l) => l.price));
    if (fa.length) cand.foreign.ask = Math.min(...fa.map((l) => l.price));
    const sum = (ls: { size: number }[]) => ls.reduce((s, l) => s + l.size, 0);
    const other = sum(fb) >= this.cfg.foreignShares && sum(fa) >= this.cfg.foreignShares;
    if (other && Date.now() >= cand.foreignUntil) this.log.info('other_maker_seen', { series: cand.c.series, bid: cand.foreign.bid, ask: cand.foreign.ask });
    if (other) cand.foreignUntil = Date.now() + this.cfg.foreignHoldMs;
    cand.bookAt = Date.now();
  }

  // ---- the loop -----------------------------------------------------------------------------------------------------
  private tick(): void {
    const now = Date.now();
    const halt = this.halted(now);
    for (const cs of this.cycles.values()) this.evaluate(cs, now, halt);
    // What may rest at once, over all markets: at most limits.maxMarkets cycles, and the dearer side of each of them
    // summing to at most limits.restingCap (what one sweep of every market on its losing side could cost before an
    // account read shows the first fill). Earlier cycles first, so a market keeps its place while it is quoted.
    let n = 0, usd = 0;
    for (const cs of [...this.cycles.values()].sort((a, b) => a.c.refAt - b.c.refAt || (a.c.cond < b.c.cond ? -1 : 1))) {
      if (cs.why !== '' || !cs.lad) continue;
      const side = (t: 'up' | 'down') => cs.lad!.want.reduce((x, w) => x + (w.token === t ? (w.size * w.price) / 100 : 0), 0);
      const worst = Math.max(side('up'), side('down'));
      if (n >= this.cfg.limits.maxMarkets || usd + worst > this.cfg.limits.restingCap + 1e-9) { cs.why = 'resting_cap'; cs.f = null; cs.lad = null; continue; }
      n++;
      usd += worst;
    }
    for (const cs of this.cycles.values()) {
      for (const o of this.ordersOf(cs.c.cond)) {
        if (o.state !== 'live' && o.state !== 'unknown') continue;
        if (cs.why !== '' || !cs.f || !cs.lad) { this.cancel(o, cs.why || 'no_quote'); continue; }
        if (unsafe(o.token, o.price, cs.f, cs.lad.safe)) { this.cancel(o, 'unsafe'); continue; }
        // one order per level: an order leaves as soon as a later-expiring one rests at its price and has time left
        // (the renewal of an order near its expiry, or a duplicate after an account read that came back late)
        const fresh = (x: Ord) => x.state === 'live' && x.expiresAt - now > this.cfg.renewSeconds * 1000;
        if (this.ordersOf(cs.c.cond).some((x) => x !== o && x.key === o.key && fresh(x) && (x.expiresAt > o.expiresAt || (x.expiresAt === o.expiresAt && x.uid > o.uid)))) this.cancel(o, 'renewed');
      }
    }
    // orders whose cycle left the table (cannot happen while they rest; a guard, not a path)
    for (const o of this.orders.values()) if (!this.cycles.has(o.cond)) this.cancel(o, 'orphan');
    this.settleEnded(now);
    if (!halt) this.serve(now);
    const run = (name: 'discovery' | 'account' | 'book', every: number, fn: () => Promise<void>) => {
      if (this.busy[name] || (name !== 'book' ? now - this.last[name] < every : now < this.bookHold)) return;
      this.busy[name] = true;
      if (name !== 'book') this.last[name] = now;
      void fn().catch((err) => {
        if (err instanceof AgaraError && err.status === 429) this.readPacer.penalize(15_000, Math.max(0, (err.retryAfterSeconds ?? 0) * 1000)); // leave the shared allowance to the rewards maker
        if (name === 'book') this.bookHold = Date.now() + 3000;
        this.log.warn(`${name}_failed`, { err: String((err as Error)?.message ?? err).slice(0, 200) });
      }).finally(() => { this.busy[name] = false; });
    };
    run('discovery', this.cfg.discoveryMs, () => this.discover());
    run('account', this.cfg.accountMs, () => this.account());
    run('book', 0, () => this.readBook(Date.now()));
    for (const [k, t] of this.cooldown) if (t <= now) this.cooldown.delete(k);
    for (const [k, t] of this.gone) if (now - t > 60_000) this.gone.delete(k);
    if (now - this.last.heartbeat >= this.cfg.heartbeatMs) { this.last.heartbeat = now; this.heartbeat(now, halt); }
    this.save();
  }

  private heartbeat(now: number, halt: string): void {
    const dark: Record<string, string> = {};
    const mkts: Record<string, unknown> = {};
    let inWindow = 0, quoted = 0, twoSided = 0;
    for (const cs of this.cycles.values()) {
      if (now < cs.c.refAt || now >= cs.c.obsAt) continue;
      inWindow++;
      const live = this.ordersOf(cs.c.cond).filter((o) => o.state === 'live');
      const ups = live.filter((o) => o.token === 'up').map((o) => o.price), downs = live.filter((o) => o.token === 'down').map((o) => 100 - o.price);
      if (live.length) quoted++;
      if (ups.length && downs.length) twoSided++;
      if (!live.length) dark[cs.c.series] = cs.why || 'placing';
      mkts[cs.c.series] = { fair: cs.f ? round(100 * cs.f.p, 1) : null, bid: ups.length ? Math.max(...ups) : null, ask: downs.length ? Math.min(...downs) : null, n: live.length, left: Math.round((cs.c.obsAt - now) / 1000), sig: round(this.sigFor(cs.c.sym, (cs.c.obsAt - now) / 1000) * 1e4, 2), why: cs.why || undefined, held: this.st.latched[cs.c.cond] ? `${round(this.st.latched[cs.c.cond]!.up, 2)}up ${round(this.st.latched[cs.c.cond]!.down, 2)}down` : undefined, want: this.live ? undefined : cs.lad?.want.map((w) => `${w.token === 'up' ? 'B' : 'A'}${w.token === 'up' ? w.price : 100 - w.price}x${w.size}`).join(' ') };
    }
    for (const [sym, v] of this.vols) if (v.samples >= 300) { this.st.sig[sym] = { sig: v.sig(), t: now }; this.dirty = true; }
    const c = this.count;
    this.log.info('heartbeat', { live: this.live, halt: halt || undefined, cycles: inWindow, quoted, twoSided, orders: this.orders.size, openCost: round(this.openCost(), 2), day: { ...this.st.day, realized: round(this.st.day.realized, 2), cost: round(this.st.day.cost, 2) }, sent: { ...c }, dark, mkts });
    this.count = { placed: 0, rejected: 0, cancelled: 0, unknown: 0, batches: 0 };
  }

  async run(): Promise<number> {
    this.log.info('boot', { live: this.live, venue: this.cfg.venue, wallet: this.env.depositWallet, day: this.st.day, openCost: round(this.openCost(), 2), quote: this.cfg.quote, limits: this.cfg.limits, rule: this.cfg.rule });
    // After an exit that was not a confirmed stop, orders of the earlier run may still rest (they are not ours to
    // cancel any more: only their expiry removes them). Nothing is placed until the last of them has expired.
    if (this.st.running && this.live) { this.placeHoldUntil = Date.now() + (this.cfg.gtdSeconds + 5) * 1000; this.log.warn('unclean_previous_exit', { holdSeconds: this.cfg.gtdSeconds + 5 }); }
    if (this.live) { this.st.running = true; this.dirty = true; this.save(true); }
    this.stream.start();
    let stopSig = '';
    const onSig = (s: string) => { if (!this.stopping) { stopSig = s; this.stopping = true; } };
    process.on('SIGTERM', () => onSig('SIGTERM'));
    process.on('SIGINT', () => onSig('SIGINT'));
    while (!this.stopping) {
      try { this.tick(); } catch (err) { this.log.error('tick_crashed', { err: String((err as Error)?.stack ?? err).slice(0, 600) }); }
      await sleep(this.cfg.tickMs);
    }
    this.log.info('stopping', { signal: stopSig, orders: this.orders.size });
    const code = await this.shutdown();
    await this.stream.stop().catch(() => {});
    if (code === 0 && this.live) { this.st.running = false; this.dirty = true; }
    this.save(true);
    this.log.info('stopped', { code });
    return code;
  }

  /** Stop placing, cancel every order of ours, and confirm from the venue that none of them rests. Exit 0 only when no
   * placement is in flight, no order of ours is unresolved (pending, unknown, cancelling) and two account reads in a
   * row list none of our order ids; otherwise 4 (whatever is left expires by itself within gtdSeconds). */
  private async shutdown(): Promise<number> {
    if (!this.live) return 0;
    for (let i = 0; i < 200 && this.placing; i++) await sleep(100); // a batch in flight: its reply names the orders to cancel
    let clean = 0;
    for (let round = 0; round < 12; round++) {
      for (const o of this.orders.values()) this.cancel(o, 'shutdown');
      await sleep(1500);
      for (const o of [...this.orders.values()]) if (Date.now() > o.expiresAt + 5000) this.orders.delete(o.uid); // expired by itself
      if (this.placing || this.orders.size > 0) { clean = 0; continue; }
      try {
        await this.readPacer.wait();
        const open = new Set((await this.rest.listOpenOrders()).map((r) => r.orderId));
        clean = [...this.gone.keys()].some((id) => open.has(id)) ? 0 : clean + 1;
        if (clean >= 2) return 0;
      } catch (err) { clean = 0; this.log.warn('shutdown_read_failed', { err: String((err as Error)?.message ?? err).slice(0, 200) }); }
    }
    this.log.error('shutdown_not_confirmed', { orders: this.orders.size, placing: this.placing, note: 'every order expires by itself within gtdSeconds' });
    return 4;
  }
}

async function main(): Promise<number> {
  const env = process.env;
  const secrets = credentialSecrets(env);
  rootLog.setSink((line) => void process.stdout.write(scrubLine(line, secrets) + '\n'));
  const log = operatorLog(secrets);
  const a = parseArgs({ options: { config: { type: 'string' }, live: { type: 'boolean', default: false } } }).values;
  if (!a.config) { log.error('usage', { err: '--config config/cyc.example.json [--live]' }); return 2; }
  let cfg: CycCfg;
  try { cfg = loadCfg(a.config); } catch (err) { log.error('config_invalid', { err: String((err as Error).message) }); return 2; }
  const live = a.live === true;
  if (live && cfg.executor !== 'live') { log.error('config_invalid', { err: '--live needs "executor": "live" in the config' }); return 2; }
  let ex: ExchangeEnv;
  try { ex = venueEnv(live ? 'live' : 'none', cfg.venue, env); } catch (err) { log.error('credentials', { err: String((err as Error).message) }); return 2; }
  // Only reads, single cancels and (live) placements may leave this process: never cancel-all, a merge or anything else.
  const real = globalThis.fetch.bind(globalThis);
  let stopped = false;
  installFetch(((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const method = (init?.method ?? (typeof input === 'object' && 'method' in input ? input.method : 'GET')).toUpperCase();
    const kind = classify(method, url);
    const ok = kind === 'read' || (live && kind === 'cancel' && method === 'DELETE') || (live && kind === 'place' && !stopped);
    if (!ok) return Promise.reject(new Error(`cycle maker: ${kind} request refused (${method})`));
    return real(input, { ...init, redirect: 'error' }); // a redirect could carry an allowed request to another endpoint
  }) as typeof fetch);
  const maker = new CycleMaker(cfg, live, ex, log, env.CYC_STATE_DIR || cfg.stateDir, env.CYC_MM_STATE_DIR || null, env.CYC_MM_CONFIG_DIR || null);
  process.on('SIGTERM', () => { stopped = true; });
  process.on('SIGINT', () => { stopped = true; });
  return maker.run();
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then((code) => process.exit(code), (err) => { process.stdout.write(JSON.stringify({ ts: new Date().toISOString(), level: 'error', event: 'fatal', err: String((err as Error)?.message ?? err) }) + '\n'); process.exit(1); });
}
