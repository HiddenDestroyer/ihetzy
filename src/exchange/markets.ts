// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
// Parsers for catalog rows, resolution, realized-P&L checkpoint and LP terms.

import type { EngineConfig } from './units.ts';

type Obj = Record<string, any>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const RESOLVED_STATES = new Set(['RESOLVED', 'SETTLED', 'FINALIZED']);

export interface MarketInfo {
  marketId: string | null;
  conditionId: string;
  question: string | null;
  yesTokenId: string; // outcomes[0]
  noTokenId: string; // outcomes[1]
  acceptingOrders: boolean;
  negRisk: boolean; // neg_risk_id set: no split (no auto-redeem path for split collateral)
  engine: EngineConfig;
  /** Earliest valid end/close among market, event and display aliases (ms since epoch). */
  endsAtMs: number | null;
  /** display.observe_at: hard close of cycle markets; the book rejects orders from then on. */
  observeAtMs: number | null;
  event: { id: string | null; slug: string | null; title: string | null } | null;
  pythSymbol: string | null;
  raw: Obj;
}

function intField(o: Obj, k: string): number {
  const v = o[k];
  const n = typeof v === 'string' && /^-?\d+$/.test(v) ? Number(v) : v;
  if (!Number.isSafeInteger(n)) throw new TypeError(`engine_config.${k} must be an integer`);
  return n as number;
}

function timeMs(v: unknown): number | null | 'invalid' {
  if (v === null || v === undefined) return null;
  if (typeof v !== 'string' || !/(Z|[+-]\d\d:?\d\d)$/.test(v)) return 'invalid';
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : 'invalid';
}

/**
 * Parse one /api/v1/markets row into what a quoter needs. Returns null for rows a quoter must
 * refuse: not exactly 2 outcomes, missing token ids, missing engine_config, an invalid end time.
 */
export function parseMarket(raw: unknown): MarketInfo | null {
  if (!isObj(raw) || typeof raw.condition_id !== 'string' || !raw.condition_id) return null;
  const outcomes = raw.outcomes;
  if (!Array.isArray(outcomes) || outcomes.length !== 2 || !outcomes.every(isObj)) return null;
  const [yes, no] = outcomes.map((o: Obj) => o.token_id);
  if (typeof yes !== 'string' || typeof no !== 'string' || !yes || !no || yes === no) return null;
  if (outcomes.some((o: Obj, i: number) => 'index' in o && o.index !== i)) return null;
  const ec = raw.engine_config;
  if (!isObj(ec)) return null;
  let engine: EngineConfig;
  try {
    engine = { tickSize: intField(ec, 'tick_size'), priceScale: intField(ec, 'price_scale'), sizeScale: intField(ec, 'size_scale'), minPrice: intField(ec, 'min_price'), maxPrice: intField(ec, 'max_price') };
  } catch {
    return null;
  }
  const display = isObj(raw.display) ? raw.display : {};
  const event = isObj(raw.event) ? raw.event : null;
  const ends: number[] = [];
  for (const obj of [raw, event, display]) {
    if (!obj) continue;
    for (const k of ['end_time', 'end_date', 'close_time']) {
      const t = timeMs(obj[k]);
      if (t === 'invalid') return null;
      if (t !== null) ends.push(t);
    }
  }
  const observe = timeMs(display.observe_at);
  return {
    marketId: typeof raw.id === 'string' ? raw.id : null,
    conditionId: raw.condition_id,
    question: typeof raw.question === 'string' ? raw.question : null,
    yesTokenId: yes,
    noTokenId: no,
    acceptingOrders: raw.is_accepting_orders === true,
    negRisk: raw.neg_risk_id !== null && raw.neg_risk_id !== undefined,
    engine,
    endsAtMs: ends.length ? Math.min(...ends) : null,
    observeAtMs: typeof observe === 'number' ? observe : null,
    event: event ? { id: event.id ?? null, slug: event.slug ?? null, title: event.title ?? null } : null,
    pythSymbol: typeof display.pyth_pro_symbol === 'string' ? display.pyth_pro_symbol : null,
    raw,
  };
}

/**
 * End times of events (GET /api/v1/events rows), by event id and by slug: the earliest valid end_time / end_date /
 * close_time of each row. A proposition market's own end is often null while its event carries the end, and the market
 * listing's embedded event has no end time, so discovery reads them here. Rows without a valid end are left out.
 */
export function eventEnds(rows: unknown[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const r of rows) {
    if (!isObj(r)) continue;
    const ends: number[] = [];
    for (const k of ['end_time', 'end_date', 'close_time']) { const t = timeMs(r[k]); if (typeof t === 'number') ends.push(t); }
    if (!ends.length) continue;
    const end = Math.min(...ends);
    for (const key of [r.id, r.slug]) if (typeof key === 'string' && key) out.set(key, end);
  }
  return out;
}

