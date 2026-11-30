// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
import { test } from "node:test";
import assert from "node:assert/strict";
import { Engine } from "../../src/engine/engine.ts";
import type { EngineConfig } from "../../src/engine/engine.ts";
import { levelsToOrders, plan, yesView } from "../../src/engine/orders.ts";
import { PaperVenue } from "../../src/engine/paper.ts";
import { buildLevels } from "../../src/engine/quote.ts";
import type { QuoteCtx } from "../../src/engine/quote.ts";
import type { Book, Fair, LiveOrder, Market, Position } from "../../src/engine/types.ts";
import { log } from "../../src/log.ts";

log.setSink(() => {});

const mkt = (over: Partial<Market> = {}): Market => ({
  id: "c1", slug: "m1", title: "M1", family: "economics", eventSlug: "e", yesToken: "Y", noToken: "N",
  priceScale: 100, minTick: 1, maxTick: 99, sizeStep: 1, minNotional: 0.1, closeAt: null,
  lp: { minShares: 10, maxSpreadTicks: 4, poolPerDay: 1 }, ...over,
});
const Q = { targetShare: 0.8, relaxTicks: 2, minPairMaxThroughTicks: 4, maxShares: 800, marketCap: 300, marketCapNoLp: 80, staleCap: 40, heldCap: 120, fallbackShares: 20, fallbackHalfWidth: 2, cashBuffer: 20 }; // illustrative, wide
const LAD = { ...Q, ladderLevels: 2, ladderStepTicks: 1, ladderShares: 10, ladderCap: 10, ladderBuyMultiple: 2 };
const fair = (p: number): Fair => ({ p, halfBand: 0, expiresAt: null, source: "test" });
const empty: Book = { bids: [], asks: [], ts: 0 };
const foreignBook: Book = { bids: [{ price: 48, size: 80 }], asks: [{ price: 51, size: 80 }], ts: 0 };
const ctx: QuoteCtx = { mode: "normal", growthScale: 1, cash: 10_000, staleDays: 0, groupRoom: Infinity };
const half: Position = { marketId: "c1", yes: 120, no: 0, costYes: 60, costNo: 0 };
const capped: Position = { marketId: "c1", yes: 300, no: 0, costYes: 150, costNo: 0 };

// The fixtures of engine.test.ts, plus a few edges.
const fixtures: [Market, Fair | null, Book, Position | undefined, QuoteCtx][] = [
  [mkt(), fair(0.4), empty, undefined, ctx],
  [mkt(), fair(0.5), foreignBook, undefined, ctx],
  [mkt(), fair(0.4), { bids: [{ price: 58, size: 80 }], asks: [{ price: 62, size: 80 }], ts: 0 }, undefined, ctx],
  [mkt(), fair(0.5), { bids: [{ price: 90, size: 1 }], asks: [{ price: 95, size: 80 }], ts: 0 }, undefined, ctx],
  [mkt(), fair(0.5), foreignBook, undefined, { ...ctx, groupRoom: 30 }],
  [mkt(), fair(0.5), { bids: [{ price: 44, size: 5 }], asks: [{ price: 45, size: 5 }], ts: 0 }, undefined, ctx],
  [mkt(), fair(0.885), { bids: [{ price: 88, size: 500 }], asks: [{ price: 89, size: 500 }], ts: 0 }, undefined, ctx],
  [mkt(), fair(0.5), foreignBook, half, ctx],
  [mkt(), fair(0.5), foreignBook, capped, ctx],
  [mkt(), fair(0.5), foreignBook, undefined, { ...ctx, mode: "minimum_only" }],
  [mkt(), fair(0.5), foreignBook, undefined, { ...ctx, staleDays: 2 }],
  [mkt(), fair(0.5), foreignBook, undefined, { ...ctx, growthScale: 0 }],
  [mkt(), fair(0.5), foreignBook, undefined, { ...ctx, cash: 30 }],
  [mkt(), fair(0.003), empty, undefined, ctx],
  [mkt(), fair(0.997), empty, undefined, ctx],
  [mkt({ lp: null }), fair(0.3), empty, undefined, ctx],
  [mkt(), null, foreignBook, undefined, ctx],
];

