// 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
import { test } from "node:test";
import assert from "node:assert/strict";
import { Engine } from "../../src/engine/engine.ts";
import type { EngineConfig } from "../../src/engine/engine.ts";
import { levelsToOrders, plan, yesView } from "../../src/engine/orders.ts";
import { PaperVenue } from "../../src/engine/paper.ts";
import { buildLevels, lpCombine, lpWeight } from "../../src/engine/quote.ts";
import { heldExposure, sampleMode } from "../../src/engine/risk.ts";
import type { Book, Fair, LiveOrder, Market } from "../../src/engine/types.ts";
import { log } from "../../src/log.ts";

log.setSink(() => {});

const mkt = (over: Partial<Market> = {}): Market => ({
  id: "c1", slug: "m1", title: "M1", family: "economics", eventSlug: "e", yesToken: "Y", noToken: "N",
  priceScale: 100, minTick: 1, maxTick: 99, sizeStep: 1, minNotional: 0.1, closeAt: null,
  lp: { minShares: 10, maxSpreadTicks: 4, poolPerDay: 1 }, ...over,
});
const Q = { targetShare: 0.8, relaxTicks: 2, minPairMaxThroughTicks: 4, maxShares: 800, marketCap: 300, marketCapNoLp: 80, staleCap: 40, heldCap: 120, fallbackShares: 20, fallbackHalfWidth: 2, cashBuffer: 20 }; // illustrative, wide
const fair = (p: number): Fair => ({ p, halfBand: 0, expiresAt: null, source: "test" });
const empty: Book = { bids: [], asks: [], ts: 0 };
const ctx = { mode: "normal" as const, growthScale: 1, cash: 10_000, staleDays: 0, groupRoom: Infinity };
const cfg: EngineConfig = {
  refreshMs: 1e9, resyncMs: 1e9, discoveryMs: 1e9, heartbeatMs: 1e9, quoteCutoffMs: 90_000, quote: Q, portfolioBuyMultiple: 1.5,
  fillCooldown: { marketUsd: 3, allUsd: 75, windowMs: 45_000, marketMs: 30_000, allMs: 90_000 },
  limits: { totalHeldCap: 1200, realizedStop: 60, markSoft: 60, groupCap: 600 },
  restLagMs: 60, blindMs: 60_000, stopConfirmGapMs: 10,
};
const settle = () => new Promise((r) => setTimeout(r, 20));
const foreignBook: Book = { bids: [{ price: 48, size: 80 }], asks: [{ price: 51, size: 80 }], ts: 0 };
const side = (ls: { side: string; price: number; size: number }[], s: string) => ls.find((l) => l.side === s)!;

test("venue LP weights match the published table", () => {
  assert.deepEqual([0, 1, 2, 3, 4].map((d) => lpWeight(d, 4)), [1, 0.5625, 0.25, 0.0625, 0]);
  assert.equal(lpCombine(90, 10, 50, 100), 30); // one-sided scores a third inside 10c-90c
  assert.equal(lpCombine(90, 10, 5, 100), 10); // two-sided required in the tails
});

test("empty book: minimum pair one tick either side of fair", () => {
  const r = buildLevels(mkt(), fair(0.4), empty, undefined, ctx, Q);
  assert.deepEqual(r.levels, [{ side: "bid", price: 39, size: 10 }, { side: "ask", price: 41, size: 10 }]);
});

test("contested market: improves a wide inside and sizes for 80% of the pool", () => {
  const r = buildLevels(mkt(), fair(0.5), foreignBook, undefined, ctx, Q);
  const b = side(r.levels, "bid"), a = side(r.levels, "ask");
  assert.deepEqual([b.price, a.price], [49, 50]); // 48/51 is 3 wide: step inside by one tick each
  // mid 49.5; the foreign 80 a side at 1.5 ticks: 80*(2.5/4)^2 = 31.25; we sit 0.5 away: w = 0.765625
  assert.equal(b.size, Math.ceil((4 * 31.25) / 0.765625)); // 0.8 / 0.2 = 4 x everyone else
  assert.equal(a.size, b.size);
});

test("fair far from the book: growth only on the right side of fair; the minimum pair goes at most 4 ticks through", () => {
  const book: Book = { bids: [{ price: 58, size: 80 }], asks: [{ price: 62, size: 80 }], ts: 0 };
  const r = buildLevels(mkt(), fair(0.4), book, undefined, ctx, Q);
  const b = side(r.levels, "bid"), a = side(r.levels, "ask");
  assert.ok(b.price <= 44, "bid bounded at fair + 4 ticks");
  assert.equal(b.size, 10, "bid is out of band: minimum only");
  assert.ok(a.price > 58 && a.size > 10, "ask is on the right side of fair: joins and grows");
});

