// free signals: https://194-242-56-10.sslip.io/m/gh
// Config documents pushed on `ctl` (`{ op: 'doc', name, body }`): validation at the moment a document is accepted into
// the state. A document that fails keeps the previous good copy, exactly as the live maker treats a bad edit of its
// files (config/maker.json, src/strategy/fairs.ts for config/fairs.json). Pure.
import type { EngineConfig } from '../engine/engine.ts';
import type { Fair } from '../engine/types.ts';

/** The maker's engine configuration (config/maker.json) plus the machine's own gate setting. */
export type MakerConfig = Omit<EngineConfig, 'include'> & {
  maxActionsPerSec?: number;
  bookAuditMs?: number; // a market whose last book input (stream or REST) is older than this wants a REST book (default 30 s)
  orderDeadlineMs?: number; // a placement or cancel without its result this long is settled by account reads (default 35 s)
  // No longer used: decision + placeResolveMs was not a real bound on acceptance. An unanswered placement
  // is now held until its reply (the live executor refuses to hand over or send one older than its deadline), a row at
  // its key, a refusal or its GTD expiry. Still accepted in the document so existing files stay valid.
  placeResolveMs?: number;
  merge?: MergeConfig; // automatic merging of idle YES+NO pairs: OFF unless present with `enabled: true`
};

/**
 * Automatic merging of the maker's own YES+NO pairs back into cash (machine.ts, "merges"). Absent or `enabled: false`:
 * the machine merges nothing and its output is byte-identical to a document without the key.
 */
export interface MergeConfig {
  enabled: boolean;
  minShares: number; // smallest merge, whole shares (default 2)
  everyMs: number; // at most one merge started per this period (default 60 s)
  quietMs: number; // no fill in the market and a readable P&L checkpoint for this long first (default 120 s)
  reserveMs: number; // a reservation whose shares are not free of resting sells by then is abandoned
  settleMs: number; // a merge not reported settled by then is unknown: settled by account reads, merging off for the run
  retryMs: number; // a market whose merge was abandoned or failed is not tried again before this
  closeMarginMs: number; // no merge this long before the market's quote cutoff
  maxLossUsd: number; // largest realized loss one merge may book at the average cost (0: only pairs bought for <= $1)
  pnlGraceMs: number; // extra P&L-checkpoint grace after a merge (the venue holds the checkpoint while one settles)
}

export const MERGE_DEFAULTS: Omit<MergeConfig, 'enabled'> = {
  minShares: 2, everyMs: 60_000, quietMs: 120_000, reserveMs: 60_000, settleMs: 300_000, retryMs: 600_000,
  closeMarginMs: 3_600_000, maxLossUsd: 0, pnlGraceMs: 120_000,
};

/** The `merge` section of the maker document, defaults filled in; undefined when absent. Throws when malformed. */
export function parseMerge(x: unknown): MergeConfig | undefined {
  if (x === undefined) return undefined;
  if (!isObj(x)) throw new Error('merge must be an object');
  const out: Record<string, unknown> = { ...MERGE_DEFAULTS };
  for (const [k, v] of Object.entries(x)) {
    if (k === '_doc') continue;
    if (k === 'enabled') { if (typeof v !== 'boolean') throw new Error('merge.enabled must be true or false'); out[k] = v; continue; }
    if (!(k in MERGE_DEFAULTS)) throw new Error(`merge.${k} is not a known key`); // a typo must never change behaviour silently
    if (!num(v)) throw new Error(`merge.${k} invalid`);
    out[k] = v;
  }
  if (typeof out.enabled !== 'boolean') throw new Error('merge.enabled missing');
  if (!((out.minShares as number) >= 1 && Number.isInteger(out.minShares))) throw new Error('merge.minShares must be a whole number >= 1');
  return out as unknown as MergeConfig;
}

const isObj = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);
const num = (x: unknown) => typeof x === 'number' && Number.isFinite(x) && x >= 0;

/**
 * The maker document, validated. The first valid copy fixes everything; a later copy only
 * changes what a reload may change (portfolioBuyMultiple, quote, limits, fillCooldown), and never the realized-loss stop.
 * Throws with a reason when the document is not usable.
 */
