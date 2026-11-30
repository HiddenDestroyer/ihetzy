// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
// Problem Details + recovery parsing, ported from agara_sdk/__init__.py (Recovery, PublicFailure,
// ProblemDetails, _raise_api_error, _normalize_response_contracts). One error class with a `kind`
// instead of fourteen subclasses; `isRetryable` / `retryAfterSeconds` have the SDK's semantics.

export type RecoveryStrategy = 'none' | 'retry' | 'retry_after' | 'refresh_identity_token' | 'check_status';

export interface Recovery {
  strategy: string; // a RecoveryStrategy, or a future/malformed value kept for diagnostics
  afterSeconds: number | null;
  resource: Record<string, unknown> | null;
  /** false = unknown or malformed; such recovery is inert (never drives a retry). */
  known: boolean;
}

export interface PublicFailure {
  code: string;
  title: string;
  detail: string | null;
  recovery: Recovery;
}

export interface ProblemDetails extends PublicFailure {
  type: string;
  status: number;
  requestId: string | null;
  fieldErrors: Record<string, unknown>[];
}

const KNOWN_STRATEGIES = new Set(['none', 'retry', 'retry_after', 'refresh_identity_token', 'check_status']);
/** Only these codes may carry a retry recovery; anything else is downgraded to inert. */
export const RETRYABLE_PROBLEM_CODES = new Set([
  'dependency_unavailable',
  'pnl_not_ready',
  'price_stream_capacity_exceeded',
  'price_temporarily_unavailable',
  'rate_limited',
  'server_restarting',
]);

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const keysEqual = (v: Record<string, unknown>, keys: string[]) => {
  const k = Object.keys(v);
  return k.length === keys.length && keys.every((x) => k.includes(x));
};

function isRecoveryUuid(v: unknown): boolean {
  if (typeof v !== 'string' || !/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(v)) return false;
  const c = v.replace(/-/g, '');
  if (/^0{32}$/.test(c) || /^f{32}$/i.test(c)) return true;
  return '12345678'.includes(c[12]!) && '89abAB'.includes(c[16]!);
}

function isRecoveryResource(v: unknown): boolean {
  if (!isObj(v) || typeof v.kind !== 'string') return false;
  switch (v.kind) {
    case 'order':
      return keysEqual(v, ['kind', 'order_id']) && isRecoveryUuid(v.order_id);
    case 'batch':
      return keysEqual(v, ['kind', 'batch_hash']) && typeof v.batch_hash === 'string' && /^0x[0-9a-fA-F]{64}$/.test(v.batch_hash);
    case 'group':
      return keysEqual(v, ['kind', 'group_id']) && isRecoveryUuid(v.group_id);
    case 'wallet_status':
      return keysEqual(v, ['kind']);
    default:
      return false;
  }
}

export function parseRecovery(value: unknown): Recovery {
  const inert = (strategy: string): Recovery => ({ strategy, afterSeconds: null, resource: null, known: false });
  if (!isObj(value) || typeof value.strategy !== 'string') return inert('unknown');
  const strategy = value.strategy;
  if (!KNOWN_STRATEGIES.has(strategy)) return inert(strategy);
  if (strategy === 'none' || strategy === 'retry' || strategy === 'refresh_identity_token') {
    return { strategy, afterSeconds: null, resource: null, known: keysEqual(value, ['strategy']) };
  }
  if (strategy === 'retry_after') {
    const after = value.after_seconds;
    const valid = keysEqual(value, ['strategy', 'after_seconds']) && Number.isInteger(after) && (after as number) >= 0 && (after as number) <= 86_400;
    return { strategy, afterSeconds: valid ? (after as number) : null, resource: null, known: valid };
  }
  const valid = keysEqual(value, ['strategy', 'resource']) && isRecoveryResource(value.resource);
  return { strategy, afterSeconds: null, resource: valid ? { ...(value.resource as Record<string, unknown>) } : null, known: valid };
}

export function recoveryIsRetryable(r: Recovery): boolean {
  return r.known && (r.strategy === 'retry' || r.strategy === 'retry_after');
}

export const INTERNAL_FAILURE: PublicFailure = Object.freeze({
  code: 'internal_error',
  title: 'Internal server error',
  detail: null,
  recovery: { strategy: 'none', afterSeconds: null, resource: null, known: true },
});

