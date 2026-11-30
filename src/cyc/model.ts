// 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
// Pricing and quote rules of the cycle maker (src/cyc/run.ts): pure functions, no clock, no network.
//
// A cycle is one rolling Up/Down market: Up wins when the venue's Pyth relay price at `obsAt` is at or above the price
// at `refAt` (the "price to beat"). Fair P(Up) = Phi(ln(S / ref) / (sig * sqrt(seconds left))) with sig the realized
// volatility of the relay prints per sqrt-second (the taker's formula, src/sm/strategy/stale-quote.ts).
//
// Prices are whole cents ("ticks") of the Up outcome unless a name says otherwise. Every order is a BUY: a bid is a
// BUY of Up at the bid price, an ask at `a` is a BUY of Down at 100 - a (the venue's Up book mirrors it as an ask).
import { Phi, phi } from '../sm/math.ts';

export interface Cycle {
  cond: string; // condition id (lower case)
  marketId: string;
  series: string; // display.series_slug
  title: string;
  sym: string; // Pyth relay symbol, e.g. Crypto.BNB/USD, Equity.US.NVDA/USD
  up: string; // token ids
  down: string;
  refAt: number; // ms
  obsAt: number; // ms
  ref: number; // price to beat
}

export interface QuoteCfg {
  levels: number; // levels per side
  stepTicks: number; // distance between levels; levels sit on the grid of multiples of it
  shares: number; // shares per level
  sideUsd: number; // most a full sweep of one side may cost, USD
  pinTails?: boolean; // a side with no level inside the tick limits (fair near 0 or 100) rests one 1-cent bid instead
  minHalfTicks: number; // the nearest level is at least this far from fair
  kHalf: number; // ... and at least kHalf x (ticks fair moves in one second, 1 sd)
  maxHalfTicks: number;
  minSafeTicks: number; // a resting level closer to fair than this is cancelled at once
  kSafe: number; // ... or closer than kSafe x (ticks per second)
  minTick: number; // no order below this price of its own token
  maxTick: number; // ... or above
  minNotional: number; // venue minimum per order, USD
}

export interface SeriesRule {
  cryptoCycleSeconds: number[]; // crypto series are quoted only at these cycle lengths
  excludeSeries: string[]; // series slugs never quoted
}

const num = (x: unknown): number => (typeof x === 'number' ? x : typeof x === 'string' && x.trim() !== '' ? Number(x) : NaN);
const isObj = (x: unknown): x is Record<string, any> => !!x && typeof x === 'object' && !Array.isArray(x);

/** A venue market row (GET /api/v1/markets) as a cycle, or null when it is not a live, orderable Up/Down cycle with a
 * known price to beat on a 1-cent grid. */
export function parseCycle(raw: unknown): Cycle | null {
  if (!isObj(raw) || !isObj(raw.display)) return null;
  const d = raw.display;
  if (typeof d.series_slug !== 'string' || !d.series_slug || typeof d.pyth_pro_symbol !== 'string' || !d.pyth_pro_symbol) return null;
  if (raw.state !== 'ACTIVE' || raw.is_accepting_orders !== true || raw.halted_at) return null;
  const refAt = Date.parse(String(d.reference_at)), obsAt = Date.parse(String(d.observe_at));
  const ref = num(d.reference_price);
  if (!Number.isFinite(refAt) || !Number.isFinite(obsAt) || obsAt <= refAt || !(ref > 0)) return null;
  const e = raw.engine_config;
  if (!isObj(e) || e.tick_size !== 1 || e.price_scale !== 100 || e.min_price !== 1 || e.max_price !== 99) return null;
  // exactly two outcomes, labelled Up (index 0) and Down (index 1): nothing else is an Up/Down cycle
  const outs: unknown[] = Array.isArray(raw.outcomes) ? raw.outcomes : [];
  if (outs.length !== 2) return null;
  const tok = (i: number, label: string) => outs.map((o) => (isObj(o) && o.index === i && typeof o.token_id === 'string' && String(o.label).toLowerCase() === label ? o.token_id : null)).find((x) => x);
  const up = tok(0, 'up'), down = tok(1, 'down');
  if (!up || !down || up === down || typeof raw.condition_id !== 'string' || typeof raw.id !== 'string') return null;
  return { cond: raw.condition_id.toLowerCase(), marketId: raw.id, series: d.series_slug, title: String(raw.question ?? d.series_slug), sym: d.pyth_pro_symbol, up, down, refAt, obsAt, ref };
}

