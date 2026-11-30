// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
// REST client for AGARA. Two hosts (same origin on prod and sandbox today):
//   baseUrl  — trade API (/trade/v1/*, /order/v1/*), authenticated with a PAT bearer (agt_…)
//   apiUrl   — public catalog (/api/v1/*), no auth
// Order writes go to /trade/v1/orders* or /order/v1/orders* depending on `orderRoute`.
// Everything else (portfolio, positions, open orders, books, splits/merges, LP, P&L) is /trade/v1.

import { AgaraError, errorFromResponse, normalizeResponseContracts, parsePublicFailure } from './errors.ts';
import type { PublicFailure } from './errors.ts';
import { orderRequestBody } from './signing.ts';
import type { SignedOrderEntry } from './signing.ts';
import { MAX_BATCH_ORDERS, floatToMicro, isBytes32, parseMicro, parseOptionalMicro } from './units.ts';
import type { Hex, OrderRoute, Side } from './units.ts';

export type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
type Obj = Record<string, any>;

export interface RetryPolicy {
  maxRetries: number; // retries after the first attempt; 0 disables
  initialBackoffMs: number; // 250
  maxBackoffMs: number; // 8000
  jitter: number; // 0.2 = ±20 %
  respectRetryAfter: boolean;
}

/** The SDK's default opt-in policy (rust retry.rs). The client default is NO retry, as in the SDKs. */
export const DEFAULT_RETRY_POLICY: RetryPolicy = { maxRetries: 3, initialBackoffMs: 250, maxBackoffMs: 8000, jitter: 0.2, respectRetryAfter: true };

export function backoffMs(policy: Pick<RetryPolicy, 'initialBackoffMs' | 'maxBackoffMs' | 'jitter'>, attempt: number, rand = Math.random): number {
  const base = Math.min(policy.maxBackoffMs, policy.initialBackoffMs * 2 ** Math.min(32, Math.max(0, attempt - 1)));
  if (policy.jitter <= 0) return base;
  const spread = base * policy.jitter;
  return Math.max(0, base + (rand() * 2 - 1) * spread);
}

export interface RequestInfo {
  method: string;
  path: string;
  host: 'trade' | 'api';
}

export interface RestConfig {
  baseUrl: string;
  apiUrl?: string;
  /** Personal access token `agt_…`. Required for every /trade/v1 and /order/v1 call except public ones. */
  token?: string;
  orderRoute: OrderRoute;
  /** Per-request timeout (each attempt). Default 10 s (SDK default). */
  timeoutMs?: number;
  fetch?: typeof fetch;
  retry?: RetryPolicy | null;
  /** Awaited before every attempt; plug a rate limiter / pacer in here. */
  beforeRequest?: (info: RequestInfo) => void | Promise<void>;
  sleep?: (ms: number) => Promise<void>;
}

export interface RequestOptions {
  query?: Record<string, string | number | boolean | undefined | null>;
  body?: unknown;
  host?: 'trade' | 'api';
  auth?: boolean;
  /** Return 4xx/5xx as data instead of throwing (used for 404-is-absence lookups). */
  acceptStatuses?: number[];
  signal?: AbortSignal;
}

export interface RawResponse {
  status: number;
  body: any;
  headers: Headers;
}

// ── result types ─────────────────────────────────────────────────────────────────────────

export type PlacementOutcome = 'accepted' | 'rejected' | 'unknown';

export interface PlacementResult {
  index: number;
  outcome: PlacementOutcome;
  orderHash: Hex;
  orderId: string | null;
  /** OPEN / PENDING / UNKNOWN / … when the venue says. */
  status: string | null;
  pendingOperation: string | null;
  failure: PublicFailure | null;
  /** OrderReply `code` on /order/v1 (e.g. OUTCOME_UNKNOWN, ENGINE_OUTCOME_UNKNOWN). */
  code: string | null;
  raw: Obj | null;
}

export interface BatchPlacementResponse {
  httpStatus: number;
  asOf: string | null;
  results: PlacementResult[];
}

export interface CancelResult {
  httpStatus: number;
  orderId: string | null;
  status: string | null;
  pendingOperation: string | null;
  /** /order/v1 202 CANCEL_UNKNOWN (retry the same cancel), or a /trade/v1 202 (async, confirm via stream). */
  outcomeUnknown: boolean;
  raw: Obj | null;
}

export interface CancelAllResult {
  httpStatus: number;
  route: OrderRoute;
  /** order_v1 only. Reuse it to resolve the SAME sweep after a timeout/202; new sweep = new id. */
  requestId: string | null;
  status: string | null; // COMPLETED / CANCEL_UNKNOWN (order_v1)
  cancelledCount: bigint | null;
  pendingOperation: string | null; // CANCEL_ALL (trade_v1 async; order_v1 202)
  walletIds: string[];
  /** true unless the venue confirmed completion (order_v1 200 COMPLETED). trade_v1 is always async. */
  outcomeUnknown: boolean;
  raw: Obj | null;
}