export function acceptMaker(body: unknown, prev: MakerConfig | null): MakerConfig {
  if (!isObj(body)) throw new Error('maker document is not an object');
  const { _doc, ...next } = structuredClone(body) as Record<string, any>;
  void _doc;
  const nums = [next.portfolioBuyMultiple, ...Object.values(next.quote), ...Object.values(next.limits), ...Object.values(next.fillCooldown)];
  if (!nums.every(num)) throw new Error('non-numeric or negative value');
  if (!prev) {
    for (const k of ['refreshMs', 'resyncMs', 'discoveryMs', 'heartbeatMs', 'quoteCutoffMs']) if (!num(next[k])) throw new Error(`${k} missing`);
    for (const k of ['restLagMs', 'blindMs', 'stopConfirmGapMs', 'rejectCooldownMs', 'modeConfirmations', 'maxActionsPerSec', 'bookAuditMs', 'orderDeadlineMs', 'placeResolveMs']) if (next[k] !== undefined && !num(next[k])) throw new Error(`${k} invalid`);
    if (!(next.refreshMs > 0 && next.resyncMs > 0 && next.heartbeatMs > 0)) throw new Error('timer periods must be positive');
    const merge = parseMerge(next.merge);
    if (merge) next.merge = merge;
    return next as MakerConfig;
  }
  // The merge section is reloadable (switched on or off without a restart); a merge already under way finishes either way.
  const merge = parseMerge(next.merge);
  next.limits.realizedStop = prev.limits.realizedStop;
  const out: MakerConfig = { ...prev, portfolioBuyMultiple: next.portfolioBuyMultiple, quote: next.quote, limits: next.limits, fillCooldown: next.fillCooldown };
  if (merge) out.merge = merge;
  else delete out.merge;
  return out;
}

/** A reviewed fair plus the review time it came with. */
export type ReviewedFair = Fair & { asOf: number | null; fixed: boolean }; // fixed: a fixed-policy row (refreshPolicy "fixed"), not a dated review

// A fair's dates must name their offset: a date without one would be read in the machine's local timezone, which is
// not in the log, so the same document could price differently on another machine.
const INSTANT = /^\d{4}-\d{2}-\d{2}[Tt]\d{2}:\d{2}:\d{2}(\.\d+)?([Zz]|[+-]\d{2}:\d{2})$/;
const isInstant = (x: unknown): boolean => typeof x === 'string' && INSTANT.test(x) && Number.isFinite(Date.parse(x));

/** Reviewed fairs (config/fairs.json) keyed by lower-case condition id, as ReviewedFairs builds them. Throws on any bad row,
 * including a date (asOf, validUntil, effective_deadline) that is not RFC 3339 with `Z` or a numeric offset. */
export function parseFairs(body: unknown): Map<string, ReviewedFair> {
  if (!isObj(body) || !isObj(body.fairs)) throw new Error('fairs document has no "fairs" object');
  const next = new Map<string, ReviewedFair>();
  for (const [id, r] of Object.entries(body.fairs as Record<string, any>)) {
    const p = Number(r?.probability);
    if (!(p > 0 && p < 1)) throw new Error(`fair for ${id} is not a probability in (0,1)`);
    for (const k of ['asOf', 'validUntil', 'effective_deadline']) if (r[k] != null && !isInstant(r[k])) throw new Error(`fair for ${id}: ${k} is not an RFC 3339 time with Z or a numeric offset`);
    const until = Date.parse(r.effective_deadline ?? r.validUntil ?? '');
    const asOf = Date.parse(r.asOf ?? '');
    next.set(id.toLowerCase(), { p, halfBand: 0, expiresAt: Number.isFinite(until) ? until : null, source: `reviewed:${r.asOf ?? '?'}`, asOf: Number.isFinite(asOf) ? asOf : null, fixed: r.refreshPolicy === 'fixed' });
  }
  return next;
}

export const FAIR_MAX_VALIDITY_MS = 7 * 86_400_000; // src/ops/apply-fairs.ts MAX_AGE_DAYS: a review is good for 7 days at most
const CLOCK_SLACK_MS = 60_000; // apply-fairs accepts an asOf up to a minute ahead of its clock

/**
 * Whole-document check when a fairs document is accepted (stricter than ReviewedFairs, which only checks the
 * probabilities): every row has an asOf not after the event time and a deadline at most `maxValidityMs` after that
 * asOf (fixed-policy rows excepted); compared with the previous good copy no row disappears and no row's asOf goes backwards. Any failure refuses
 * the whole document. Throws with the first reason.
 */
export function acceptFairs(body: unknown, prev: Map<string, ReviewedFair> | null, now: number, maxValidityMs = FAIR_MAX_VALIDITY_MS): Map<string, ReviewedFair> {
  const next = parseFairs(body);
  for (const [id, f] of next) {
    if (f.asOf === null) throw new Error(`fair for ${id} has no asOf`);
    if (f.asOf > now + CLOCK_SLACK_MS) throw new Error(`fair for ${id} has asOf in the future`);
    // A fixed-policy row (config/fairs.json refreshPolicy "fixed", valid to its market's stop) is not a dated review, so
    // the 7-day limit of the refresh tool does not apply to it; it still needs a deadline.
    if (f.expiresAt === null || (!f.fixed && f.expiresAt - f.asOf > maxValidityMs)) throw new Error(`fair for ${id} is valid for more than ${maxValidityMs / 86_400_000} days`);
    const old = prev?.get(id);
    if (old?.asOf != null && f.asOf < old.asOf) throw new Error(`fair for ${id}: asOf goes backwards`);
  }
  for (const id of prev?.keys() ?? []) if (!next.has(id)) throw new Error(`fair for ${id} was removed`);
  return next;
}