/** Whether the configured rule covers this cycle: every stock / commodity series except the excluded ones; crypto only
 * at the listed cycle lengths. */
export function eligible(c: Cycle, r: SeriesRule): boolean {
  if (r.excludeSeries.includes(c.series)) return false;
  if (!c.sym.startsWith('Crypto.')) return true;
  const len = (c.obsAt - c.refAt) / 1000;
  return r.cryptoCycleSeconds.some((s) => Math.abs(len - s) <= 0.05 * s);
}

/**
 * Realized volatility of a relay symbol per sqrt-second: mean of squared log returns over `h` prints divided by their
 * time, over the last `n` such returns, shrunk towards `prior` with the weight of `n0` returns and never below
 * `floor` x prior (a relay that repeats one price, as stocks do in quiet minutes, must not send the fair to 0 or 1).
 */
export class Vol {
  private pts: { t: number; lp: number }[] = [];
  private win: number[] = [];
  private sum = 0;
  private prior: number;
  private o: { h: number; n: number; n0: number; floor: number };
  constructor(prior: number, o: Partial<{ h: number; n: number; n0: number; floor: number }> = {}) {
    this.prior = prior;
    this.o = { h: 10, n: 600, n0: 120, floor: 0.5, ...o };
  }
  /** One relay print (publish time in ms). Prints not newer than the last are ignored. */
  add(t: number, price: number): void {
    if (!(price > 0) || !Number.isFinite(t)) return;
    const last = this.pts[this.pts.length - 1];
    if (last && t <= last.t) return;
    this.pts.push({ t, lp: Math.log(price) });
    if (this.pts.length > this.o.h + 1) this.pts.shift();
    if (this.pts.length <= this.o.h) return;
    const a = this.pts[0]!, b = this.pts[this.pts.length - 1]!;
    const dt = (b.t - a.t) / 1000;
    if (!(dt > 0) || dt > 3 * this.o.h) return; // a gap in the feed: not a return over h seconds
    const v = (b.lp - a.lp) ** 2 / dt;
    this.win.push(v);
    this.sum += v;
    if (this.win.length > this.o.n) this.sum -= this.win.shift()!;
  }
  get samples(): number { return this.win.length; }
  sig(): number {
    const { n0, floor } = this.o;
    const v = (Math.max(0, this.sum) + n0 * this.prior ** 2) / (this.win.length + n0);
    return Math.max(Math.sqrt(v), floor * this.prior);
  }
}

export interface FairOut {
  p: number; // P(Up), 0..1
  d: number; // standardized distance of the price from the price to beat
  move: number; // ticks the fair moves for a one-sd price move over one second
}

/** Fair P(Up) with `left` seconds to the observe time. A tie resolves Up. */
export function fair(price: number, ref: number, sig: number, left: number): FairOut {
  if (!(price > 0) || !(ref > 0) || !(sig > 0)) return { p: NaN, d: NaN, move: NaN };
  if (left <= 0) return { p: price >= ref ? 1 : 0, d: price >= ref ? Infinity : -Infinity, move: 0 };
  const sd = sig * Math.sqrt(left);
  const d = Math.log(price / ref) / sd;
  return { p: Phi(d), d, move: (100 * phi(d)) / Math.sqrt(left) };
}

export interface Want { token: 'up' | 'down'; price: number; size: number } // price in the token's own cents

export interface Ladder {
  want: Want[];
  half: number; // ticks from fair to the nearest level allowed
  safe: number; // ticks from fair below which a resting level is pulled
}

