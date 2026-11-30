import { readFileSync, statSync } from "node:fs";
import { log } from "../log.ts";
import type { Fair, FairSource, Market } from "../engine/types.ts";

interface FairRow {
  probability: number | string;
  effective_deadline?: string;
  validUntil?: string;
  asOf?: string;
}

/**
 * Reviewed fair values from config/fairs.json, keyed by condition id. The file is re-read whenever
 * it changes on disk, so a fair refresh needs no restart. A bad edit keeps the previous good copy.
 */
export class ReviewedFairs implements FairSource {
  private rows = new Map<string, Fair>();
  private mtime = 0;
  private checkedAt = 0;
  private file: string;

  constructor(file: string) {
    this.file = file;
    this.reload(true);
  }

  private reload(force = false): void {
    try {
      const mtime = statSync(this.file).mtimeMs;
      if (!force && mtime === this.mtime) return;
      const doc = JSON.parse(readFileSync(this.file, "utf8")) as { fairs: Record<string, FairRow> };
      const next = new Map<string, Fair>();
      for (const [id, r] of Object.entries(doc.fairs)) {
        const p = Number(r.probability);
        if (!(p > 0 && p < 1)) throw new Error(`fair for ${id} is not a probability in (0,1)`);
        const until = Date.parse(r.effective_deadline ?? r.validUntil ?? "");
        next.set(id.toLowerCase(), { p, halfBand: 0, expiresAt: Number.isFinite(until) ? until : null, source: `reviewed:${r.asOf ?? "?"}` });
      }
      this.rows = next;
      this.mtime = mtime;
      log.info("fairs_loaded", { count: next.size });
    } catch (err) {
      log.error("fairs_reload_failed", { err });
      if (force) throw err;
    }
  }

  fair(m: Market, now: number): Fair | null {
    if (now - this.checkedAt > 5000) {
      this.checkedAt = now;
      this.reload();
    }
    return this.rows.get(m.id.toLowerCase()) ?? null;
  }

  /** Fairs expiring within `withinMs` (or already expired), for the health check. */
  expiring(now: number, withinMs: number): { id: string; expiresAt: number }[] {
    return [...this.rows].filter(([, f]) => f.expiresAt !== null && f.expiresAt - now < withinMs).map(([id, f]) => ({ id, expiresAt: f.expiresAt! }));
  }
}