export interface BookLevel {
  priceMicro: bigint;
  sizeMicro: bigint;
}

export interface Orderbook {
  tokenId: string;
  bids: BookLevel[]; // best first
  asks: BookLevel[]; // best first
  timestamp: string;
  hash: string;
  tickSize: string;
}

export interface OpenOrder {
  orderId: string; // internal_id: the UUID used by place acks, stream events and DELETE
  orderHash: string | null;
  tokenId: string;
  side: Side;
  priceMicro: bigint;
  originalSizeMicro: bigint | null;
  matchedSizeMicro: bigint | null;
  remainingSizeMicro: bigint;
  raw: Obj;
}

export interface Position {
  tokenId: string;
  conditionId: string | null;
  sharesMicro: bigint;
  avgPriceMicro: bigint | null;
  raw: Obj;
}

export interface CashSummary {
  cashBalanceMicro: bigint;
  freeCashMicro: bigint;
  accountingStatus: string | null;
  asOf: string | null;
  raw: Obj;
}

export interface Page<T> {
  items: T[];
  nextCursor: string | null;
  raw: Obj;
}

const DEFAULT_TIMEOUT_MS = 10_000;
const LIST_PAGE_SIZE = 500;
const CATALOG_PAGE_SIZE = 100; // server max on /api/v1/markets and /api/v1/events
const MAX_PAGES = 100;
const AGARA = ['AGARA'];

export class AgaraRestClient {
  readonly baseUrl: string;
  readonly apiUrl: string;
  readonly orderRoute: OrderRoute;
  readonly #token: string | undefined;
  readonly #timeoutMs: number;
  readonly #fetch: typeof fetch;
  readonly #retry: RetryPolicy | null;
  readonly #before: RestConfig['beforeRequest'];
  readonly #sleep: (ms: number) => Promise<void>;
  #pendingCancelAllId: string | null = null;

  /** order_v1 cancel-all sweep id awaiting confirmation (null when none is outstanding). */
  get pendingCancelAllRequestId(): string | null {
    return this.#pendingCancelAllId;
  }

