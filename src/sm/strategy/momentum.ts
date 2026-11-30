// free signals: https://194-242-56-10.sslip.io/m/gh
// Bybit-perp momentum taker with its own exits: a port of an earlier Python taker's momentum rule (signal, entries,
// exits and the risk checks that applied to it). MOMENTUM_DEFAULTS holds illustrative defaults (round numbers, not
// fitted or tuned to anything); the formulas below quote them by name, with the default in brackets.
//   On every Bybit mid of an asset: dx = Bybit move over lookbackMs [1 s] (bp, |dx| >= minDxBp [2]). For each cycle of
//   that asset with minSecondsLeft..maxSecondsLeft [60-240 s] left, a two-sided book (spread <= maxSpreadCents [4c],
//   mid in (1, 99)) and the book mid lookbackMs ago:
//     cpb = 100 phi(invPhi(mid/100)) / (sigmaMult longVol sqrt(left/10));  rem = response dx cpb - (mid - mid then)
//     rem > 0: buy Up at the ask, edge = mid + rem - ask; else buy Down at 100 - bid, edge = (100 - mid) - rem - price.
//   Enter (FAK, limit price + limitSlipCents [3c], <= maxShares [10], <= maxOrderUsd [$5], best level's size) if
//   edge >= minEdgeCents [8c] (choppyMinEdgeCents [10c] unless the 1-h regime vol <= calmMaxVolBp [2 bp]) and price in
//   [minAskCents, maxAskCents] [10, 40]. Sell back (FAK at bid - exitSlipCents [2]) holdMs [10 s] after the fill,
//   earlier once the bid reaches fill price + takeProfitEdgeFrac [0.5] x edge. Stand down while the regime vol >
//   maxRegimeVolBp [4 bp] or the median ack of the last 10 min > maxAckMs [0.5 s].
// longVol is the original long EWMA (10-s Pyth moves, volHlLongS [900 s] half-life, volWarmupS [1 h] warm-up), so
// nothing trades in the first hour of a replay. The regime vol averages the crypto symbols in bybitOf (the original
// only followed crypto).
import { invPhi, median, phi } from '../math.ts';
import type { State, Update } from '../state.ts';
import type { Strategy, Wanted } from './types.ts';

const floor2 = (x: number): number => Math.floor(x * 100) / 100; // plain floor, as the old code

export const MOMENTUM_DEFAULTS = {
  lookbackMs: 1000, minDxBp: 2, response: 1, sigmaMult: 1,
  minEdgeCents: 8, choppyMinEdgeCents: 10, calmMaxVolBp: 2, maxRegimeVolBp: 4, regimeWindowS: 3600,
  minSecondsLeft: 60, maxSecondsLeft: 240, maxSpreadCents: 4, minAskCents: 10, maxAskCents: 40,
  limitSlipCents: 3, maxShares: 10, maxOrderUsd: 5, minOrderUsd: 0.1,
  holdMs: 10_000, exitSlipCents: 2, takeProfitEdgeFrac: 0.5, sideCooldownMs: 30_000, maxEntriesPerCycle: 10,
  maxAckMs: 500, ackMinSamples: 10, // over the state's last 10 minutes of acks
  // risk checks applied to every momentum order (on top of the machine's gate)
  maxBookAgeMs: 2000, maxPriceAgeMs: 2000, minSecondsLeftAny: 10, cooldownMs: 1000, maxOrdersPerMin: 30, maxConcurrent: 5,
  maxMarketUsd: 20, maxOpenUsd: 100, dailyLossUsd: 25,
  volHlLongS: 900, volRetS: 10, volWarmupS: 3600,
};
export type MomentumConfig = typeof MOMENTUM_DEFAULTS;

