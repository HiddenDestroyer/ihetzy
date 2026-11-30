// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
// The simulated venue's view of one cycle's book, shared by the offline simulator (sim.ts) and the paper executor
// (src/core/paper.ts) so both fill orders by the same rules:
//   - Up space (a Down-token level at q is an Up level at 100 - q); displayed size only; never worse than the limit;
//   - liquidity we took stays gone until the venue changes that level ('change': the recorded size at that price
//     differs from when we took it, or the level is gone) or, with 'episode', until the level disappears (a size
//     change then only adds what exceeds what we took).
//   - prices are snapped to the deci-cent grid (math.ts `deci`/`comp`) so a complement such as 100 − 99.1 equals the
//     0.9 level exactly; matching never runs against a book that is not known (no baseline snapshot since a gap).
//   - a snapshot must carry BOTH outcomes in one update (every decoder must emit it that way) so that replacement and
//     consumption pruning happen atomically: an identical re-snapshot then keeps what we already took.
import { comp, deci } from '../sm/math.ts';
import type { Lv } from '../sm/state.ts';

export type Consume = 'change' | 'episode';
export interface Top { bid: number | null; bidSz: number; ask: number | null; askSz: number }

const sorted = (m: Map<number, number>, desc: boolean): Lv[] => [...m.entries()].sort((a, b) => (desc ? b[0] - a[0] : a[0] - b[0]));

export class FillBook {
  bids = new Map<number, number>();
  asks = new Map<number, number>();
  used = new Map<string, { amt: number; size: number }>(); // 'a:<price>' / 'b:<price>' -> what we took, and the level size then
  known = false;
  readonly consume: Consume;
  constructor(consume: Consume) { this.consume = consume; }

  /** Apply a book update of one token (its own price space); `down` flips it into Up space. */
  apply(snap: boolean, bids: Lv[], asks: Lv[], down: boolean): void {
    if (snap) { this.bids.clear(); this.asks.clear(); this.known = true; }
    const put = (m: Map<number, number>, lv: Lv[]) => { for (const [p, s] of lv) { const q = down ? comp(p) : deci(p); if (s > 1e-9) m.set(q, s); else m.delete(q); } };
    put(down ? this.asks : this.bids, bids); put(down ? this.bids : this.asks, asks);
    for (const [k, r] of this.used) {
      const now = (k[0] === 'a' ? this.asks : this.bids).get(Number(k.slice(2)));
      if (now === undefined || (this.consume === 'change' && now !== r.size)) this.used.delete(k);
    }
  }

  clear(): void { this.bids.clear(); this.asks.clear(); this.used.clear(); this.known = false; }
  /** A gap/stall: the levels are unknown until a fresh snapshot, but what WE already took is kept (pruned only when the
   *  level is gone from a later snapshot), so a re-snapshot after a stall cannot replenish liquidity we consumed. */
  invalidate(): void { this.bids.clear(); this.asks.clear(); this.known = false; }

  avail(side: 'a' | 'b', p: number, s: number): number { return s - (this.used.get(`${side}:${p}`)?.amt ?? 0); }

  /** The book minus what we took. */
  view(): { bids: Lv[]; asks: Lv[] } {
    const adj = (m: Map<number, number>, side: 'a' | 'b', desc: boolean): Lv[] => sorted(m, desc).map(([p, s]) => [p, this.avail(side, p, s)] as Lv).filter(([, s]) => s > 1e-9);
    return { bids: adj(this.bids, 'b', true), asks: adj(this.asks, 'a', false) };
  }

  top(raw: boolean): Top {
    const bb = sorted(this.bids, true)[0], ba = sorted(this.asks, false)[0];
    const sz = (side: 'a' | 'b', l?: Lv) => (l ? (raw ? l[1] : this.avail(side, l[0], l[1])) : 0);
    return { bid: bb?.[0] ?? null, bidSz: sz('b', bb), ask: ba?.[0] ?? null, askSz: sz('a', ba) };
  }

  /** Levels (Up space) an order can take now: BUY Up / SELL Down take asks, the others take bids. `price` is the
   * limit in the token's own space. Returns [Up-space price, shares]. */
  match(side: 'BUY' | 'SELL', up: boolean, price: number, rem: number): Lv[] {
    if (!this.known) return []; // no baseline since a gap/reset: nothing is verifiably there to take
    const takeAsks = (side === 'BUY') === up, lim = up ? deci(price) : comp(price);
    const out: Lv[] = [];
    for (const [p, s] of sorted(takeAsks ? this.asks : this.bids, !takeAsks)) {
      if (rem <= 1e-9 || (takeAsks ? p > lim : p < lim)) break;
      const x = Math.min(this.avail(takeAsks ? 'a' : 'b', p, s), rem);
      if (x > 1e-9) { out.push([p, x]); rem -= x; }
    }
    return out;
  }

  /** Record liquidity we took (what `match` returned for this order). */
  take(side: 'BUY' | 'SELL', up: boolean, levels: Lv[]): void {
    const s = (side === 'BUY') === up ? 'a' : 'b';
    for (const [p, x] of levels) {
      const k = `${s}:${p}`, r = this.used.get(k) ?? { amt: 0, size: (s === 'a' ? this.asks : this.bids).get(p)! };
      r.amt += x; this.used.set(k, r);
    }
  }
}
