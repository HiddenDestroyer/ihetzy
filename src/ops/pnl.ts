// P&L ledger and the realized loss stop.
//
// Model:
//   - The venue's server-FIFO realized checkpoint (GET /trade/v1/portfolio/pnl/realized) is the
//     only source of realized P&L. It is cumulative for the account, so nothing is re-derived
//     locally and restarts lose nothing.
//   - state/pnl-baseline.json: the checkpoint the loss budget is measured from. Written ONCE
//     (create-exclusive) on the very first start and only replaced by an explicit, logged
//     `rebaseline` operator command. lineage P&L = checkpoint.total - baseline.total.
//   - state/pnl-ledger.jsonl: append-only, fsync'd run ledger: run_start, checkpoint (on every total change, else 5-min),
//     trip, stop, clear_trip, rebaseline. It gives per-run P&L (checkpoint - run_start), the
//     30-minute change, the loss-stop latch and the monotonic-progress check.
//   - Unrealized = mark-to-fair of held positions (positions x fair - cost basis).
// No local fill-based FIFO ledger: the venue checkpoint is cumulative and authoritative, so a local
// re-derivation would only add a second, weaker source to reconcile.
import * as path from "node:path";
import { appendJsonl, readJson, readJsonl, writeJsonAtomic, writeJsonOnce } from "./statefile.ts";
import type { Clock, OpsFair, OpsPosition } from "./types.ts";

export const AMOUNT_SCALE = 12;
const PICO = 10n ** 12n;
const AMOUNT = /^-?(?:0|[1-9][0-9]*)\.[0-9]{12}$/;
const SEQUENCE = /^(?:0|[1-9][0-9]*)$/;

export interface Checkpoint {
  totalPico: bigint; // USDC x 1e12
  componentsPico: [bigint, bigint, bigint]; // sales, directMerges, redemptions
  eventSeq: bigint;
  shardId: number;
  coverageStartedAt: string; // ISO UTC
  reportingStartedAt: string;
  asOf: string;
  pendingOperations: number;
}

function amount(value: unknown, name: string): bigint {
  if (typeof value !== "string" || !AMOUNT.test(value)) throw new Error(`realized checkpoint has invalid ${name}`);
  const negative = value.startsWith("-");
  const [int, frac] = (negative ? value.slice(1) : value).split(".");
  const pico = BigInt(int) * PICO + BigInt(frac);
  return negative ? -pico : pico;
}

function instant(value: unknown, name: string): string {
  if (typeof value !== "string" || !value.includes("T") || !/(Z|[+-]\d\d:?\d\d)$/.test(value)) {
    throw new Error(`realized checkpoint has invalid ${name}`);
  }
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) throw new Error(`realized checkpoint has invalid ${name}`);
  return new Date(ms).toISOString();
}

function nonNegativeInt(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) throw new Error(`realized checkpoint has invalid ${name}`);
  return value;
}

/** Validate the venue's realized-P&L response (any granularity/window) into a checkpoint. */
export function parseCheckpoint(payload: unknown): Checkpoint {
  const d = payload as Record<string, any>;
  if (!d || typeof d !== "object") throw new Error("realized checkpoint is not an object");
  if (d.currency !== "USDC" || d.amountScale !== AMOUNT_SCALE || d.timezone !== "UTC") {
    throw new Error("realized checkpoint has unsupported currency or scale");
  }
  const through = d.throughEvent;
  if (!through || typeof through !== "object" || typeof through.eventSeq !== "string" || !SEQUENCE.test(through.eventSeq)) {
    throw new Error("realized checkpoint has invalid eventSeq");
  }
  const all = d.totals?.allTime;
  if (!all || typeof all !== "object") throw new Error("realized checkpoint has invalid totals.allTime");
  const componentsPico: [bigint, bigint, bigint] = [
    amount(all.sales, "sales"), amount(all.directMerges, "directMerges"), amount(all.redemptions, "redemptions"),
  ];
  const totalPico = amount(all.total, "total");
  if (componentsPico[0] + componentsPico[1] + componentsPico[2] !== totalPico) {
    throw new Error("realized checkpoint category totals do not match total");
  }
  return {
    totalPico, componentsPico,
    eventSeq: BigInt(through.eventSeq),
    shardId: nonNegativeInt(through.shardId, "shardId"),
    coverageStartedAt: instant(d.coverageStartedAt, "coverageStartedAt"),
    reportingStartedAt: instant(d.reportingStartedAt, "reportingStartedAt"),
    asOf: instant(d.asOf, "asOf"),
    pendingOperations: nonNegativeInt(d.pendingOperations, "pendingOperations"),
  };
}

