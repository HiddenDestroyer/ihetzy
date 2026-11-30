// 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
// The ops tools for the maker on the state-machine core: the operator-log reader and the read-only, paced venue fetch.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { parseMakerLog, readMakerLog } from "../../src/ops/makerlog.ts";
import { venueFetch } from "../../src/ops/venue-fetch.ts";
import { H, T0 } from "./fixtures.ts";

const iso = (t: number) => new Date(t).toISOString();
const line = (t: number, event: string, f: Record<string, unknown> = {}, level = "info") => JSON.stringify({ ts: iso(t), level, event, ...f });
const mmHeartbeat = (t: number, f: Record<string, unknown> = {}) => line(t, "heartbeat", { rewardPerDay: 1.5, mode: "normal", guard: "ok", blind: false, cash: 100, markets: 3, twoSided: 3, oneSided: [], dark: [], orders: 12, ...f });

test("operator log: last heartbeat (without the modelled reward), boot, refusal after the last boot, counts in the window", () => {
  const v = parseMakerLog([
    line(T0 - 3 * H, "start_refused", { why: "kill_file", detail: "x" }, "error"),
    line(T0 - 2 * H, "boot", { code: "abc1234" }),
    line(T0 - 2 * H, "place_rejected", {}, "warn"), // outside the hour
    line(T0 - 30 * 60_000, "fill", { market: "m" }),
    line(T0 - 20 * 60_000, "place_rejected", {}, "warn"),
    line(T0 - 10 * 60_000, "venue_cancelled_order", {}, "warn"),
    line(T0 - 5 * 60_000, "edge_error", {}, "error"),
    "not json",
    mmHeartbeat(T0 - 20_000, { guard: "minimum_only", oneSided: ["x"] }),
  ], T0);
  assert.equal(v.boot?.code, "abc1234");
  assert.equal(v.refused, null, "a refusal before the last boot is history");
  assert.deepEqual(v.window, { since: T0 - H, fills: 1, placeRejected: 1, venueCancelled: 1, errors: 1 });
  assert.equal(v.heartbeat?.guard, "minimum_only");
  assert.deepEqual(v.heartbeat?.oneSided, ["x"]);
  assert.ok(!("rewardPerDay" in v.heartbeat!), "the modelled reward is never carried");
  const r = parseMakerLog([line(T0 - H, "boot"), line(T0 - 60_000, "start_refused", { why: "loss_stop_latch", detail: "open trip" }, "error")], T0);
  assert.equal(r.refused?.why, "loss_stop_latch");
  // the tail of a file: the first, partial line is dropped
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mm-log-"));
  const f = path.join(dir, "maker.jsonl");
  assert.equal(readMakerLog(f, T0), null);
  fs.writeFileSync(f, "x".repeat(3 * 1024 * 1024) + "\n" + mmHeartbeat(T0 - 1_000) + "\n");
  assert.equal(readMakerLog(f, T0)?.heartbeat?.twoSided, 3);
});

test("venue fetch: reads only (cancel, place, writes refused before sending), no redirects, paced; other hosts untouched", async () => {
  const sent: { url: string; init?: RequestInit }[] = [];
  let now = 0;
  const waits: number[] = [];
  const f = venueFetch({ origins: ["https://app.agara.xyz"], minIntervalMs: 1000, inner: (async (u: string, i?: RequestInit) => { sent.push({ url: String(u), init: i }); return new Response("{}"); }) as typeof fetch,
    clock: () => now, sleep: async (ms) => { waits.push(ms); now += ms; } });
  await f("https://app.agara.xyz/trade/v1/portfolio/pnl/realized?granularity=hour");
  await f("https://app.agara.xyz/trade/v1/portfolio/open-orders/list", { method: "POST", body: "{}" });
  for (const [m, p] of [["POST", "/trade/v1/orders/cancel-all"], ["DELETE", "/order/v1/orders/abc"], ["POST", "/order/v1/orders/signed/batch"], ["POST", "/trade/v1/merge"]]) {
    await assert.rejects(f(`https://app.agara.xyz${p}`, { method: m }), /ops tools are read-only: refused a (cancel|place|write) request/);
  }
  assert.equal(sent.length, 2, "nothing refused ever left");
  assert.ok(sent.every((s) => s.init?.redirect === "error"));
  assert.deepEqual(waits, [1000], "the second read waited for its slot");
  await f("https://example.com/hook", { method: "POST", body: "{}" });
  assert.equal(sent.at(-1)!.init?.redirect, undefined, "another host is not the venue");
});
