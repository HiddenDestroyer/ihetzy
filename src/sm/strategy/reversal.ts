// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
// Five-minute reversal taker ("reversal"): fade a large move over the five minutes before a cycle starts.
// REVERSAL_FROZEN holds illustrative defaults (round numbers, not a tested rule).
//
// On BTC / ETH / SOL Up/Down cycles whose observe_at - reference_at is exactly 300 s:
//   p1 = the relay print published EXACTLY at reference_at, p0 = the one published exactly 300 s earlier; each the first
//        instance this strategy itself received (no interpolation, no "last print before", no carry-forward);
//   r  = ln(p1 / p0);
//   q  = the coin's frozen 90th percentile of |5-minute log return| for the cycle's UTC day (reference_at), from the
//        table in cfg.q90 (for example config/reversal-q90.example.json; build your own from public 1-minute klines);
//   if |r| > q (strictly), buy the side that fades the move (r < 0: Up at the best ask; r > 0: Down at 100 - best bid),
//   fill-and-kill, `maxShares` shares (FAK at the ask cannot fill worse or more than is there), hold to settlement.
// Decision instant: the first update at which the cycle has started (now >= reference_at, now < observe_at),
// both endpoints have been received, and a known two-sided, uncrossed book has existed continuously for >= 1 s (any
// unknown / one-sided / crossed moment, an Agara close or gap resets that clock); the venue feed not blind.
//
// Production guards (conservative; with the defaults they rarely change a decision of the bare rule):
//   - one attempt per cycle: the cycle is spent the moment an order is handed to the machine, whatever happens next
//     (gate refusal, partial fill, no fill); a cycle where we already sent, hold or paid anything is never traded;
//   - no decision at the timestamp of any connection / gap transition (one raw close can decode into several updates
//     with the same time; the books after the first of them are not yet known to be invalid);
//   - the relay must be live (last print received <= maxRelayAgeMs ago, Pyth not blind) and the cycle's book must have
//     changed within maxBookAgeMs (a silent book channel is treated as stale);
//   - no decision later than maxEntryMs after reference_at (the rule bets on the book's start-of-cycle quote; a much
//     later entry usually means the books were lost and recovered, not a fresh signal);
//   - no threshold row for the cycle's UTC day (or one computed from a window older than maxWindowAgeMs before that
//     day's midnight) = no order, ever, for that cycle.
// The decision is made in `desired` on the state as it is at that update and handed to the machine at once (there is no
// staging between decision and hand-off, so no input can change in between). Deterministic; time only from updates.
// The strategy reads no files and no network: the threshold table is plain cfg data (it travels in the boot event).
import type { State, Update } from '../state.ts';
import { floor2, type Strategy, type Wanted } from './types.ts';

export const REVERSAL_COINS = ['BTC', 'ETH', 'SOL'] as const;
export type ReversalCoin = (typeof REVERSAL_COINS)[number];
const FIVE_MIN = 300_000;
const DAY = 86_400_000;

/** One frozen threshold: coin `coin` trades on UTC day `day` against `q90` (log-return units). */
export interface Q90Row {
  day: string; // YYYY-MM-DD: the UTC day of the cycles (reference_at) this threshold is for
  coin: ReversalCoin;
  q90: number;
  windowStart: string; windowEnd: string; // ISO UTC: the 30 full days whose 8640 five-minute returns gave q90
  n: number; // 8640
  computedAt: string; // ISO UTC, when the table row was computed (audit only)
  stale?: boolean; // true: windowEnd is before `day`'s midnight (the one-day-stale variant)
}
export interface Q90Table { rows: Q90Row[]; [k: string]: unknown }

export interface ReversalConfig {
  q90: Q90Table; // the threshold table (config/reversal-q90.example.json, loaded by the trader, never by the strategy)
  maxWindowAgeMs: number; // 0 = strict rule (windowEnd = the cycle day's midnight); 86_400_000 = allow a one-day-stale window
  symbols: string[]; // price symbols traded
  minTwoSidedMs: number; // a known two-sided book for at least this long before the decision
  maxRelayAgeMs: number; // last relay print received at most this long ago (production guard)
  maxBookAgeMs: number; // the cycle's book changed at most this long ago (production guard)
  maxEntryMs: number; // decide at most this long after reference_at (production guard; 300000 = the whole cycle = bare rule)
  maxShares: number; // the requested size
  minShares: number; // never send less than this (venue minimum 1 share)
  sizeMode: string; // 'fixed': maxShares | 'displayed': min(displayed, maxShares)
  minNotionalUsd: number; // venue minimum premium: below it the cycle is skipped at that instant
}

