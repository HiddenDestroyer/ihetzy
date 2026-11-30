// 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
// Stale-quote taker with an "anchored" fair value:
//   fair   = Phi(ln(S/ref) / (sigma * sqrt(seconds left))), 0.5 before reference_at; S = Bybit mid x Pyth/Bybit basis
//            (crypto) or the Pyth print (stocks); sigma from the state's realised vol; ref = first of the relay print
//            at reference_at and the venue's published reference.
//   anchor = median(book mid - fair) over gridMs grid points in the window ending lagMs before the decision (defaults:
//            250 ms points over 5 s ending 0.5 s before, >= 10 points),
//            so only moves the book has not followed yet count.
//   take   a level at least X cents through fair + anchor: lift Up asks <= f - X, or buy Down at 100 - bid for bids >= f + X.
// The defaults (STALE_QUOTE_CAPPED) are illustrative: x 3, bestLevelOnly, minOrderGapMs 1000, maxCycleUsd 50. Nothing trades while the book
// is unknown, the venue feed is blind, the Pyth print is older than stalePythMs, or (crypto) Bybit is blind.
import { Phi, median } from '../math.ts';
import type { Cycle, State, Update } from '../state.ts';
import { floor2, type Strategy, type Wanted } from './types.ts';

export interface StaleQuoteConfig {
  x: number; // cents through fair
  bestLevelOnly: boolean; minOrderGapMs: number; maxCycleUsd: number; // order caps
  useBybit: boolean; anchor: boolean; stalePythMs: number;
  gridMs: number; window: number; minPoints: number; lagMs: number; // anchor grid
  minNotionalUsd: number; onTimer: boolean;
  maxShares: number; // per order; unlimited by default
  minShares: number; // skip an order smaller than this (what is left of the cycle budget, or a thin level)
  xNoLead: number; maxSharesNoLead: number; // threshold and order size for symbols without a fast exchange feed (stocks); 0 = same as x / maxShares
  sigMult: number; // scales the volatility in the fair value (above 1: the fair value reacts less to a price move)
  minLeftS: number; maxLeftS: number; // only trade with this much of the cycle left (seconds)
  stalePublishMs: number; // also refuse a Pyth print PUBLISHED longer ago than this (a late delivery of an old print); default: off
  // Stock cycles with a perpetual as fast feed (state.stockLead). The venue was observed to hold a taker order on
  // stocks ~120 ms before matching, and stock books step once a second with the relay print, so these bounds restrict
  // sending to [phaseFromMs, phaseToMs] of the wall-clock second (so an order can be matched before the next step).
  phaseFromMs: number; phaseToMs: number;
  // Stocks with a perpetual lead. 'print': value = the book's mid + fair(perp x ratio) - fair(last relay print),
  // i.e. the move we expect in the next print, added to the book's price (the anchor window absorbs part of the lead
  // on a book that steps once a second). Other symbols always use the anchor.
  valueMode: string; // 'anchor' | 'print'
  flipGapS: number; // no order on the other side of a cycle within this many seconds of our last fill there (0 = off)
  midLo: number; midHi: number; // trade only while the book's Up mid is inside [midLo, midHi] cents
  // Budget per series: no new order on a series once we have had this many fills there within seriesWindowS seconds
  // (0 = off). The count is kept in memory, so a restart starts it again from zero.
  maxFillsPerSeries: number; seriesWindowS: number;
}
export const STALE_QUOTE_CAPPED: StaleQuoteConfig = {
  x: 3, bestLevelOnly: true, minOrderGapMs: 1000, maxCycleUsd: 50, useBybit: true, anchor: true, stalePythMs: 3000,
  gridMs: 250, window: 20, minPoints: 10, lagMs: 500, minNotionalUsd: 0.1, onTimer: true, maxShares: Infinity, stalePublishMs: Infinity,
  sigMult: 1, minLeftS: 0, maxLeftS: Infinity, xNoLead: 0, maxSharesNoLead: 0,
  phaseFromMs: 0, phaseToMs: 1000, minShares: 0, valueMode: 'anchor', flipGapS: 0, midLo: 0, midHi: 100,
  maxFillsPerSeries: 0, seriesWindowS: 28_800,
};