export function parsePublicFailure(value: unknown): PublicFailure {
  if (!isObj(value) || typeof value.code !== 'string' || typeof value.title !== 'string') return INTERNAL_FAILURE;
  let recovery = parseRecovery(value.recovery);
  if (recoveryIsRetryable(recovery) && !RETRYABLE_PROBLEM_CODES.has(value.code)) {
    recovery = { strategy: recovery.strategy, afterSeconds: null, resource: null, known: false };
  }
  return { code: value.code, title: value.title, detail: typeof value.detail === 'string' ? value.detail : null, recovery };
}

export function parseProblemDetails(value: unknown): ProblemDetails | null {
  if (!isObj(value)) return null;
  for (const k of ['type', 'title', 'status', 'code', 'recovery']) if (!(k in value)) return null;
  if (typeof value.type !== 'string' || !Number.isInteger(value.status)) return null;
  const f = parsePublicFailure(value);
  return {
    ...f,
    type: value.type,
    status: value.status as number,
    requestId: typeof value.request_id === 'string' ? value.request_id : null,
    fieldErrors: Array.isArray(value.field_errors) ? value.field_errors.filter(isObj) : [],
  };
}

export type ErrorKind =
  | 'bad_request' // 400
  | 'auth' // 401
  | 'forbidden' // 403 (missing PAT scope, frozen account / WALLET_NOT_READY)
  | 'not_found' // 404
  | 'method_not_allowed' // 405
  | 'request_timeout' // 408 (outcome unknown)
  | 'conflict' // 409
  | 'gone' // 410
  | 'payload_too_large' // 413
  | 'unsupported_media_type' // 415
  | 'rejected' // 422
  | 'failed_dependency' // 424
  | 'too_early' // 425
  | 'upgrade_required' // 426
  | 'rate_limited' // 429
  | 'server' // 5xx
  | 'http' // other status
  | 'transport' // no HTTP response (network, abort, per-request timeout)
  | 'invalid_response'; // 2xx whose body failed validation

const KIND_BY_STATUS: Record<number, ErrorKind> = {
  400: 'bad_request', 401: 'auth', 403: 'forbidden', 404: 'not_found', 405: 'method_not_allowed', 408: 'request_timeout',
  409: 'conflict', 410: 'gone', 413: 'payload_too_large', 415: 'unsupported_media_type', 422: 'rejected',
  424: 'failed_dependency', 425: 'too_early', 426: 'upgrade_required', 429: 'rate_limited',
};

export interface AgaraErrorInit {
  status: number; // 0 for transport / invalid_response
  message: string;
  kind?: ErrorKind;
  problem?: ProblemDetails | null;
  /** Non-problem machine code (Order Service OrderReply `code` / `error_code`, e.g. WALLET_NOT_READY). */
  code?: string | null;
  retryAfterSeconds?: number | null;
  body?: unknown;
  /** Transport only: true = the request certainly never left (connect failure); false = unknown. */
  notSent?: boolean;
  method?: string;
  path?: string;
  cause?: unknown;
}

export class AgaraError extends Error {
  readonly status: number;
  readonly kind: ErrorKind;
  readonly problem: ProblemDetails | null;
  readonly code: string | null;
  readonly retryAfterSeconds: number | null;
  readonly body: unknown;
  readonly notSent: boolean;
  readonly method: string | undefined;
  readonly path: string | undefined;

  constructor(init: AgaraErrorInit) {
    super(`[${init.status}] ${init.message}`, init.cause === undefined ? undefined : { cause: init.cause });
    this.name = 'AgaraError';
    this.status = init.status;
    this.problem = init.problem ?? null;
    this.kind = init.kind ?? kindForStatus(init.status);
    this.code = this.problem?.code ?? init.code ?? null;
    this.retryAfterSeconds = init.retryAfterSeconds ?? null;
    this.body = init.body;
    this.notSent = init.notSent ?? false;
    this.method = init.method;
    this.path = init.path;
  }

  get requestId(): string | null {
    return this.problem?.requestId ?? null;
  }

  get recovery(): Recovery | null {
    return this.problem?.recovery ?? null;
  }

