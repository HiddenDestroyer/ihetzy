// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  baselineFile, clearTrip, ledgerChange, ledgerFile, markToFair, parseCheckpoint, picoToUsd, PnlBook, pnlStatus,
  progressError, readLedger, rebaseline,
} from "../../src/ops/pnl.ts";
import { realized, T0 } from "./fixtures.ts";

const dir = () => fs.mkdtempSync(path.join(os.tmpdir(), "ops-pnl-"));
const cp = (o: Parameters<typeof realized>[0] = {}) => parseCheckpoint(realized(o));
const book = (stateDir: string, now: { t: number }, limitUsd = 50) =>
  new PnlBook({ stateDir, account: "0xABC", venue: "https://app.agara.xyz", limitUsd, clock: () => now.t });

test("parseCheckpoint validates scale, components and identity fields", () => {
  const c = cp({ total: 120.5, seq: 7 });
  assert.equal(c.totalPico, 120_500_000_000_000n);
  assert.equal(c.eventSeq, 7n);
  assert.equal(picoToUsd(c.totalPico), 120.5);
  assert.throws(() => parseCheckpoint({ ...realized(), amountScale: 6 }), /scale/);
  const bad = realized();
  bad.totals.allTime.total = "11.000000000000";
  assert.throws(() => parseCheckpoint(bad), /do not match/);
  const neg = realized({ total: -3.5 });
  assert.equal(parseCheckpoint(neg).totalPico, -3_500_000_000_000n);
  assert.throws(() => parseCheckpoint({ ...realized(), throughEvent: { shardId: 0, eventSeq: "-1" } }), /eventSeq/);
  assert.throws(() => parseCheckpoint({ ...realized(), asOf: "2026-11-12T10:00:00" }), /asOf/);
});

test("progress rules: identity, regression, same-seq change", () => {
  assert.equal(progressError(cp({ seq: 5 }), cp({ seq: 6, total: 11 })), null);
  assert.match(progressError(cp({ seq: 5 }), cp({ seq: 4 }))!, /regressed/);
  assert.match(progressError(cp({ seq: 5 }), cp({ seq: 5, total: 12 }))!, /same sequence/);
  assert.match(progressError(cp(), cp({ coverage: "2026-11-01T00:00:00Z" }))!, /identity/);
});

test("first start writes the baseline once; a restart keeps it (lifetime continuity, no certificate)", () => {
  const s = dir(), now = { t: T0 };
  const a = book(s, now).open(cp({ total: 100, seq: 10 }), "run-a");
  assert.ok(a.ok);
  assert.ok(fs.existsSync(baselineFile(s)));
  // A second run loses 20 then stops.
  const b1 = book(s, now);
  assert.ok(b1.open(cp({ total: 100, seq: 10 }), "run-b").ok);
  now.t += 5_000;
  const o1 = b1.observe(cp({ total: 80, seq: 20, asOf: now.t }));
  assert.equal(o1.status, "ok");
  assert.equal(o1.runUsd, -20);
  assert.equal(o1.lineageUsd, -20);
  b1.recordStop(true, 0, 0);
  // Restart: the loss budget is still measured from the original baseline.
  now.t += 60_000;
  const b2 = book(s, now);
  const r = b2.open(cp({ total: 80, seq: 20, asOf: now.t }), "run-c");
  assert.ok(r.ok && r.lineageUsd === -20);
  now.t += 1_000;
  const o2 = b2.observe(cp({ total: 75, seq: 21, asOf: now.t }));
  assert.equal(o2.runUsd, -5);
  assert.equal(o2.lineageUsd, -25);
});

test("the loss stop trips on lineage, latches across restarts and needs an explicit clear", () => {
  const s = dir(), now = { t: T0 };
  const b = book(s, now, 50);
  assert.ok(b.open(cp({ total: 100, seq: 1 }), "r1").ok);
  now.t += 1000;
  assert.equal(b.observe(cp({ total: 60, seq: 2, asOf: now.t })).status, "ok");
  now.t += 1000;
  const o = b.observe(cp({ total: 50, seq: 3, asOf: now.t }));
  assert.equal(o.status, "tripped");
  assert.equal(b.observe(cp({ total: 70, seq: 4, asOf: now.t })).status, "tripped", "a trip is sticky in-process");
  const again = book(s, now).open(cp({ total: 50, seq: 3, asOf: now.t }), "r2");
  assert.ok(!again.ok && !again.retryable && /latched/.test(again.reason));
  assert.ok(pnlStatus(s).tripped);
  assert.throws(() => clearTrip(s, " ", "me"));
  assert.ok(clearTrip(s, "operator reviewed the loss", "me"));
  // Still at the limit versus the same baseline: it trips again immediately (no laundering by restart).
  const after = book(s, now).open(cp({ total: 50, seq: 3, asOf: now.t }), "r3");
  assert.ok(!after.ok && /already reached/.test(after.reason));
});

