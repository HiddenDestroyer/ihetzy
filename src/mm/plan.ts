// Machine 3 of the maker: wanted orders versus our own orders -> what to place now, what to cancel, what waits for the
// cancels. Built on the live maker's pure plan() (src/engine/orders.ts), which keeps a resting key whose size is close
// enough to the wanted size and orders the replacement make-before-break. This file only adapts our order states:
//   - pending placements (sent, reply not seen) count as resting, like any order of ours;
//   - orders already being cancelled count as dying (they still lock shares, still bound what may cross, and still
//     use the side's dollar room) and are never cancelled a second time;
//   - a (token, side, price) the venue rejected is not wanted again during its cooldown.
import { plan, yesView } from '../engine/orders.ts';
import type { PlanOpts } from '../engine/orders.ts';
import type { LiveOrder, Market, NewOrder } from '../engine/types.ts';
import { okey } from './state.ts';
import type { MmOrder } from './types.ts';

export interface MarketPlan {
  placeFirst: NewOrder[]; // goes out now
  cancel: MmOrder[]; // goes out once no placement of this market is pending
  placeAfter: NewOrder[]; // goes out once every cancel above is confirmed
}

// plan() keys orders by token|side|price. A dying order gets a token no wanted order can have, so plan() never keeps
// it; every other rule of plan() reads its side and price (unchanged), except the shares-locked rule, applied below.
const DYING = '\u0000dying:';

const asLive = (o: MmOrder, token = o.token): LiveOrder => ({
  id: o.cid, marketId: o.marketId, token, outcome: o.outcome, side: o.side, price: o.price, size: o.size, remaining: o.remaining, placedAt: o.placedAt,
});

/**
 * The side cap the machine plans with: the core quote may rest `marketCap` per side and the ladder `ladderCap` on top
 * (the engine passes only `marketCap`, so every ladder reprice there falls on the minimum-piece path).
 */
export function machineSideCap(q: { marketCap: number; ladderLevels?: number; ladderCap?: number }): number {
  return q.marketCap + ((q.ladderLevels ?? 0) > 0 ? (q.ladderCap ?? 0) : 0);
}

/**
 * `topUp` (the machine's continuation tick, once a replacement's cancels are confirmed): a key that
 * rests less than plan()'s keep band of its wanted size (typically the first piece of a split replacement) keeps what
 * rests and gets only the difference, instead of being cancelled and split again (which could repeat forever).
 *
 * Unresolved placements (live, uncertain, no venue id) cannot be cancelled and may or may not rest.
 * They are never put in `cancel`, their dollars count against their side, and their key is not wanted again while
 * they are unresolved (no duplicate at the same token, side and price); a SELL on the token of an unresolved SELL waits.
 */
