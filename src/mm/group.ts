// free signals: https://194-242-56-10.sslip.io/m/gh
// How the markets of one event share the event's loss budget (`limits.groupCap`). Pure functions plus the small
// per-machine record they read.
//
// Today's rule (both keys absent or 0, untouched in machine.ts): a market may add `groupCap` minus its siblings'
// last pair-only worst cases (`worstCore`), each sibling counted at max(loss if NO, loss if YES). Whatever the first
// market to tick takes, the later ones cannot have: the split depends on the order of quoting.
//
// Maker-document keys (in `limits`, numbers like every other limit, reloadable without a restart):
//   groupScenario 1   an EXCLUSIVE event (every market of the group has `exclusive_group: true` in the markets
//                     document: exactly one bucket resolves YES) is capped on its true joint worst case:
//                       W = max( max_k [ yes_k + sum_{i != k} no_i ],  sum_i no_i )
//                     where no_i / yes_i = market i's pair-only loss if it resolves NO / YES, held position included
//                     (a held gain lowers it). The last term is the "no listed bucket wins" case (a void, or a bucket
//                     missing from the list), kept to stay safe. Other groups keep the sum of max(no_i, yes_i, 0).
//   groupAlloc 1      stable split: the budget is shared by (weighted) max-min water-filling over what each market
//                     would use with no group limit (its "demand", from the same quoter on the same input), so no
//                     market is starved by the order of quoting; a market that needs less leaves the rest to others.
//   groupAlloc 2      as 1, but the bid / ask (exclusive) or market (sum) weights are chosen among a fixed set of
//                     candidates by the modelled reward of the whole group (share x pool, the quoter's own model).
// Ladder rungs keep their own `ladderCap` per side on top of the pair's room, as today.
import type { MakerView, MmMarket, QuoteInput, QuoteOutput, Quoter } from './types.ts';

export interface GroupMode { scenario: boolean; alloc: 0 | 1 | 2 }

/** The group rule the maker document asks for; null = today's rule (keys absent or 0). */
export function groupMode(limits: unknown): GroupMode | null {
  const l = (limits ?? {}) as { groupScenario?: unknown; groupAlloc?: unknown };
  const scenario = l.groupScenario === 1;
  const a = l.groupAlloc;
  const alloc = a === 1 || a === 2 ? a : 0;
  return scenario || alloc ? { scenario, alloc } : null;
}

/** A market's pair-only worst case per resolution, held position included: loss if NO wins, loss if YES wins. */
export interface Sides { no: number; yes: number }

// Exclusive flags of the markets document, parsed once per accepted copy (lower-case condition ids).
const flags = new WeakMap<object, Set<string>>();
export function exclusiveIds(view: MakerView): Set<string> {
  const doc = view.doc('markets') as { markets?: { condition_id?: unknown; exclusive_group?: unknown }[] } | undefined;
  if (!doc || typeof doc !== 'object' || !Array.isArray(doc.markets)) return new Set();
  let s = flags.get(doc);
  if (!s) {
    s = new Set();
    for (const r of doc.markets) if (r && typeof r.condition_id === 'string' && r.exclusive_group === true) s.add(r.condition_id.toLowerCase());
    flags.set(doc, s);
  }
  return s;
}

/** A group is exclusive only when every one of its current markets is flagged so. */
export function isExclusive(members: MmMarket[], view: MakerView): boolean {
  const s = exclusiveIds(view);
  return members.length > 0 && members.every((m) => s.has(m.id.toLowerCase()));
}

/** True joint worst-case loss of a group's pairs: scenario (exclusive) or sum of each market's own worst case. */
export function jointWorst(sides: Sides[], exclusive: boolean): number {
  if (!exclusive) return sides.reduce((t, s) => t + Math.max(s.no, s.yes, 0), 0);
  const allNo = sides.reduce((t, s) => t + s.no, 0);
  let w = allNo;
  for (const s of sides) w = Math.max(w, allNo - s.no + s.yes);
  return Math.max(0, w);
}

