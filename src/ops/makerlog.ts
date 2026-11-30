// The operator log of the maker on the state-machine core (logs/maker.jsonl, one JSON object a line: heartbeat, fill,
// mode_changed, guard_changed, place_rejected, venue_cancelled_order, boot, stopped, start_refused, ...), read-only,
// for operator tools. Only the tail of the file is read (it grows by about 2 MB a day).
import * as fs from "node:fs";

export const TAIL_BYTES = 2 * 1024 * 1024;

/** The machine's own heartbeat line (src/mm/machine.ts heartbeat()). rewardPerDay is deliberately not carried. */
export interface MakerHeartbeat {
  at: number;
  mode: string;
  guard: string;
  blind: boolean;
  markets: number;
  twoSided: number;
  oneSided: string[];
  dark: string[];
  orders: number;
}

export interface MakerLogView {
  heartbeat: MakerHeartbeat | null; // the last one
  boot: { at: number; code: string | null } | null; // the last boot
  stopped: { at: number; exitCode: number | null; confirmed: boolean | null } | null; // the last stop
  refused: { at: number; why: string; detail: string } | null; // the last start_refused, if after the last boot
  /** In the window (default the last hour): fills, rejected placements, orders the venue cancelled. */
  window: { since: number; fills: number; placeRejected: number; venueCancelled: number; errors: number };
}

const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
const num = (v: unknown, d = 0): number => (typeof v === "number" && Number.isFinite(v) ? v : d);
const list = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

/** The last `bytes` of the file as whole lines (the first, partial line dropped). Missing file: null. */
export function tailLines(file: string, bytes = TAIL_BYTES): string[] | null {
  let fd: number;
  try { fd = fs.openSync(file, "r"); } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
  try {
    const size = fs.fstatSync(fd).size;
    const start = Math.max(0, size - bytes);
    const buf = Buffer.alloc(size - start);
    let off = 0;
    while (off < buf.length) { const n = fs.readSync(fd, buf, off, buf.length - off, start + off); if (!n) break; off += n; }
    const lines = buf.subarray(0, off).toString("utf8").split("\n");
    if (start > 0) lines.shift();
    return lines.filter((l) => l.trim());
  } finally { fs.closeSync(fd); }
}

export function parseMakerLog(lines: string[], now: number, windowMs = 3_600_000): MakerLogView {
  const view: MakerLogView = { heartbeat: null, boot: null, stopped: null, refused: null, window: { since: now - windowMs, fills: 0, placeRejected: 0, venueCancelled: 0, errors: 0 } };
  for (const line of lines) {
    let r: Record<string, unknown>;
    try { r = JSON.parse(line); } catch { continue; }
    if (!r || typeof r !== "object") continue;
    const at = Date.parse(String(r.ts ?? ""));
    if (!Number.isFinite(at)) continue;
    const inWindow = at >= view.window.since && at <= now;
    switch (r.event) {
      case "heartbeat":
        view.heartbeat = { at, mode: str(r.mode) ?? "unknown", guard: str(r.guard) ?? "unknown", blind: r.blind === true, markets: num(r.markets),
          twoSided: num(r.twoSided), oneSided: list(r.oneSided), dark: list(r.dark), orders: num(r.orders) };
        break;
      case "boot": view.boot = { at, code: str(r.code) }; view.refused = null; break;
      case "stopped": view.stopped = { at, exitCode: typeof r.exitCode === "number" ? r.exitCode : null, confirmed: typeof r.confirmed === "boolean" ? r.confirmed : null }; break;
      case "start_refused": view.refused = { at, why: str(r.why) ?? "unknown", detail: str(r.detail) ?? "" }; break;
      case "fill": if (inWindow) view.window.fills++; break;
      case "place_rejected": if (inWindow) view.window.placeRejected++; break;
      case "venue_cancelled_order": if (inWindow) view.window.venueCancelled++; break;
    }
    if (inWindow && r.level === "error") view.window.errors++;
  }
  return view;
}

export function readMakerLog(file: string, now: number, windowMs?: number): MakerLogView | null {
  const lines = tailLines(file);
  return lines === null ? null : parseMakerLog(lines, now, windowMs);
}
