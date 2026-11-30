// free signals: https://194-242-56-10.sslip.io/m/gh
// Volatility-disagreement taker ("vol-edge"): compares the volatility implied by the book's mid with a HAR forecast
// of realised volatility. Slow rule: it decides once a second and does not race other participants' cancels.
//
// On BTC / ETH / SOL Up/Down cycles, once a second at UTC second + gridPhaseMs, from the state as it was just before
// that instant:
//   implied sigma  sigImp = z / (invPhi(mid / 100) * sqrt(T))   z = 1e4 ln(relay / reference) (bp), T = seconds left,
//                  mid = the book's Up mid in cents (midLo..midHi, |invPhi| >= 0.1, same sign as z);
//   forecast sigma sigF = sqrt(HAR mean variance over T) * scale[coin]  from the last 120 COMPLETED relay-minute returns
//                  (coefficients in vol-edge-model.ts, an illustrative unfitted model; log-log interpolation between the
//                  60/300/900/1800 s horizons;
//                  UTC hour of the forecast origin);
//   pUp = Phi(z / (sigF sqrt T)); the same with Bybit mid x basis must agree within maxSourceGap (no fast price
//   disagreement);
//   ratio = sigImp / sigF >= ratio: the book's volatility is too high, buy the FAVOURITE;
//                          <= 1 / ratio: too low, buy the UNDERDOG;
//   and only if the forecast probability of that token is at least edgeCents above its actual best ask.
// Defaults (VOL_EDGE_FROZEN) are illustrative: ratio and edgeCents from the model file, mid 15..85, minLeftS 60.
// One attempt per cycle (a miss or a refused order still uses the cycle up), more than minLeftS seconds left, fill-and-kill
// at the best ask for the displayed top size (capped at maxShares), hold to settlement. Inputs must be fresh: book known
// and the venue feed not blind, relay print <= 3 s old, Bybit top <= 3 s old, a basis, the reference known.
//
// Everything the State does not keep (completed relay-minute closes per symbol, cycles already used) lives in this
// object, fed by `after` (every px update) and evaluated in `before` (grid instants passed by the next update);
// `desired` hands out what `before` decided. Deterministic; time only from update times.
import { createHash } from 'node:crypto';
import { Decoder, srcOf, type State, type Update } from '../state.ts';
import { parsePythPayload } from '../../exchange/prices.ts';
import { type Strategy, type Wanted, floor2 } from './types.ts';
import { VOL_EDGE_MODEL, type VolEdgeModel } from './vol-edge-model.ts';

export interface VolEdgeConfig {
  ratio: number; // sigma disagreement needed (implied/forecast >= ratio: favourite; <= 1/ratio: underdog)
  edgeCents: number; // forecast probability of the bought token minus its best ask, cents
  side: string; // 'both' | 'underdog' (underdog: a favourite signal uses the cycle up but sends nothing, so this arm's
  //              orders are exactly the underdog subset of 'both')
  midLo: number; midHi: number; // the book's Up mid must be inside [midLo, midHi] cents
  minAbsZ: number; // |invPhi(mid)| at least this
  minLeftS: number; // more than this many seconds to observe_at
  maxRelayAgeMs: number; maxBybitAgeMs: number; // receive-time freshness of the last relay print / last Bybit top change
  maxSourceGap: number; // |pUp(relay) - pUp(Bybit x basis)| at most this (probability units)
  gridMs: number; gridPhaseMs: number; // decision instants: multiples of gridMs plus gridPhaseMs (UTC)
  maxDecisionDelayMs: number; // a grid instant first passed by an update more than this late is skipped (feed silence)
  historyMin: number; // completed one-minute returns needed (the HAR uses 1/5/30/120)
  minuteStaleMs: number; // a minute close older than this (no print near the boundary) breaks the history
  maxShares: number; // per order (null in JSON = displayed size)
  minShares: number; // never send less than this (the venue's minimum is 1 share)
  minNotionalUsd: number; // venue minimum premium: below it the size is raised (within the displayed size and maxShares) or the order skipped
  symbols: string[]; // price symbols traded (each needs a Bybit feed in the state config)
}