export const REVERSAL_FROZEN: ReversalConfig = {
  q90: { rows: [] }, maxWindowAgeMs: 0,
  symbols: ['Crypto.BTC/USD', 'Crypto.ETH/USD', 'Crypto.SOL/USD'],
  minTwoSidedMs: 1000, maxRelayAgeMs: 2000, maxBookAgeMs: 5000, maxEntryMs: 20_000, // the last three: production guards
  maxShares: 3, minShares: 1, sizeMode: 'fixed', minNotionalUsd: 0.1,
};

export const utcDay = (t: number): string => new Date(t).toISOString().slice(0, 10);
const coinOf = (sym: string): ReversalCoin | null => REVERSAL_COINS.find((c) => sym === `Crypto.${c}/USD`) ?? null;
const ISO_MS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;

/** Validate a threshold table (plain JSON) into a lookup `${day}:${coin}` -> row. Throws on anything malformed, on a
 * duplicate, on a window that is not exactly 30 full UTC days of 8640 returns ending at a UTC midnight, on a window
 * ending after the day's midnight (look-ahead), and on one older than `maxWindowAgeMs` before it. */
export function parseQ90Table(x: unknown, maxWindowAgeMs = 0): Map<string, Q90Row> {
  const t = x as Q90Table;
  if (!t || typeof t !== 'object' || !Array.isArray(t.rows)) throw new Error('reversal: q90 table must be an object with rows');
  if (!(Number.isFinite(maxWindowAgeMs) && maxWindowAgeMs >= 0 && maxWindowAgeMs % DAY === 0)) throw new Error('reversal: maxWindowAgeMs must be a whole number of days >= 0');
  const out = new Map<string, Q90Row>();
  for (const r of t.rows) {
    const at = `q90 row ${JSON.stringify(r?.day)}/${JSON.stringify(r?.coin)}`;
    if (!r || typeof r !== 'object' || typeof r.day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(r.day)) throw new Error(`reversal: ${at}: bad day`);
    const midnight = Date.parse(`${r.day}T00:00:00Z`);
    if (!Number.isFinite(midnight) || utcDay(midnight) !== r.day) throw new Error(`reversal: ${at}: bad day`);
    if (!REVERSAL_COINS.includes(r.coin)) throw new Error(`reversal: ${at}: bad coin`);
    if (typeof r.q90 !== 'number' || !Number.isFinite(r.q90) || !(r.q90 > 0) || r.q90 > 0.1) throw new Error(`reversal: ${at}: q90 must be in (0, 0.1]`);
    if (r.n !== 8640) throw new Error(`reversal: ${at}: n must be 8640`);
    for (const k of ['windowStart', 'windowEnd', 'computedAt'] as const) if (typeof r[k] !== 'string' || !ISO_MS.test(r[k])) throw new Error(`reversal: ${at}: ${k} must be an ISO UTC time`);
    const ws = Date.parse(r.windowStart), we = Date.parse(r.windowEnd), ca = Date.parse(r.computedAt);
    if (we % DAY !== 0 || ws !== we - 30 * DAY) throw new Error(`reversal: ${at}: window must be 30 full UTC days ending at a midnight`);
    if (we > midnight) throw new Error(`reversal: ${at}: window ends after the day's midnight (look-ahead)`);
    if (!(ca >= we)) throw new Error(`reversal: ${at}: computed before its window ended`);
    if ((we < midnight) !== (r.stale === true)) throw new Error(`reversal: ${at}: stale must be true exactly when the window ends before the day's midnight`);
    const key = `${r.day}:${r.coin}`;
    if (out.has(key)) throw new Error(`reversal: ${at}: given twice`);
    if (midnight - we <= maxWindowAgeMs) out.set(key, r); // older windows are left out: that cycle day has no threshold
  }
  return out;
}

/** One cycle's evaluation (runners, the live log and the parity check keep these). */
export interface ReversalDecision {
  cond: string; coin: ReversalCoin; t: number; refAt: number; obsAt: number;
  r: number; q90: number; qDay: string; qWindowEnd: string; qualifies: boolean;
  p0: number; p1: number; received0: number; received1: number; twoSidedSince: number;
  side: 'Up' | 'Down' | null; price: number | null; size: number | null; displayed: number | null; bid: number | null; ask: number | null;
  sent: boolean; // handed to the machine (the gate may still refuse it; the cycle is spent either way)
}

interface Point { p: number; received: number }

export class Reversal implements Strategy {
  readonly name = 'reversal';
  readonly cfg: ReversalConfig;
  readonly table: Map<string, Q90Row>;
  readonly decisions: ReversalDecision[] = []; // every cycle that reached the signal (trimmed live)
  readonly diag: Record<string, number> = {};
  readonly used = new Map<string, number>(); // cond -> observe_at: cycles whose one evaluation / attempt is spent
  readonly twoSidedSince = new Map<string, number>(); // cond -> since when its book has been known and two-sided
  private readonly points = new Map<string, Point>(); // `${coin}:${publishTime}` -> first received relay print on a 5-minute boundary
  private readonly active = new Map<string, number>(); // cond -> observe_at: cycles of ours not yet spent or over
  private transitionT = -Infinity; // time of the last connection / gap update
  private lastPrune = -Infinity;