export interface MarketResolution {
  conditionId: string;
  marketId: string | null;
  yesTokenId: string;
  noTokenId: string;
  winningOutcome: 0 | 1;
  winningTokenId: string;
}

/**
 * A proven binary result from a market detail/listing row:
 * resolved state flag, then every advertised winner (winning_token_id, resolution_outcome label/index,
 * outcomes[].resolution_price_micro ∈ {0,1e6}) must agree. Null when not resolved or ambiguous (VOID…).
 */
export function parseResolution(raw: unknown): MarketResolution | null {
  if (!isObj(raw)) return null;
  const nested = isObj(raw.resolution) ? raw.resolution : {};
  const flagged =
    [raw.state, raw.resolution_status, nested.status].some((s) => typeof s === 'string' && RESOLVED_STATES.has(s.toUpperCase())) ||
    raw.resolved === true ||
    raw.is_resolved === true ||
    typeof timeMs(raw.resolved_at) === 'number' ||
    typeof timeMs(nested.resolved_at) === 'number';
  if (!flagged) return null;
  const outcomes = raw.outcomes;
  if (typeof raw.condition_id !== 'string' || !raw.condition_id || !Array.isArray(outcomes) || outcomes.length !== 2 || !outcomes.every(isObj)) return null;
  const tokens = outcomes.map((o: Obj) => o.token_id);
  if (tokens.some((t: unknown) => typeof t !== 'string' || !t) || tokens[0] === tokens[1]) return null;
  if (outcomes.some((o: Obj, i: number) => 'index' in o && o.index !== i)) return null;
  const winners: number[] = [];
  for (const v of [raw.winning_token_id, nested.winning_token_id]) {
    if (v === null || v === undefined) continue;
    const i = tokens.indexOf(v);
    if (i < 0) return null;
    winners.push(i);
  }
  for (const v of [raw.resolution_outcome, nested.outcome]) {
    if (v === null || v === undefined) continue;
    if (v === 0 || v === 1) {
      winners.push(v);
      continue;
    }
    if (typeof v !== 'string' || !v.trim()) return null;
    const label = v.trim().toLowerCase();
    const matches = outcomes
      .map((o: Obj, i: number) => {
        const recs = isObj(o.display) ? [o, o.display] : [o];
        const labels = recs.flatMap((r: Obj) => ['label', 'name', 'kind', 'short_label'].map((k) => r[k]).filter((x) => typeof x === 'string').map((x: string) => x.trim().toLowerCase()));
        return labels.includes(label) ? i : -1;
      })
      .filter((i: number) => i >= 0);
    if (matches.length !== 1) return null;
    winners.push(matches[0]);
  }
  const payouts = outcomes.map((o: Obj) => o.resolution_price_micro);
  if (payouts.some((p: unknown) => p !== null && p !== undefined)) {
    const parsed = payouts.map((p: unknown) => (p === '0' || p === 0 ? 0 : p === '1000000' || p === 1_000_000 ? 1_000_000 : null));
    if (parsed.includes(null) || parsed[0] === parsed[1]) return null;
    winners.push(parsed.indexOf(1_000_000));
  }
  if (!winners.length || new Set(winners).size !== 1) return null;
  const w = winners[0] as 0 | 1;
  return { conditionId: raw.condition_id, marketId: typeof raw.id === 'string' ? raw.id : null, yesTokenId: tokens[0], noTokenId: tokens[1], winningOutcome: w, winningTokenId: tokens[w] };
}

// ── realized P&L checkpoint ──────────────────────────────────────────────────────────────

export const PNL_AMOUNT_SCALE = 12;
const AMOUNT = /^-?\d+\.\d{12}$/;

export interface RealizedCheckpoint {
  /** Amounts as integers scaled by 1e12 (USDC). */
  total: bigint;
  sales: bigint;
  directMerges: bigint;
  redemptions: bigint;
  eventSeq: bigint;
  shardId: number;
  coverageStartedAt: string;
  reportingStartedAt: string;
  asOf: string;
  pendingOperations: number;
}

function scaled(v: unknown, name: string): bigint {
  if (typeof v !== 'string' || !AMOUNT.test(v)) throw new Error(`realised-PnL checkpoint has invalid ${name}`);
  const neg = v.startsWith('-');
  const [i, f] = v.replace('-', '').split('.') as [string, string];
  const n = BigInt(i) * 10n ** 12n + BigInt(f);
  return neg ? -n : n;
}