test("startup refusals: pending ops / stale are retryable; identity, account and missing baseline are not", () => {
  const s = dir(), now = { t: T0 };
  let r = book(s, now).open(cp({ pending: 2 }), "x");
  assert.ok(!r.ok && r.retryable);
  r = book(s, now).open(cp({ asOf: T0 - 60_000 }), "x");
  assert.ok(!r.ok && r.retryable);
  assert.ok(book(s, now).open(cp({ seq: 10 }), "a").ok);
  r = book(s, now).open(cp({ seq: 11, coverage: "2026-11-11T00:00:00Z" }), "b");
  assert.ok(!r.ok && !r.retryable && /rebaseline/.test(r.reason));
  r = new PnlBook({ stateDir: s, account: "0xother", venue: "https://app.agara.xyz", limitUsd: 50, clock: () => now.t }).open(cp({ seq: 11 }), "c");
  assert.ok(!r.ok && !r.retryable);
  r = book(s, now).open(cp({ seq: 9 }), "d");
  assert.ok(!r.ok && r.retryable && /regressed/.test(r.reason));
  fs.unlinkSync(baselineFile(s));
  r = book(s, now).open(cp({ seq: 12 }), "e");
  assert.ok(!r.ok && !r.retryable && /missing/.test(r.reason));
});

test("observe: invalid progress pauses, stale checkpoints pause, behind observed events is invalid, ledger cadence", () => {
  const s = dir(), now = { t: T0 };
  const b = book(s, now);
  const at = (o: Parameters<typeof realized>[0]) => cp({ asOf: now.t, ...o });
  assert.ok(b.open(at({ total: 10, seq: 5 }), "r").ok);
  assert.equal(b.observe(at({ total: 10, seq: 5 })).status, "ok");
  b.observe(at({ total: 10, seq: 6 }));
  assert.equal(readLedger(s).rows.length, 1, "a sequence-only advance within 5 min is not re-written");
  now.t += 300_000;
  b.observe(at({ total: 10, seq: 6 }));
  assert.equal(readLedger(s).rows.length, 2);
  assert.equal(b.observe(at({ total: 9, seq: 4 })).status, "invalid");
  assert.equal(b.observe(cp({ total: 10, seq: 6, asOf: now.t - 3_600_000 })).status, "invalid", "a replayed hour-old checkpoint pauses");
  assert.equal(b.observe(at({ total: 11, seq: 7 }), 9n).status, "invalid");
  assert.equal(b.observe(at({ total: 11, seq: 9 }), 9n).status, "ok");
});

test("a breach recorded without its trip row (crash) still latches at the next start", () => {
  const s = dir(), now = { t: T0 };
  assert.ok(book(s, now).open(cp({ total: 100, seq: 1 }), "r1").ok);
  // Simulate: checkpoint at -50 durable, crash before the trip row.
  fs.appendFileSync(ledgerFile(s), JSON.stringify({ kind: "checkpoint", at: new Date(T0).toISOString(), run_id: "r1",
    checkpoint: { total: "50.000000000000", components: ["49.000000000000", "0.000000000000", "1.000000000000"], event_seq: "2", shard_id: 0,
      coverage_started_at: "2026-01-01T00:00:00.000Z", reporting_started_at: "2026-01-01T00:00:00.000Z", as_of: new Date(T0).toISOString(), pending_operations: 0 } }) + "\n");
  const r = book(s, now).open(cp({ total: 60, seq: 3 }), "r2");
  assert.ok(!r.ok && !r.retryable && /trip row missing/.test(r.reason));
  assert.ok(pnlStatus(s).tripped, "the recovered trip is now recorded");
});