  /** Optional observer of every skip (cycle, time, reason): never affects decisions. */
  trace: ((cond: string, t: number, why: string) => void) | null = null;

  constructor(cfg: Partial<ReversalConfig> = {}) {
    this.cfg = { ...REVERSAL_FROZEN, ...cfg };
    const c = this.cfg;
    if (c.sizeMode !== 'fixed' && c.sizeMode !== 'displayed') throw new Error(`reversal: sizeMode must be fixed | displayed, not ${c.sizeMode}`);
    if (!(c.maxShares >= 1 && Number.isFinite(c.maxShares)) || !(c.minShares >= 1) || c.minShares > c.maxShares) throw new Error('reversal: need 1 <= minShares <= maxShares (finite)');
    if (floor2(c.maxShares) !== c.maxShares) throw new Error('reversal: maxShares must have at most two decimals');
    if (!(c.minTwoSidedMs >= 0) || !(c.maxRelayAgeMs > 0) || !(c.maxBookAgeMs > 0) || !(c.maxEntryMs > 0)) throw new Error('reversal: bad timing limits');
    if (!Array.isArray(c.symbols) || !c.symbols.every((s) => coinOf(s))) throw new Error('reversal: symbols must be Crypto.BTC/USD, Crypto.ETH/USD or Crypto.SOL/USD');
    this.table = parseQ90Table(c.q90, c.maxWindowAgeMs);
  }

  private D(k: string, cond = '', t = NaN): void { this.diag[k] = (this.diag[k] ?? 0) + 1; if (this.trace && cond) this.trace(cond, t, k); }
  private spend(cond: string, obsAt: number): void { this.used.set(cond, obsAt); this.active.delete(cond); }

  /** Book / connection state, relay boundary prints and the cycles to watch. */
  after(st: State, u: Update): void {
    switch (u.u) {
      case 'px': {
        const coin = coinOf(u.sym);
        if (!coin || !this.cfg.symbols.includes(u.sym) || u.pt % FIVE_MIN !== 0 || !(u.p > 0) || !Number.isFinite(u.p)) return;
        const key = `${coin}:${u.pt}`;
        if (!this.points.has(key)) this.points.set(key, { p: u.p, received: u.t }); // the first instance received counts
        return;
      }
      case 'cycle': {
        if (!this.cfg.symbols.includes(u.sym) || u.obsAt - u.refAt !== FIVE_MIN || this.used.has(u.cond) || u.t >= u.obsAt) return;
        this.active.set(u.cond, u.obsAt);
        this.refresh(st, u.cond, u.t);
        return;
      }
      case 'book': { const cond = st.tokenCond.get(u.token); if (cond && this.active.has(cond)) this.refresh(st, cond, u.t); return; }
      case 'conn': case 'gap': {
        this.transitionT = Math.max(this.transitionT, u.t);
        if (u.src !== 'agara') return;
        if (u.u === 'gap' && u.token) { const cond = st.tokenCond.get(u.token); if (cond) this.refresh(st, cond, u.t); }
        else for (const cond of this.active.keys()) this.refresh(st, cond, u.t);
        return;
      }
      default: return;
    }
  }

  /** The continuous two-sided-book clock (how long a known, two-sided, uncrossed book has existed). */
  private refresh(st: State, cond: string, t: number): void {
    const b = st.books.get(cond), bb = st.bestBid(cond), ba = st.bestAsk(cond);
    if (!b?.known || !bb || !ba || !(bb[1] > 0 && ba[1] > 0) || bb[0] >= ba[0] || st.feeds.agara.down) this.twoSidedSince.delete(cond);
    else if (!this.twoSidedSince.has(cond)) this.twoSidedSince.set(cond, t);
  }

  private prune(now: number): void {
    if (now - this.lastPrune < 60_000) return;
    this.lastPrune = now;
    for (const [cond, obsAt] of this.active) if (obsAt <= now) { this.active.delete(cond); this.twoSidedSince.delete(cond); }
    for (const [cond, obsAt] of this.used) if (obsAt < now - 3_600_000) { this.used.delete(cond); this.twoSidedSince.delete(cond); }
    for (const [key] of this.points) { const pt = Number(key.slice(4)); if (pt < now - 2 * 3_600_000) this.points.delete(key); }
    if (this.decisions.length > 100_000) this.decisions.splice(0, 50_000);
  }

  desired(st: State, now: number, _u: Update): Wanted[] {
    this.prune(now);
    if (now <= this.transitionT) { if (this.active.size) this.D('transition'); return []; }
    const out: Wanted[] = [];
    for (const [cond, obsAt] of this.active) {
      const w = this.evaluate(st, now, cond, obsAt);
      if (w) out.push(w);
    }
    return out;
  }

