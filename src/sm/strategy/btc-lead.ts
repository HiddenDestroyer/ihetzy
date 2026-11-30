// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
// BTC-lead taker on the crypto Up/Down cycles. The idea: an ETH or SOL cycle's book reprices when ETH or SOL moves on
// Bybit, and BTC often moves first. On a change of BTC's Bybit mid:
//   r       = 10^4 ln(BTC mid now / BTC mid windowMs ago)                         (bp, receive times)
//   trigger |r| >= minSourceBp, and the target (ETH / SOL) quiet: |10^4 ln(target mid now / target mid windowMs ago)|
//           <= quietBp, its last frame at most maxFrameAgeMs old
//   move    = beta(target) x r: the target's predicted move over a short horizon (illustrative no-intercept betas)
//   fair    = Phi(z + move / 10^4 / scale) with z = ln(S / ref) / scale, scale = sigma sqrt(seconds left), S = target
//           Bybit mid x Pyth/Bybit basis: the State model (stale-quote's fairValue) after the predicted move
//   take    |fair - Phi(z)| >= hurdleC cents: buy the predicted side (Up at the best ask, Down at 100 - best bid), all
//           displayed shares of that level (capped by maxShares), fill-and-kill.
//   sweep   (sweepC > 0) the order may also take the levels up to sweepC cents behind the best price,
//           each only while the predicted fair change minus that level's extra cents is still >= hurdleC: its limit
//           is the price of the last level it takes, its size all shares displayed up to there (capped by maxShares).
// Each cycle needs >= minLeftS seconds left, bid >= minBid, ask <= maxAsk, a known book at most maxBookAgeMs old, a
// fresh relay (received and published within stalePythMs), no blind feed, and no decision on it in the last cooldownMs.
// Trigger spacing: a trigger is considered only once per rowCooldownMs per target, and the cooldown is armed by any BTC
// move of at least rowArmBp in which the target had not already moved the same way by more than quietBp; decisions
// use receive times only.
// Only state as of the update is read; the strategy is deterministic. The risk gate (machine.ts) still has the last word.
//
// Sibling rules: the same recipe with another source coin. `betas` (Bybit
// target symbol -> beta) replaces ethBeta / solBeta and `name` sets the strategy name and tag prefix, so one instance
// runs per source: "eth-lead" (ETH moves first: SOL and BTC cycles) and "sol-lead" (SOL first: BTC and ETH cycles).
// A BTC cycle is repriced from BTC's own Bybit quote, so a lead into BTC only fires while BTC itself is still quiet.
import { Phi } from '../math.ts';
import type { State, Update } from '../state.ts';
import { floor2, type Strategy, type Wanted } from './types.ts';

export interface BtcLeadConfig {
  source: string; // Bybit symbol whose move leads
  ethBeta: number; solBeta: number; // no-intercept betas of the target's short-horizon move on the source's move (0 = target off)
  windowMs: number; // past window of both returns
  minSourceBp: number; // |source return| that triggers
  quietBp: number; // |target return| over the same window that still counts as quiet
  maxFrameAgeMs: number; // a quote (now, and windowMs ago) counts only if a frame of it arrived at most this long before
  rowCooldownMs: number; rowArmBp: number; // trigger spacing (see above); rowCooldownMs 0 = off
  hurdleC: number; // predicted fair change, cents, through which we take
  cooldownMs: number; // per cycle, from each decision
  minLeftS: number; minBid: number; maxAsk: number; maxBookAgeMs: number; stalePythMs: number;
  maxShares: number; // per order; default: all displayed shares
  sweepC: number; // cents behind the best price an order may also take (0 = the best level only)
  deepHurdleC?: number; // bar for the levels behind the best one (predicted change minus their extra cents); default hurdleC
  minShares: number; // skip an order smaller than this
  betas?: Record<string, number>; // Bybit target symbol -> beta; when set it replaces ethBeta / solBeta (any ordered pair)
  name?: string; // strategy name and tag prefix (default "btc-lead")
}
/** Illustrative defaults (round numbers, not fitted): fit your own betas and choose your own thresholds on your own data. */
export const BTC_LEAD_FROZEN: BtcLeadConfig = {
  source: 'BTCUSDT', ethBeta: 1.0, solBeta: 0.8,
  windowMs: 100, minSourceBp: 3, quietBp: 0.5, maxFrameAgeMs: 1000, rowCooldownMs: 500, rowArmBp: 1,
  hurdleC: 4, cooldownMs: 30_000, minLeftS: 30, minBid: 5, maxAsk: 95, maxBookAgeMs: 2000, stalePythMs: 2000,
  maxShares: Infinity, minShares: 0, sweepC: 0,
};

