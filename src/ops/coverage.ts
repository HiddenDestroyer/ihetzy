// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
// Quote coverage and LP eligibility of a maker's resting orders (read-only helpers).
// Every order is mapped to its ECONOMIC side in YES space: YES BUY / NO SELL are bids,
// YES SELL / NO BUY are asks; a NO price p is the YES price priceScale - p.
import type { OpsBook, OpsFair, OpsMarket, OpsOrder } from "./types.ts";

export type QuoteState = "two_sided" | "one_sided" | "no_quotes";

export function economic(order: OpsOrder, priceScale: number): { side: "bid" | "ask"; price: number } {
  const yes = order.outcome === "YES";
  const side = (yes && order.side === "BUY") || (!yes && order.side === "SELL") ? "bid" : "ask";
  return { side, price: yes ? order.price : priceScale - order.price };
}

export function ordersByMarket(orders: OpsOrder[]): Map<string, OpsOrder[]> {
  const map = new Map<string, OpsOrder[]>();
  for (const o of orders) {
    if (!(o.remaining > 0)) continue;
    const list = map.get(o.marketId);
    if (list) list.push(o); else map.set(o.marketId, [o]);
  }
  return map;
}

export function quoteState(market: OpsMarket, orders: OpsOrder[]): { state: QuoteState; bids: number; asks: number } {
  let bids = 0, asks = 0;
  for (const o of orders) {
    if (!(o.remaining > 0)) continue;
    if (economic(o, market.priceScale).side === "bid") bids++; else asks++;
  }
  return { state: bids && asks ? "two_sided" : bids || asks ? "one_sided" : "no_quotes", bids, asks };
}

/** Kind buckets for grouping markets: index / economics / geopolitics / stocks, then others. */
export function kindOf(family: string): string {
  if (family.startsWith("stock")) return "stocks";
  return family || "other";
}

export interface CoverageCounts { expected: number; two_sided: number; one_sided: number; no_quotes: number }
export interface Coverage extends CoverageCounts {
  kinds: Record<string, number>;
  byKind: Record<string, CoverageCounts>;
  gaps: { market: OpsMarket; state: QuoteState; bids: number; asks: number }[];
}

export function coverage(markets: OpsMarket[], orders: OpsOrder[]): Coverage {
  const by = ordersByMarket(orders);
  const out: Coverage = { expected: 0, two_sided: 0, one_sided: 0, no_quotes: 0, kinds: {}, byKind: {}, gaps: [] };
  for (const m of markets) {
    const q = quoteState(m, by.get(m.id) ?? []);
    const kind = kindOf(m.family);
    const k = (out.byKind[kind] ??= { expected: 0, two_sided: 0, one_sided: 0, no_quotes: 0 });
    out.expected++; k.expected++;
    out[q.state]++; k[q.state]++;
    out.kinds[kind] = k.expected;
    if (q.state !== "two_sided") out.gaps.push({ market: m, ...q });
  }
  return out;
}

export const quoteGaps = (c: CoverageCounts): string[] =>
  ([["one_sided", "one-sided"], ["no_quotes", "with no quotes"]] as const)
    .filter(([k]) => c[k]).map(([k, label]) => `${c[k]} ${label}`);

/** Midpoint of a YES-space book, or null if it is one-sided, crossed or out of range. */
export function midpoint(book: OpsBook, priceScale: number): number | null {
  const bid = book.bids.length ? Math.max(...book.bids.map((l) => l.price)) : null;
  const ask = book.asks.length ? Math.min(...book.asks.map((l) => l.price)) : null;
  if (bid === null || ask === null || !(bid >= 0 && bid < ask && ask <= priceScale)) return null;
  return (bid + ask) / 2;
}

export interface LpCheck {
  ok: boolean;
  midpoint: number;
  bidShares: number; // resting shares that score on the bid side
  askShares: number;
  exempt: ("bid" | "ask")[]; // sides a fair keeps out of the band by design
  missing: ("bid" | "ask")[];
}

/**
 * LP eligibility of one market: an order scores when its
 * remaining size is ≥ minShares, it is passive versus the midpoint and |price - mid| <
 * maxSpreadTicks; each side needs ≥ minShares of scoring size. A side is exempt when the fair
 * puts it outside the band (the maker never bids above fair - 1¢ or asks below fair + 1¢).
 */
export function lpCheck(market: OpsMarket, orders: OpsOrder[], book: OpsBook, fair?: OpsFair | null): LpCheck | null {
  const lp = market.lp;
  if (!lp) return null;
  const mid = midpoint(book, market.priceScale);
  if (mid === null) return null;
  let bidShares = 0, askShares = 0;
  for (const o of orders) {
    if (!(o.remaining >= lp.minShares)) continue;
    const e = economic(o, market.priceScale);
    const passive = e.side === "bid" ? e.price <= mid : e.price >= mid;
    if (passive && Math.abs(e.price - mid) < lp.maxSpreadTicks) {
      if (e.side === "bid") bidShares += o.remaining; else askShares += o.remaining;
    }
  }
  const exempt: ("bid" | "ask")[] = [];
  if (fair && Number.isFinite(fair.p)) {
    const f = fair.p * market.priceScale;
    const edge = market.priceScale / 100;
    if (f - edge <= mid - lp.maxSpreadTicks) exempt.push("bid");
    if (f + edge >= mid + lp.maxSpreadTicks) exempt.push("ask");
  }
  const missing = (["bid", "ask"] as const).filter((s) =>
    !exempt.includes(s) && (s === "bid" ? bidShares : askShares) < lp.minShares);
  return { ok: missing.length === 0, midpoint: mid, bidShares, askShares, exempt, missing: [...missing] };
}