export const picoToUsd = (pico: bigint): number => Number(pico) / 1e12;
export const usdToPico = (usd: number): bigint => BigInt(Math.round(usd * 1e6)) * 10n ** 6n;
const fmtPico = (p: bigint): string => {
  const neg = p < 0n;
  const a = neg ? -p : p;
  return `${neg ? "-" : ""}${a / PICO}.${(a % PICO).toString().padStart(12, "0")}`;
};

export interface StoredCheckpoint {
  total: string; components: [string, string, string]; event_seq: string; shard_id: number;
  coverage_started_at: string; reporting_started_at: string; as_of: string; pending_operations: number;
}

export function storeCheckpoint(c: Checkpoint): StoredCheckpoint {
  return {
    total: fmtPico(c.totalPico), components: c.componentsPico.map(fmtPico) as [string, string, string],
    event_seq: c.eventSeq.toString(), shard_id: c.shardId, coverage_started_at: c.coverageStartedAt,
    reporting_started_at: c.reportingStartedAt, as_of: c.asOf, pending_operations: c.pendingOperations,
  };
}

export function loadCheckpoint(s: StoredCheckpoint): Checkpoint {
  return parseCheckpoint({
    currency: "USDC", amountScale: AMOUNT_SCALE, timezone: "UTC", asOf: s.as_of,
    coverageStartedAt: s.coverage_started_at, reportingStartedAt: s.reporting_started_at,
    throughEvent: { shardId: s.shard_id, eventSeq: s.event_seq }, pendingOperations: s.pending_operations,
    totals: { allTime: { sales: s.components[0], directMerges: s.components[1], redemptions: s.components[2], total: s.total } },
  });
}

/** The accounting identity: a different value means the venue restarted its P&L coverage. */
export const identityOf = (c: Checkpoint): string => `${c.coverageStartedAt}|${c.reportingStartedAt}|${c.shardId}`;

/** Why `cur` cannot follow `prev`, or null when it is valid progress. */
export function progressError(prev: Checkpoint, cur: Checkpoint): string | null {
  if (identityOf(cur) !== identityOf(prev)) return "checkpoint identity changed (venue P&L coverage restarted)";
  if (cur.eventSeq < prev.eventSeq) return "checkpoint sequence regressed";
  if (cur.eventSeq === prev.eventSeq && (cur.totalPico !== prev.totalPico
    || cur.componentsPico.some((v, i) => v !== prev.componentsPico[i]))) {
    return "checkpoint changed at the same sequence";
  }
  return null;
}

// ---------------------------------------------------------------------------------------------
// Durable files

export interface Baseline {
  version: 1;
  created_at: string;
  account: string; // lower-case deposit wallet
  venue: string; // trade API base URL
  reason: string; // "first_start" or the operator's rebaseline reason
  checkpoint: StoredCheckpoint;
}

export type LedgerRow =
  | { kind: "run_start"; at: string; run_id: string; account: string; venue: string; limit_usd: number; baseline_total: string; checkpoint: StoredCheckpoint }
  | { kind: "checkpoint"; at: string; run_id: string; checkpoint: StoredCheckpoint }
  | { kind: "trip"; at: string; run_id: string; reason: string; lineage_usd: number; limit_usd: number }
  | { kind: "stop"; at: string; run_id: string; cancel_confirmed: boolean; remaining_orders: number | null; exit_code: number | null }
  | { kind: "clear_trip"; at: string; reason: string; operator: string }
  | { kind: "rebaseline"; at: string; reason: string; operator: string; from_total: string | null; to: StoredCheckpoint };