/** Fair value of Up in [0, 1] at `now`, or NaN when an input is missing or stale. */
export function fairValue(st: State, c: Cycle, now: number, cfg: Pick<StaleQuoteConfig, 'useBybit' | 'stalePythMs'> & { stalePublishMs?: number; sigMult?: number }): number {
  const left = (c.obsAt - now) / 1000;
  if (!(left > 0)) return NaN;
  if (now < c.refAt) return 0.5;
  if (c.ref === null || now < c.refT) return NaN;
  const px = st.pxLast(c.sym);
  if (!px || now - px.t > cfg.stalePythMs || now - px.pt > (cfg.stalePublishMs ?? Infinity) || st.feeds.pyth.down || !Number.isFinite(px.sig)) return NaN;
  let S = px.p;
  const ld = cfg.useBybit ? st.leadOf(c.sym) : undefined;
  if (ld) {
    if (ld.stock) {
      const m = st.leadMid(ld, now);
      if (!(m > 0) || !(now - px.bt <= st.cfg.stockBasisMaxAgeMs)) return NaN; // no valid perp quote or no fresh ratio: no value, never the relay alone
      S = m * px.basis;
    } else {
      const by = st.bybit.get(ld.key);
      if (!by || st.blind(ld.src, now)) return NaN;
      S = by.mid * px.basis;
    }
  }
  if (!Number.isFinite(S)) return NaN;
  return Phi(Math.log(S / c.ref) / (px.sig * (cfg.sigMult ?? 1) * Math.sqrt(Math.max(left, 1e-9))));
}

interface Grid { t0: number; obsAt: number; devs: number[] }

export class StaleQuote implements Strategy {
  readonly name = 'stale-quote';
  readonly cfg: StaleQuoteConfig;
  private grids = new Map<string, Grid>(); // active cycles (first book seen, before observe_at)
  private fillsSeen = 0; private seriesFillT = new Map<string, number[]>(); // series -> times of our fills inside the window

  /** Our fills on a series within the last seriesWindowS seconds. */
  seriesFills(st: State, series: string, now: number): number {
    for (; this.fillsSeen < st.fills.length; this.fillsSeen++) {
      const f = st.fills[this.fillsSeen], s = st.cycles.get(f.cond)?.series;
      if (s !== undefined) (this.seriesFillT.get(s) ?? this.seriesFillT.set(s, []).get(s)!).push(f.t);
    }
    const v = this.seriesFillT.get(series);
    if (!v) return 0;
    while (v.length && v[0] < now - this.cfg.seriesWindowS * 1000) v.shift();
    return v.length;
  }

  constructor(cfg: Partial<StaleQuoteConfig> = {}) { this.cfg = { ...STALE_QUOTE_CAPPED, ...cfg }; if (this.cfg.maxShares === null) this.cfg.maxShares = Infinity; if (this.cfg.maxLeftS === null) this.cfg.maxLeftS = Infinity; if (this.cfg.stalePublishMs === null) this.cfg.stalePublishMs = Infinity; }

  before(st: State, t: number): void {
    if (!this.cfg.anchor) return;
    const { gridMs } = this.cfg;
    for (const [cond, g] of this.grids) {
      const c = st.cycles.get(cond)!;
      for (let gt = g.t0 + g.devs.length * gridMs; gt < t && gt < g.obsAt; gt = g.t0 + g.devs.length * gridMs) {
        g.devs.push(gt < c.refAt ? NaN : st.mid(cond) - 100 * this.fv(st, c, gt));
      }
    }
  }