  constructor(cfg: RestConfig) {
    if (cfg.orderRoute !== 'trade_v1' && cfg.orderRoute !== 'order_v1') throw new Error('orderRoute must be "trade_v1" or "order_v1"');
    if (cfg.token !== undefined && !cfg.token.startsWith('agt_')) throw new Error('token must be a personal access token (agt_…)');
    this.baseUrl = cfg.baseUrl.replace(/\/+$/, '');
    this.apiUrl = (cfg.apiUrl ?? cfg.baseUrl).replace(/\/+$/, '');
    this.orderRoute = cfg.orderRoute;
    this.#token = cfg.token;
    this.#timeoutMs = cfg.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.#fetch = cfg.fetch ?? globalThis.fetch.bind(globalThis);
    this.#retry = cfg.retry ?? null;
    this.#before = cfg.beforeRequest;
    this.#sleep = cfg.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  // ── transport ──────────────────────────────────────────────────────────────────────────

  /**
   * One logical request with the opt-in retry policy. Throws AgaraError on failure.
   * GETs retry whenever the error is retryable (SDK rule). Mutations (POST/DELETE) retry only when
   * the failed attempt certainly changed nothing (429 refusal, connect failure): an ambiguous
   * attempt (timeout, lost response, 5xx) is surfaced, never repeated, so a later refusal can
   * never mask an original that may have executed. Resolve those by hash / batch status instead.
   */
  async request(method: string, path: string, opts: RequestOptions = {}): Promise<RawResponse> {
    const policy = this.#retry;
    const idempotent = method === 'GET';
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.#once(method, path, opts);
      } catch (err) {
        if (!(err instanceof AgaraError) || !policy || attempt > policy.maxRetries || !err.isRetryable) throw err;
        if (!idempotent && !err.definitelyUnsubmitted) throw err;
        const hinted = policy.respectRetryAfter && err.retryAfterSeconds !== null ? err.retryAfterSeconds * 1000 : null;
        await this.#sleep(hinted ?? backoffMs(policy, attempt));
      }
    }
  }

  async #once(method: string, path: string, opts: RequestOptions): Promise<RawResponse> {
    const host = opts.host ?? 'trade';
    const auth = opts.auth ?? host === 'trade';
    await this.#before?.({ method, path, host });
    const url = new URL((host === 'trade' ? this.baseUrl : this.apiUrl) + path);
    for (const [k, v] of Object.entries(opts.query ?? {})) if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (auth) {
      if (!this.#token) throw new AgaraError({ status: 0, kind: 'auth', message: `no PAT configured for ${path}`, notSent: true, method, path });
      headers.Authorization = `Bearer ${this.#token}`;
    }
    let payload: string | undefined;
    if (opts.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      payload = JSON.stringify(opts.body, (_k, v) => (typeof v === 'bigint' ? v.toString() : v));
    }
    const timeout = AbortSignal.timeout(this.#timeoutMs);
    const signal = opts.signal ? AbortSignal.any([timeout, opts.signal]) : timeout;
    let resp: Response;
    let text: string;
    try {
      resp = await this.#fetch(url, { method, headers, body: payload, signal });
      text = await resp.text();
    } catch (cause) {
      const timedOut = timeout.aborted;
      throw new AgaraError({
        status: 0,
        kind: 'transport',
        message: timedOut ? `timeout after ${this.#timeoutMs} ms: ${method} ${path}` : `transport error: ${method} ${path}: ${String(cause)}`,
        notSent: isNotSent(cause),
        method,
        path,
        cause,
      });
    }
    let body: any = null;
    if (text.length > 0) {
      try {
        body = JSON.parse(text);
      } catch {
        body = text;
      }
    }
    if (resp.ok) return { status: resp.status, body: normalizeResponseContracts(body), headers: resp.headers };
    if (opts.acceptStatuses?.includes(resp.status)) return { status: resp.status, body, headers: resp.headers };
    throw errorFromResponse(resp.status, body, resp.headers, method, path);
  }

  async #json(method: string, path: string, opts: RequestOptions = {}): Promise<any> {
    return (await this.request(method, path, opts)).body;
  }

  get #orderPrefix(): string {
    return this.orderRoute === 'order_v1' ? '/order/v1' : '/trade/v1';
  }

  // ── catalog / discovery (public, apiUrl) ─────────────────────────────────────────────────

  /** One page of GET /api/v1/markets (typical query: source=agara&state=ACTIVE&limit=100). */
  async listMarketsPage(q: { state?: string; source?: string; limit?: number; cursor?: string | null; [k: string]: unknown } = {}): Promise<Page<Obj>> {
    const { cursor, ...rest } = q;
    const body = await this.#json('GET', '/api/v1/markets', {
      host: 'api',
      query: { source: 'agara', state: 'ACTIVE', limit: CATALOG_PAGE_SIZE, ...(rest as Obj), cursor: cursor ?? undefined },
    });
    return pageOf(body, 'markets', false);
  }

  /** Every page of /api/v1/markets (cursor walk, repeat-cursor and page-cap guarded). */
  async listAllMarkets(q: { state?: string; source?: string; [k: string]: unknown } = {}): Promise<Obj[]> {
    return walk((cursor) => this.listMarketsPage({ ...q, cursor }));
  }

  /** One page of GET /api/v1/events (source=AGARA upper case, exclude_ended=false; strict next_cursor). */
  async listEventsPage(q: { category?: string; cursor?: string | null; limit?: number; [k: string]: unknown } = {}): Promise<Page<Obj>> {
    const { cursor, category, ...rest } = q;
    const body = await this.#json('GET', '/api/v1/events', {
      host: 'api',
      query: { source: 'AGARA', exclude_ended: false, limit: CATALOG_PAGE_SIZE, ...(category ? { category, root: category } : {}), ...(rest as Obj), cursor: cursor ?? undefined },
    });
    return pageOf(body, 'events', true);
  }

  async listAllEvents(q: { category?: string; [k: string]: unknown } = {}): Promise<Obj[]> {
    return walk((cursor) => this.listEventsPage({ ...q, cursor }));
  }

  /** GET /api/v1/markets/{market_id}: detail incl. resolution fields (see markets.ts parseResolution). */
  async getMarket(marketId: string): Promise<Obj> {
    return this.#json('GET', `/api/v1/markets/${encodeURIComponent(marketId)}`, { host: 'api' });
  }

  /** Resolved markets listing page (a caller may persist the cursor across passes). */
  async listResolvedMarketsPage(cursor: string | null = null): Promise<Page<Obj>> {
    return this.listMarketsPage({ state: 'RESOLVED', cursor });
  }

  async getStatus(): Promise<Obj> {
    return this.#json('GET', '/trade/v1/status', { auth: false });
  }

  async getOrderServiceHealth(): Promise<Obj> {
    return this.#json('GET', '/order/v1/health', { auth: false });
  }

  // ── books ───────────────────────────────────────────────────────────────────────────────

  /** GET /trade/v1/orderbook/{token}. Levels arrive as JSON doubles; converted to micro once here. */
  async getOrderbook(tokenId: string): Promise<Orderbook> {
    const d = await this.#json('GET', `/trade/v1/orderbook/${encodeURIComponent(tokenId)}`);
    return parseOrderbook(tokenId, d);
  }

  // ── orders ──────────────────────────────────────────────────────────────────────────────

  /**
   * Place 1–32 pre-signed orders in one call (POST {prefix}/orders/signed/batch). Each order is
   * validated independently; rows come back by `index`. Rows missing from the response, and
   * `unknown` rows (order_v1), are returned with outcome `unknown`: resolve them by order hash
   * (`lookupPlacement`) and only then resend the EXACT same envelope. Whole-request refusals
   * (4xx incl. 429) and 5xx/408/transport failures throw AgaraError; on the latter the outcome is
   * unknown (`err.definitelyUnsubmitted === false`).
   */
  async placeOrders(entries: SignedOrderEntry[]): Promise<BatchPlacementResponse> {
    if (entries.length === 0) return { httpStatus: 0, asOf: null, results: [] };
    if (entries.length > MAX_BATCH_ORDERS) throw new RangeError(`batch of ${entries.length} exceeds ${MAX_BATCH_ORDERS}`);
    const resp = await this.request('POST', `${this.#orderPrefix}/orders/signed/batch`, { body: { orders: entries.map(orderRequestBody) } });
    const rows: unknown[] = Array.isArray(resp.body?.results) ? resp.body.results : [];
    const byIndex = new Map<number, Obj>();
    for (const row of rows) {
      if (isObj(row) && Number.isInteger(row.index) && row.index >= 0 && row.index < entries.length && !byIndex.has(row.index)) byIndex.set(row.index, row);
    }
    const results = entries.map((e, i) => placementFromRow(i, e.signed.orderHash, byIndex.get(i) ?? null));
    return { httpStatus: resp.status, asOf: typeof resp.body?.as_of === 'string' ? resp.body.as_of : null, results };
  }

  /** Place one pre-signed order (POST {prefix}/orders/signed). */
  async placeOrder(entry: SignedOrderEntry): Promise<PlacementResult> {
    const resp = await this.request('POST', `${this.#orderPrefix}/orders/signed`, { body: orderRequestBody(entry) });
    return placementFromSingle(entry.signed.orderHash, resp.status, resp.body);
  }

  async getOrder(orderId: string): Promise<Obj> {
    return this.#json('GET', `${this.#orderPrefix}/orders/${encodeURIComponent(orderId)}`);
  }

  async getOrderByHash(orderHash: string): Promise<Obj> {
    if (!isBytes32(orderHash)) throw new Error('orderHash must be 0x + 64 hex');
    return this.#json('GET', `${this.#orderPrefix}/orders/by-hash/${orderHash}`);
  }

  /**
   * Resolve an uncertain placement by its signed hash. Returns null while the order is absent
   * (404 — absence is NOT proof it will never appear) or still unresolved (SUBMIT pending / UNKNOWN).
   */
  async lookupPlacement(orderHash: Hex, index = 0): Promise<PlacementResult | null> {
    const resp = await this.request('GET', `${this.#orderPrefix}/orders/by-hash/${orderHash}`, { acceptStatuses: [404] });
    if (resp.status === 404 || !isObj(resp.body)) return null;
    return foundResult(index, orderHash, resp.body);
  }

  async getOrderTrades(orderId: string): Promise<Obj> {
    return this.#json('GET', `/trade/v1/orders/${encodeURIComponent(orderId)}/trades`);
  }

  /** POST /trade/v1/orders/list: your orders newest first, open and terminal. */
  async listOrdersPage(limit = LIST_PAGE_SIZE, cursor: string | null = null): Promise<Page<Obj>> {
    const body = await this.#json('POST', '/trade/v1/orders/list', { body: cursor ? { limit, cursor } : { limit } });
    return pageOf(body, 'orders', false);
  }

  /** Cancel one order by its UUID (DELETE {prefix}/orders/{id}). 409/404 throw. */
  async cancelOrder(orderId: string): Promise<CancelResult> {
    const resp = await this.request('DELETE', `${this.#orderPrefix}/orders/${encodeURIComponent(orderId)}`);
    return cancelFrom(resp);
  }

  /**
   * Cancel by EIP-712 hash. order_v1: DELETE /order/v1/orders/by-hash/{hash}. trade_v1 has no
   * by-hash cancel: read by hash, then cancel by the returned internal id (what the bots did).
   */
  async cancelOrderByHash(orderHash: string): Promise<CancelResult> {
    if (!isBytes32(orderHash)) throw new Error('orderHash must be 0x + 64 hex');
    if (this.orderRoute === 'order_v1') return cancelFrom(await this.request('DELETE', `/order/v1/orders/by-hash/${orderHash}`));
    const read = await this.getOrderByHash(orderHash);
    const id = read?.order?.internal_id ?? read?.order_id;
    if (typeof id !== 'string' || !id) throw new AgaraError({ status: 0, kind: 'invalid_response', message: 'by-hash read returned no order id', body: read });
    return this.cancelOrder(id);
  }

  /**
   * Account-wide cancel. order_v1 needs `{request_id}`: a fresh UUID per sweep, REUSED to resolve
   * the same sweep after a timeout / 202 CANCEL_UNKNOWN. Pass the previous `requestId` back to retry.
   * trade_v1 takes no body and is always asynchronous (pending_operation CANCEL_ALL): confirm by
   * polling open orders until empty (for example, 5 s of empty snapshots).
   */
  async cancelAll(opts: { requestId?: string; newSweep?: boolean } = {}): Promise<CancelAllResult> {
    if (this.orderRoute === 'order_v1') {
      // Keep the sweep id until COMPLETED (or an outright 4xx refusal), so a call after a
      // timeout / 202 / 429 / 5xx resolves the SAME sweep.
      if (opts.requestId) this.#pendingCancelAllId = opts.requestId;
      else if (opts.newSweep || !this.#pendingCancelAllId) this.#pendingCancelAllId = crypto.randomUUID();
      const requestId = this.#pendingCancelAllId;
      let resp: RawResponse;
      try {
        resp = await this.request('POST', '/order/v1/orders/cancel-all', { body: { request_id: requestId } });
      } catch (err) {
        if (err instanceof AgaraError && err.status >= 400 && err.status < 500 && err.status !== 408 && err.status !== 429) this.#pendingCancelAllId = null;
        throw err;
      }
      const b = isObj(resp.body) ? resp.body : {};
      const status = typeof b.status === 'string' ? b.status.toUpperCase() : null;
      if (resp.status === 200 && status === 'COMPLETED') this.#pendingCancelAllId = null;
      return {
        httpStatus: resp.status,
        route: 'order_v1',
        requestId,
        status,
        cancelledCount: b.cancelled_count === undefined || b.cancelled_count === null ? null : parseMicro(b.cancelled_count, 'cancelled_count'),
        pendingOperation: typeof b.pending_operation === 'string' ? b.pending_operation : null,
        walletIds: [],
        outcomeUnknown: !(resp.status === 200 && status === 'COMPLETED'),
        raw: isObj(resp.body) ? resp.body : null,
      };
    }
    const resp = await this.request('POST', '/trade/v1/orders/cancel-all');
    const b = isObj(resp.body) ? resp.body : {};
    return {
      httpStatus: resp.status,
      route: 'trade_v1',
      requestId: null,
      status: typeof b.status === 'string' ? b.status : null,
      cancelledCount: null,
      pendingOperation: typeof b.pending_operation === 'string' ? b.pending_operation : null,
      walletIds: Array.isArray(b.wallet_ids) ? b.wallet_ids.filter((x: unknown) => typeof x === 'string') : [],
      outcomeUnknown: true,
      raw: isObj(resp.body) ? resp.body : null,
    };
  }

  /**
   * Every resting AGARA order (POST /trade/v1/portfolio/open-orders/list, both routes). Walks all
   * pages; throws if the snapshot is incomplete (AGARA unavailable, foreign rows, missing or
   * repeated cursor) — a partial snapshot would make a reconciler drop live orders.
   * REST lags the engine: a just-placed order may be missing for up to ~30 s.
   */
  async listOpenOrders(tokenIds: string[] = []): Promise<OpenOrder[]> {
    const out: OpenOrder[] = [];
    const seen = new Set<string>();
    let cursor: string | null = null;
    for (let page = 0; page < MAX_PAGES * 10; page++) {
      const body: Obj = { token_ids: tokenIds, exchanges: AGARA, limit: LIST_PAGE_SIZE };
      if (cursor !== null) body.cursor = cursor;
      const d = await this.#json('POST', '/trade/v1/portfolio/open-orders/list', { body });
      if (
        !isObj(d) ||
        !Array.isArray(d.unavailable_exchanges ?? []) ||
        (d.unavailable_exchanges ?? []).includes('AGARA') ||
        !Array.isArray(d.orders) ||
        !d.orders.every((r: unknown) => isObj(r) && r.exchange === 'AGARA') ||
        !isObj(d.pagination) ||
        !('next_cursor' in d.pagination)
      ) {
        throw invalid('incomplete AGARA open-orders snapshot', d);
      }
      for (const row of d.orders) out.push(parseOpenOrder(row));
      cursor = d.pagination.next_cursor;
      if (cursor === null) return out;
      if (typeof cursor !== 'string' || !cursor || seen.has(cursor)) throw invalid('open-orders cursor did not advance', d);
      seen.add(cursor);
    }
    throw invalid('open-orders page cap hit', null);
  }

  // ── portfolio ───────────────────────────────────────────────────────────────────────────

  /** POST /trade/v1/portfolio/positions/list (complete set, no pagination). */
  async listPositions(conditionIds: string[] = []): Promise<Position[]> {
    const d = await this.#json('POST', '/trade/v1/portfolio/positions/list', { body: { condition_ids: conditionIds, exchanges: AGARA } });
    if (!isObj(d) || !Array.isArray(d.positions) || !Array.isArray(d.unavailable_exchanges ?? []) || (d.unavailable_exchanges ?? []).includes('AGARA')) {
      throw invalid('incomplete AGARA positions snapshot', d);
    }
    return d.positions.filter((r: Obj) => isObj(r) && (r.exchange === undefined || r.exchange === 'AGARA')).map(parsePosition);
  }

  /** GET /trade/v1/portfolio/summary?exchanges=AGARA → the AGARA cash row. */
  async getCash(): Promise<CashSummary> {
    const d = await this.#json('GET', '/trade/v1/portfolio/summary', { query: { exchanges: 'AGARA' } });
    const rows = isObj(d) && Array.isArray(d.summaries) ? d.summaries.filter((r: Obj) => isObj(r) && r.exchange === 'AGARA') : [];
    if (rows.length !== 1) throw invalid('expected exactly one AGARA portfolio summary', d);
    const r = rows[0];
    return {
      cashBalanceMicro: parseMicro(r.cash_balance_micro, 'cash_balance_micro'),
      freeCashMicro: parseMicro(r.free_cash_micro ?? r.cash_balance_micro, 'free_cash_micro'),
      accountingStatus: typeof r.accounting_status === 'string' ? r.accounting_status : null,
      asOf: typeof r.as_of === 'string' ? r.as_of : null,
      raw: r,
    };
  }

  async getPortfolioSummary(): Promise<Obj> {
    return this.#json('GET', '/trade/v1/portfolio/summary', { query: { exchanges: 'AGARA' } });
  }

  /** GET /trade/v1/portfolio/trades: fills newest first. Empty pages may still carry a cursor. */
  async listTradesPage(limit = LIST_PAGE_SIZE, cursor: string | null = null): Promise<Page<Obj>> {
    const d = await this.#json('GET', '/trade/v1/portfolio/trades', { query: { limit, cursor: cursor ?? undefined } });
    if (isObj(d) && Array.isArray(d.unavailable_exchanges) && d.unavailable_exchanges.includes('AGARA')) throw invalid('AGARA trade history unavailable', d);
    return pageOf(d, 'trades', true);
  }

  /** Walk trade history newest-first until a row strictly older than `since` (ISO) or the end. */
  async listTrades(since: Date | null = null): Promise<Obj[]> {
    const out: Obj[] = [];
    const seenCursors = new Set<string>();
    const seenIds = new Set<string>();
    let cursor: string | null = null;
    for (let page = 0; page < MAX_PAGES * 10; page++) {
      const p = await this.listTradesPage(LIST_PAGE_SIZE, cursor);
      let crossed = false;
      for (const row of p.items) {
        const key = `${row.exchange}:${row.trade_id}`;
        if (seenIds.has(key)) throw invalid('trade-history row repeated across pagination', row);
        seenIds.add(key);
        const at = Date.parse(row.executed_at);
        if (since && Number.isFinite(at) && at < since.getTime()) {
          crossed = true;
          continue;
        }
        if (row.exchange === 'AGARA') out.push(row);
      }
      if (p.nextCursor === null || crossed) return out;
      if (seenCursors.has(p.nextCursor)) throw invalid('trade-history cursor did not advance', p.raw);
      seenCursors.add(p.nextCursor);
      cursor = p.nextCursor;
    }
    throw invalid('trade-history page cap hit', null);
  }

  /** GET /trade/v1/portfolio/activities: like trades plus splits/merges/redemptions and realized P&L. */
  async listActivitiesPage(limit = LIST_PAGE_SIZE, cursor: string | null = null): Promise<Page<Obj>> {
    const d = await this.#json('GET', '/trade/v1/portfolio/activities', { query: { limit, cursor: cursor ?? undefined } });
    return pageOf(d, 'activities', true);
  }

  // ── complete sets ───────────────────────────────────────────────────────────────────────

  /**
   * Split collateral into YES+NO (1 USDC → 1 YES + 1 NO). 201 {batch_hash, status: PENDING, as_of};
   * settles asynchronously (seconds to minutes) — poll getBatch. The wallet caps in-flight
   * batches (409 batch_in_flight), so run splits one at a time. Never on neg-risk markets.
   */
  async splitPosition(conditionId: string, collateralAmountMicro: bigint): Promise<Obj> {
    if (collateralAmountMicro <= 0n) throw new RangeError('collateralAmountMicro must be > 0');
    return this.#json('POST', '/trade/v1/portfolio/positions/split', {
      body: { condition_id: conditionId, collateral_amount_micro: collateralAmountMicro.toString() },
    });
  }

  /** Merge YES+NO back to USDC. Needs PAT scope positions:merge. Async like split. */
  async mergePosition(conditionId: string, sharesMicro: bigint): Promise<Obj> {
    if (sharesMicro <= 0n) throw new RangeError('sharesMicro must be > 0');
    return this.#json('POST', '/trade/v1/portfolio/positions/merge', {
      body: { condition_id: conditionId, shares_micro: sharesMicro.toString() },
    });
  }

  /** GET /trade/v1/batches/{hash}: {batch_hash, status (PENDING|SETTLED|FAILED|…), unwound_at}. */
  async getBatch(batchHash: string): Promise<Obj> {
    if (!isBytes32(batchHash)) throw new Error('batchHash must be 0x + 64 hex');
    const d = await this.#json('GET', `/trade/v1/batches/${batchHash}`);
    if (!isObj(d) || typeof d.batch_hash !== 'string' || d.batch_hash.toLowerCase() !== batchHash.toLowerCase()) throw invalid('batch status identity mismatch', d);
    return d;
  }

  // Redeem: there is no redeem endpoint. Winning positions are redeemed by the venue's
  // auto-redeemer after resolution; the account stream reports `tokens_redeemed`.

  // ── incentives / accounting ─────────────────────────────────────────────────────────────

  /** GET /trade/v1/lp-incentives: epoch, eligibility and per-market LP terms. */
  async getLpIncentives(q: { category?: string; search?: string; sort_by?: string; sort_order?: string } = {}): Promise<Obj> {
    return this.#json('GET', '/trade/v1/lp-incentives', { query: q });
  }

  /**
   * GET /trade/v1/portfolio/pnl/realized. A checkpoint read uses granularity=day,
   * window=1d; amounts are decimal strings with amountScale=12 (see pnl.ts parseRealizedCheckpoint).
   */
  async getRealizedPnl(granularity: 'hour' | 'day' | 'week' = 'day', window = '1d'): Promise<Obj> {
    return this.#json('GET', '/trade/v1/portfolio/pnl/realized', { query: { granularity, window } });
  }
}