test("a rebaseline does not release a loss-stop latch; only clear_trip does", () => {
  const s = dir(), now = { t: T0 };
  const b = book(s, now);
  assert.ok(b.open(cp({ total: 100, seq: 1 }), "r1").ok);
  assert.equal(b.observe(cp({ total: 40, seq: 2 })).status, "tripped");
  rebaseline(s, cp({ total: 40, seq: 3 }), "new budget", "me", () => now.t);
  assert.ok(pnlStatus(s).tripped);
  assert.ok(!book(s, now).open(cp({ total: 40, seq: 3 }), "r2").ok);
  clearTrip(s, "new budget confirmed", "me");
  assert.ok(book(s, now).open(cp({ total: 40, seq: 3 }), "r3").ok);
});

test("ledgerChange gives the 30-minute realised change across runs", () => {
  const s = dir(), now = { t: T0 };
  const b = book(s, now);
  assert.ok(b.open(cp({ total: 10, seq: 1, asOf: T0 }), "r").ok);
  now.t = T0 + 20 * 60_000;
  b.observe(cp({ total: 12.5, seq: 2, asOf: now.t }));
  now.t = T0 + 40 * 60_000;
  b.observe(cp({ total: 11, seq: 3, asOf: now.t }));
  const rows = readLedger(s).rows;
  // The window starts at T0+10 min: the last checkpoint at or before it is T0 (10), latest is 11.
  assert.equal(ledgerChange(rows, now.t - 30 * 60_000, now.t), 1);
  assert.equal(ledgerChange(rows, T0 + 25 * 60_000, now.t), -1.5);
  assert.equal(ledgerChange(rows, T0 - 1, now.t), null, "not covered before the first checkpoint");
  rebaseline(s, cp({ total: 5, seq: 1, coverage: "2026-11-12T10:30:00Z", asOf: now.t }), "venue reset", "me", () => now.t);
  now.t += 60_000;
  const b2 = book(s, now);
  assert.ok(b2.open(cp({ total: 5, seq: 2, coverage: "2026-11-12T10:30:00Z", asOf: now.t }), "r2").ok);
  assert.equal(ledgerChange(readLedger(s).rows, now.t - 30 * 60_000, now.t), null, "a coverage change is not a P&L move");
});

test("rebaseline is explicit, archived and recorded; a torn last ledger line is tolerated", () => {
  const s = dir(), now = { t: T0 };
  assert.ok(book(s, now).open(cp({ total: 10, seq: 1 }), "r").ok);
  const next = cp({ total: 20, seq: 50, coverage: "2026-11-11T00:00:00Z" });
  assert.throws(() => rebaseline(s, cp({ pending: 1 }), "x", "me"));
  rebaseline(s, next, "venue restarted P&L coverage", "me", () => now.t);
  assert.equal(fs.readdirSync(s).filter((f) => f.startsWith("pnl-baseline.2")).length, 1);
  const r = book(s, now).open(cp({ total: 20, seq: 51, coverage: "2026-11-11T00:00:00Z" }), "r2");
  assert.ok(r.ok && r.lineageUsd === 0);
  fs.appendFileSync(ledgerFile(s), '{"kind":"checkpoint","at":"2026');
  assert.equal(pnlStatus(s).ledgerTorn, true);
  const torn = book(s, now).open(cp({ total: 20, seq: 52, coverage: "2026-11-11T00:00:00Z" }), "r3");
  assert.ok(!torn.ok && !torn.retryable && /torn/.test(torn.reason));
  assert.throws(() => clearTrip(s, "x", "me") || rebaseline(s, next, "x", "me"), /torn/, "no append onto a torn tail");
});

test("markToFair values held shares at fair and lists positions without one", () => {
  const u = markToFair([
    { marketId: "a", yes: 100, no: 0, costYes: 40, costNo: 0 },
    { marketId: "b", yes: 0, no: 50, costYes: 0, costNo: 30 },
    { marketId: "c", yes: 10, no: 0, costYes: 5, costNo: 0 },
    { marketId: "d", yes: 0, no: 0, costYes: 0, costNo: 0 },
  ], [{ marketId: "a", p: 0.5, expiresAt: null, source: "t" }, { marketId: "b", p: 0.3, expiresAt: null, source: "t" }]);
  assert.equal(u.usd, 100 * 0.5 - 40 + 50 * 0.7 - 30);
  assert.equal(u.markedMarkets, 2);
  assert.deepEqual(u.unmarkedMarkets, ["c"]);
});