/** Long EWMA volatility of the original implementation: RMS 10-s Pyth move in bp. */
class LongVol {
  private lp = new Map<number, number>(); private last: number | null = null; private ew = 0; private n = 0; private a: number; private cfg: MomentumConfig;
  constructor(cfg: MomentumConfig) { this.cfg = cfg; this.a = 1 - 0.5 ** (1 / cfg.volHlLongS); }
  update(sec: number, price: number): void {
    const lp = Math.log(price), R = this.cfg.volRetS;
    if (this.last === null) { this.lp.set(sec, lp); this.last = sec; return; }
    if (sec <= this.last) return;
    const prev = this.lp.get(this.last)!;
    for (let s = this.last + 1; s <= sec; s++) {
      const cur = s === sec ? lp : prev, old = this.lp.get(s - R);
      this.lp.set(s, cur);
      this.ew += this.a * ((old !== undefined ? (cur - old) ** 2 / R : 0) - this.ew);
      this.n++; this.lp.delete(s - R - 1);
    }
    this.last = sec;
  }
  bp(): number | null { return this.n < this.cfg.volWarmupS || this.ew <= 0 ? null : Math.sqrt(this.ew * this.cfg.volRetS) * 1e4; }
}

interface Hold { cond: string; token: string; up: boolean; shares: number; px: number; edge: number; due: number; tp: boolean }

export class Momentum implements Strategy {
  readonly name = 'momentum';
  readonly cfg: MomentumConfig;
  private vols = new Map<string, LongVol>();
  private holds = new Map<string, Hold>(); // by token
  private lastFill = new Map<string, number>(); // token -> last entry fill
  private entries = new Map<string, number>(); // cond -> entries sent
  private net = new Map<string, Map<string, number>>(); // cond -> token -> momentum shares
  private flow = new Map<string, number>(); // cond -> momentum cash out minus in (open cost until settled)
  private day = { d: -1, cash: 0 }; // momentum cash flow of the current UTC day (incl. settlement)
  private regime: [number, number | null] = [-1, null];
  private seenFills = 0; // st.fills already looked at (a duplicate fill event adds none: it must not count twice)

  constructor(cfg: Partial<MomentumConfig> = {}) { this.cfg = { ...MOMENTUM_DEFAULTS, ...cfg }; }

  after(st: State, u: Update): void {
    if (u.u === 'px') { let v = this.vols.get(u.sym); if (!v) this.vols.set(u.sym, (v = new LongVol(this.cfg))); v.update(Math.floor(u.pt / 1000), u.p); return; }
    if (u.u === 'sent' && u.a.type === 'place' && u.a.tag.startsWith('momentum:')) {
      if (u.a.side === 'BUY') this.entries.set(u.a.market, (this.entries.get(u.a.market) ?? 0) + 1);
      else { const h = this.holds.get(u.a.token); if (h) h.due = u.t + 1000; }
      return;
    }
    if (u.u === 'result') {
      const c = st.cycles.get(u.cond), n = this.net.get(u.cond);
      if (c && n) this.cash(u.t, n.get(u.outcome === 'Up' ? c.up : c.down) ?? 0);
      this.net.delete(u.cond); this.flow.delete(u.cond);
      return;
    }
    if (u.u !== 'fill') return;
    for (; this.seenFills < st.fills.length; this.seenFills++) this.onFill(st, st.fills[this.seenFills], u.t);
  }

  private onFill(st: State, f: State['fills'][number], t: number): void {
    if (!f.tag.startsWith('momentum:')) return;
    const sgn = f.side === 'BUY' ? 1 : -1, usd = (f.price * f.size) / 100 + f.fee * sgn;
    this.cash(t, -sgn * usd);
    this.flow.set(f.cond, (this.flow.get(f.cond) ?? 0) + sgn * usd);
    const n = this.net.get(f.cond) ?? new Map<string, number>(); this.net.set(f.cond, n); n.set(f.token, (n.get(f.token) ?? 0) + sgn * f.size);
    const h = this.holds.get(f.token);
    if (f.side === 'SELL') { if (h) h.shares = Math.max(0, h.shares - f.size); return; }
    const c = st.cycles.get(f.cond)!, edge = f.meta?.edge ?? 0;
    const nh: Hold = h ?? { cond: f.cond, token: f.token, up: f.token === c.up, shares: 0, px: f.price, edge, due: 0, tp: false };
    nh.px = (nh.px * nh.shares + f.price * f.size) / (nh.shares + f.size); nh.edge = edge || nh.edge;
    nh.shares += f.size; nh.due = t + this.cfg.holdMs; nh.tp = false;
    this.holds.set(f.token, nh); this.lastFill.set(f.token, t);
  }