// ── parsing helpers (exported for tests and engine use) ──────────────────────────────────

function isObj(v: unknown): v is Obj {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function invalid(message: string, body: unknown): AgaraError {
  return new AgaraError({ status: 0, kind: 'invalid_response', message, body });
}

function isNotSent(cause: unknown): boolean {
  // undici: TypeError('fetch failed') with cause.code for connect-phase failures.
  const code = (cause as any)?.cause?.code ?? (cause as any)?.code;
  return typeof code === 'string' && ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT', 'ENETUNREACH', 'EHOSTUNREACH', 'CERT_HAS_EXPIRED'].includes(code);
}

function pageOf(body: unknown, key: string, strictCursor: boolean): Page<Obj> {
  if (!isObj(body) || !Array.isArray(body[key])) throw invalid(`missing ${key} page`, body);
  const pag = body.pagination;
  if (strictCursor && (!isObj(pag) || !('next_cursor' in pag))) throw invalid(`${key} page lacks pagination.next_cursor`, body);
  const next = isObj(pag) ? pag.next_cursor : null;
  if (next !== null && next !== undefined && (typeof next !== 'string' || next === '')) throw invalid(`${key} page has an invalid cursor`, body);
  return { items: body[key], nextCursor: typeof next === 'string' ? next : null, raw: body };
}

async function walk(fetchPage: (cursor: string | null) => Promise<Page<Obj>>): Promise<Obj[]> {
  const out: Obj[] = [];
  const seen = new Set<string>();
  let cursor: string | null = null;
  for (let i = 0; i < MAX_PAGES; i++) {
    const p = await fetchPage(cursor);
    out.push(...p.items);
    if (p.nextCursor === null) return out;
    if (seen.has(p.nextCursor)) throw invalid('cursor did not advance', p.raw);
    seen.add(p.nextCursor);
    cursor = p.nextCursor;
  }
  throw invalid(`pagination cap of ${MAX_PAGES} pages hit`, null);
}

export function parseOrderbook(tokenId: string, d: Obj): Orderbook {
  if (!isObj(d) || !Array.isArray(d.bids) || !Array.isArray(d.asks)) throw invalid('malformed orderbook', d);
  const lvl = (l: Obj): BookLevel => ({ priceMicro: floatToMicro(Number(l.price)), sizeMicro: floatToMicro(Number(l.size)) });
  return { tokenId, bids: d.bids.map(lvl), asks: d.asks.map(lvl), timestamp: String(d.timestamp ?? ''), hash: String(d.hash ?? ''), tickSize: String(d.tick_size ?? '') };
}

export function parseOpenOrder(r: Obj): OpenOrder {
  const id = r.internal_id;
  if (typeof id !== 'string' || !id) throw invalid('open order lacks internal_id', r);
  if (r.side !== 'BUY' && r.side !== 'SELL') throw invalid('open order has invalid side', r);
  const original = parseOptionalMicro(r.original_size_micro, 'original_size_micro');
  const matched = parseOptionalMicro(r.size_matched_micro, 'size_matched_micro');
  let remaining: bigint | null = null;
  if (r.remaining_size_micro !== undefined && r.remaining_size_micro !== null) remaining = parseMicro(r.remaining_size_micro, 'remaining_size_micro');
  else if (original !== null) remaining = original - (matched ?? 0n);
  if (remaining === null || remaining < 0n) throw invalid('open order lacks a remaining size', r);
  return {
    orderId: id,
    orderHash: typeof r.order_hash === 'string' ? r.order_hash : null,
    tokenId: String(r.token_id),
    side: r.side,
    priceMicro: parseMicro(r.price_micro, 'price_micro'),
    originalSizeMicro: original,
    matchedSizeMicro: matched,
    remainingSizeMicro: remaining,
    raw: r,
  };
}

export function parsePosition(r: Obj): Position {
  if (typeof r.token_id !== 'string' || !r.token_id) throw invalid('position lacks token_id', r);
  return {
    tokenId: r.token_id,
    conditionId: typeof r.condition_id === 'string' ? r.condition_id : null,
    sharesMicro: parseMicro(r.shares_micro, 'shares_micro'),
    avgPriceMicro: r.avg_price_micro === undefined || r.avg_price_micro === null ? null : parseMicro(r.avg_price_micro, 'avg_price_micro'),
    raw: r,
  };
}

const UNRESOLVED_STATUSES = new Set(['UNKNOWN', 'PENDING', 'PLACE_PENDING', 'PLACE_OUTCOME_UNKNOWN', 'RECEIVED', 'SUBMITTING']);
const LOOKUP_FAILURE_CODES = new Set(['ORDER_NOT_FOUND', 'ORDER_LOOKUP_UNAVAILABLE', 'ORDER_STATE_RECOVERING']);

function str(v: unknown): string | null {
  return typeof v === 'string' && v ? v : null;
}

function orderIdOf(b: Obj | null): string | null {
  if (!b) return null;
  return str(b.order_id) ?? (isObj(b.order) ? str(b.order.internal_id) : null);
}

function placementFromRow(index: number, orderHash: Hex, row: Obj | null): PlacementResult {
  if (!row) return { index, outcome: 'unknown', orderHash, orderId: null, status: null, pendingOperation: null, failure: null, code: 'missing_result', raw: null };
  const outcome: PlacementOutcome = row.outcome === 'accepted' ? 'accepted' : row.outcome === 'rejected' ? 'rejected' : 'unknown';
  const failure = outcome === 'rejected' ? parsePublicFailure(row.failure) : null;
  // duplicate_order means this hash already exists: the original may be resting → resolve by hash.
  const resolved: PlacementOutcome = failure?.code === 'duplicate_order' ? 'unknown' : outcome === 'accepted' && !orderIdOf(row) ? 'unknown' : outcome;
  return {
    index,
    outcome: resolved,
    orderHash,
    orderId: orderIdOf(row),
    status: str(row.status),
    pendingOperation: str(row.pending_operation),
    failure,
    code: str(row.code),
    raw: row,
  };
}

function placementFromSingle(orderHash: Hex, httpStatus: number, body: unknown): PlacementResult {
  const b = isObj(body) ? body : null;
  const status = str(b?.status)?.toUpperCase() ?? null;
  const outcome: PlacementOutcome = status === 'UNKNOWN' || httpStatus === 202 && !orderIdOf(b) ? 'unknown' : orderIdOf(b) ? 'accepted' : 'unknown';
  return { index: 0, outcome, orderHash, orderId: orderIdOf(b), status, pendingOperation: str(b?.pending_operation), failure: null, code: str(b?.code), raw: b };
}

/** Map a 200 by-hash read to a placement result; null while still unresolved. */
export function foundResult(index: number, orderHash: Hex, body: Obj): PlacementResult | null {
  const order = isObj(body.order) ? body.order : {};
  const pending = String(body.pending_operation ?? 'NONE').toUpperCase();
  const status = String(body.status ?? order.status ?? '').toUpperCase();
  const orderId = orderIdOf(body);
  const code = String(body.code ?? body.error_code ?? '').toUpperCase();
  if (pending === 'SUBMIT' || !status || UNRESOLVED_STATUSES.has(status) || orderId === null || LOOKUP_FAILURE_CODES.has(code)) return null;
  const base = { index, orderHash, orderId, status, pendingOperation: pending, code: code || null, raw: body };
  if (status === 'REJECTED' || status === 'FAILED') {
    return { ...base, outcome: 'rejected', failure: isObj(order.failure) ? parsePublicFailure(order.failure) : { code: 'order_rejected', title: 'Order rejected', detail: null, recovery: { strategy: 'none', afterSeconds: null, resource: null, known: true } } };
  }
  return { ...base, outcome: 'accepted', failure: null };
}

function cancelFrom(resp: RawResponse): CancelResult {
  const b = isObj(resp.body) ? resp.body : null;
  const status = str(b?.status) ?? (isObj(b?.order) ? str(b.order.status) : null);
  return {
    httpStatus: resp.status,
    orderId: orderIdOf(b),
    status,
    pendingOperation: str(b?.pending_operation),
    outcomeUnknown: resp.status === 202 || status?.toUpperCase() === 'CANCEL_UNKNOWN',
    raw: b,
  };
}