/** The operator's manually held (reserved) shares in one market (config/markets.json row): see src/mm/quoters/v2.ts. */
export interface Reservation { all: boolean; yes: number; no: number; costYes?: number; costNo?: number }

/** The markets document as accepted: its condition ids (lower case) and the reservations by condition id. */
export interface MarketsDoc { ids: Set<string>; manual: Map<string, Reservation> }

const MANUAL_KEYS = new Set(['yes', 'no', 'cost_yes', 'cost_no']);

/**
 * The static market list (config/markets.json), validated as a whole. Any failure refuses the
 * WHOLE document (the state keeps the previous good copy):
 *   - every row an object with a non-empty string condition_id; condition ids unique once lower-cased;
 *   - `held_exempt`, `manual_position_release`, `exclusive_group` booleans when present;
 *   - `manual_position` an object of finite numbers >= 0 among yes / no / cost_yes / cost_no (at least yes or no);
 *   - against the previous accepted copy: a reservation may not shrink or disappear (held_exempt true may not become
 *     false or absent) unless its row says `"manual_position_release": true`; a market whose row was removed keeps its
 *     reservation (its shares are still reserved, for accounting).
 */
export function acceptMarkets(body: unknown, prev: MarketsDoc | null): MarketsDoc {
  if (!isObj(body) || !Array.isArray(body.markets)) throw new Error('markets document has no "markets" array');
  const ids = new Set<string>();
  const manual = new Map<string, Reservation>();
  const release = new Set<string>();
  for (const r of body.markets) {
    if (!isObj(r) || typeof r.condition_id !== 'string' || !r.condition_id) throw new Error('market row without condition_id');
    const id = r.condition_id.toLowerCase();
    if (ids.has(id)) throw new Error(`condition_id ${id} appears twice`);
    ids.add(id);
    for (const k of ['held_exempt', 'manual_position_release', 'exclusive_group']) if (k in r && typeof r[k] !== 'boolean') throw new Error(`${id}: ${k} must be true or false`);
    if (r.manual_position_release === true) release.add(id);
    let res: Reservation | null = r.held_exempt === true ? { all: true, yes: 0, no: 0 } : null;
    if ('manual_position' in r) {
      const mp = r.manual_position;
      if (!isObj(mp)) throw new Error(`${id}: manual_position must be an object`);
      for (const [k, v] of Object.entries(mp)) {
        if (!MANUAL_KEYS.has(k)) throw new Error(`${id}: manual_position.${k} is not a known key`);
        if (!num(v)) throw new Error(`${id}: manual_position.${k} must be a finite number >= 0`);
      }
      if (!('yes' in mp) && !('no' in mp)) throw new Error(`${id}: manual_position needs yes or no`);
      res = { all: r.held_exempt === true, yes: (mp.yes as number | undefined) ?? 0, no: (mp.no as number | undefined) ?? 0 };
      if (mp.cost_yes !== undefined) res.costYes = mp.cost_yes as number;
      if (mp.cost_no !== undefined) res.costNo = mp.cost_no as number;
    }
    if (res) manual.set(id, res);
  }
  for (const [id, old] of prev?.manual ?? []) {
    if (!ids.has(id)) { if (!manual.has(id)) manual.set(id, old); continue; } // row removed: the reservation stays
    if (release.has(id)) continue;
    const cur = manual.get(id);
    if (!cur || (old.all && !cur.all) || cur.yes < old.yes - 1e-9 || cur.no < old.no - 1e-9) {
      throw new Error(`${id}: the reservation would shrink or disappear; set "manual_position_release": true on the row to release it`);
    }
    // The stated cost is part of the reservation: it may not vanish or change by a reload either.
    for (const k of ['costYes', 'costNo'] as const) {
      if (old[k] !== undefined && (cur[k] === undefined || Math.abs(cur[k]! - old[k]!) > 1e-9)) {
        throw new Error(`${id}: the reserved shares' cost basis would change or disappear; set "manual_position_release": true on the row to change it`);
      }
    }
  }
  return { ids, manual };
}

/** The static market list's condition ids (lower case), with every check of acceptMarkets that needs no previous copy
 * (a deploy script can run it before shipping a list). Throws when the list is unusable. */
export function parseMarketList(body: unknown): Set<string> {
  return acceptMarkets(body, null).ids;
}

/** Validators by document name (body, previous accepted result, event time); a name without one is accepted as it is. */
export const VALIDATORS: Record<string, (body: unknown, prev: any, now: number) => unknown> = {
  fairs: (body, prev, now) => acceptFairs(body, prev ?? null, now),
  markets: (body, prev) => acceptMarkets(body, prev ?? null),
};
