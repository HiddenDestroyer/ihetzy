// Machine 3: wanted orders versus live and pending orders -> place / cancel actions.
//   - a resting live order that is still wanted (same token, side, price, remaining size) is kept, any other resting
//     order is cancelled;
//   - a cycle with an unresolved order (placement not acknowledged, an immediate-or-kill order not finished, or a
//     cancel in flight) gets no new order, so we never have two orders racing in one cycle;
//   - at most one new order per cycle per call. Client ids come from a counter: deterministic for a given input.
import type { Action } from '../core/events.ts';
import type { Meta, State } from './state.ts';
import type { Wanted } from './strategy/types.ts';

export interface Planned { a: Action; meta?: Meta }

const resting = (tif: string) => tif === 'GTC' || tif === 'GTD';

export function reconcile(wanted: Wanted[], st: State, cid: () => string): Planned[] {
  const out: Planned[] = [];
  const busy = new Set<string>();
  const kept = new Set<Wanted>();
  for (const o of st.orders.values()) {
    if (!o.live || !resting(o.tif) || o.cancelSent) { if (st.busy(o.cond)) busy.add(o.cond); continue; }
    const w = wanted.find((w) => !kept.has(w) && resting(w.tif) && w.token === o.token && w.side === o.side && w.price === o.price && Math.abs(w.size - (o.size - o.filled)) < 1e-9);
    if (w) { kept.add(w); continue; }
    out.push({ a: { type: 'cancel', cid: o.cid } });
    busy.add(o.cond);
  }
  for (const w of wanted) {
    if (kept.has(w) || busy.has(w.cond) || !(w.size > 0)) continue;
    busy.add(w.cond);
    out.push({ a: { type: 'place', cid: cid(), market: w.cond, token: w.token, side: w.side, price: w.price, size: w.size, tif: w.tif, tag: w.tag }, meta: w.meta });
  }
  return out;
}