/** Order-based rooms of one market (groupAlloc 0): what its siblings' last pair-only worst cases leave it, per side. */
export function roomsFromOthers(G: number, others: Sides[], exclusive: boolean): { bid: number; ask: number } {
  if (!exclusive) {
    const r = G - others.reduce((t, s) => t + Math.max(s.no, s.yes, 0), 0);
    return { bid: r, ask: r };
  }
  const no = others.reduce((t, s) => t + s.no, 0);
  const over = others.reduce((t, s) => Math.max(t, s.yes - s.no), 0);
  // ask (loss if this market wins): scenario "this one wins"; bid (loss if it loses): every other winner, and none.
  return { bid: G - no - over, ask: G - no };
}

/** One market of a group for an allocation: its quote at given rooms (pure), or nothing (then fixed at `fixed`). */
export interface Member {
  id: string;
  fixed: Sides; // its pair's sides at its last tick (zero if it has none): what it rests now
  quote?: (bid: number, ask: number) => { core: Sides; reward: number };
}

type Var = { m: number; side: 'no' | 'yes' | 'both'; d: number; w: number; v: number; frozen: boolean; capped: boolean };

/**
 * Weighted max-min water-filling ("progressive filling"): every unfrozen variable is min(demand, w x level); the
 * level rises until a constraint reaches G; the variables in it freeze there; repeat. Deterministic, and independent
 * of the order of the members up to floating-point rounding.
 */
function fill(G: number, vars: Var[], cons: { vars: number[]; base: number }[]): void {
  const val = (x: Var, lam: number) => Math.min(x.d, x.w * lam);
  const load = (c: { vars: number[]; base: number }, lam: number) => c.base + c.vars.reduce((t, i) => t + (vars[i]!.frozen ? vars[i]!.v : val(vars[i]!, lam)), 0);
  for (let round = 0; round <= vars.length; round++) {
    const open = vars.filter((x) => !x.frozen);
    if (!open.length) return;
    const ok = (lam: number) => cons.every((c) => load(c, lam) <= G + 1e-9);
    const top = Math.max(...open.map((x) => (x.w > 0 ? x.d / x.w : 0)), 0);
    let lam: number;
    if (ok(top)) lam = top;
    else if (!ok(0)) lam = 0;
    else {
      let lo = 0, hi = top;
      for (let k = 0; k < 60; k++) { const mid = (lo + hi) / 2; ok(mid) ? (lo = mid) : (hi = mid); }
      lam = lo;
    }
    for (const x of open) x.v = val(x, lam);
    const tight = cons.filter((c) => load(c, lam) >= G - 1e-6);
    let changed = false;
    for (const x of open) if (x.v >= x.d - 1e-9) (x.frozen = true), (changed = true); // reached its demand
    for (const c of tight) for (const i of c.vars) if (!vars[i]!.frozen) (vars[i]!.frozen = true), (vars[i]!.capped = true), (changed = true);
    if (!changed) { for (const x of open) (x.frozen = true), (x.capped = true); return; } // stuck at 0: nothing fits
  }
}