/** Illustrative source and betas of the sibling rules (round numbers, not fitted; same recipe as btc-lead). Fit your
 * own betas on your own data before using them. */
export const LEAD_PRESETS: Record<string, { source: string; betas: Record<string, number> }> = {
  'eth-lead': { source: 'ETHUSDT', betas: { SOLUSDT: 0.8, BTCUSDT: 0.5 } },
  'sol-lead': { source: 'SOLUSDT', betas: { BTCUSDT: 0.4, ETHUSDT: 0.5 } },
};

const bp = (a: number, b: number) => 1e4 * Math.log(a / b);
type Cand = { token: string; side: 'BUY'; price: number; size: number; tif: 'FAK' };

export class BtcLead implements Strategy {
  readonly name: string;
  readonly cfg: BtcLeadConfig;
  private targets: [string, number, string][]; // [Bybit symbol, beta, Pyth symbol]
  private active = new Set<string>(); // cycles of a target symbol not yet observed
  private lastRow = new Map<string, number>(); // target -> time of the last trigger event row
  private lastDecision = new Map<string, number>(); // cond -> time of our last decision there

  constructor(cfg: Partial<BtcLeadConfig> = {}) {
    this.cfg = { ...BTC_LEAD_FROZEN, ...cfg };
    if (this.cfg.maxShares === null) this.cfg.maxShares = Infinity; // JSON has no Infinity
    this.name = this.cfg.name ?? 'btc-lead';
    const betas: [string, number][] = this.cfg.betas ? Object.entries(this.cfg.betas) : [['ETHUSDT', this.cfg.ethBeta], ['SOLUSDT', this.cfg.solBeta]];
    this.targets = betas.filter(([sym, b]) => sym !== this.cfg.source && b > 0).map(([s, b]) => [s, b, '']);
  }

  after(st: State, u: Update): void {
    if (u.u !== 'cycle') return;
    for (const x of this.targets) x[2] ||= Object.entries(st.cfg.bybitOf).find(([, by]) => by === x[0])?.[0] ?? ''; // its Pyth symbol
    if (u.obsAt > u.t && this.targets.some((x) => x[2] === u.sym)) this.active.add(u.cond);
  }

  /** The cycles of `pyth` we could trade at `now` (static checks only), with their book and fair-value inputs. */
  private *eligible(st: State, pyth: string, now: number): Generator<{ cond: string; up: string; down: string; z: number; scale: number; bid: [number, number]; ask: [number, number] }> {
    const cfg = this.cfg, px = st.pxLast(pyth), by = st.bybit.get(st.cfg.bybitOf[pyth] ?? '');
    if (!px || now - px.t > cfg.stalePythMs || now - px.pt > cfg.stalePythMs || !(px.sig > 0) || !Number.isFinite(px.basis) || !by) return;
    if (st.blind('agara', now) || st.blind('pyth', now) || st.blind('bybit', now)) return;
    for (const cond of this.active) {
      const c = st.cycles.get(cond);
      if (!c || c.obsAt <= now) { if (!c || c.obsAt < now) this.active.delete(cond); continue; }
      if (c.sym !== pyth || c.outcome || c.ref === null || c.refT > now || now < c.refAt) continue;
      const b = st.books.get(cond);
      if (!b?.known || now - b.t > cfg.maxBookAgeMs) continue;
      const bid = st.bestBid(cond), ask = st.bestAsk(cond), left = (c.obsAt - now) / 1000;
      if (!bid || !ask || ask[0] <= bid[0] || left < cfg.minLeftS || bid[0] < cfg.minBid || ask[0] > cfg.maxAsk) continue;
      const scale = px.sig * Math.sqrt(left), z = Math.log((by.mid * px.basis) / c.ref) / scale;
      if (!Number.isFinite(z) || !(scale > 0)) continue;
      yield { cond, up: c.up, down: c.down, z, scale, bid, ask };
    }
  }

  private scale = 1; // the machine's size factor (State.sizeScale), read at each decision
  private size(displayed: number): number { return floor2(Math.min(displayed, this.cfg.maxShares * this.scale)); }