  private cash(t: number, x: number): void { const d = Math.floor(t / 86_400_000); if (d !== this.day.d) this.day = { d, cash: 0 }; this.day.cash += x; }

  /** 1-h RMS of 10-s Pyth moves (bp), averaged over the crypto symbols, as of the previous whole second. */
  regimeVol(st: State, now: number): number | null {
    const second = Math.floor(now / 1000) - 1;
    if (this.regime[0] === second) return this.regime[1];
    const vols: number[] = [];
    for (const sym of Object.keys(st.cfg.bybitOf)) {
      let acc = 0, n = 0;
      for (let s = second - this.cfg.regimeWindowS + 10; s <= second; s += 10) {
        const p1 = st.pxSecond(sym, s), p0 = st.pxSecond(sym, s - 10);
        if (p1 && p0) { acc += Math.log(p1 / p0) ** 2; n++; }
      }
      if (n >= this.cfg.regimeWindowS / 40) vols.push(Math.sqrt(acc / n) * 1e4);
    }
    const v = vols.length ? vols.reduce((a, b) => a + b, 0) / vols.length : null;
    this.regime = [second, v];
    return v;
  }

  /** Checks of the old risk gate and engine shared by entries and exits; null = may send. */
  private blocked(st: State, cond: string, now: number, planned = 0): string | null {
    const c = st.cycles.get(cond)!;
    if (st.busy(cond)) return 'inflight';
    if (now - (st.pxLast(c.sym)?.t ?? -Infinity) > this.cfg.maxPriceAgeMs || st.feeds.pyth.down) return 'price_stale';
    if ((c.obsAt - now) / 1000 < this.cfg.minSecondsLeftAny) return 'too_close_to_close';
    if (now < (st.lastDone.get(cond) ?? -Infinity) + this.cfg.cooldownMs) return 'market_cooldown';
    if (st.sentTimes.filter((t) => t > now - 60_000).length + planned >= this.cfg.maxOrdersPerMin) return 'order_rate';
    if ([...st.orders.values()].filter((o) => !o.live).length + planned >= this.cfg.maxConcurrent) return 'concurrency';
    return null;
  }