  private evaluate(st: State, now: number, cond: string, obsAt: number): Wanted | null {
    const cfg = this.cfg, c = st.cycles.get(cond);
    if (!c || c.outcome || now >= c.obsAt || now >= obsAt) { this.active.delete(cond); return null; }
    // State retains the first metadata row for a condition; validate that stored cycle as well as incoming rows.
    if (!cfg.symbols.includes(c.sym) || c.obsAt - c.refAt !== FIVE_MIN) {
      this.D('invalidCycle', cond, now); this.active.delete(cond); this.twoSidedSince.delete(cond);
      return null;
    }
    if (now < c.refAt) return null;
    if (st.lastSent.has(cond) || (st.cost.get(cond) ?? 0) !== 0 || (st.reserve.get(cond) ?? 0) !== 0 || (st.positions.get(c.up) ?? 0) !== 0 || (st.positions.get(c.down) ?? 0) !== 0) { this.D('ours', cond, now); this.spend(cond, c.obsAt); return null; }
    if (now - c.refAt > cfg.maxEntryMs) { this.D('late', cond, now); this.spend(cond, c.obsAt); return null; }
    const coin = coinOf(c.sym)!;
    const q = this.table.get(`${utcDay(c.refAt)}:${coin}`);
    if (!q) { this.D('noThreshold', cond, now); this.spend(cond, c.obsAt); return null; } // never arrives later: the table is fixed for the run
    // the book: known, two-sided, uncrossed, continuously for minTwoSidedMs, recently changed, venue feed not blind
    this.refresh(st, cond, now);
    const since = this.twoSidedSince.get(cond);
    if (since === undefined || now < since + cfg.minTwoSidedMs || st.blind('agara', now)) { this.D('book', cond, now); return null; }
    const b = st.books.get(cond)!;
    if (now - b.t > cfg.maxBookAgeMs) { this.D('bookStale', cond, now); return null; }
    // the relay: alive now (the endpoints themselves are fixed prints)
    const px = st.pxLast(c.sym);
    if (!px || now - px.t > cfg.maxRelayAgeMs || st.blind('pyth', now)) { this.D('relayStale', cond, now); return null; }
    const p0 = this.points.get(`${coin}:${c.refAt - FIVE_MIN}`), p1 = this.points.get(`${coin}:${c.refAt}`);
    if (!p0 || !p1 || p0.received > now || p1.received > now) { this.D('noEndpoint', cond, now); return null; }
    const r = Math.log(p1.p / p0.p), qualifies = Math.abs(r) > q.q90;
    const bb = st.bestBid(cond)!, ba = st.bestAsk(cond)!;
    const d: ReversalDecision = { cond, coin, t: now, refAt: c.refAt, obsAt: c.obsAt, r, q90: q.q90, qDay: q.day, qWindowEnd: q.windowEnd, qualifies,
      p0: p0.p, p1: p1.p, received0: p0.received, received1: p1.received, twoSidedSince: since, side: null, price: null, size: null, displayed: null, bid: bb[0], ask: ba[0], sent: false };
    if (!Number.isFinite(r)) { this.D('badReturn', cond, now); this.spend(cond, c.obsAt); return null; }
    if (!qualifies) { this.D('below', cond, now); this.record(d); this.spend(cond, c.obsAt); return null; } // fixed endpoints and threshold: the answer cannot change
    const up = r < 0, level = up ? ba : bb, price = up ? level[0] : 100 - level[0];
    const size = cfg.sizeMode === 'fixed' ? cfg.maxShares : floor2(Math.min(floor2(level[1]), cfg.maxShares));
    d.side = up ? 'Up' : 'Down'; d.price = price; d.size = size; d.displayed = level[1];
    if (!Number.isInteger(price) || price < 1 || price > 99) { this.D('badPrice', cond, now); return null; } // not an attempt, re-checked on the next update
    if (!(size >= cfg.minShares) || (size * price) / 100 < cfg.minNotionalUsd - 1e-9) { this.D('tooSmall', cond, now); return null; } // skipped at this instant, not spent
    d.sent = true;
    this.record(d);
    this.spend(cond, c.obsAt);
    this.D('attempt', cond, now);
    return {
      cond, token: up ? c.up : c.down, side: 'BUY', price, size, tif: 'FAK', tag: `reversal:${up ? 'up' : 'down'}`,
      meta: { r, q90: q.q90, p0: p0.p, p1: p1.p, received0: p0.received, received1: p1.received, twoSidedSince: since, displayed: level[1], bid: bb[0], ask: ba[0], leftS: (c.obsAt - now) / 1000 },
    };
  }

  private record(d: ReversalDecision): void { this.decisions.push(d); }
}
