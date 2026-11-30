// 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
// The pair is not anchored on a foreign level below the reward minimum size. Without this rule a 3-share foreign bid
// far under fair held our bid 11c under fair; a minimum-size level is still joined and a small level still bounds
// post-only prices.
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildLevels } from "../../src/engine/quote.ts";
import type { QuoteCtx } from "../../src/engine/quote.ts";
import type { Book, Fair, Market, Position } from "../../src/engine/types.ts";

const mkt: Market = {
  id: "c1", slug: "m1", title: "M1", family: "geopolitics", eventSlug: "e", yesToken: "Y", noToken: "N",
  priceScale: 100, minTick: 1, maxTick: 99, sizeStep: 1, minNotional: 0.1, closeAt: null,
  lp: { minShares: 10, maxSpreadTicks: 4, poolPerDay: 1 },
};
const Q = { targetShare: 0.8, relaxTicks: 2, minPairMaxThroughTicks: 4, maxShares: 150, marketCap: 50, marketCapNoLp: 12, staleCap: 6, heldCap: 35, fallbackShares: 10, fallbackHalfWidth: 2, cashBuffer: 20 }; // illustrative
const fair = (p: number): Fair => ({ p, halfBand: 0, expiresAt: null, source: "test" });
const ctx: QuoteCtx = { mode: "normal", growthScale: 1, cash: 250, staleDays: 0, groupRoom: 100 };
const px = (r: ReturnType<typeof buildLevels>, side: "bid" | "ask") => r.levels.filter((l) => l.side === side).map((l) => l.price).sort((a, b) => (side === "bid" ? b - a : a - b))[0];

test("anchor: a foreign bid below the minimum size, far under fair, does not drag the pair", () => {
  const book: Book = { bids: [{ price: 30, size: 2 }], asks: [], ts: 0 };
  const r = buildLevels(mkt, fair(0.65), book, undefined, ctx, Q);
  assert.equal(px(r, "bid"), 64);
  assert.equal(px(r, "ask"), 66);
  const same = buildLevels(mkt, fair(0.65), { bids: [], asks: [], ts: 0 }, undefined, ctx, Q);
  assert.deepEqual(r.levels, same.levels);
});

test("anchor: a foreign level of at least the minimum size is still joined", () => {
  const book: Book = { bids: [{ price: 62, size: 3 }, { price: 61, size: 40 }], asks: [{ price: 67, size: 40 }], ts: 0 };
  const r = buildLevels(mkt, fair(0.65), book, undefined, ctx, Q);
  assert.equal(px(r, "bid"), 62); // joins 61 and improves one tick (wide), not anchored on the 3-share 62
  assert.equal(px(r, "ask"), 66);
});

test("anchor: a small foreign order still bounds post-only prices (never crossed)", () => {
  const book: Book = { bids: [{ price: 66, size: 3 }], asks: [{ price: 64, size: 3 }], ts: 0 };
  const r = buildLevels(mkt, fair(0.65), book, undefined, ctx, Q);
  assert.ok(px(r, "bid")! < 64);
  assert.ok(px(r, "ask")! > 66);
});

test("anchor: with a held NO position and the same small foreign bid, the pair is two-sided near fair once heldCap allows it", () => {
  const pos: Position = { marketId: "c1", yes: 0, no: 50, costYes: 0, costNo: 24 };
  const r = buildLevels(mkt, fair(0.65), { bids: [{ price: 30, size: 2 }], asks: [], ts: 0 }, pos, ctx, Q);
  assert.equal(px(r, "bid"), 64);
  assert.equal(px(r, "ask"), 66);
});