/** Rooms for every member (by id) under groupAlloc 1 or 2. A side that reached its demand gets no limit (Infinity). */
export function allocate(G: number, members: Member[], exclusive: boolean, alloc: 1 | 2): Map<string, { bid: number; ask: number }> {
  const big = (s: Sides) => Math.max(s.no, s.yes, 0);
  const live = members.map((m) => (m.quote ? m.quote(Infinity, Infinity) : null));
  const solve = (wNo: (i: number) => number, wYes: (i: number) => number) => {
    const vars: Var[] = [];
    const idx = members.map((_, i) => ({ no: -1, yes: -1, both: -1, i }));
    const fixedNo = (i: number) => members[i]!.fixed.no;
    members.forEach((_, i) => {
      const d = live[i];
      if (!d) return;
      if (exclusive) {
        idx[i]!.no = vars.push({ m: i, side: 'no', d: d.core.no, w: wNo(i), v: 0, frozen: false, capped: false }) - 1;
        idx[i]!.yes = vars.push({ m: i, side: 'yes', d: d.core.yes, w: wYes(i), v: 0, frozen: false, capped: false }) - 1;
      } else idx[i]!.both = vars.push({ m: i, side: 'both', d: big(d.core), w: wNo(i), v: 0, frozen: false, capped: false }) - 1;
    });
    const cons: { vars: number[]; base: number }[] = [];
    if (exclusive) {
      const noVars = (skip: number) => idx.filter((x) => x.i !== skip && x.no >= 0).map((x) => x.no);
      const noBase = (skip: number) => members.reduce((t, _, i) => t + (i !== skip && !live[i] ? fixedNo(i) : 0), 0);
      cons.push({ vars: noVars(-1), base: noBase(-1) }); // nobody listed wins
      members.forEach((m, k) => cons.push(live[k] ? { vars: [...noVars(k), idx[k]!.yes], base: noBase(k) } : { vars: noVars(k), base: noBase(k) + m.fixed.yes }));
    } else cons.push({ vars: idx.filter((x) => x.both >= 0).map((x) => x.both), base: members.reduce((t, m, i) => t + (live[i] ? 0 : big(m.fixed)), 0) });
    fill(G, vars, cons);
    // Each market's rooms are what the OTHERS' allocations leave it (the order-based formula on allocated values): a
    // capped side gets exactly its allocation, a side below its demand keeps the slack, which its ladder rungs may
    // use with `ladderCap` on top, exactly as they use the group room today.
    const alloc: Sides[] = members.map((m, i) => {
      if (!live[i]) return m.fixed;
      if (exclusive) return { no: vars[idx[i]!.no]!.v, yes: vars[idx[i]!.yes]!.v };
      const v = vars[idx[i]!.both]!.v;
      return { no: v, yes: v };
    });
    // Never more than the others' CURRENT sides leave (today's invariant): while a sibling still rests more than its
    // new allocation, a market waits for it to shrink at its own tick instead of adding on top.
    const rooms = new Map<string, { bid: number; ask: number }>();
    members.forEach((m, i) => {
      if (!live[i]) return;
      const a = roomsFromOthers(G, alloc.filter((_, j) => j !== i), exclusive);
      const now = roomsFromOthers(G, members.filter((_, j) => j !== i).map((x) => x.fixed), exclusive);
      rooms.set(m.id, { bid: Math.min(a.bid, now.bid), ask: Math.min(a.ask, now.ask) });
    });
    return rooms;
  };
  const equal = solve(() => 1, () => 1);
  if (alloc === 1) return equal;
  // groupAlloc 2: a fixed list of weightings, the best modelled group reward wins; equal weights unless another is
  // better by more than 0.5 % (no flapping between near-equal candidates).
  const reward = (r: Map<string, { bid: number; ask: number }>) => members.reduce((t, m, i) => {
    const x = r.get(m.id);
    return t + (x && members[i]!.quote ? members[i]!.quote!(x.bid, x.ask).reward : 0);
  }, 0);
  const cands: Map<string, { bid: number; ask: number }>[] = [];
  if (exclusive) for (const b of [0.125, 0.25, 0.5, 2, 4, 8]) cands.push(solve(() => b, () => 1));
  else {
    // weight = reward per dollar of worst case at the market's demand
    const rpd = members.map((_, i) => { const d = live[i]; return d ? d.reward / Math.max(1, big(d.core)) : 0; });
    cands.push(solve((i) => Math.max(1e-6, rpd[i]!), () => 1));
  }
  let best = equal, bestR = reward(equal);
  const base = bestR;
  for (const c of cands) { const r = reward(c); if (r > bestR && r > base * 1.005 + 1e-9) (best = c), (bestR = r); }
  return best;
}

/** What the machine keeps per market for its group (only while a group rule is on). */
export interface GroupEntry { sides: Sides; quote?: (bid: number, ask: number) => { core: Sides; reward: number } }

/** The quoter's input as the machine fills it, with the optional per-side group room. */
export type QuoteInputX = QuoteInput & { ladderScale?: number; groupRoomBid?: number; groupRoomAsk?: number };

/** A market's quote at given per-side rooms, on a fixed input (pure): its pair-only sides and modelled reward per day. */
export function groupEval(q: Quoter, input: QuoteInputX): (bid: number, ask: number) => { core: Sides; reward: number } {
  const pool = input.market.lp?.poolPerDay ?? 0;
  return (bid, ask) => {
    const r = q.quote({ ...input, groupRoom: Math.min(bid, ask), groupRoomBid: bid, groupRoomAsk: ask } as QuoteInputX) as QuoteOutput & { core?: Sides; worstCore?: number };
    const wc = r.worstCore ?? r.worst;
    return { core: r.core ?? { no: wc, yes: wc }, reward: (Number(r.info.share) || 0) * pool };
  };
}