export const baselineFile = (stateDir: string) => path.join(stateDir, "pnl-baseline.json");
export const ledgerFile = (stateDir: string) => path.join(stateDir, "pnl-ledger.jsonl");

export function readLedger(stateDir: string): { rows: LedgerRow[]; torn: boolean } {
  return readJsonl<LedgerRow>(ledgerFile(stateDir));
}

/** The latest checkpoint recorded anywhere in the ledger. */
export function lastLedgerCheckpoint(rows: LedgerRow[]): Checkpoint | null {
  for (let i = rows.length - 1; i >= 0; i--) {
    const r = rows[i];
    if (r.kind === "rebaseline") return loadCheckpoint(r.to);
    if (r.kind === "checkpoint" || r.kind === "run_start") return loadCheckpoint(r.checkpoint);
  }
  return null;
}

/** An open loss-stop latch: the last trip with no clear_trip after it (a rebaseline does not clear it). */
export function openTrip(rows: LedgerRow[]): Extract<LedgerRow, { kind: "trip" }> | null {
  for (let i = rows.length - 1; i >= 0; i--) {
    const r = rows[i];
    if (r.kind === "clear_trip") return null;
    if (r.kind === "trip") return r;
  }
  return null;
}

/**
 * A recorded checkpoint at or beyond the limit since the last clear_trip / rebaseline, measured
 * against the baseline in force when it was written. Covers a crash between the durable
 * checkpoint row and the trip row, so the stop decision survives even if the trip never landed.
 */
export function breachInHistory(rows: LedgerRow[], baseline: Checkpoint, limitUsd: number): Extract<LedgerRow, { kind: "checkpoint" | "run_start" }> | null {
  let from = 0;
  for (let i = rows.length - 1; i >= 0; i--) if (rows[i].kind === "clear_trip" || rows[i].kind === "rebaseline") { from = i + 1; break; }
  const limit = usdToPico(limitUsd);
  for (const r of rows.slice(from)) {
    if (r.kind !== "checkpoint" && r.kind !== "run_start") continue;
    const c = loadCheckpoint(r.checkpoint);
    if (identityOf(c) === identityOf(baseline) && c.totalPico - baseline.totalPico <= -limit) return r;
  }
  return null;
}

export function lastRunStart(rows: LedgerRow[]): Extract<LedgerRow, { kind: "run_start" }> | null {
  for (let i = rows.length - 1; i >= 0; i--) { const r = rows[i]; if (r.kind === "run_start") return r; }
  return null;
}

/** Realized change between `since` and `now` from ledger checkpoints (all runs), if covered. */
export function ledgerChange(rows: LedgerRow[], since: number, now: number): number | null {
  const points: [number, bigint, string][] = [];
  for (const r of rows) {
    if (r.kind === "checkpoint" || r.kind === "run_start") {
      const c = r.checkpoint;
      points.push([Date.parse(c.as_of), amount(c.total, "total"), `${c.coverage_started_at}|${c.reporting_started_at}|${c.shard_id}`]);
    }
  }
  points.sort((a, b) => a[0] - b[0]);
  const before = points.filter(([t]) => t <= since).at(-1);
  const latest = points.filter(([t]) => t <= now).at(-1);
  if (!before || !latest) return null;
  // Totals from different venue coverage periods are not comparable.
  if (points.some(([t, , id]) => t >= before[0] && t <= latest[0] && id !== before[2])) return null;
  return picoToUsd(latest[1] - before[1]);
}

// ---------------------------------------------------------------------------------------------
// The run book used by the maker process.

export interface PnlBookOptions {
  stateDir: string;
  account: string;
  venue: string;
  limitUsd: number; // realized loss stop, positive USD
  clock?: Clock;
  maxCheckpointAgeMs?: number; // a startup checkpoint older than this is stale (default 30 s)
  maxObserveAgeMs?: number; // a running checkpoint older than this pauses placements (default 120 s)
  checkpointEveryMs?: number; // ledger checkpoint cadence while the total is unchanged (default 5 min)
}

