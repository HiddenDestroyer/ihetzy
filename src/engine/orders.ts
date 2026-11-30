// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
import type { Level, LiveOrder, Market, NewOrder, Position } from "./types.ts";

const floorStep = (x: number, step: number) => Math.floor(x / step + 1e-9) * step;

/**
 * Turn YES-space levels into wire orders. Inventory is sold before new shares are bought:
 * a bid is served by SELL NO (if we hold NO) then BUY YES; an ask by SELL YES then BUY NO at 1-p.
 * Selling held inventory frees collateral and cuts settlement exposure, so it always goes first.
 */
export function levelsToOrders(m: Market, levels: Level[], pos: Position | undefined): NewOrder[] {
  let freeYes = pos?.yes ?? 0;
  let freeNo = pos?.no ?? 0;
  const out: NewOrder[] = [];
  const push = (outcome: "YES" | "NO", side: "BUY" | "SELL", price: number, size: number) => {
    if (price < m.minTick || price > m.maxTick) return 0;
    // Very cheap prices: bump the size so the order meets the venue's minimum notional instead of vanishing.
    size = floorStep(Math.max(size, side === "BUY" ? Math.ceil((m.minNotional * m.priceScale) / price) : 0), m.sizeStep);
    if (size <= 0 || (size * price) / m.priceScale < m.minNotional - 1e-9) return 0;
    out.push({ marketId: m.id, token: outcome === "YES" ? m.yesToken : m.noToken, outcome, side, price, size });
    return size;
  };
  // Best prices first so inventory backs the most aggressive levels.
  const bids = levels.filter((l) => l.side === "bid").sort((a, b) => b.price - a.price);
  const asks = levels.filter((l) => l.side === "ask").sort((a, b) => a.price - b.price);
  for (const l of bids) {
    const sell = Math.min(freeNo, l.size);
    const sold = sell > 0 ? push("NO", "SELL", m.priceScale - l.price, sell) : 0;
    freeNo -= sold;
    if (l.size - sold > 0) push("YES", "BUY", l.price, l.size - sold);
  }
  for (const l of asks) {
    const sell = Math.min(freeYes, l.size);
    const sold = sell > 0 ? push("YES", "SELL", l.price, sell) : 0;
    freeYes -= sold;
    if (l.size - sold > 0) push("NO", "BUY", m.priceScale - l.price, l.size - sold);
  }
  return out;
}

/** YES-space view of an order: which side of the YES book it rests on and at what YES price. */
export function yesView(o: Pick<NewOrder, "outcome" | "side" | "price">, scale: number): { side: "bid" | "ask"; price: number } {
  const bid = (o.outcome === "YES") === (o.side === "BUY");
  return { side: bid ? "bid" : "ask", price: o.outcome === "YES" ? o.price : scale - o.price };
}

const key = (o: Pick<NewOrder, "token" | "side" | "price">) => `${o.token}|${o.side}|${o.price}`;

export interface Plan {
  placeFirst: NewOrder[]; // sent before the cancels: the side is never empty during a reprice
  cancel: LiveOrder[];
  placeAfter: NewOrder[]; // sent once the cancels are confirmed
}

export interface PlanOpts {
  keepLow?: number; // keep the resting size at a key while it is within [keepLow, keepHigh] x desired
  keepHigh?: number;
  sideCap: number; // USD a side may rest (old + new together) while a replacement is in flight
  minShares: number; // size of the piece that goes first when the whole order does not fit
}

/**
 * Diff desired vs live, by (token, side, price). Resting size at a key that is close enough to the
 * desired size is kept (queue priority preserved); anything else is replaced.
 *
 * Replacement order ("make before break", bounded):
 *  - a new order that would cross one of our own dying orders waits for the cancel (post-only);
 *  - a new SELL waits when an old SELL on the same token still locks the shares;
 *  - a new order goes first when old + new on that side fit under `sideCap`; otherwise only a
 *    minimum-size piece goes first and the rest follows the cancel, so exposure never doubles.
 */
export function plan(m: Market, desired: NewOrder[], live: LiveOrder[], opts: PlanOpts): Plan {
  const keepLow = opts.keepLow ?? 0.7;
  const keepHigh = opts.keepHigh ?? 1.3;
  const want = new Map<string, NewOrder>();
  for (const d of desired) {
    const k = key(d);
    const prev = want.get(k);
    want.set(k, prev ? { ...prev, size: prev.size + d.size } : { ...d });
  }
  const resting = new Map<string, LiveOrder[]>();
  for (const o of live) resting.set(key(o), [...(resting.get(key(o)) ?? []), o]);
  const cancel: LiveOrder[] = [];
  const kept = new Set<string>();
  for (const [k, os] of resting) {
    const d = want.get(k);
    const total = os.reduce((s, o) => s + o.remaining, 0);
    if (d && total >= d.size * keepLow && total <= d.size * keepHigh) kept.add(k);
    else cancel.push(...os);
  }
  const usd = (o: Pick<NewOrder, "price">, size: number) => (size * o.price) / m.priceScale;
  const dying = cancel.map((o) => ({ v: yesView(o, m.priceScale), o }));
  const dyingUsd = { bid: 0, ask: 0 };
  for (const d of dying) dyingUsd[d.v.side] += usd(d.o, d.o.remaining);
  const placeFirst: NewOrder[] = [];
  const placeAfter: NewOrder[] = [];
  for (const [k, d] of want) {
    if (kept.has(k)) continue;
    const v = yesView(d, m.priceScale);
    const crosses = dying.some((x) => x.v.side !== v.side && (v.side === "bid" ? v.price >= x.v.price : v.price <= x.v.price));
    const sharesLocked = d.side === "SELL" && dying.some((x) => x.o.token === d.token && x.o.side === "SELL");
    if (crosses || sharesLocked) placeAfter.push(d);
    else if (dyingUsd[v.side] + usd(d, d.size) <= opts.sideCap || dyingUsd[v.side] === 0) placeFirst.push(d);
    else if (d.side === "BUY" && d.size >= 2 * opts.minShares) {
      placeFirst.push({ ...d, size: opts.minShares });
      placeAfter.push({ ...d, size: d.size - opts.minShares });
    } else placeAfter.push(d);
  }
  return { placeFirst, cancel, placeAfter };
}