  after(st: State, u: Update): void {
    if (u.u === 'book') {
      const cond = st.tokenCond.get(u.token), c = cond ? st.cycles.get(cond) : undefined;
      if (c && c.firstBookT !== null && !this.grids.has(c.cond) && u.t < c.obsAt) this.grids.set(c.cond, { t0: c.firstBookT, obsAt: c.obsAt, devs: [] });
    }
    for (const [cond, g] of this.grids) if (u.t >= g.obsAt) this.grids.delete(cond);
  }

  /** The book's recent offset from fair (cents): median(mid - fair) over the grid window ending lagMs before `now`. */
  anchorOffset(cond: string, now: number): number {
    const g = this.grids.get(cond);
    if (!g) return NaN;
    const k = Math.floor((now - this.cfg.lagMs - g.t0) / this.cfg.gridMs);
    if (k < 0 || k >= g.devs.length) return NaN;
    const v = g.devs.slice(Math.max(0, k - this.cfg.window + 1), k + 1).filter(Number.isFinite);
    return v.length >= this.cfg.minPoints ? median(v) : NaN;
  }

  /** Fair value of Up in [0,1]: the single boundary-print model. */
  fv(st: State, c: Cycle, now: number): number {
    return fairValue(st, c, now, this.cfg);
  }

  /** Decision value in cents (fair + anchor, clipped to [0, 100]) or NaN. */
  value(st: State, c: Cycle, now: number): number {
    if (this.cfg.valueMode === 'print' && this.cfg.useBybit && st.leadOf(c.sym)?.stock) {
      const fp = fairValue(st, c, now, this.cfg), px = st.pxLast(c.sym), left = (c.obsAt - now) / 1000;
      if (!Number.isFinite(fp) || !px || c.ref === null || now < c.refAt || !(left > 0)) return NaN; // fp is NaN on any stale or missing input
      const fl = Phi(Math.log(px.p / c.ref) / (px.sig * this.cfg.sigMult * Math.sqrt(left))); // what the book priced: the last print
      return Math.min(100, Math.max(0, st.mid(c.cond) + 100 * (fp - fl))); // NaN while the book is one-sided
    }
    let f = this.fv(st, c, now);
    if (this.cfg.anchor) f = Math.min(1, Math.max(0, f + this.anchorOffset(c.cond, now) / 100));
    return 100 * f;
  }

  /** True when the symbol has a fast exchange feed (crypto); stocks only have the venue's price relay. */
  private hasLead(st: State, sym: string): boolean { return this.cfg.useBybit && !!st.leadOf(sym); }

  /** Limit price (the bought token's cents) and size for taking `take` (Up-space levels of `side`). */
  private sized(take: [number, number][], side: 'asks' | 'bids', risk: number, lead = true): { price: number; size: number } {
    const cfg = this.cfg, worst = take[take.length - 1][0], maxShares = !lead && cfg.maxSharesNoLead > 0 ? cfg.maxSharesNoLead : cfg.maxShares;
    const perShare = Math.max(0.01, (side === 'asks' ? worst : 100 - worst) / 100);
    return { price: side === 'asks' ? worst : 100 - worst, size: floor2(Math.min(take.reduce((a, [, s]) => a + s, 0), (cfg.maxCycleUsd - risk) / perShare, maxShares)) };
  }