function tzTime(v: unknown, name: string): string {
  const t = timeMs(v);
  if (typeof t !== 'number') throw new Error(`realised-PnL checkpoint has invalid ${name}`);
  return new Date(t).toISOString();
}

/** Validate a GET /trade/v1/portfolio/pnl/realized checkpoint before trusting it. */
export function parseRealizedCheckpoint(d: unknown): RealizedCheckpoint {
  if (!isObj(d) || d.currency !== 'USDC' || d.amountScale !== PNL_AMOUNT_SCALE || d.timezone !== 'UTC') throw new Error('realised-PnL checkpoint has unsupported currency or scale');
  const through = d.throughEvent;
  if (!isObj(through) || typeof through.eventSeq !== 'string' || !/^\d+$/.test(through.eventSeq) || !Number.isInteger(through.shardId)) throw new Error('realised-PnL checkpoint has invalid throughEvent');
  const all = isObj(d.totals) && isObj(d.totals.allTime) ? d.totals.allTime : null;
  if (!all) throw new Error('realised-PnL checkpoint lacks totals.allTime');
  const sales = scaled(all.sales, 'sales');
  const directMerges = scaled(all.directMerges, 'directMerges');
  const redemptions = scaled(all.redemptions, 'redemptions');
  const total = scaled(all.total, 'total');
  if (sales + directMerges + redemptions !== total) throw new Error('realised-PnL checkpoint category totals do not match total');
  if (!Number.isInteger(d.pendingOperations)) throw new Error('realised-PnL checkpoint has invalid pendingOperations');
  return {
    total,
    sales,
    directMerges,
    redemptions,
    eventSeq: BigInt(through.eventSeq),
    shardId: through.shardId,
    coverageStartedAt: tzTime(d.coverageStartedAt, 'coverageStartedAt'),
    reportingStartedAt: tzTime(d.reportingStartedAt, 'reportingStartedAt'),
    asOf: tzTime(d.asOf, 'asOf'),
    pendingOperations: d.pendingOperations,
  };
}

// ── LP incentive terms ───────────────────────────────────────────────────────────────────

export interface LpMarketTerms {
  marketId: string;
  maxSpreadMicro: number; // max distance from mid that scores, 0 < x <= 1e6
  minSharesMicro: bigint; // min resting size that scores
  poolMicro: bigint;
  eventSlug: string | null;
}

export interface LpTerms {
  epochDate: string;
  epochEndsAtMs: number;
  markets: Map<string, LpMarketTerms>; // ACTIVE rows only
}

/**
 * Validate GET /trade/v1/lp-incentives: `eligible` must be true, epoch_ends_at
 * tz-aware and in the future; a duplicate market id or unknown phase invalidates the whole catalog.
 */
export function parseLpTerms(d: unknown, nowMs = Date.now()): LpTerms {
  if (!isObj(d) || d.eligible !== true) throw new Error('LP incentives: account not eligible');
  if (typeof d.epoch_date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(d.epoch_date)) throw new Error('LP incentives: invalid epoch_date');
  const ends = timeMs(d.epoch_ends_at);
  if (typeof ends !== 'number' || ends <= nowMs) throw new Error('LP incentives: epoch_ends_at missing or past');
  if (!Array.isArray(d.markets)) throw new Error('LP incentives: markets missing');
  const markets = new Map<string, LpMarketTerms>();
  const seen = new Set<string>();
  for (const m of d.markets) {
    if (!isObj(m) || typeof m.market_id !== 'string' || seen.has(m.market_id)) throw new Error('LP incentives: invalid or duplicate market');
    seen.add(m.market_id);
    if (m.phase !== 'ACTIVE' && m.phase !== 'UPCOMING') throw new Error(`LP incentives: unknown phase ${m.phase}`);
    if (m.phase !== 'ACTIVE') continue;
    if (!Number.isInteger(m.max_spread_micro) || m.max_spread_micro <= 0 || m.max_spread_micro > 1_000_000) throw new Error('LP incentives: invalid max_spread_micro');
    if (typeof m.min_shares_micro !== 'string' || !/^\d+$/.test(m.min_shares_micro) || typeof m.pool_micro !== 'string' || !/^\d+$/.test(m.pool_micro)) throw new Error('LP incentives: invalid amounts');
    markets.set(m.market_id, { marketId: m.market_id, maxSpreadMicro: m.max_spread_micro, minSharesMicro: BigInt(m.min_shares_micro), poolMicro: BigInt(m.pool_micro), eventSlug: typeof m.event_slug === 'string' ? m.event_slug : null });
  }
  return { epochDate: d.epoch_date, epochEndsAtMs: ends, markets };
}