export const VOL_EDGE_FROZEN: VolEdgeConfig = {
  ratio: VOL_EDGE_MODEL.ratio, edgeCents: VOL_EDGE_MODEL.edgeCents, side: 'both',
  midLo: 15, midHi: 85, minAbsZ: 0.1, minLeftS: 60, maxRelayAgeMs: 3000, maxBybitAgeMs: 3000, maxSourceGap: 0.02,
  gridMs: 1000, gridPhaseMs: 500, maxDecisionDelayMs: 1000, historyMin: 120, minuteStaleMs: 3000,
  maxShares: Infinity, minShares: 1, minNotionalUsd: 0.1,
  symbols: ['Crypto.BTC/USD', 'Crypto.ETH/USD', 'Crypto.SOL/USD'],
};

// ── normal distribution: the reference implementation's own approximations, kept so decisions match it exactly ──
/** Inverse standard normal CDF (Acklam, no refinement). */
export function ninv(p: number): number {
  const a = [-39.69683028665376, 220.9460984245205, -275.9285104469687, 138.357751867269, -30.66479806614716, 2.506628277459239];
  const b = [-54.47609879822406, 161.5858368580409, -155.6989798598866, 66.80131188771972, -13.28068155288572];
  const c = [-0.007784894002430293, -0.3223964580411365, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
  const d = [0.007784695709041462, 0.3224671290700398, 2.445134137142996, 3.754408661907416];
  const pl = 0.02425;
  if (p < pl) { const q = Math.sqrt(-2 * Math.log(p)); return (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1); }
  if (p > 1 - pl) return -ninv(1 - p);
  const q = p - 0.5, r = q * q;
  return ((((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q) / (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
}
/** Standard normal CDF (Abramowitz-Stegun 7.1.26, |error| < 1.5e-7). */
export function ncdf(x: number): number {
  const z = Math.abs(x) / Math.SQRT2, t = 1 / (1 + 0.3275911 * z);
  const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-z * z);
  return x >= 0 ? 0.5 * (1 + y) : 0.5 * (1 - y);
}

// ── frozen HAR forecast ──
export interface HarFeatures { rv1: number; rv5: number; rv30: number; rv120: number }
/** rv_k = mean squared one-minute bp return over the last k minutes, per second (bp^2/s). `r` oldest first, >= 120. */
export function harFeatures(r: number[]): HarFeatures {
  const n = r.length, rv = (k: number) => { let s = 0; for (let i = n - k; i < n; i++) s += r[i] * r[i]; return s / (60 * k); };
  return { rv1: rv(1), rv5: rv(5), rv30: rv(30), rv120: rv(120) };
}
/** Predicted mean variance per second over the next `h` (a frozen horizon) seconds, from a minute close at UTC `hour`. */
export function harPredict(coin: string, h: number, f: HarFeatures, hour: number, M: VolEdgeModel = VOL_EDGE_MODEL): number {
  const m = M.coins[coin]?.[String(h)];
  if (!m) return NaN;
  const b = m.b, eps = M.epsilon;
  if (m.family === 'positive_mean_HAR') {
    const x = [f.rv1, f.rv5, f.rv30, f.rv120, Math.max(0, f.rv1 - f.rv30)];
    let v = 0; for (let i = 0; i < 5; i++) v += b[i] * x[i];
    v += b[5 + hour];
    return Math.max(eps, v * m.smear);
  }
  const L = (v: number) => Math.log(Math.max(v, eps));
  const x = [1, L(f.rv1), L(f.rv5), L(f.rv30), L(f.rv120), Math.max(0, L(f.rv1) - L(f.rv30))];
  let v = 0; for (let i = 0; i < 6; i++) v += b[i] * x[i];
  if (hour > 0) v += b[5 + hour];
  return Math.exp(v) * m.smear;
}
/** Mean variance per second over the remaining life `T` seconds: log-log interpolation between frozen horizons. */
export function harForecastVar(coin: string, T: number, f: HarFeatures, hour: number, M: VolEdgeModel = VOL_EDGE_MODEL): number {
  const H = M.horizons;
  if (T <= H[0]) return harPredict(coin, H[0], f, hour, M);
  if (T >= H[H.length - 1]) return harPredict(coin, H[H.length - 1], f, hour, M);
  let i = 0; while (H[i + 1] < T) i++;
  const h0 = H[i], h1 = H[i + 1], v0 = harPredict(coin, h0, f, hour, M), v1 = harPredict(coin, h1, f, hour, M);
  const w = Math.log(T / h0) / Math.log(h1 / h0);
  return Math.exp((1 - w) * Math.log(v0) + w * Math.log(v1));
}

/** Implied sigma (bp per sqrt s) of an Up mid in cents, or NaN when the inversion is not usable. */
export function impliedSigma(zBp: number, midCents: number, T: number, minAbsZ = 0.1): number {
  const q = ninv(midCents / 100);
  if (!(T > 0) || Math.abs(q) < minAbsZ || zBp === 0 || Math.sign(q) !== Math.sign(zBp)) return NaN;
  return zBp / (q * Math.sqrt(T));
}

// ── completed relay-minute closes (convention: last print at or before the boundary, stale if > 3 s old) ──
export class MinuteCloses {
  closes = new Map<number, number>(); // minute boundary (publish time, ms) -> close; NaN = stale / missing
  lastP = NaN; lastPt = -Infinity; known = -Infinity; // known: the latest boundary whose close is established
  readonly staleMs: number;
  constructor(staleMs = 3000) { this.staleMs = staleMs; }
  /** A relay print (price, publish time ms). Only strictly newer publish times count. */
  add(p: number, pt: number): void {
    if (!(pt > this.lastPt)) return;
    if (Number.isFinite(this.lastPt)) {
      // Retain at most the same 400-minute pre-trim window even after a very old checkpoint.
      // An outage is missing data, not millions of boundaries to allocate before pruning.
      const first = Math.max(Math.floor(this.lastPt / 60000) * 60000 + 60000, Math.floor(pt / 60000) * 60000 - 400 * 60000);
      for (let b = first; b < pt; b += 60000) { this.closes.set(b, b - this.lastPt <= this.staleMs ? this.lastP : NaN); this.known = b; }
    }
    if (pt % 60000 === 0) { this.closes.set(pt, p); this.known = pt; } // a print exactly on the boundary is its close
    this.lastP = p; this.lastPt = pt;
    if (this.closes.size > 400) for (const k of this.closes.keys()) { if (k >= pt - 300 * 60000) break; this.closes.delete(k); }
  }
  /** The last `n` one-minute bp returns ending at the latest established boundary at or before `now`, or null. */
  returns(now: number, n = 120): { M: number; r: number[] } | null {
    const M = Math.min(this.known, Math.floor(now / 60000) * 60000);
    if (!(now - M < 61000)) return null;
    let prev = this.closes.get(M - n * 60000);
    if (!(prev! > 0)) return null;
    const r: number[] = [];
    for (let k = n - 1; k >= 0; k--) {
      const c = this.closes.get(M - k * 60000);
      if (!(c! > 0)) return null;
      const ret = 1e4 * Math.log(c! / prev!);
      if (!Number.isFinite(ret)) return null; // malformed extreme prices must never become infinite HAR variance
      r.push(ret); prev = c;
    }
    return { M, r };
  }
}

/** One evaluation of one cycle at one grid instant (also what the runner and the live log keep). */
export interface VolEdgeDecision {
  cond: string; t: number; leftS: number; mid: number; side: 'Up' | 'Down'; fav: boolean; ask: number; top: number;
  sigImp: number; sigF: number; ratio: number; pF: number; edge: number; rv1: number; rv5: number; rv30: number; rv120: number; hour: number;
}

// Only durable facts: never restore a staged order, book, feed health, or grid cursor.
// Fingerprint the executed history/relay semantics, not a generator-maintained source constant.
// Function source is deterministic within this release; changed runtime transforms conservatively warm cold.
const historySource = () => [MinuteCloses.toString(), VolEdge.prototype.after.toString(),
  Decoder.toString(), srcOf.toString(), parsePythPayload.toString()];
export interface VolEdgeRestart {
  v: 2; historyId: string; notBefore: number | null;
  minutes: { sym: string; lastP: number | null; lastPt: number | null; known: number | null; closes: [number, number | null][] }[];
  used: [string, number][];
}

export class VolEdge implements Strategy {
  readonly name = 'vol-edge';
  readonly cfg: VolEdgeConfig;
  readonly model: VolEdgeModel;
  readonly restartIdentity: string;
  readonly minutes = new Map<string, MinuteCloses>(); // price symbol -> its relay-minute closes
  readonly used = new Map<string, number>(); // cond -> observe_at: cycles whose one attempt is spent
  readonly decisions: VolEdgeDecision[] = []; // every attempt (for runners; trimmed to the last 1000 live)
  readonly diag: Record<string, number> = {}; // why candidates were skipped (counts)
  private nextGrid = NaN;
  private notBefore = -Infinity; // restart exclusion: old active cycles may have another strategy's sent attempt
  private out: Wanted[] = [];
  // Weak keys disappear when a staged Wanted is handed out or discarded; no history grows here.
  private readonly evidence = new WeakMap<Wanted, {
    relay: number; bybit: number; basis: number; ref: number; minute: number;
    bid: number; bidSize: number; ask: number; askSize: number;
  }>();
  private lean = new Map<string, { side: 'Up' | 'Down'; t: number }>(); // cond -> side the last evaluation leaned to (candidates)

  constructor(cfg: Partial<VolEdgeConfig> = {}, model: VolEdgeModel = VOL_EDGE_MODEL) {
    this.cfg = { ...VOL_EDGE_FROZEN, ...cfg };
    if (this.cfg.maxShares === null) this.cfg.maxShares = Infinity; // JSON has no Infinity
    if (this.cfg.side !== 'both' && this.cfg.side !== 'underdog') throw new Error(`vol-edge: side must be both | underdog, not ${this.cfg.side}`);
    if (!(this.cfg.gridMs > 0) || !(this.cfg.historyMin >= 120)) throw new Error('vol-edge: gridMs > 0 and historyMin >= 120 needed');
    this.model = model;
    this.restartIdentity = createHash('sha256').update(JSON.stringify([historySource(), this.cfg, this.model])).digest('hex');
  }

  restartState(): VolEdgeRestart {
    const finite = (x: number) => Number.isFinite(x) ? x : null;
    return { v: 2, historyId: this.restartIdentity, notBefore: finite(this.notBefore), used: [...this.used], minutes: [...this.minutes].map(([sym, m]) => ({
      sym, lastP: finite(m.lastP), lastPt: finite(m.lastPt), known: finite(m.known), closes: [...m.closes].map(([k, p]) => [k, finite(p)]),
    })) };
  }

  /** Validate before applying; null means a missing close or uninitialized cursor, never an invented price. */
  restoreRestart(d: VolEdgeRestart, now = Infinity, checkIdentity = true): void {
    const fin = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);
    const time = (x: unknown) => fin(x) && x >= 0;
    const boundary = (x: unknown) => time(x) && (x as number) % 60000 === 0;
    const bad = () => { throw new Error('malformed vol-edge restart state'); };
    if (!d || d.v !== 2 || typeof d.historyId !== 'string' || !/^[a-f0-9]{64}$/.test(d.historyId)
      || !(d.notBefore === null || (time(d.notBefore) && d.notBefore <= now)) || !Array.isArray(d.minutes) || d.minutes.length > 100
      || !Array.isArray(d.used) || d.used.length > 10000) bad();
    const minutes = new Map<string, MinuteCloses>(), used = new Map<string, number>();
    for (const r of d.minutes) {
      if (!r || typeof r.sym !== 'string' || !r.sym || minutes.has(r.sym) || !Array.isArray(r.closes) || r.closes.length > 401
        || !(r.lastP === null || (fin(r.lastP) && r.lastP > 0)) || !(r.lastPt === null || (time(r.lastPt) && r.lastPt <= now))
        || !(r.known === null || boundary(r.known)) || (r.lastP === null) !== (r.lastPt === null)
        || (r.lastPt === null && (r.known !== null || r.closes.length)) || (r.known !== null && r.known > r.lastPt!)) bad();
      const x = new MinuteCloses(this.cfg.minuteStaleMs);
      let prev = -Infinity;
      for (const row of r.closes) {
        if (!Array.isArray(row) || row.length !== 2 || !boundary(row[0]) || row[0] <= prev || r.known === null || row[0] > r.known
          || !(row[1] === null || (fin(row[1]) && row[1] > 0))) bad();
        prev = row[0]; x.closes.set(row[0], row[1] ?? NaN);
      }
      if ((r.known === null) !== (r.closes.length === 0) || (r.known !== null && prev !== r.known)) bad();
      x.lastP = r.lastP ?? NaN; x.lastPt = r.lastPt ?? -Infinity; x.known = r.known ?? -Infinity;
      minutes.set(r.sym, x);
    }
    for (const row of d.used) {
      if (!Array.isArray(row) || row.length !== 2 || typeof row[0] !== 'string' || !row[0] || used.has(row[0]) || !time(row[1])) bad();
      used.set(row[0], row[1]);
    }
    // Check only after structural/causal validation: an incompatible future cache must never become a cold fallback.
    if (checkIdentity && d.historyId !== this.restartIdentity) throw new Error('incompatible vol-edge restart history');
    this.minutes.clear(); for (const [k, x] of minutes) this.minutes.set(k, x);
    this.used.clear(); for (const [k, x] of used) this.used.set(k, x);
    this.notBefore = d.notBefore ?? -Infinity;
    this.nextGrid = NaN; this.out = []; this.lean.clear();
  }

  skipCyclesBefore(t: number): void { this.notBefore = Math.max(this.notBefore, t); }

  /** Small durable-attempt key: price-only cursor updates do not require a synchronous disk write. */
  restartAttemptKey(): string { return JSON.stringify([this.notBefore, [...this.used]]); }

  /** Optional observer of every skip (cycle, grid instant, reason): runners and the live log; never affects decisions. */
  trace: ((cond: string, t: number, why: string) => void) | null = null;
  private D(k: string, cond = '', t = NaN): void { this.diag[k] = (this.diag[k] ?? 0) + 1; if (this.trace && cond) this.trace(cond, t, k); }
  private coin(sym: string): string { return sym.slice(7, 10); } // 'Crypto.BTC/USD' -> 'BTC'

  /** Relay prints feed the minute closes. */
  after(_st: State, u: Update): void {
    // A decoded connection transition can invalidate several books in successive updates.
    // Discard the whole staged batch before any one of those updates can hand an order out.
    if (u.u === 'conn' || u.u === 'gap') {
      if (this.out.length) this.D('transitionDecision');
      this.out = [];
      return;
    }
    if (u.u !== 'px' || !this.cfg.symbols.includes(u.sym)) return;
    let m = this.minutes.get(u.sym);
    if (!m) this.minutes.set(u.sym, (m = new MinuteCloses(this.cfg.minuteStaleMs)));
    m.add(u.p, u.pt);
  }

  /** Every grid instant g <= t is evaluated on the state as it was before t (all applied updates are older than g). */
  before(st: State, t: number): void {
    const { gridMs, gridPhaseMs } = this.cfg;
    if (Number.isNaN(this.nextGrid)) this.nextGrid = Math.floor((t - gridPhaseMs) / gridMs) * gridMs + gridPhaseMs;
    while (this.nextGrid <= t) {
      const g = this.nextGrid;
      this.nextGrid += gridMs;
      if (t - g > this.cfg.maxDecisionDelayMs) { this.D('lateGrid'); continue; }
      this.evaluate(st, g);
    }
  }

  /** What `before` decided, once; a decision not handed out within maxDecisionDelayMs of its grid instant is dropped. */
  desired(st: State, now: number, _u: Update): Wanted[] {
    if (!this.out.length) return [];
    const fresh = this.out.filter((x) => now - (x.meta?.grid ?? now) <= this.cfg.maxDecisionDelayMs);
    if (fresh.length < this.out.length) this.D('staleDecision');
    const w = fresh.filter((x) => this.handoffMatches(st, x, now));
    if (w.length < fresh.length) this.D('invalidDecision');
    this.out = [];
    return w;
  }

  /** Keep the frozen grid decision only while its inputs still describe the state we can send against.
   * A changed input drops the attempt; it never creates or recomputes a new signal at send time. */
  private handoffMatches(st: State, w: Wanted, now: number): boolean {
    const e = this.evidence.get(w), c = st.cycles.get(w.cond), cfg = this.cfg;
    if (!e || !c || c.outcome || now < c.refAt || c.obsAt - now <= cfg.minLeftS * 1000 || c.refT > now || c.ref !== e.ref) return false;
    if (st.lastSent.has(c.cond) || (st.cost.get(c.cond) ?? 0) !== 0 || (st.positions.get(c.up) ?? 0) > 0 || (st.positions.get(c.down) ?? 0) > 0) return false;
    const b = st.books.get(c.cond), px = st.pxLast(c.sym), ld = st.leadOf(c.sym);
    const by = ld && !ld.stock ? st.bybit.get(ld.key) : undefined;
    if (!b?.known || st.blind('agara', now) || !px || now - px.t > cfg.maxRelayAgeMs || st.blind('pyth', now)) return false;
    if (!by || now - by.t > cfg.maxBybitAgeMs || st.blind('bybit', now) || !Number.isFinite(px.basis)) return false;
    const bb = st.bestBid(c.cond), ba = st.bestAsk(c.cond), hist = this.minutes.get(c.sym)?.returns(now, cfg.historyMin);
    return !!bb && !!ba && hist?.M === e.minute && px.p === e.relay && by.mid === e.bybit && px.basis === e.basis
      && bb[0] === e.bid && bb[1] === e.bidSize && ba[0] === e.ask && ba[1] === e.askSize;
  }

  /** The order each open cycle would most likely send next (signed ahead by the live edge; never a decision). */
  candidates(st: State, now: number): { token: string; side: 'BUY'; price: number; size: number; tif: 'FAK' }[] {
    const res: { token: string; side: 'BUY'; price: number; size: number; tif: 'FAK' }[] = [];
    for (const [cond, l] of this.lean) {
      const c = st.cycles.get(cond);
      if (!c || this.used.has(cond) || c.outcome || now - l.t > 5000 || (c.obsAt - now) / 1000 <= this.cfg.minLeftS) continue;
      const bb = st.bestBid(cond), ba = st.bestAsk(cond);
      if (!bb || !ba) continue;
      const price = l.side === 'Up' ? ba[0] : 100 - bb[0], size = this.size(l.side === 'Up' ? ba[1] : bb[1], price);
      if (size > 0 && price >= 1 && price <= 99) res.push({ token: l.side === 'Up' ? c.up : c.down, side: 'BUY', price, size, tif: 'FAK' });
    }
    return res;
  }

  /** Order size for a displayed top of `top` shares at `price` cents, or 0 (skip): the displayed size capped at
   * maxShares; skipped below minShares (venue: 1 share) or below the venue's minimum premium (minNotionalUsd). A skip
   * does not use the cycle up. With midLo 15 the bought token's ask is above 15 c (the underdog's
   * ask is above its mid, which is >= 15), so one share always meets the $0.10 minimum; a midLo under 10 with maxShares 1
   * skips asks under 10 c rather than sending more than maxShares. */
  size(top: number, price: number): number {
    const cfg = this.cfg, s = floor2(Math.min(floor2(top), cfg.maxShares));
    if (s < cfg.minShares || s < 1) return 0;
    return (s * price) / 100 < cfg.minNotionalUsd - 1e-9 ? 0 : s;
  }

  /** Decide every eligible cycle at grid instant `now`. */
  evaluate(st: State, now: number): void {
    const cfg = this.cfg;
    for (const [cond, obsAt] of this.used) if (obsAt < now - 3_600_000) this.used.delete(cond);
    for (const [cond, l] of this.lean) if (now - l.t > 60_000) this.lean.delete(cond);
    for (const c of st.cycles.values()) {
      if (!cfg.symbols.includes(c.sym) || this.used.has(c.cond) || c.outcome) continue;
      if (c.refAt <= this.notBefore || now < c.refAt || c.obsAt - now <= cfg.minLeftS * 1000) continue;
      this.D('cand', c.cond, now);
      if (st.lastSent.has(c.cond) || (st.cost.get(c.cond) ?? 0) !== 0 || (st.positions.get(c.up) ?? 0) > 0 || (st.positions.get(c.down) ?? 0) > 0) { this.D('ours', c.cond, now); continue; } // traded before (e.g. an earlier run)
      if (c.ref === null || c.refT > now) { this.D('noRef', c.cond, now); continue; }
      const b = st.books.get(c.cond);
      if (!b || !b.known || st.blind('agara', now)) { this.D('noBook', c.cond, now); continue; }
      const bb = st.bestBid(c.cond), ba = st.bestAsk(c.cond);
      if (!bb || !ba) { this.D('oneSided', c.cond, now); continue; }
      const mid = (bb[0] + ba[0]) / 2;
      if (mid < cfg.midLo || mid > cfg.midHi) { this.D('midRange', c.cond, now); continue; }
      const px = st.pxLast(c.sym);
      if (!px || now - px.t > cfg.maxRelayAgeMs || st.blind('pyth', now)) { this.D('relayStale', c.cond, now); continue; }
      const ld = st.leadOf(c.sym), by = ld && !ld.stock ? st.bybit.get(ld.key) : undefined;
      if (!ld || !by || now - by.t > cfg.maxBybitAgeMs || st.blind('bybit', now) || !Number.isFinite(px.basis)) { this.D('bybitStale', c.cond, now); continue; }
      const T = (c.obsAt - now) / 1000;
      const z = 1e4 * Math.log(px.p / c.ref), q = ninv(mid / 100);
      if (Math.abs(q) < cfg.minAbsZ || Math.sign(q) !== Math.sign(z) || z === 0) { this.D('zSign', c.cond, now); continue; }
      const sigImp = z / (q * Math.sqrt(T));
      const hist = this.minutes.get(c.sym)?.returns(now, cfg.historyMin);
      if (!hist) { this.D('noHistory', c.cond, now); continue; }
      const coin = this.coin(c.sym), f = harFeatures(hist.r), hour = new Date(hist.M).getUTCHours();
      const sigF = Math.sqrt(harForecastVar(coin, T, f, hour, this.model)) * (this.model.scale[coin] ?? NaN);
      if (!(sigF > 0) || !Number.isFinite(sigF)) { this.D('noForecast', c.cond, now); continue; }
      const pUp = ncdf(z / (sigF * Math.sqrt(T)));
      const pUpB = ncdf((1e4 * Math.log((by.mid * px.basis) / c.ref)) / (sigF * Math.sqrt(T)));
      if (Math.abs(pUp - pUpB) > cfg.maxSourceGap) { this.D('basisDisagree', c.cond, now); continue; }
      const ratio = sigImp / sigF;
      let fav: boolean;
      if (ratio >= cfg.ratio) fav = true; else if (ratio <= 1 / cfg.ratio) fav = false; else { this.D('ratio', c.cond, now); continue; }
      const side: 'Up' | 'Down' = (q > 0) === fav ? 'Up' : 'Down';
      this.lean.set(c.cond, { side, t: now });
      const pF = side === 'Up' ? pUp : 1 - pUp;
      const ask = side === 'Up' ? ba[0] : 100 - bb[0], top = side === 'Up' ? ba[1] : bb[1];
      const edge = 100 * pF - ask;
      if (edge < cfg.edgeCents) { this.D('edge', c.cond, now); continue; }
      const size = this.size(top, ask);
      if (!(size > 0)) { this.D('tooSmall', c.cond, now); continue; } // a too-small book does not use the cycle up
      this.used.set(c.cond, c.obsAt);
      const d: VolEdgeDecision = { cond: c.cond, t: now, leftS: T, mid, side, fav, ask, top, sigImp, sigF, ratio, pF, edge, ...f, hour };
      this.decisions.push(d);
      if (this.decisions.length > 100_000) this.decisions.splice(0, 50_000);
      if (fav && cfg.side === 'underdog') { this.D('favouriteSkipped', c.cond, now); continue; }
      this.D('attempt', c.cond, now);
      const w: Wanted = {
        cond: c.cond, token: side === 'Up' ? c.up : c.down, side: 'BUY', price: ask, size, tif: 'FAK',
        tag: `vol-edge:${fav ? 'favourite' : 'underdog'}`,
        meta: { grid: now, fair: Math.round(1e4 * pF) / 100, edge: Math.round(100 * edge) / 100, ratio: Math.round(1e4 * ratio) / 1e4, sigImp: Math.round(1e4 * sigImp) / 1e4, sigF: Math.round(1e4 * sigF) / 1e4, mid, leftS: T },
      };
      this.evidence.set(w, { relay: px.p, bybit: by.mid, basis: px.basis, ref: c.ref, minute: hist.M,
        bid: bb[0], bidSize: bb[1], ask: ba[0], askSize: ba[1] });
      this.out.push(w);
    }
  }
}