test("a 1-share bait quote cannot drag the minimum pair far through fair", () => {
  const book: Book = { bids: [{ price: 90, size: 1 }], asks: [{ price: 95, size: 80 }], ts: 0 };
  const r = buildLevels(mkt(), fair(0.5), book, undefined, ctx, Q);
  assert.ok(side(r.levels, "bid").price <= 54);
});

test("group room caps a market's worst case", () => {
  const r = buildLevels(mkt(), fair(0.5), foreignBook, undefined, { ...ctx, groupRoom: 30 }, Q);
  assert.ok(r.worst <= 30 + 1e-9 && side(r.levels, "bid").size > 10);
});

test("quotes never cross the foreign book", () => {
  const book: Book = { bids: [{ price: 44, size: 5 }], asks: [{ price: 45, size: 5 }], ts: 0 };
  const r = buildLevels(mkt(), fair(0.5), book, undefined, ctx, Q);
  assert.ok(side(r.levels, "bid").price <= 44 && side(r.levels, "ask").price >= 45);
});

test("dollar cap: the cheap side can be large, the expensive side is bounded", () => {
  const book: Book = { bids: [{ price: 88, size: 500 }], asks: [{ price: 89, size: 500 }], ts: 0 };
  const r = buildLevels(mkt(), fair(0.885), book, undefined, ctx, Q);
  const b = side(r.levels, "bid"), a = side(r.levels, "ask");
  assert.ok((b.size * b.price) / 100 <= 300 + 1e-9 && (a.size * (100 - a.price)) / 100 <= 300 + 1e-9);
  assert.ok(a.size > b.size);
});

test("held exposure shrinks the growing side, then pins it at the boundary; never one-sided", () => {
  const half = { marketId: "c1", yes: 180, no: 0, costYes: 90, costNo: 0 }; // $90 of the $120 held cap
  const a = buildLevels(mkt(), fair(0.5), foreignBook, half, ctx, Q);
  assert.ok(side(a.levels, "bid").size < side(a.levels, "ask").size);
  const capped = { marketId: "c1", yes: 300, no: 0, costYes: 150, costNo: 0 };
  const b = buildLevels(mkt(), fair(0.5), foreignBook, capped, ctx, Q);
  assert.deepEqual(side(b.levels, "bid"), { side: "bid", price: 1, size: 10 });
  assert.ok(side(b.levels, "ask").size > 10);
});

test("minimum-only mode and a stale fair both keep two sides", () => {
  const r = buildLevels(mkt(), fair(0.5), foreignBook, undefined, { ...ctx, mode: "minimum_only" }, Q);
  assert.deepEqual(r.levels.map((l) => l.size), [10, 10]);
  const s = buildLevels(mkt(), fair(0.5), foreignBook, undefined, { ...ctx, staleDays: 2 }, Q);
  const b = side(s.levels, "bid");
  assert.ok(b.size > 10 && (b.size * b.price) / 100 <= 40 + 1e-9, "stale fair still grows, under the $40 cap");
  assert.ok(b.price <= 50 && side(s.levels, "ask").price >= 50, "a stale fair gets no growth through fair");
});

test("portfolio throttle and cash limit scale growth, never the minimum", () => {
  const r = buildLevels(mkt(), fair(0.5), foreignBook, undefined, { ...ctx, growthScale: 0 }, Q);
  assert.deepEqual(r.levels.map((l) => l.size), [10, 10]);
  assert.ok(r.need.growth > 0);
  const poor = buildLevels(mkt(), fair(0.5), foreignBook, undefined, { ...ctx, cash: 30 }, Q);
  assert.deepEqual(poor.levels.map((l) => l.size), [10, 10]);
});

test("asks use held YES first, the rest is BUY NO at the complement", () => {
  const m = mkt();
  const os = levelsToOrders(m, [{ side: "ask", price: 60, size: 30 }, { side: "bid", price: 55, size: 10 }], { marketId: "c1", yes: 12, no: 0, costYes: 6, costNo: 0 });
  assert.deepEqual(os.map((o) => [o.outcome, o.side, o.price, o.size]), [["YES", "BUY", 55, 10], ["YES", "SELL", 60, 12], ["NO", "BUY", 40, 18]]);
  assert.deepEqual(yesView(os[2]!, 100), { side: "ask", price: 60 });
});

const lo = (id: string, outcome: "YES" | "NO", sd: "BUY" | "SELL", price: number, size: number): LiveOrder =>
  ({ id, marketId: "c1", token: outcome === "YES" ? "Y" : "N", outcome, side: sd, price, size, remaining: size, placedAt: 0 });
