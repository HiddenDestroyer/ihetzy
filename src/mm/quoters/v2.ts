// free signals: https://194-242-56-10.sslip.io/m/gh
// The `v2` profile's quoting: buildLevels (src/engine/quote.ts) unchanged, priced from the
// reviewed fairs (the 'fairs' document, config/fairs.json) exactly as ReviewedFairs (src/strategy/fairs.ts) reads them.
// The document is validated where the state accepts it (src/mm/docs.ts), so a bad edit keeps the previous good copy.
import { buildLevels } from '../../engine/quote.ts';
import type { QuoteParams } from '../../engine/quote.ts';
import { acceptMarkets, parseFairs } from '../docs.ts';
import type { MarketsDoc, Reservation } from '../docs.ts';
import type { Fair, FairModel, MakerProfile, MakerView, MmMarket, Position, QuoteInput, QuoteOutput, Quoter } from '../types.ts';

/** QuoteInput as the machine fills it: plus the ladder throttle that buildLevels takes, and
 * the per-side group room of src/mm/group.ts when the maker document asks for it. */
export type QuoteInputX = QuoteInput & { ladderScale?: number; groupRoomBid?: number; groupRoomAsk?: number };

// Parsed once per accepted document: the state hands out the same object until a new copy is accepted.
const parsed = new WeakMap<object, Map<string, Fair>>();

export const reviewedFairs: FairModel = {
  fair(m: MmMarket, _now: number, view: MakerView): Fair | null {
    const doc = view.doc('fairs');
    if (!doc || typeof doc !== 'object') return null;
    let rows = parsed.get(doc);
    if (!rows) parsed.set(doc, (rows = parseFairs(doc)));
    return rows.get(m.id.toLowerCase()) ?? null;
  },
};

// Shares the operator holds by hand in a market (reserved shares), set on its row in the 'markets' document and
// validated where the state accepts it (src/mm/docs.ts acceptMarkets: a malformed or contradictory document is refused
// whole, a reservation cannot shrink or vanish by a reload, a removed row keeps it):
//   "manual_position": { "yes": 100, "no": 1 }   that many shares are reserved: never sold by the maker, never
//                                                 counted against a cap; whatever is held beyond them is the maker's;
//     + "cost_yes": 50.00, "cost_no": ...         optional: the cost of the reserved shares; the maker's cost is then the
//                                                 position's cost less it (never negative), instead of a pro-rata share;
//   "held_exempt": true                           the whole position is reserved, whatever its size.
const fallback = new WeakMap<object, MarketsDoc | null>();
function manualOf(m: MmMarket, view: MakerView): Reservation | undefined {
  let acc = view.acceptedDoc?.('markets') as MarketsDoc | undefined;
  if (!acc?.manual) {
    // A view without the accepted copy (tests): the same strict parse of the raw document; unusable -> none.
    const doc = view.doc('markets');
    if (!doc || typeof doc !== 'object') return undefined;
    if (!fallback.has(doc)) { try { fallback.set(doc, acceptMarkets(doc, null)); } catch { fallback.set(doc, null); } }
    acc = fallback.get(doc) ?? undefined;
  }
  return acc?.manual.get(m.id.toLowerCase());
}

/** The maker's own part of a position: reserved shares are taken off, with their stated cost, else their share of it. */
export function ownPosition(m: MmMarket, pos: Position | undefined, view: MakerView): Position | undefined {
  const man = manualOf(m, view);
  if (!pos || !man) return pos;
  if (man.all) return undefined;
  const yes = Math.max(0, pos.yes - man.yes), no = Math.max(0, pos.no - man.no);
  if (yes <= 1e-9 && no <= 1e-9) return undefined;
  const cost = (shares: number, whole: number, wholeCost: number, reservedCost: number | undefined) =>
    shares <= 1e-9 ? 0 : reservedCost !== undefined ? Math.max(0, wholeCost - reservedCost) : whole > 0 ? (wholeCost * shares) / whole : 0;
  return { ...pos, yes, no, costYes: cost(yes, pos.yes, pos.costYes, man.costYes), costNo: cost(no, pos.no, pos.costNo, man.costNo) };
}

export const v2Quoter: Quoter = {
  name: 'v2',
  // Discovery is the 'markets' document crossed with the venue listing, so every static market is ours; rolling
  // Up/Down cycles are not (owns() gets no view, so it cannot read the document).
  owns: (m) => !m.cycle,
  quote(i: QuoteInputX): QuoteOutput {
    const q = (i.view.doc('maker') as { quote: QuoteParams }).quote;
    // buildLevels' result carries need.ladder and worstCore on top of QuoteOutput; the machine reads both.
    const sided = i.groupRoomBid !== undefined || i.groupRoomAsk !== undefined ? { groupRoomBid: i.groupRoomBid, groupRoomAsk: i.groupRoomAsk } : {};
    return buildLevels(i.market, i.fair, i.foreign, i.position, { mode: i.mode, growthScale: i.growthScale, ladderScale: i.ladderScale, cash: i.cash, staleDays: i.staleDays, groupRoom: i.groupRoom, ...sided }, q);
  },
};

export const V2_PROFILE: MakerProfile = { name: 'v2', quoters: [v2Quoter], fairs: reviewedFairs, ownPosition, marketsDocRequired: true };