export type OpenResult =
  | { ok: true; runId: string; baseline: Checkpoint; start: Checkpoint; lineageUsd: number }
  | { ok: false; reason: string; retryable: boolean };

export interface Observation {
  status: "ok" | "invalid" | "tripped";
  reason: string | null;
  runUsd: number; // realized since this run started
  lineageUsd: number; // realized since the baseline: the loss-stop figure
  limitUsd: number;
  pendingOperations: number;
  checkpoint: Checkpoint;
}

export class PnlBook {
  readonly options: Required<PnlBookOptions>;
  #runId: string | null = null;
  #baseline: Checkpoint | null = null;
  #start: Checkpoint | null = null;
  #latest: Checkpoint | null = null;
  #lastWrittenAt = -Infinity;
  #lastWrittenTotal: bigint | null = null;
  #tripped = false;

  constructor(options: PnlBookOptions) {
    if (!(options.limitUsd > 0) || !Number.isFinite(options.limitUsd)) throw new Error("limitUsd must be positive");
    this.options = {
      clock: Date.now, maxCheckpointAgeMs: 30_000, maxObserveAgeMs: 120_000, checkpointEveryMs: 300_000, ...options,
      account: options.account.toLowerCase(),
    };
  }

  get runId(): string | null { return this.#runId; }
  get tripped(): boolean { return this.#tripped; }

  /**
   * Start a run from a fresh checkpoint read just now. Refuses (retryable) while the venue has
   * pending operations or the checkpoint is stale or behind the ledger, and refuses
   * (not retryable: operator needed) on an open loss-stop latch, an account/venue/identity
   * mismatch, a missing baseline with existing history, or a regressed sequence.
   */
  open(checkpoint: Checkpoint, runId: string): OpenResult {
    const o = this.options;
    const now = o.clock();
    const age = now - Date.parse(checkpoint.asOf);
    if (age > o.maxCheckpointAgeMs || age < -2_000) return { ok: false, reason: "startup checkpoint is stale or from the future", retryable: true };
    if (checkpoint.pendingOperations) return { ok: false, reason: `venue has ${checkpoint.pendingOperations} pending operations`, retryable: true };

    const { rows, torn } = readLedger(o.stateDir);
    if (torn) return { ok: false, reason: "pnl-ledger.jsonl has a torn last line (crash mid-write): review and repair it", retryable: false };
    const trip = openTrip(rows);
    if (trip) return { ok: false, reason: `loss stop latched since ${trip.at} (${trip.reason}); run 'node src/ops/pnl.ts clear-trip --reason ...' after review`, retryable: false };

    let stored = readJson<Baseline>(baselineFile(o.stateDir));
    if (!stored) {
      if (rows.length) return { ok: false, reason: "pnl-baseline.json is missing but the ledger has history: restore it from backup", retryable: false };
      const first: Baseline = { version: 1, created_at: new Date(now).toISOString(), account: o.account, venue: o.venue, reason: "first_start", checkpoint: storeCheckpoint(checkpoint) };
      if (!writeJsonOnce(baselineFile(o.stateDir), first)) return { ok: false, reason: "baseline appeared concurrently", retryable: true };
      stored = first;
    }
    if (stored.version !== 1 || stored.account !== o.account || stored.venue !== o.venue) {
      return { ok: false, reason: "baseline belongs to a different account or venue", retryable: false };
    }
    const baseline = loadCheckpoint(stored.checkpoint);
    if (identityOf(baseline) !== identityOf(checkpoint)) {
      return { ok: false, reason: "venue P&L coverage identity differs from the baseline: operator must rebaseline", retryable: false };
    }
    const breach = breachInHistory(rows, baseline, o.limitUsd);
    if (breach) {
      this.#runId = runId;
      appendJsonl(ledgerFile(o.stateDir), { kind: "trip", at: new Date(now).toISOString(), run_id: runId, reason: "realized_loss_limit_recovered",
        lineage_usd: picoToUsd(loadCheckpoint(breach.checkpoint).totalPico - baseline.totalPico), limit_usd: o.limitUsd } satisfies LedgerRow);
      this.#runId = null;
      return { ok: false, reason: `ledger shows the loss limit was reached at ${breach.at} (trip row missing): latched`, retryable: false };
    }
    const last = lastLedgerCheckpoint(rows) ?? baseline;
    const err = progressError(last, checkpoint);
    if (err) {
      // Behind the ledger can be replica lag; a regression at the same identity is otherwise fatal.
      return { ok: false, reason: `startup ${err} versus the ledger`, retryable: err === "checkpoint sequence regressed" };
    }

    this.#runId = runId;
    this.#baseline = baseline;
    this.#start = checkpoint;
    this.#latest = checkpoint;
    const lineagePico = checkpoint.totalPico - baseline.totalPico;
    appendJsonl(ledgerFile(o.stateDir), {
      kind: "run_start", at: new Date(now).toISOString(), run_id: runId, account: o.account, venue: o.venue,
      limit_usd: o.limitUsd, baseline_total: fmtPico(baseline.totalPico), checkpoint: storeCheckpoint(checkpoint),
    } satisfies LedgerRow);
    this.#lastWrittenAt = now;
    this.#lastWrittenTotal = checkpoint.totalPico;
    if (lineagePico <= -usdToPico(o.limitUsd)) {
      this.#trip("realized_loss_limit", picoToUsd(lineagePico));
      return { ok: false, reason: "realized loss limit already reached at startup", retryable: false };
    }
    return { ok: true, runId, baseline, start: checkpoint, lineageUsd: picoToUsd(lineagePico) };
  }

  /**
   * Feed every checkpoint the maker reads (every few seconds is fine). `requiredSeq` is the
   * highest account-event sequence the maker has seen on its stream: a checkpoint behind it
   * does not yet include those fills. "invalid" means pause new placements (resting quotes may
   * stay); "tripped" means cancel everything and stop.
   */
  observe(checkpoint: Checkpoint, requiredSeq: bigint = 0n): Observation {
    if (!this.#runId || !this.#baseline || !this.#start || !this.#latest) throw new Error("PnlBook.observe before open");
    const o = this.options;
    const now = o.clock();
    const result = (status: Observation["status"], reason: string | null, c: Checkpoint): Observation => ({
      status, reason, checkpoint: c, limitUsd: o.limitUsd, pendingOperations: c.pendingOperations,
      runUsd: picoToUsd(c.totalPico - this.#start!.totalPico),
      lineageUsd: picoToUsd(c.totalPico - this.#baseline!.totalPico),
    });
    if (this.#tripped) return result("tripped", "realized_loss_limit", this.#latest);
    const err = progressError(this.#latest, checkpoint);
    if (err) return result("invalid", err, this.#latest);
    const age = now - Date.parse(checkpoint.asOf);
    if (age > o.maxObserveAgeMs || age < -2_000) return result("invalid", "checkpoint is stale or from the future", this.#latest);
    this.#latest = checkpoint;
    const lineagePico = checkpoint.totalPico - this.#baseline.totalPico;
    // The trip row lands BEFORE the checkpoint row that breaches, so a crash in between cannot
    // lose the decision (open() also re-derives it from history).
    const breached = lineagePico <= -usdToPico(o.limitUsd);
    if (breached) this.#trip("realized_loss_limit", picoToUsd(lineagePico));
    // The sequence advances on every account event; only a P&L change (or the cadence) is
    // worth a ledger row, which keeps the file to a few hundred rows a day.
    const changed = checkpoint.totalPico !== this.#lastWrittenTotal;
    if (changed || now - this.#lastWrittenAt >= o.checkpointEveryMs) {
      appendJsonl(ledgerFile(o.stateDir), { kind: "checkpoint", at: new Date(now).toISOString(), run_id: this.#runId, checkpoint: storeCheckpoint(checkpoint) } satisfies LedgerRow);
      this.#lastWrittenAt = now;
      this.#lastWrittenTotal = checkpoint.totalPico;
    }
    if (breached) return result("tripped", "realized_loss_limit", checkpoint);
    if (checkpoint.eventSeq < requiredSeq) return result("invalid", "checkpoint is behind observed account events", checkpoint);
    return result("ok", null, checkpoint);
  }

  /** Record the end of the run (after the shutdown cancel-all attempt). */
  recordStop(cancelConfirmed: boolean, remainingOrders: number | null, exitCode: number | null): void {
    if (!this.#runId) return;
    appendJsonl(ledgerFile(this.options.stateDir), {
      kind: "stop", at: new Date(this.options.clock()).toISOString(), run_id: this.#runId,
      cancel_confirmed: cancelConfirmed, remaining_orders: remainingOrders, exit_code: exitCode,
    } satisfies LedgerRow);
  }

  #trip(reason: string, lineageUsd: number): void {
    this.#tripped = true;
    appendJsonl(ledgerFile(this.options.stateDir), {
      kind: "trip", at: new Date(this.options.clock()).toISOString(), run_id: this.#runId!, reason,
      lineage_usd: lineageUsd, limit_usd: this.options.limitUsd,
    } satisfies LedgerRow);
  }
}

// ---------------------------------------------------------------------------------------------
// Operator actions (both are append-only and leave the history intact).

export function clearTrip(stateDir: string, reason: string, operator: string, clock: Clock = Date.now): boolean {
  const { rows } = readLedger(stateDir);
  if (!openTrip(rows)) return false;
  if (!reason.trim()) throw new Error("a reason is required");
  appendJsonl(ledgerFile(stateDir), { kind: "clear_trip", at: new Date(clock()).toISOString(), reason, operator } satisfies LedgerRow);
  return true;
}

/**
 * Replace the baseline with `checkpoint` (a new loss budget, or recovery after the venue
 * restarted its P&L coverage). The old baseline is kept beside it; the ledger records both.
 * Needs an explicit, confirmed operator decision: this is the only way to reset the loss stop's reference.
 */
export function rebaseline(stateDir: string, checkpoint: Checkpoint, reason: string, operator: string,
  clock: Clock = Date.now, identity?: { account: string; venue: string }): Baseline {
  if (!reason.trim()) throw new Error("a reason is required");
  if (checkpoint.pendingOperations) throw new Error("cannot rebaseline on a checkpoint with pending operations");
  const old = readJson<Baseline>(baselineFile(stateDir));
  const account = (identity?.account ?? old?.account)?.toLowerCase();
  const venue = identity?.venue ?? old?.venue;
  if (!account || !venue) throw new Error("account and venue are required for a first baseline");
  const now = clock();
  if (old) writeJsonOnce(path.join(stateDir, `pnl-baseline.${new Date(now).toISOString().replace(/[:.]/g, "-")}.json`), old);
  const next: Baseline = { version: 1, created_at: new Date(now).toISOString(), account, venue, reason, checkpoint: storeCheckpoint(checkpoint) };
  appendJsonl(ledgerFile(stateDir), {
    kind: "rebaseline", at: new Date(now).toISOString(), reason, operator,
    from_total: old ? old.checkpoint.total : null, to: storeCheckpoint(checkpoint),
  } satisfies LedgerRow);
  writeJsonAtomic(baselineFile(stateDir), next);
  return next;
}

// ---------------------------------------------------------------------------------------------
// Unrealized (mark-to-fair) and a read-only status summary.

export interface Unrealized { usd: number; markedMarkets: number; unmarkedMarkets: string[] }

/** Mark-to-fair of held positions: yes x fair + no x (1 - fair) - cost. Positions with no fair are listed, not guessed. */
export function markToFair(positions: OpsPosition[], fairs: OpsFair[] | Map<string, number>): Unrealized {
  const fair = fairs instanceof Map ? fairs : new Map(fairs.map((f) => [f.marketId, f.p]));
  let usd = 0;
  let marked = 0;
  const unmarked: string[] = [];
  for (const p of positions) {
    if (p.yes <= 0 && p.no <= 0) continue;
    const f = fair.get(p.marketId);
    if (f === undefined || !Number.isFinite(f)) { unmarked.push(p.marketId); continue; }
    usd += p.yes * f + p.no * (1 - f) - p.costYes - p.costNo;
    marked++;
  }
  return { usd, markedMarkets: marked, unmarkedMarkets: unmarked };
}

export interface PnlStatus {
  baselineTotalUsd: number | null;
  baselineSince: string | null;
  runId: string | null;
  runStartedAt: number | null; // ms
  runStartTotalUsd: number | null;
  lastCheckpointUsd: number | null;
  lastCheckpointAt: number | null;
  tripped: { at: string; reason: string } | null;
  limitUsd: number | null;
  ledgerTorn: boolean;
}

export function pnlStatus(stateDir: string): PnlStatus {
  const baseline = readJson<Baseline>(baselineFile(stateDir));
  const { rows, torn } = readLedger(stateDir);
  const start = lastRunStart(rows);
  const last = lastLedgerCheckpoint(rows);
  const trip = openTrip(rows);
  return {
    baselineTotalUsd: baseline ? picoToUsd(amount(baseline.checkpoint.total, "total")) : null,
    baselineSince: baseline?.created_at ?? null,
    runId: start?.run_id ?? null,
    runStartedAt: start ? Date.parse(start.at) : null,
    runStartTotalUsd: start ? picoToUsd(amount(start.checkpoint.total, "total")) : null,
    lastCheckpointUsd: last ? picoToUsd(last.totalPico) : null,
    lastCheckpointAt: last ? Date.parse(last.asOf) : null,
    tripped: trip ? { at: trip.at, reason: trip.reason } : null,
    limitUsd: start?.limit_usd ?? null,
    ledgerTorn: torn,
  };
}

// CLI
//   node src/ops/pnl.ts status
//   node src/ops/pnl.ts clear-trip --reason "<why>" [--operator <name>]
//   node src/ops/pnl.ts rebaseline --reason "<why>" --confirmed [--operator <name>]
//        (reads a fresh checkpoint through the ops source; first baseline also needs --account, --venue)
if (import.meta.main) {
  const { opsDirs, loadOpsSource } = await import("./source.ts");
  const args = process.argv.slice(2);
  const flag = (name: string) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] ?? "" : undefined; };
  const { stateDir } = opsDirs();
  const operator = flag("--operator") ?? process.env.USER ?? "operator";
  const replacer = (_k: string, v: unknown) => (typeof v === "bigint" ? v.toString() : v);
  switch (args[0]) {
    case "status":
      console.log(JSON.stringify(pnlStatus(stateDir), replacer, 2));
      break;
    case "clear-trip": {
      const reason = flag("--reason");
      if (!reason) { console.error("--reason is required"); process.exit(64); }
      console.log(clearTrip(stateDir, reason, operator) ? "loss-stop latch cleared" : "no open loss-stop latch");
      break;
    }
    case "rebaseline": {
      const reason = flag("--reason");
      if (!reason || !args.includes("--confirmed")) { console.error("--reason and --confirmed are required"); process.exit(64); }
      const source = await loadOpsSource();
      const checkpoint = parseCheckpoint(await source.fetchRealized("hour", "1d"));
      const account = flag("--account"), venue = flag("--venue");
      const b = rebaseline(stateDir, checkpoint, reason, operator, Date.now, account && venue ? { account, venue } : undefined);
      console.log(`baseline now ${b.checkpoint.total} USDC (event ${b.checkpoint.event_seq})`);
      break;
    }
    default:
      console.error("usage: node src/ops/pnl.ts status | clear-trip --reason R | rebaseline --reason R --confirmed");
      process.exit(64);
  }
}
