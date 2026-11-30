// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
// Small shared helpers of the maker's offline tools (src/mm/parity.ts, src/mm/sim.ts): YES-space order sets,
// the venue's reward score, statistics and plain-text tables. Pure.
import { yesView } from '../../engine/orders.ts';
import { lpCombine, lpWeight } from '../../engine/quote.ts';
import type { BookLevel } from '../../engine/types.ts';
import type { Book, MmMarket, Outcome, Side } from '../types.ts';

/** Orders of one market in YES space, aggregated per price: best price first on each side. */
export interface YesSet { bid: BookLevel[]; ask: BookLevel[] }

/** Aggregate orders (`remaining` when present, else `size`) into YES-space levels. */
export function yesSet(orders: Iterable<{ outcome: Outcome; side: Side; price: number; size: number; remaining?: number }>, scale: number): YesSet {
  const bid = new Map<number, number>();
  const ask = new Map<number, number>();
  for (const o of orders) {
    const v = yesView(o, scale);
    const m = v.side === 'bid' ? bid : ask;
    m.set(v.price, (m.get(v.price) ?? 0) + (o.remaining ?? o.size));
  }
  const arr = (m: Map<number, number>, dir: number) => [...m].filter(([, s]) => s > 1e-9).map(([price, size]) => ({ price, size })).sort((p, q) => dir * (p.price - q.price));
  return { bid: arr(bid, -1), ask: arr(ask, 1) };
}

const r6 = (x: number) => Math.round(x * 1e6) / 1e6;
/** A canonical string of a YES set: equal strings = identical order sets (prices and sizes per level). */
export const setKey = (s: YesSet): string => `${s.bid.map((l) => `${l.price}x${r6(l.size)}`).join(',')}|${s.ask.map((l) => `${l.price}x${r6(l.size)}`).join(',')}`;
/** Human form: "bid 49x30 48x10 / ask 52x30". */
export const setText = (s: YesSet): string => `bid ${s.bid.map((l) => `${l.price}x${r6(l.size)}`).join(' ') || '-'} / ask ${s.ask.map((l) => `${l.price}x${r6(l.size)}`).join(' ') || '-'}`;
export const total = (ls: BookLevel[]): number => ls.reduce((a, l) => a + l.size, 0);

/** Score of one side of a book at `mid` (levels below the LP minimum score nothing), as src/engine/quote.ts scores other makers. */
export const sideScore = (ls: BookLevel[], mid: number, v: number, min: number, bid: boolean): number =>
  ls.reduce((s, l) => s + (l.size >= min ? l.size * lpWeight(bid ? mid - l.price : l.price - mid, v) : 0), 0);

export interface Reward { share: number; own: number; rival: number; mid: number | null; inBand: boolean; scored: boolean }

/** Individual orders of one side in YES space (the venue's minimum size applies per ORDER, not per price level). */
export interface SideOrders { bid: BookLevel[]; ask: BookLevel[] }

/**
 * Our modelled share of a market's reward score at one instant (venue rule, see docs/AGARA.md "Liquidity rewards"):
 * the scoring midpoint is the mid of the raw tops of the whole book (foreign plus ours, no size filter, half ticks
 * allowed); each side scores sum(size x lpWeight(distance)) over ORDERS of at least the LP minimum; a participant's
 * score is lpCombine of its two sides (two-sided min, or a third of the larger side when 10c <= mid <= 90c).
 * `orders` gives the individual orders when they are known (ours always are; the foreign book's are approximated by the
 * recorded world's chunks); without it every price level counts as one order, as buildLevels models it.
 * Not modelled: the foreign book is ONE competing wallet (the venue sums per-wallet scores, and the min / one-third rule
 * applied to the sum overstates the others when they are one-sided wallets); the first-50-orders-per-price cap.
 * scored = somebody scores at this instant (the venue drops samples where nobody does).
 * inBand = both of our sides score.
 */
export function rewardShare(m: MmMarket, foreign: Book, ours: YesSet, orders?: { ours?: SideOrders; foreign?: SideOrders }): Reward {
  const none: Reward = { share: 0, own: 0, rival: 0, mid: null, inBand: false, scored: false };
  if (!m.lp) return none;
  const bb = Math.max(foreign.bids[0]?.price ?? -Infinity, ours.bid[0]?.price ?? -Infinity);
  const ba = Math.min(foreign.asks[0]?.price ?? Infinity, ours.ask[0]?.price ?? Infinity);
  if (!Number.isFinite(bb) || !Number.isFinite(ba)) return none;
  const mid = (bb + ba) / 2;
  const v = m.lp.maxSpreadTicks;
  const min = m.lp.minShares;
  const oB = sideScore(orders?.ours?.bid ?? ours.bid, mid, v, min, true);
  const oA = sideScore(orders?.ours?.ask ?? ours.ask, mid, v, min, false);
  const own = lpCombine(oB, oA, mid, m.priceScale);
  const rival = lpCombine(sideScore(orders?.foreign?.bid ?? foreign.bids, mid, v, min, true), sideScore(orders?.foreign?.ask ?? foreign.asks, mid, v, min, false), mid, m.priceScale);
  return { share: own + rival > 0 ? own / (own + rival) : 0, own, rival, mid, inBand: oB > 0 && oA > 0, scored: own + rival > 0 };
}

/** Mid of a book, null when a side is empty. */
export const midOf = (b: Book | null): number | null => (b && b.bids.length && b.asks.length ? (b.bids[0]!.price + b.asks[0]!.price) / 2 : null);

/** Mean and standard error of the mean (NaN when undefined). */
export function meanSe(xs: number[]): { n: number; mean: number; se: number } {
  const n = xs.length;
  if (!n) return { n, mean: NaN, se: NaN };
  const mean = xs.reduce((a, b) => a + b, 0) / n;
  const se = n > 1 ? Math.sqrt(xs.reduce((a, b) => a + (b - mean) ** 2, 0) / (n - 1) / n) : NaN;
  return { n, mean, se };
}

/** Fixed-decimals number for reports; '-' for NaN / null. */
export const fx = (x: number | null | undefined, d = 2): string => (x === null || x === undefined || !Number.isFinite(x) ? '-' : (Object.is(Math.round(x * 10 ** d) / 10 ** d, -0) ? 0 : x).toFixed(d));
export const pct = (x: number): string => (Number.isFinite(x) ? `${(100 * x).toFixed(1)}%` : '-');
export const iso = (t: number): string => new Date(t).toISOString().replace('T', ' ').slice(0, 23);

/** A markdown table of rows (the first row's keys are the columns). */
export function table(rows: Record<string, unknown>[]): string {
  if (!rows.length) return '(none)';
  const keys = Object.keys(rows[0]!);
  return [`| ${keys.join(' | ')} |`, `|${keys.map(() => '---').join('|')}|`, ...rows.map((r) => `| ${keys.map((k) => String(r[k] ?? '-')).join(' | ')} |`)].join('\n');
}

/** A time given as ms since epoch or as an ISO string. */
export function parseTime(s: string | undefined): number | undefined {
  if (s === undefined) return undefined;
  const t = /^\d+(\.\d+)?$/.test(s) ? Number(s) : Date.parse(s);
  if (!Number.isFinite(t)) throw new Error(`bad time ${s}`);
  return t;
}