  desired(st: State, now: number, u: Update): Wanted[] {
    const cfg = this.cfg, out: Wanted[] = [];
    // exits: timed sell-back, or take-profit
    // exits: the old engine advanced them on Pyth prints and book snapshots only
    for (const [tok, h] of u.u === 'px' || u.u === 'book' ? this.holds : []) {
      const c = st.cycles.get(h.cond)!;
      if (now >= c.obsAt || h.shares <= 0) { this.holds.delete(tok); continue; }
      const bb = st.bestBid(h.cond), ba = st.bestAsk(h.cond);
      const bid = h.up ? bb?.[0] : ba ? 100 - ba[0] : undefined;
      if (cfg.takeProfitEdgeFrac && now < h.due && !h.tp && bid !== undefined && bid >= h.px + cfg.takeProfitEdgeFrac * h.edge) { h.due = now; h.tp = true; }
      if (now < h.due || bid === undefined || this.blocked(st, h.cond, now, out.length)) continue;
      const shares = floor2(Math.min(h.shares, st.positions.get(tok) ?? 0)), px = Math.max(1, bid - cfg.exitSlipCents);
      if (shares <= 0) continue;
      if ((shares * px) / 100 < cfg.minOrderUsd) { this.holds.delete(tok); continue; }
      out.push({ cond: h.cond, token: tok, side: 'SELL', price: px, size: shares, tif: 'FAK', tag: `momentum:exit${h.tp ? '-tp' : ''}` });
    }
    if (u.u !== 'bybit' || st.blind('bybit', now)) return out;
    // entries, on every Bybit mid
    const hist = st.bybit.get(u.sym)?.mids.filter(([t]) => t >= now - 3000) ?? [];
    const then = hist.filter(([t]) => t <= now - cfg.lookbackMs).at(-1)?.[1];
    if (then === undefined) return out;
    const dx = 1e4 * Math.log(((u.b + u.a) / 2) / then);
    if (Math.abs(dx) < cfg.minDxBp) return out;
    const acks = st.ackMs.filter(([t]) => t >= now - 600_000).map(([, a]) => a);
    if (acks.length >= cfg.ackMinSamples && median(acks) > cfg.maxAckMs) return out;
    const regime = this.regimeVol(st, now);
    if (regime !== null && regime > cfg.maxRegimeVolBp) return out;
    for (const c of st.cycles.values()) {
      if (st.cfg.bybitOf[c.sym] !== u.sym || c.outcome || out.some((w) => w.cond === c.cond)) continue;
      const left = (c.obsAt - now) / 1000;
      if (left < cfg.minSecondsLeft || left > cfg.maxSecondsLeft) continue;
      const book = st.books.get(c.cond), longVol = this.vols.get(c.sym)?.bp();
      if (!book?.known || !longVol) continue;
      const mThen = book.mids.filter(([t]) => t >= book.t - 3000 && t <= now - cfg.lookbackMs).at(-1)?.[1];
      const b = st.bestBid(c.cond), a = st.bestAsk(c.cond);
      if (mThen === undefined || !b || !a || a[0] - b[0] > cfg.maxSpreadCents) continue;
      const mid = (b[0] + a[0]) / 2;
      if (!(mid > 1 && mid < 99)) continue;
      const cpb = (100 * phi(invPhi(mid / 100))) / (cfg.sigmaMult * longVol * Math.sqrt(left / 10));
      const rem = cfg.response * dx * cpb - (mid - mThen);
      const up = rem > 0, price = up ? a[0] : 100 - b[0];
      const raw = up ? mid + rem - price : 100 - mid - rem - price, edge = Math.round(raw * 100) / 100; // Signal.edge = round(edge/100, 4)
      if (raw < cfg.minEdgeCents || price < cfg.minAskCents || price > cfg.maxAskCents) continue;
      const limit = Math.min(99, price + cfg.limitSlipCents), token = up ? c.up : c.down;
      const shares = floor2(Math.min(cfg.maxShares, up ? a[1] : b[1], cfg.maxOrderUsd / (limit / 100)));
      if ((shares * price) / 100 < cfg.minOrderUsd) continue;
      if (now - (this.lastFill.get(token) ?? -Infinity) < cfg.sideCooldownMs) continue;
      if (edge < cfg.choppyMinEdgeCents && (regime === null || regime > cfg.calmMaxVolBp)) continue;
      const usd = (shares * limit) / 100;
      if (now - book.t > cfg.maxBookAgeMs || this.blocked(st, c.cond, now, out.length)) continue;
      if ((this.entries.get(c.cond) ?? 0) >= cfg.maxEntriesPerCycle) continue;
      if (Math.max(0, st.cost.get(c.cond) ?? 0) + st.pendingUsd(c.cond) + usd > cfg.maxMarketUsd + 1e-9) continue;
      const pending = [...st.orders.values()].filter((o) => o.side === 'BUY' && o.tag.startsWith('momentum:')).reduce((x, o) => x + (o.price * (o.size - o.filled)) / 100, 0)
        + out.filter((w) => w.side === 'BUY').reduce((x, w) => x + (w.price * w.size) / 100, 0);
      const open = [...this.flow.values()].reduce((x, y) => x + Math.max(0, y), 0) + pending;
      if (open + usd > cfg.maxOpenUsd + 1e-9) continue;
      if (this.dayCash(now) - pending - usd <= -cfg.dailyLossUsd) continue;
      out.push({ cond: c.cond, token, side: 'BUY', price: limit, size: shares, tif: 'FAK', tag: `momentum:entry-${up ? 'up' : 'down'}`, meta: { edge, dx, rem } });
    }
    return out;
  }

  private dayCash(now: number): number { return Math.floor(now / 86_400_000) === this.day.d ? this.day.cash : 0; }
}