  /** The orders one side of a cycle could become, shallowest first: [limit price, size, extra cents over the best
   * price]. The first takes the best level only; with sweepC > 0 each further one also takes the next level behind
   * it, while that level is within sweepC cents, its price is valid and maxShares is not yet reached. */
  private reach(st: State, cond: string, up: boolean, best: [number, number]): [number, number, number][] {
    this.scale = st.sizeScale;
    const first: [number, number, number] = [up ? best[0] : 100 - best[0], this.size(best[1]), 0];
    if (!(this.cfg.sweepC > 0)) return [first];
    const out = [first];
    let sum = best[1];
    for (const [p, x] of st.levels(cond, up ? 'asks' : 'bids')) {
      const gap = up ? p - best[0] : best[0] - p, price = up ? p : 100 - p;
      if (!(gap > 0)) continue; // the best level itself (or a crossed leftover): already counted
      if (gap > this.cfg.sweepC + 1e-9 || !(price >= 1 && price <= 99) || !(x > 0) || this.size(sum) >= this.size(this.cfg.maxShares)) break;
      sum += x;
      const size = this.size(sum);
      if (size > out[out.length - 1][1]) out.push([price, size, gap]);
    }
    return out;
  }

  desired(st: State, now: number, u: Update): Wanted[] {
    const cfg = this.cfg, out: Wanted[] = [];
    this.scale = st.sizeScale;
    if (u.u !== 'bybit' || u.sym !== cfg.source || st.blind('bybit', now)) return out;
    const src = st.bybit.get(cfg.source)?.frames;
    if (!src || src.length < 2 || src[src.length - 1][0] !== u.t) return out;
    const mid = src[src.length - 1][1];
    if (mid === src[src.length - 2][1]) return out; // the mid did not change
    const r = bp(mid, st.frameMid(cfg.source, now - cfg.windowMs, cfg.maxFrameAgeMs));
    if (!Number.isFinite(r) || Math.abs(r) < Math.min(cfg.rowArmBp, cfg.minSourceBp)) return out;
    for (const [target, beta, pyth] of this.targets) {
      const tf = st.bybit.get(target)?.frames, last = tf?.[tf.length - 1];
      if (!last || now - last[0] > cfg.maxFrameAgeMs) continue;
      const tr = bp(last[1], st.frameMid(target, now - cfg.windowMs, cfg.maxFrameAgeMs));
      if (!Number.isFinite(tr) || Math.sign(r) * tr > cfg.quietBp) continue; // the target already moved with the source
      if (cfg.rowCooldownMs > 0) {
        if (now - (this.lastRow.get(target) ?? -Infinity) < cfg.rowCooldownMs) continue;
        this.lastRow.set(target, now);
      }
      if (Math.abs(r) < cfg.minSourceBp || Math.abs(tr) > cfg.quietBp || !pyth) continue;
      const move = beta * r;
      if (!Number.isFinite(move) || move === 0) continue;
      for (const e of this.eligible(st, pyth, now)) {
        const old = 100 * Phi(e.z), fair = 100 * Phi(e.z + move / 1e4 / e.scale), delta = fair - old, up = delta > 0;
        const lv = up ? e.ask : e.bid;
        let [price, size] = [up ? lv[0] : 100 - lv[0], this.size(lv[1])];
        if (!(size > 0) || Math.abs(delta) < cfg.hurdleC) continue;
        // deeper levels only while the predicted change still clears the hurdle after their extra cents
        if (cfg.sweepC > 0) for (const [p, x, gap] of this.reach(st, e.cond, up, lv)) if (Math.abs(delta) - gap >= (cfg.deepHurdleC ?? cfg.hurdleC)) [price, size] = [p, x];
        if (now - (this.lastDecision.get(e.cond) ?? -Infinity) < cfg.cooldownMs) continue;
        this.lastDecision.set(e.cond, now);
        if (size < cfg.minShares) continue;
        out.push({ cond: e.cond, token: up ? e.up : e.down, side: 'BUY', price, size, tif: 'FAK', tag: `${this.name}:${up ? 'up' : 'down'}`,
          meta: { fair: up ? fair : 100 - fair, oldFair: up ? old : 100 - old, delta: Math.abs(delta), moveBp: move, sourceBp: r, targetBp: tr } });
      }
    }
    return out;
  }

  /** What `desired` would send if BTC moved enough right now: both sides' reachable cumulative sizes and limits for every eligible target cycle
   * out of its cooldown. Not a decision and never logged: the live edge signs these ahead of time. */
  candidates(st: State, now: number): Cand[] {
    const out: Cand[] = [];
    this.scale = st.sizeScale;
    for (const [, , pyth] of this.targets) {
      if (!pyth) continue;
      for (const e of this.eligible(st, pyth, now)) {
        if (now - (this.lastDecision.get(e.cond) ?? -Infinity) < this.cfg.cooldownMs) continue;
        for (const [token, up, lv] of [[e.up, true, e.ask], [e.down, false, e.bid]] as const) {
          for (const [price, size] of this.reach(st, e.cond, up, lv)) {
            if (price >= 1 && price <= 99 && size > 0 && size >= this.cfg.minShares) out.push({ token, side: 'BUY', price, size, tif: 'FAK' });
          }
        }
      }
    }
    return out;
  }
}
