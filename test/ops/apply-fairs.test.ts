// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
import { test } from "node:test";
import assert from "node:assert/strict";
import { applyRefresh } from "../../src/ops/apply-fairs.ts";

const NOW = Date.parse("2026-11-12T12:00:00Z");
const markets = [
  { condition_id: "0xa", event_slug: "cpi", question: "Below 3%", quote_until: "2026-11-30T00:00:00Z" },
  { condition_id: "0xb", event_slug: "cpi", question: "3% or higher", quote_until: "2026-11-30T00:00:00Z" },
  { condition_id: "0xc", event_slug: "summit", question: "Will X attend?", quote_until: "2026-11-15T00:00:00Z" },
];
const base = () => ({ "0xa": { probability: 0.4 }, "0xb": { probability: 0.6 }, "0xc": { probability: 0.05 } });
const meta = { asOf: "2026-11-12T11:00:00Z", rationale: "why" };

test("bucket refresh writes every bucket with a 7-day deadline", () => {
  const fairs = base();
  applyRefresh(fairs, markets, { event_slug: "cpi", buckets: { "Below 3%": 0.3, "3% or higher": 0.7 }, ...meta }, { now: NOW });
  assert.equal(fairs["0xa"].probability, 0.3);
  assert.equal((fairs["0xb"] as any).effective_deadline, "2026-11-19T11:00:00Z");
});

test("deadline never passes the market's quote end or the requested validUntil", () => {
  const fairs = base();
  applyRefresh(fairs, markets, { event_slug: "summit", probability: 0.03, ...meta }, { now: NOW });
  assert.equal((fairs["0xc"] as any).effective_deadline, "2026-11-15T00:00:00Z");
  applyRefresh(fairs, markets, { event_slug: "summit", probability: 0.03, validUntil: "2026-11-13T00:00:00Z", ...meta }, { now: NOW });
  assert.equal((fairs["0xc"] as any).effective_deadline, "2026-11-13T00:00:00Z");
});

test("rejects bad sums, missing buckets, out-of-range values and large moves", () => {
  const run = (r: any, o = {}) => () => applyRefresh(base(), markets, { ...meta, ...r }, { now: NOW, ...o });
  assert.throws(run({ event_slug: "cpi", buckets: { "Below 3%": 0.3, "3% or higher": 0.6 } }), /sum/);
  assert.throws(run({ event_slug: "cpi", buckets: { "Below 3%": 1 } }), /missing/);
  assert.throws(run({ event_slug: "cpi", probability: 0.5 }), /give buckets/);
  assert.throws(run({ event_slug: "summit", probability: 0 }), /outside/);
  assert.throws(run({ event_slug: "summit", probability: 0.5 }), /moves/);
  assert.doesNotThrow(run({ event_slug: "summit", probability: 0.5 }, { allowLargeMove: true }));
  assert.throws(run({ event_slug: "nope", probability: 0.5 }), /no market/);
});