/**
 * The levels wanted now. `foreign` is the best resting bid / ask of anyone else in Up cents, when known: every order
 * is post-only, so a bid stays under a foreign ask and an ask above a foreign bid.
 */
export function ladder(f: FairOut, q: QuoteCfg, foreign: { bid?: number; ask?: number } = {}): Ladder {
  const half = Math.min(q.maxHalfTicks, Math.max(q.minHalfTicks, q.kHalf * f.move));
  const safe = Math.min(half - 0.5, Math.max(q.minSafeTicks, q.kSafe * f.move));
  const want: Want[] = [];
  if (!Number.isFinite(f.p)) return { want, half, safe };
  const c = 100 * f.p;
  const step = Math.max(1, Math.floor(q.stepTicks));
  let bid = Math.floor((c - half + 1e-9) / step) * step;
  let ask = Math.ceil((c + half - 1e-9) / step) * step;
  if (foreign.ask !== undefined) while (bid >= foreign.ask) bid -= step;
  if (foreign.bid !== undefined) while (ask <= foreign.bid) ask += step;
  const side = (token: 'up' | 'down', first: number) => {
    let usd = 0;
    for (let k = 0; k < q.levels; k++) {
      const price = first - k * step; // the token's own price falls as the level moves away from fair
      if (price < q.minTick || price > q.maxTick) continue;
      // a cheap level carries the shares the venue's minimum order value needs (5 shares at 2 cents)
      const size = Math.max(q.shares, Math.ceil((q.minNotional * 100) / price - 1e-9));
      const cost = (size * price) / 100;
      if (usd + cost > q.sideUsd + 1e-9) break;
      usd += cost;
      want.push({ token, price, size });
    }
  };
  side('up', bid);
  side('down', 100 - ask);
  // Fair close to 0 or 100: the cheap token has no level inside the limits, and the venue's page then shows no
  // price for the likely outcome. One bid at 1 cent for the cheap token (an offer of the other at 99) keeps both
  // sides on the page; it costs the minimum order value if it fills.
  if (q.pinTails) {
    const pin = (token: 'up' | 'down') => want.push({ token, price: 1, size: Math.ceil(q.minNotional * 100 - 1e-9) });
    if (!want.some((w) => w.token === 'up') && c < 50 && !(foreign.ask !== undefined && foreign.ask <= 1)) pin('up');
    if (!want.some((w) => w.token === 'down') && c > 50 && !(foreign.bid !== undefined && foreign.bid >= 99)) pin('down');
  }
  return { want, half, safe };
}

/** The levels a cycle that already holds shares may still rest: per token, nearest level first, as long as their
 * cost fits in `room` (what that token may still cost). A level that does not fit ends its side. */
export function trim(want: Want[], room: { up: number; down: number }): Want[] {
  const used = { up: 0, down: 0 }, open = { up: true, down: true };
  const out: Want[] = [];
  for (const w of want) {
    const cost = (w.size * w.price) / 100;
    if (!open[w.token] || used[w.token] + cost > room[w.token] + 1e-9) { open[w.token] = false; continue; }
    used[w.token] += cost;
    out.push(w);
  }
  return out;
}

/** A resting BUY is unsafe when fair came closer to it than `safe` ticks (or passed it). */
export function unsafe(token: 'up' | 'down', price: number, f: FairOut, safe: number): boolean {
  if (!Number.isFinite(f.p)) return true;
  if (price <= 1) return false; // a 1-cent bid cannot be too close to fair: there is no lower price
  const c = 100 * f.p;
  return token === 'up' ? price > c - safe : 100 - price < c + safe;
}

/** What a position pays against what it cost, given the last relay price at or before the observe time. */
export function settle(up: number, down: number, cost: number, closePx: number, ref: number): { outcome: 'Up' | 'Down'; pnl: number } {
  const outcome = closePx >= ref ? 'Up' : 'Down';
  return { outcome, pnl: (outcome === 'Up' ? up : down) - cost };
}