test("ladder off (unset or 0 levels) gives byte-identical quotes", () => {
  for (const [m, f, b, p, c] of fixtures) {
    const base = buildLevels(m, f, b, p, c, Q);
    assert.deepEqual(buildLevels(m, f, b, p, c, { ...LAD, ladderLevels: 0 }), base);
    assert.deepEqual(Object.keys(base.need), ["min", "growth"]);
  }
});

test("ladder on never changes the pair (price and size) and keeps rungs strictly behind it on the grid", () => {
  for (const [m, f, b, p, c] of fixtures) {
    const base = buildLevels(m, f, b, p, c, Q);
    const r = buildLevels(m, f, b, p, c, LAD);
    assert.deepEqual(r.levels.slice(0, 2), base.levels);
    assert.deepEqual(r.need.min, base.need.min);
    assert.deepEqual(r.need.growth, base.need.growth);
    const [bid, ask] = base.levels;
    for (const l of r.levels.slice(2)) {
      assert.ok(l.price >= m.minTick && l.price <= m.maxTick);
      if (l.side === "bid") assert.ok(l.price < bid!.price);
      else assert.ok(l.price > ask!.price);
    }
    assert.ok(r.worst >= base.worst - 1e-9);
  }
});

test("empty book: two rungs a tick apart behind 39/41", () => {
  const r = buildLevels(mkt(), fair(0.4), empty, undefined, ctx, LAD);
  assert.deepEqual(r.levels, [
    { side: "bid", price: 39, size: 10 }, { side: "ask", price: 41, size: 10 },
    { side: "bid", price: 38, size: 10 }, { side: "ask", price: 42, size: 10 },
    { side: "bid", price: 37, size: 10 }, { side: "ask", price: 43, size: 10 },
  ]);
});

test("rung size: LP minimum inside the reward band, configured size outside it", () => {
  const r = buildLevels(mkt(), fair(0.4), empty, undefined, ctx, { ...LAD, ladderShares: 5, ladderStepTicks: 2 });
  // mid 40, v = 4: bid rungs at 37 (d 3, scores) and 35 (d 5, out of band)
  assert.deepEqual(r.levels.filter((l) => l.side === "bid").map((l) => [l.price, l.size]), [[39, 10], [37, 10], [35, 5]]);
  assert.deepEqual(r.levels.filter((l) => l.side === "ask").map((l) => [l.price, l.size]), [[41, 10], [43, 10], [45, 5]]);
});

test("LP share estimate counts in-band rungs", () => {
  const off = buildLevels(mkt(), fair(0.5), foreignBook, undefined, { ...ctx, mode: "normal", growthScale: 0 }, Q);
  const on = buildLevels(mkt(), fair(0.5), foreignBook, undefined, { ...ctx, growthScale: 0, ladderScale: 1 }, LAD);
  assert.ok(Number(on.info.share) > Number(off.info.share));
});

test("caps drop the outermost rungs first; the pair is never shrunk", () => {
  // Pair 10@49 = $4.90 per side; rungs $4.80, $4.70. Side limit cap 10 + ladderCap 0 fits one rung.
  const r = buildLevels(mkt(), fair(0.5), empty, undefined, ctx, { ...LAD, marketCap: 10, ladderCap: 0 });
  assert.deepEqual(r.levels.map((l) => l.price), [49, 51, 48, 52]);
  assert.ok(r.worst <= 10 + 1e-9);
  // Group room 5 is already used by the pair: ladderCap 5 allows exactly one more rung per side.
  const g = buildLevels(mkt(), fair(0.5), empty, undefined, { ...ctx, groupRoom: 5 }, { ...LAD, ladderCap: 5 });
  assert.deepEqual(g.levels.map((l) => l.price), [49, 51, 48, 52]);
  // Cash: this market's resting buys stay within cash - buffer; with $10 left over only the first depth fits.
  const c = buildLevels(mkt(), fair(0.5), empty, undefined, { ...ctx, cash: 20 + 10 + 10 }, LAD);
  assert.deepEqual(c.levels.map((l) => l.price), [49, 51, 48, 52]);
  // Portfolio ladder throttle 0: pair only, but the market still reports what the rungs would need.
  const z = buildLevels(mkt(), fair(0.5), empty, undefined, { ...ctx, ladderScale: 0 }, LAD);
  assert.equal(z.levels.length, 2);
  assert.ok(Math.abs((z.need.ladder ?? 0) - 19) < 1e-9); // 4.80 + 4.70 a side
});