  /**
   * SDK semantics: retry only when the server explicitly allows it (problem recovery retry /
   * retry_after on a retryable code). Without Problem Details: legacy 429 and transport
   * failures are retryable. A 5xx status alone is NOT a retry signal.
   */
  get isRetryable(): boolean {
    if (this.problem) return recoveryIsRetryable(this.problem.recovery);
    return this.kind === 'rate_limited' || this.kind === 'transport';
  }

  /**
   * The request certainly changed nothing on the venue: never sent, or refused with a 4xx other
   * than 408. Note 202s are not errors.
   */
  get definitelyUnsubmitted(): boolean {
    if (this.kind === 'transport') return this.notSent;
    return this.status >= 400 && this.status < 500 && this.status !== 408;
  }
}

export function kindForStatus(status: number): ErrorKind {
  if (KIND_BY_STATUS[status]) return KIND_BY_STATUS[status]!;
  if (status >= 500 && status < 600) return 'server';
  return 'http';
}

/** Retry-After, then x-ratelimit-reset (integer seconds). */
export function parseRetryAfter(headers: Headers | null | undefined): number | null {
  if (!headers) return null;
  for (const key of ['retry-after', 'x-ratelimit-reset']) {
    const raw = headers.get(key);
    if (raw === null) continue;
    const n = Number(raw);
    if (raw.trim() !== '' && Number.isFinite(n)) return n;
  }
  return null;
}

/** Build the typed error for a non-2xx response (SDK `_raise_api_error`). */
export function errorFromResponse(status: number, body: unknown, headers: Headers | null, method?: string, path?: string): AgaraError {
  let problem = parseProblemDetails(body);
  if (problem && problem.status !== status) problem = null;
  let message: string;
  let code: string | null = null;
  if (problem) message = problem.detail ?? problem.title;
  else if (isObj(body) && typeof body.error === 'string') message = body.error;
  else if (isObj(body) && (typeof body.code === 'string' || typeof body.error_code === 'string')) {
    // Order Service OrderReply / AuthenticationError bodies: {status, code|error_code, message}
    code = String(body.code || body.error_code || '') || null;
    message = typeof body.message === 'string' && body.message ? body.message : (code ?? `HTTP ${status}`);
  } else message = typeof body === 'string' ? body : JSON.stringify(body ?? '');
  let retryAfter = parseRetryAfter(headers);
  if (retryAfter === null && problem?.recovery.known) retryAfter = problem.recovery.afterSeconds;
  return new AgaraError({ status, message, problem, code, retryAfterSeconds: retryAfter, body, method, path });
}

const LEGACY_BATCH_FAILURES: Record<string, [string, string]> = {
  DUPLICATE: ['duplicate_order', 'Duplicate order'],
  DUPLICATE_ORDER: ['duplicate_order', 'Duplicate order'],
  INVALID_SIGNATURE: ['invalid_signature', 'Invalid signature'],
  INSUFFICIENT_BALANCE: ['insufficient_balance', 'Insufficient balance'],
  INSUFFICIENT_SHARES: ['insufficient_shares', 'Insufficient shares'],
  MARKET_CLOSED: ['market_closed', 'Market closed'],
  ORDER_NOT_FILLABLE: ['order_not_fillable', 'Order cannot be filled'],
  POST_ONLY_WOULD_CROSS: ['post_only_would_cross', 'Post-only order would cross'],
};

/** Upgrade the two legacy success shapes the SDK upgrades (`_normalize_response_contracts`). */
export function normalizeResponseContracts(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalizeResponseContracts);
  if (!isObj(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) out[k] = normalizeResponseContracts(v);
  if ('internal_id' in out && 'exchange' in out && 'status' in out) {
    const legacy = out.error;
    delete out.error;
    if (!('failure' in out) && legacy !== undefined && legacy !== null) out.failure = failureWire(INTERNAL_FAILURE);
  }
  if (out.outcome === 'rejected' && !('failure' in out)) {
    const raw = String(out.code ?? '').toUpperCase();
    delete out.code;
    delete out.message;
    const [code, title] = LEGACY_BATCH_FAILURES[raw] ?? ['internal_error', 'Internal server error'];
    out.failure = { code, title, recovery: { strategy: 'none' } };
  }
  return out;
}

function failureWire(f: PublicFailure): Record<string, unknown> {
  const v: Record<string, unknown> = { code: f.code, title: f.title, recovery: { strategy: f.recovery.strategy } };
  if (f.detail !== null) v.detail = f.detail;
  return v;
}
