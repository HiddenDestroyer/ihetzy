// buildLevels' optional per-side group room (src/mm/group.ts): unset or equal to groupRoom = today's result exactly;
// otherwise each side's pair and ladder rungs are capped by their own side's room.
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildLevels } from "../../src/engine/quote.ts";
import type { QuoteCtx, QuoteParams } from "../../src/engine/quote.ts";
import type { Book, Fair, Market, Position } from "../../src/engine/types.ts";

const mkt = (over: Partial<Market> = {}): Market => ({
  id: "c1", slug: "m1", title: "M1", family: "economics", eventSlug: "e", yesToken: "Y", noToken: "N",
  priceScale: 100, minTick: 1, maxTick: 99, sizeStep: 1, minNotional: 0.1, closeAt: null,
  lp: { minShares: 10, maxSpreadTicks: 4, poolPerDay: 1 }, ...over,
});
const Q: QuoteParams = { targetShare: 0.8, relaxTicks: 2, minPairMaxThroughTicks: 4, maxShares: 300, marketCap: 50, marketCapNoLp: 12, staleCap: 6, heldCap: 50, fallbackShares: 10, fallbackHalfWidth: 2, cashBuffer: 40 }; // illustrative; marketCap binds both free pair sides at fair 0.45
const LAD: QuoteParams = { ...Q, ladderLevels: 2, ladderStepTicks: 1, ladderShares: 10, ladderCap: 20, ladderBuyMultiple: 4 };
const fair = (p: number): Fair => ({ p, halfBand: 0, expiresAt: null, source: "test" });
const book = (b: number, a: number, s = 60): Book => ({ bids: [{ price: b, size: s }], asks: [{ price: a, size: s }], ts: 0 });
const ctx: QuoteCtx = { mode: "normal", growthScale: 1, cash: 500, staleDays: 0, groupRoom: 300 };
const pos: Position = { marketId: "c1", yes: 0, no: 30, costYes: 0, costNo: 25 };

const cases: [string, Market, Fair, Book, Position | undefined][] = [
  ["mid", mkt(), fair(0.45), book(44, 47), undefined],
  ["cheap bucket", mkt(), fair(0.03), book(2, 4), undefined],
  ["held NO", mkt(), fair(0.2), book(19, 22), pos],
  ["tail", mkt(), fair(0.015), book(1, 3), undefined],
];

test("per-side room equal to groupRoom (or unset) gives exactly today's result, ladder on and off", () => {
  for (const q of [Q, LAD]) for (const [name, m, f, b, p] of cases) for (const room of [0, 7, 40, 100, 300, Infinity]) {
    const base = buildLevels(m, f, b, p, { ...ctx, groupRoom: room }, q);
    const sided = buildLevels(m, f, b, p, { ...ctx, groupRoom: room, groupRoomBid: room, groupRoomAsk: room }, q);
    assert.deepEqual(sided.levels, base.levels, `${name} room ${room}`);
    assert.equal(sided.worst, base.worst);
    assert.equal(sided.worstCore, base.worstCore);
    assert.deepEqual(sided.need, base.need);
    const { capB, capA, ...rest } = sided.info as Record<string, unknown>;
    assert.deepEqual(rest, base.info);
    assert.equal(capB, Math.min(q.marketCap, Math.max(0, room)));
    assert.equal(capA, capB);
    assert.equal("capB" in base.info, false, "the info of a quote without per-side rooms is unchanged");
  }
});

test("core reports the pair's loss per resolution, held position included", () => {
  const r = buildLevels(mkt(), fair(0.2), book(19, 22), pos, ctx, LAD);
  const bid = r.levels[0]!, ask = r.levels[1]!;
  assert.ok(Math.abs(r.core!.no - (25 - 30 + (bid.size * bid.price) / 100)) < 1e-9);
  assert.ok(Math.abs(r.core!.yes - (25 + (ask.size * (100 - ask.price)) / 100)) < 1e-9);
  assert.equal(r.worstCore, Math.max(r.core!.no, r.core!.yes, 0));
});

test("each side is capped by its own room; the other side is not", () => {
  const m = mkt(), f = fair(0.45), b = book(44, 47);
  const free = buildLevels(m, f, b, undefined, { ...ctx, groupRoom: Infinity }, LAD);
  const r = buildLevels(m, f, b, undefined, { ...ctx, groupRoom: 10, groupRoomBid: 10, groupRoomAsk: Infinity }, LAD);
  assert.ok(r.core!.no <= 10 + 1e-9 || r.levels[0]!.size === 10, "bid pair within its room (or the minimum)");
  assert.equal(r.levels.find((l) => l.side === "ask")!.size, free.levels.find((l) => l.side === "ask")!.size, "ask pair as without a group limit");
  // rungs: each side's total within its own room + ladderCap
  const sideUsd = (s: "bid" | "ask") => r.levels.filter((l) => l.side === s).reduce((t, l) => t + (s === "bid" ? l.size * l.price : l.size * (100 - l.price)) / 100, 0);
  assert.ok(sideUsd("bid") <= Math.max(10, r.core!.no) + 20 + 1e-9);
  assert.ok(sideUsd("ask") <= 50 + 20 + 1e-9);
  // and the mirror image
  const s = buildLevels(m, f, b, undefined, { ...ctx, groupRoom: 10, groupRoomBid: Infinity, groupRoomAsk: 10 }, LAD);
  assert.equal(s.levels.find((l) => l.side === "bid")!.size, free.levels.find((l) => l.side === "bid")!.size);
  assert.ok(s.core!.yes <= 10 + 1e-9 || s.levels[1]!.size === 10);
});

test("a negative side room (a held gain on that side) is not raised to zero", () => {
  const gain: Position = { marketId: "c1", yes: 0, no: 40, costYes: 0, costNo: 20 }; // loss if NO = 20 - 40 = -20
  const r = buildLevels(mkt(), fair(0.2), book(19, 22), gain, { ...ctx, groupRoom: -10, groupRoomBid: -10, groupRoomAsk: 100 }, Q);
  assert.ok(r.core!.no <= -10 + 1e-9 || r.levels[0]!.size === 10, `bid side ${r.core!.no}`);
});

test("a cheap bucket's ask side uses its own room: more ask size with ask room than with the shared room", () => {
  const m = mkt(), f = fair(0.03), b = book(2, 4);
  const shared = buildLevels(m, f, b, undefined, { ...ctx, groupRoom: 30 }, Q);
  const sided = buildLevels(m, f, b, undefined, { ...ctx, groupRoom: 30, groupRoomBid: 30, groupRoomAsk: 100 }, Q);
  assert.ok(sided.levels[1]!.size > shared.levels[1]!.size);
  assert.deepEqual(sided.levels[0], shared.levels[0]);
});