test("pinned side and held-exposure graduation: no rungs on the pinned side, fewer on the growing side", () => {
  const p = buildLevels(mkt(), fair(0.5), foreignBook, capped, ctx, LAD);
  assert.deepEqual(p.levels.filter((l) => l.side === "bid"), [{ side: "bid", price: 1, size: 10 }]);
  assert.equal(p.levels.filter((l) => l.side === "ask").length, 3);
  const h = buildLevels(mkt(), fair(0.5), foreignBook, { ...half, yes: 200, costYes: 100 }, ctx, LAD); // grad 1/6 ($100 of the $120 held cap)
  assert.equal(h.levels.filter((l) => l.side === "bid").length, 2);
  // Fair in the 1c tail: bid pinned at 1c, no bid rungs.
  const t = buildLevels(mkt(), fair(0.003), empty, undefined, ctx, LAD);
  assert.deepEqual(t.levels.filter((l) => l.side === "bid").map((l) => l.price), [1]);
});

test("no rungs in minimum-only mode or without a fair", () => {
  assert.equal(buildLevels(mkt(), fair(0.5), foreignBook, undefined, { ...ctx, mode: "minimum_only" }, LAD).levels.length, 2);
  assert.equal(buildLevels(mkt(), null, foreignBook, undefined, ctx, LAD).levels.length, 2);
});

test("worst and need include the rungs", () => {
  const r = buildLevels(mkt(), fair(0.4), empty, undefined, ctx, LAD);
  // bids 39, 38, 37 x10 -> $11.40 if NO; asks 41, 42, 43 x10 -> 10 x (0.59 + 0.58 + 0.57) = $17.40 if YES
  assert.ok(Math.abs(r.worst - 17.4) < 1e-9);
  assert.ok(Math.abs((r.worstCore ?? 0) - 5.9) < 1e-9);
  assert.ok(Math.abs((r.need.ladder ?? 0) - (0.38 + 0.37 + 0.58 + 0.57) * 10) < 1e-9);
});

test("inventory backs the best rungs first; the rest are NO buys at the complement", () => {
  const m = mkt();
  const levels = buildLevels(m, fair(0.6), empty, undefined, ctx, LAD).levels; // asks 61, 62, 63
  const os = levelsToOrders(m, levels, { marketId: "c1", yes: 15, no: 0, costYes: 9, costNo: 0 });
  const asks = os.filter((o) => yesView(o, 100).side === "ask").map((o) => [o.outcome, o.side, o.price, o.size]);
  assert.deepEqual(asks, [["YES", "SELL", 61, 10], ["YES", "SELL", 62, 5], ["NO", "BUY", 38, 5], ["NO", "BUY", 37, 10]]);
});

const asLive = (os: ReturnType<typeof levelsToOrders>): LiveOrder[] => os.map((o, i) => ({ ...o, id: `o${i}`, remaining: o.size, placedAt: 0 }));

