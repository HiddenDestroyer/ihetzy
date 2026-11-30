// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
import type { Position } from "./types.ts";

/** Worst-case settlement loss of a held position in USD: cost paid minus the smaller payout. */
export function heldExposure(p: Position | undefined): number {
  if (!p) return 0;
  return Math.max(0, p.costYes + p.costNo - Math.min(p.yes, p.no));
}

/** Signed net YES shares (complete sets cancel out). */
export const netYes = (p: Position | undefined): number => (p ? p.yes - p.no : 0);

/** Mark-to-fair unrealized P&L in USD. */
export function markToFair(p: Position | undefined, fairYes: number): number {
  if (!p || p.unknownCost) return 0;
  return p.yes * fairYes + p.no * (1 - fairYes) - p.costYes - p.costNo;
}

export interface Limits {
  totalHeldCap: number; // account-wide held worst-case loss that switches to minimum-only, USD
  realizedStop: number; // realized loss since the baseline that cancels everything (USD, positive)
  markSoft: number; // mark-to-fair loss that switches to minimum-only (USD, positive)
  groupCap: number; // worst-case loss allowed across the markets of one event, USD
}

export type Mode = "normal" | "minimum_only" | "stopped";

/** What one sample of the account says the mode should be (the engine debounces normal <-> minimum_only). */
export function sampleMode(realized: number, markPnl: number, totalHeld: number, lim: Limits): Mode {
  if (realized <= -lim.realizedStop) return "stopped";
  if (markPnl <= -lim.markSoft || totalHeld >= lim.totalHeldCap) return "minimum_only";
  return "normal";
}