const PO = { sideCap: 300, minShares: 10 };

test("plan keeps unchanged orders, places non-crossing replacements before cancelling", () => {
  const m = mkt();
  const live = [lo("a", "YES", "BUY", 39, 100), lo("b", "NO", "BUY", 59, 100)]; // bid 39 / ask 41
  const want = levelsToOrders(m, [{ side: "bid", price: 39, size: 100 }, { side: "ask", price: 42, size: 100 }], undefined);
  const p = plan(m, want, live, PO);
  assert.deepEqual(p.cancel.map((o) => o.id), ["b"]);
  assert.equal(p.placeFirst.length, 1); // ask 42 cannot cross anything: placed before the cancel
  assert.equal(p.placeAfter.length, 0);
  // Moving the bid up through our own old ask must wait for the cancel.
  const p2 = plan(m, levelsToOrders(m, [{ side: "bid", price: 43, size: 100 }, { side: "ask", price: 45, size: 100 }], undefined), live, PO);
  assert.equal(p2.placeAfter.length, 1);
  assert.equal(p2.placeFirst.length, 1);
});

test("plan: a big replacement only sends a minimum piece first, so exposure never doubles", () => {
  const m = mkt();
  const live = [lo("a", "YES", "BUY", 49, 500)];
  const p = plan(m, levelsToOrders(m, [{ side: "bid", price: 48, size: 500 }], undefined), live, PO);
  assert.deepEqual(p.placeFirst.map((o) => o.size), [10]);
  assert.deepEqual(p.placeAfter.map((o) => o.size), [490]);
  // Two orders at one price summing to the desired size are then kept as they are.
  const again = plan(m, levelsToOrders(m, [{ side: "bid", price: 48, size: 500 }], undefined), [lo("x", "YES", "BUY", 48, 10), lo("y", "YES", "BUY", 48, 490)], PO);
  assert.deepEqual([again.cancel.length, again.placeFirst.length, again.placeAfter.length], [0, 0, 0]);
});

test("plan: a replacement SELL waits while the old SELL still locks the shares", () => {
  const m = mkt();
  const pos = { marketId: "c1", yes: 50, no: 0, costYes: 20, costNo: 0 };
  const p = plan(m, levelsToOrders(m, [{ side: "ask", price: 61, size: 50 }], pos), [lo("s", "YES", "SELL", 60, 50)], PO);
  assert.equal(p.placeFirst.length, 0);
  assert.deepEqual(p.placeAfter.map((o) => [o.side, o.price, o.size]), [["SELL", 61, 50]]);
});

test("risk: held exposure and account mode samples", () => {
  assert.equal(heldExposure({ marketId: "x", yes: 100, no: 100, costYes: 40, costNo: 60 }), 0); // complete sets are riskless
  assert.equal(heldExposure({ marketId: "x", yes: 100, no: 0, costYes: 40, costNo: 0 }), 40);
  const lim = cfg.limits;
  assert.equal(sampleMode(-10, -70, 0, lim), "minimum_only");
  assert.equal(sampleMode(0, 0, 0, lim), "normal");
  assert.equal(sampleMode(-60, 0, 0, lim), "stopped");
});

test("engine: quotes every market two-sided, reacts to a fill, cancels all on stop", async () => {
  const ms = [mkt(), mkt({ id: "c2", slug: "m2", yesToken: "Y2", noToken: "N2", lp: null })];
  const venue = new PaperVenue(async () => ms, async () => empty, 1000);
  const eng = new Engine(venue, { fair: () => fair(0.5) }, cfg);
  await eng.start();
  await settle();
  let c = eng.coverage();
  assert.equal(c.twoSided, 2);
  assert.deepEqual(c.dark, []);
  const bid = [...venue.orders.values()].find((o) => o.marketId === "c1" && o.outcome === "YES" && o.side === "BUY")!;
  venue.fill(bid.id);
  await settle();
  c = eng.coverage();
  assert.equal(c.twoSided, 2, "still two-sided after the fill");
  assert.equal(eng.positions.get("c1")!.yes, bid.size);
  assert.ok([...venue.orders.values()].some((o) => o.marketId === "c1" && o.outcome === "YES" && o.side === "SELL"), "held YES is offered");
  assert.equal(await eng.stop(), true);
  assert.equal(venue.orders.size, 0);
});

test("engine: expired fair keeps the market two-sided instead of going dark", async () => {
  const venue = new PaperVenue(async () => [mkt()], async () => empty, 1000);
  const eng = new Engine(venue, { fair: () => ({ p: 0.5, halfBand: 0, expiresAt: 1, source: "old" }) }, cfg);
  await eng.start();
  await settle();
  assert.equal(eng.coverage().twoSided, 1);
  assert.ok([...venue.orders.values()].every((o) => o.size >= 10));
  await eng.stop();
});