test("plan: a one-tick move of the pair touches at most two orders per side, not the whole ladder", () => {
  const m = mkt();
  const at = (b: number, a: number) => levelsToOrders(m, [
    { side: "bid", price: b, size: 100 }, { side: "ask", price: a, size: 100 },
    { side: "bid", price: b - 1, size: 10 }, { side: "ask", price: a + 1, size: 10 },
    { side: "bid", price: b - 2, size: 10 }, { side: "ask", price: a + 2, size: 10 },
  ], undefined);
  const live = asLive(at(49, 52));
  const p = plan(m, at(50, 52), live, { sideCap: 300, minShares: 10 });
  assert.equal(p.cancel.length, 2); // old pair bid at 49 (now a 10-share rung) and the outermost rung 47
  assert.equal(p.placeFirst.length + p.placeAfter.length, 2); // 50 (pair) and 49 (rung)
  assert.ok(p.cancel.every((o) => yesView(o, 100).side === "bid"));
  // Unchanged ladder: nothing to do.
  const same = plan(m, at(49, 52), live, { sideCap: 300, minShares: 10 });
  assert.deepEqual([same.cancel.length, same.placeFirst.length, same.placeAfter.length], [0, 0, 0]);
});

const cfg: EngineConfig = {
  refreshMs: 1e9, resyncMs: 1e9, discoveryMs: 1e9, heartbeatMs: 1e9, quoteCutoffMs: 90_000, quote: LAD, portfolioBuyMultiple: 1.5,
  fillCooldown: { marketUsd: 3, allUsd: 75, windowMs: 45_000, marketMs: 30_000, allMs: 90_000 },
  limits: { totalHeldCap: 1200, realizedStop: 60, markSoft: 60, groupCap: 600 },
  restLagMs: 60, blindMs: 60_000, stopConfirmGapMs: 10,
};
const settle = () => new Promise((r) => setTimeout(r, 20));

test("engine: no rungs before every market has reported; then a full ladder, two-sided, cancelled on stop", async () => {
  const ms = Array.from({ length: 3 }, (_, i) => mkt({ id: `c${i}`, slug: `m${i}`, yesToken: `Y${i}`, noToken: `N${i}` }));
  const venue = new PaperVenue(async () => ms, async () => empty, 1000);
  const eng = new Engine(venue, { fair: () => fair(0.4) }, cfg);
  await eng.start();
  await settle();
  assert.equal(venue.orders.size, 6, "first tick: pairs only");
  eng.requoteAll();
  await settle();
  assert.equal(venue.orders.size, 18);
  assert.equal(eng.coverage().twoSided, 3);
  assert.equal(await eng.stop(), true);
  assert.equal(venue.orders.size, 0);
});

test("engine: a sibling's rungs never shrink a pair through the group room", async () => {
  const ms = [0, 1].map((i) => mkt({ id: `c${i}`, slug: `m${i}`, yesToken: `Y${i}`, noToken: `N${i}`, groupId: "g" }));
  const pairs = async (quote: typeof Q) => {
    const venue = new PaperVenue(async () => ms, async () => foreignBook, 10_000);
    const eng = new Engine(venue, { fair: () => fair(0.5) }, { ...cfg, quote, portfolioBuyMultiple: 10, limits: { ...cfg.limits, groupCap: 60 } });
    await eng.start();
    for (let i = 0; i < 3; i++) eng.requoteAll(), await settle();
    const best = ms.map((m) => {
      const os = [...venue.orders.values()].filter((o) => o.marketId === m.id).map((o) => ({ ...yesView(o, 100), size: o.remaining }));
      const bb = Math.max(...os.filter((o) => o.side === "bid").map((o) => o.price));
      const ba = Math.min(...os.filter((o) => o.side === "ask").map((o) => o.price));
      return os.filter((o) => (o.side === "bid" && o.price === bb) || (o.side === "ask" && o.price === ba)).sort((x, y) => x.price - y.price);
    });
    const n = venue.orders.size;
    await eng.stop();
    return { best, n };
  };
  const off = await pairs(Q);
  const on = await pairs(LAD);
  assert.deepEqual(on.best, off.best);
  assert.ok(on.n > off.n);
});
