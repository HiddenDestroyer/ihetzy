// 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
// Pure classification of order traffic, shared by the live edge (src/core/net/orders.ts, which acts on it) and
// the decoder (src/sm/state.ts, which turns the same logged responses into state updates), so both read a
// response the same way. Paths are matched on the URL path only, so the paper executor's "paper:/order/v1/..."
// URLs classify exactly like the real ones.

export type ReqKind = 'place' | 'lookup' | 'cancel' | 'read' | 'openOrders' | 'positions' | 'discovery' | 'other';

/** Path of a logged URL ("https://host/a/b?x" and "paper:/a/b" both give "/a/b"). */
export function pathOf(u: string): string {
  const m = /^[a-z]+:(?:\/\/[^/]*)?(\/[^?#]*)/i.exec(u);
  return m ? m[1] : u.split(/[?#]/)[0];
}

const UUIDISH = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function reqKind(m: string, u: string): ReqKind {
  const p = pathOf(u);
  if (m === 'POST' && /\/portfolio\/open-orders\/list$/.test(p)) return 'openOrders';
  if (m === 'POST' && /\/portfolio\/positions\/list$/.test(p)) return 'positions';
  if (m === 'POST' && /^\/(order|trade)\/v1\/orders(\/signed)?\/?$/.test(p)) return 'place';
  const byHash = /^\/(order|trade)\/v1\/orders\/by-hash\/(0x[0-9a-fA-F]{64})$/.exec(p);
  if (byHash && m === 'GET') return 'lookup';
  const byId = /^\/(order|trade)\/v1\/orders\/([^/]+)$/.exec(p);
  if (byId && !byHash && UUIDISH.test(byId[2]) && byId[2] !== 'cancel-all' && byId[2] !== 'list' && byId[2] !== 'signed') {
    if (m === 'DELETE') return 'cancel';
    if (m === 'GET') return 'read';
  }
  if (m === 'GET' && /^\/api\/v1\/events\/[^/]+$/.test(p)) return 'discovery';
  return 'other';
}

/** The order hash in a logged by-hash URL, lower case. */
export const hashInUrl = (u: string): string | null => /\/orders\/by-hash\/(0x[0-9a-fA-F]{64})/.exec(pathOf(u))?.[1].toLowerCase() ?? null;
/** The order id in a logged by-id URL. */
export const idInUrl = (u: string): string | null => { const m = /\/orders\/([^/]+)$/.exec(pathOf(u)); return m && m[1] !== 'by-hash' ? decodeURIComponent(m[1]) : null; };

const isObj = (v: unknown): v is Record<string, any> => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);
const parse = (d: string): any => { try { return JSON.parse(d); } catch { return null; } };
const orderIdOf = (b: any): string | null => (isObj(b) ? str(b.order_id) ?? (isObj(b.order) ? str(b.order.internal_id) : null) : null);
const failureCode = (b: any, status: number): string => {
  if (isObj(b)) {
    const c = str(b.failure?.code) ?? str(b.code) ?? str(b.error?.code) ?? str(b.error_code) ?? str(b.type?.split?.('/')?.pop?.());
    if (c) return c.toLowerCase();
  }
  return `http_${status}`;
};

/** Statuses after which an order can never fill again. */
export const TERMINAL = /^(CANCELLED|CANCELED|FILLED|EXPIRED|REJECTED|FAILED|KILLED|DONE|CLOSED|MATCHED)$/;
const UNRESOLVED = new Set(['UNKNOWN', 'PENDING', 'PLACE_PENDING', 'PLACE_OUTCOME_UNKNOWN', 'RECEIVED', 'SUBMITTING', '']);

export type Outcome =
  | { kind: 'ack'; oid: string; status: string; terminal: boolean } // the venue has the order (it may already be done)
  | { kind: 'rejected'; reason: string } // certainly not placed
  | { kind: 'unknown' }; // may or may not exist: resolve by hash, never resend blindly

/**
 * Response to a single placement (POST /order/v1/orders/signed):
 *   2xx with an order id -> ack (terminal when its status says so); status UNKNOWN or no id -> unknown;
 *   408, 425, 5xx, status 0 (network error, timeout) -> unknown; any other 4xx (incl. 429) -> rejected (nothing was submitted).
 *   duplicate_order means the hash already exists -> unknown (resolve by hash).
 */
export function classifyPlace(status: number, body: string): Outcome {
  const b = parse(body);
  if (status >= 200 && status < 300) {
    const st = (str(b?.status) ?? str(b?.order?.status) ?? '').toUpperCase();
    const oid = orderIdOf(b);
    if (!oid || st === 'UNKNOWN') return { kind: 'unknown' }; // rest.ts placementFromSingle: an id means the venue has it
    if (st === 'REJECTED' || st === 'FAILED') return { kind: 'rejected', reason: failureCode(b?.order ?? b, status) };
    return { kind: 'ack', oid, status: st || 'OPEN', terminal: TERMINAL.test(st) };
  }
  if (status === 0 || status === 408 || status === 425 || status >= 500) return { kind: 'unknown' };
  const code = failureCode(b, status);
  if (code === 'duplicate_order') return { kind: 'unknown' };
  return { kind: 'rejected', reason: code };
}

/**
 * Response to GET /order/v1/orders/by-hash/{hash} or /orders/{id} (rest.ts foundResult rules):
 * 404, a lookup failure code, SUBMIT pending, an unresolved status or no id -> null (still unknown; a 404 is not
 * proof of absence). REJECTED / FAILED -> rejected. Anything else -> ack (terminal or still open).
 */
export function classifyLookup(status: number, body: string): Outcome | null {
  if (status !== 200) return null;
  const b = parse(body);
  if (!isObj(b)) return null;
  const order = isObj(b.order) ? b.order : {};
  const pending = String(b.pending_operation ?? order.pending_operation ?? 'NONE').toUpperCase();
  const st = String(b.status ?? order.status ?? '').toUpperCase();
  const oid = orderIdOf(b);
  const code = String(b.code ?? b.error_code ?? '').toUpperCase();
  if (pending === 'SUBMIT' || UNRESOLVED.has(st) || !oid || ['ORDER_NOT_FOUND', 'ORDER_LOOKUP_UNAVAILABLE', 'ORDER_STATE_RECOVERING'].includes(code)) return null;
  if (st === 'REJECTED' || st === 'FAILED') return { kind: 'rejected', reason: isObj(order.failure) ? failureCode(order, 400) : 'order_rejected' };
  return { kind: 'ack', oid, status: st, terminal: TERMINAL.test(st) };
}

export type CancelOutcome = 'cancelled' | 'unknown' | 'check';

/** Response to DELETE /order/v1/orders/{id}: 2xx with status CANCELLED -> cancelled (any other 2xx body -> check); 202 / CANCEL_UNKNOWN / 0 / 5xx -> unknown
 * (send the same cancel again); 404 / 409 -> check (read the order: it may be terminal already or still settling). */
export function classifyCancel(status: number, body: string): CancelOutcome {
  const b = parse(body);
  const st = (str(b?.status) ?? str(b?.order?.status) ?? '').toUpperCase();
  if (status >= 200 && status < 300) return status === 202 || st === 'CANCEL_UNKNOWN' ? 'unknown' : /^(CANCELLED|CANCELED)$/.test(st) ? 'cancelled' : 'check'; // anything else: read the order
  if (status === 404 || status === 409) return 'check';
  return 'unknown';
}