  /**
   * The orders `desired` would send if the best level on either side of each cycle became stale right now (best level
   * only). Not a decision and never logged: the live edge signs these ahead of time so a signal only has to send.
   */
  candidates(st: State, now: number): { token: string; side: 'BUY'; price: number; size: number; tif: 'FAK' }[] {
    const cfg = this.cfg, out: { token: string; side: 'BUY'; price: number; size: number; tif: 'FAK' }[] = [];
    if (!cfg.bestLevelOnly) return out;
    for (const cond of this.grids.keys()) {
      const c = st.cycles.get(cond);
      if (!c || c.outcome || c.firstBookT === null || now >= c.obsAt || !st.books.get(cond)?.known) continue;
      const risk = Math.max(0, st.cost.get(cond) ?? 0) + st.pendingUsd(cond);
      if (risk >= cfg.maxCycleUsd) continue;
      for (const side of ['asks', 'bids'] as const) {
        const top = st.levels(cond, side)[0];
        if (!top) continue;
        const { price, size } = this.sized([top], side, risk, this.hasLead(st, c.sym));
        if (price >= 1 && price <= 99 && (size * price) / 100 >= cfg.minNotionalUsd) out.push({ token: side === 'asks' ? c.up : c.down, side: 'BUY', price, size, tif: 'FAK' });
      }
    }
    return out;
  }

  desired(st: State, now: number, u: Update): Wanted[] {
    const cfg = this.cfg, out: Wanted[] = [];
    let conds: Iterable<string>;
    if (u.u === 'book') conds = [st.tokenCond.get(u.token) ?? ''];
    else if (u.u === 'px') conds = [...this.grids.keys()].filter((k) => st.cycles.get(k)!.sym === u.sym);
    else if (u.u === 'bybit' && cfg.useBybit) conds = [...this.grids.keys()].filter((k) => st.leadOf(st.cycles.get(k)!.sym)?.key === u.sym);
    else if (u.u === 'timer' && cfg.onTimer) conds = [...this.grids.keys()];
    else return out;
    for (const cond of conds) {
      const c = st.cycles.get(cond);
      if (!c || c.outcome || c.firstBookT === null || now < c.firstBookT || now >= c.obsAt) continue;
      if (!st.books.get(cond)?.known || st.blind('agara', now)) continue;
      const left = (c.obsAt - now) / 1000;
      if (left < cfg.minLeftS || left > cfg.maxLeftS) continue;
      if (!st.cfg.bybitOf[c.sym]) { const ph = now % 1000; if (ph < cfg.phaseFromMs || ph > cfg.phaseToMs) continue; }
      if (cfg.maxFillsPerSeries > 0 && this.seriesFills(st, c.series, now) >= cfg.maxFillsPerSeries) continue;
      const f = this.value(st, c, now);
      if (!Number.isFinite(f)) continue;
      if (cfg.midLo > 0 || cfg.midHi < 100) { const m = st.mid(cond); if (!(m >= cfg.midLo && m <= cfg.midHi)) continue; }
      const flipBlocked = cfg.flipGapS > 0 && now - (st.lastFillT.get(cond) ?? -Infinity) < cfg.flipGapS * 1000;
      const lead = this.hasLead(st, c.sym), x = !lead && cfg.xNoLead > 0 ? cfg.xNoLead : cfg.x;
      if (now - (st.lastSent.get(cond) ?? -Infinity) < cfg.minOrderGapMs) continue;
      const risk = Math.max(0, st.cost.get(cond) ?? 0) + st.pendingUsd(cond);
      if (risk >= cfg.maxCycleUsd) continue;
      for (const side of ['asks', 'bids'] as const) {
        if (flipBlocked && (st.positions.get(side === 'asks' ? c.down : c.up) ?? 0) > 0) continue; // we just bought the other side
        const lv = st.levels(cond, side).filter(([p]) => (side === 'asks' ? p <= f - x : p >= f + x));
        if (!lv.length) continue;
        const take = cfg.bestLevelOnly ? lv.slice(0, 1) : lv;
        const { price, size } = this.sized(take, side, risk, lead);
        if ((size * price) / 100 >= cfg.minNotionalUsd && size >= cfg.minShares) {
          out.push({ cond, token: side === 'asks' ? c.up : c.down, side: 'BUY', price, size, tif: 'FAK', tag: `stale-quote:${side === 'asks' ? 'lift-up-ask' : 'hit-up-bid'}`, meta: { fair: f, x } });
        }
        break;
      }
    }
    return out;
  }
}