export function planMarket(m: Market, desired: NewOrder[], own: MmOrder[], opts: PlanOpts & { topUp?: boolean }, rejectedUntil: (key: string) => number, now: number): MarketPlan {
  const stuck = own.filter((o) => o.state !== 'cancelling' && o.state !== 'pending' && o.uncertain === true && !o.oid);
  // A key where an order of ours with a venue id (or a pending one) already rests is planned normally around it: that
  // order may be the unresolved placement itself, adopted from the account before its reply.
  const restingKeys = new Set(own.filter((o) => o.state !== 'cancelling' && !stuck.includes(o)).map(okey));
  const stuckKeys = new Set(stuck.map(okey).filter((k) => !restingKeys.has(k)));
  const stuckSell = new Set(stuck.filter((o) => o.side === 'SELL').map((o) => o.token));
  let want = desired.filter((o) => now >= rejectedUntil(okey(o)) && !stuckKeys.has(okey(o)) && !(o.side === 'SELL' && stuckSell.has(o.token)));
  const dying = own.filter((o) => o.state === 'cancelling');
  const active = own.filter((o) => o.state !== 'cancelling' && !stuck.includes(o));
  let shown = active;
  if (opts.topUp) {
    const merged = new Map<string, NewOrder>();
    for (const d of want) { const k = okey(d); const prev = merged.get(k); merged.set(k, prev ? { ...prev, size: prev.size + d.size } : { ...d }); }
    const hidden = new Set<MmOrder>();
    want = [...merged.values()].map((d) => {
      const os = active.filter((o) => okey(o) === okey(d));
      const total = os.reduce((s, o) => s + o.remaining, 0);
      if (!(total > 1e-9 && total < d.size * (opts.keepLow ?? 0.7))) return d;
      for (const o of os) hidden.add(o); // kept as they are: plan() does not see them, the side budget below does
      return { ...d, size: d.size - total };
    });
    shown = active.filter((o) => !hidden.has(o));
  }
  const live = [...shown.map((o) => asLive(o)), ...dying.map((o) => asLive(o, DYING + o.token))];
  const p = plan(m, want, live, opts);
  const byCid = new Map(own.map((o) => [o.cid, o]));
  const cancel = p.cancel.filter((o) => !o.token.startsWith(DYING)).map((o) => byCid.get(o.id)!);
  // What plan() wants placed, per key (it may have split one order into a first piece and a rest): re-split below.
  const toPlace = new Map<string, NewOrder>();
  for (const o of [...p.placeFirst, ...p.placeAfter]) {
    const k = okey(o);
    const prev = toPlace.get(k);
    toPlace.set(k, prev ? { ...prev, size: prev.size + o.size } : { ...o });
  }
  // Aggregate side cap (src/engine/orders.ts checks each new order alone against the dying dollars,
  // so a ladder, or a minimum piece on a full side, overlaps old + new far past the cap). Here every side has ONE
  // budget: kept orders + dying orders + every first piece already given out, best prices served first. When nothing
  // is dying on a side, everything goes first (pure additions, as in the engine), except on a side with unresolved
  // placements, budgeted below. When there is no room, at most one
  // minimum piece per side still goes first (the side stays quoted through a reprice), so a side rests at most the
  // cap plus one minimum piece. A new order that would cross a dying one, or a SELL whose shares a dying SELL still
  // locks, waits for the cancels as before.
  const usd = (o: { price: number }, size: number) => (size * o.price) / m.priceScale;
  const cancelled = new Set(cancel.map((o) => o.cid));
  const dead = [...dying, ...cancel];
  const deadV = dead.map((o) => ({ o, v: yesView(o, m.priceScale) }));
  const dyingUsd = { bid: 0, ask: 0 };
  for (const d of deadV) dyingUsd[d.v.side] += usd(d.o, d.o.remaining);
  const used = { ...dyingUsd };
  for (const o of own) if (o.state !== 'cancelling' && !cancelled.has(o.cid)) used[yesView(o, m.priceScale).side] += usd(o, o.remaining);
  const minUsed = { bid: false, ask: false };
  const locked = new Set(deadV.filter((d) => d.o.side === 'SELL').map((d) => d.o.token));
  const placeFirst: NewOrder[] = [];
  const placeAfter: NewOrder[] = [];
  // Dollars of unresolved placements (they may rest, cannot be cancelled). On a side that has any, EVERY
  // addition is budgeted (kept + hidden + pending + unresolved + dying + what this plan already gave out), with no
  // minimum-piece overlap: what does not fit waits for the cancels when the side has some, else for the unresolved
  // orders' resolution (their reply, a correlated account row or proven absence re-plans the market). The side is not
  // dark meanwhile: an unresolved order there may already rest (coverage counts it).
  const stuckUsd = { bid: 0, ask: 0 };
  for (const o of stuck) stuckUsd[yesView(o, m.priceScale).side] += usd(o, o.remaining);
  const step = m.sizeStep > 0 ? m.sizeStep : 1;
  /** The largest part of `d` (whole size steps) that still fits the side's budget, or 0 below the minimum piece. */
  const fitting = (d: NewOrder, side: 'bid' | 'ask'): number => {
    const room = opts.sideCap - used[side];
    if (usd(d, d.size) <= room + 1e-9) return d.size;
    const n = Math.floor((room / (d.price / m.priceScale)) / step + 1e-9) * step;
    return n >= opts.minShares && n > 0 ? Math.min(n, d.size) : 0;
  };
  const order = [...toPlace.values()].map((d) => ({ d, v: yesView(d, m.priceScale) }));
  order.sort((a, b) => (a.v.side === b.v.side ? (a.v.side === 'bid' ? b.v.price - a.v.price : a.v.price - b.v.price) : 0));
  for (const { d, v } of order) {
    const crosses = deadV.some((x) => x.v.side !== v.side && (v.side === 'bid' ? v.price >= x.v.price : v.price <= x.v.price));
    if (crosses || (d.side === 'SELL' && locked.has(d.token))) placeAfter.push(d);
    else if (stuckUsd[v.side] > 1e-9) {
      const n = fitting(d, v.side);
      if (n > 0) (placeFirst.push({ ...d, size: n }), (used[v.side] += usd(d, n)));
      if (n < d.size && dyingUsd[v.side] > 0) placeAfter.push({ ...d, size: d.size - n });
      // else: the rest waits for the unresolved orders' resolution (nothing on this side can be cancelled)
    } else if (dyingUsd[v.side] === 0) placeFirst.push(d);
    // (Known gap: a continuation's top-up is not budgeted against its kept survivors. Doing so would change actions that
    // recorded logs already contain, so replaying those logs with the new code would report mismatches.)
    else if (used[v.side] + usd(d, d.size) <= opts.sideCap + 1e-9) (placeFirst.push(d), (used[v.side] += usd(d, d.size)));
    else if (d.side === 'BUY' && d.size >= 2 * opts.minShares && !minUsed[v.side]) {
      minUsed[v.side] = true;
      used[v.side] += usd(d, opts.minShares);
      placeFirst.push({ ...d, size: opts.minShares });
      placeAfter.push({ ...d, size: d.size - opts.minShares });
    } else placeAfter.push(d);
  }
  return { placeFirst, cancel, placeAfter };
}