test("engine: first tick never over-commits (no growth until every market has reported)", async () => {
  const ms = Array.from({ length: 29 }, (_, i) => mkt({ id: `c${i}`, slug: `m${i}`, yesToken: `Y${i}`, noToken: `N${i}` }));
  const venue = new PaperVenue(async () => ms, async () => foreignBook, 207);
  let peak = 0;
  const place = venue.place.bind(venue);
  venue.place = async (os) => {
    const r = await place(os);
    peak = Math.max(peak, [...venue.orders.values()].filter((o) => o.side === "BUY").reduce((s, o) => s + (o.remaining * o.price) / 100, 0));
    return r;
  };
  const eng = new Engine(venue, { fair: () => fair(0.5) }, cfg);
  await eng.start();
  await settle();
  assert.ok(peak <= 29 * 10.5, `peak resting buys ${peak} is minimum pairs only`);
  await eng.stop();
});

test("engine: a lagging REST snapshot does not make it forget live orders or place duplicates", async () => {
  const venue = new PaperVenue(async () => [mkt()], async () => foreignBook, 10_000);
  const c = { ...cfg, restLagMs: 60_000 };
  const eng = new Engine(venue, { fair: () => fair(0.5) }, c);
  await eng.start();
  eng.requoteAll();
  await settle();
  const before = venue.orders.size;
  const real = venue.listOpenOrders.bind(venue);
  venue.listOpenOrders = async () => []; // REST has not caught up yet
  await eng.resync();
  eng.requoteAll();
  await settle();
  assert.equal(eng.live.size, before);
  assert.equal(venue.orders.size, before, "no duplicates");
  venue.listOpenOrders = real;
  c.restLagMs = 10;
  await eng.stop();
});

test("engine: positions are visible on the very first tick after a restart", async () => {
  const venue = new PaperVenue(async () => [mkt()], async () => foreignBook, 10_000);
  venue.positions.set("c1", { marketId: "c1", yes: 300, no: 0, costYes: 150, costNo: 0 });
  const eng = new Engine(venue, { fair: () => fair(0.5) }, cfg);
  await eng.start();
  await settle();
  assert.equal(eng.positions.get("c1")?.yes, 300);
  assert.ok([...venue.orders.values()].some((o) => o.outcome === "YES" && o.side === "SELL"), "inventory is offered, not re-bought");
  await eng.stop();
});

test("engine: a fill that arrives before the place reply does not leave a phantom order", async () => {
  const venue = new PaperVenue(async () => [mkt({ lp: null })], async () => empty, 1000);
  const place = venue.place.bind(venue);
  let once = false;
  venue.place = async (os) => {
    const r = await place(os);
    const bid = r.find((x, i) => x.ok && os[i]!.outcome === "YES" && os[i]!.side === "BUY");
    if (bid?.id && venue.orders.has(bid.id) && !once) (once = true), venue.fill(bid.id); // the stream reports the fill first
    return r;
  };
  const eng = new Engine(venue, { fair: () => fair(0.5) }, cfg);
  await eng.start();
  await settle();
  for (const o of eng.live.values()) assert.ok(venue.orders.has(o.id), "every live order really rests");
  venue.place = place;
  await eng.stop();
});

test("engine: stop waits for an in-flight placement and leaves nothing resting", async () => {
  const venue = new PaperVenue(async () => [mkt()], async () => empty, 1000);
  const place = venue.place.bind(venue);
  venue.place = async (os) => {
    await new Promise((r) => setTimeout(r, 40)); // slow venue: SIGTERM lands while this is in flight
    return place(os);
  };
  const eng = new Engine(venue, { fair: () => fair(0.5) }, { ...cfg, restLagMs: 10 });
  await eng.start();
  const stopped = await eng.stop();
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(stopped, true);
  assert.equal(venue.orders.size, 0);
});

test("engine: realized-loss stop cancels everything and places nothing more", async () => {
  let realized = 0;
  const venue = new PaperVenue(async () => [mkt()], async () => empty, 1000);
  const eng = new Engine(venue, { fair: () => fair(0.5) }, cfg, () => realized);
  let told = false;
  eng.onStopped = () => (told = true);
  await eng.start();
  await settle();
  assert.equal(venue.orders.size, 2);
  realized = -70;
  eng.requoteAll();
  await settle();
  eng.requoteAll();
  await settle();
  assert.equal(eng.mode, "stopped");
  assert.equal(venue.orders.size, 0);
  assert.ok(told);
  await eng.stop();
});
