// free signals: https://194-242-56-10.sslip.io/m/gh
// Logged and guarded HTTP for the maker's live process. The venue adapter (src/venue/agara.ts) builds its own REST
// client from the global `fetch` at construction time, so the process installs this wrapper on `globalThis.fetch`
// BEFORE it constructs the adapter. Every request of the process then:
//   1. is classified (read / cancel / place / other write) and checked against the executor's write policy (a
//      placement with its body: every order in it is checked for its market right before it leaves); a refused
//      request never leaves the process (it fails like a refused connection, so the client knows nothing was sent);
//   2. is logged as `req` (method, URL, body with every secret-named field such as an order `signature` replaced by
//      "[REDACTED]") BEFORE it is sent; headers (the PAT bearer) never enter the log;
//   3. is logged as `res` (status, body, round trip) when it is back; status 0 = network error or refusal;
//   4. never follows a redirect (`redirect: 'error'`, whatever the Request or init said, as src/core/net/orders.ts):
//      a 307/308 would carry the method, body and Authorization of a checked read to a path nobody classified.
//      A redirect therefore fails like a network error (and a 3xx that still comes back is turned into one).
// Signature values seen in request bodies are handed to `onSecret`, so the scrubbing log wrapper also removes them
// wherever else they might appear (a venue reply echoing the order, an error text).
import type { Emit } from '../../core/net/ws.ts';
import { isSecretKey, redactJson } from '../../core/net/redact.ts';

/** What a request does to the account. */
export type ReqKind = 'read' | 'cancel' | 'place' | 'merge' | 'write';

/** POST endpoints that only read (the venue lists portfolio data with POST bodies). */
const READ_POSTS = new Set(['/trade/v1/portfolio/open-orders/list', '/trade/v1/portfolio/positions/list', '/trade/v1/orders/list']);

export function classify(method: string, url: string): ReqKind {
  const m = method.toUpperCase();
  let path: string;
  try { path = new URL(url).pathname.replace(/\/+$/, ''); } catch { return 'write'; }
  if (m === 'GET' || m === 'HEAD') return 'read';
  if (m === 'POST' && READ_POSTS.has(path)) return 'read';
  if (m === 'POST' && /^\/(order|trade)\/v1\/orders\/cancel-all$/.test(path)) return 'cancel';
  if (m === 'DELETE' && /^\/(order|trade)\/v1\/orders\/[^/]+(\/[^/]+)?$/.test(path)) return 'cancel'; // by id or by-hash/<hash>
  if (m === 'POST' && /^\/(order|trade)\/v1\/orders\/signed(\/batch)?$/.test(path)) return 'place';
  if (m === 'POST' && path === '/trade/v1/portfolio/positions/merge') return 'merge';
  return 'write'; // splits, anything unknown: this process never needs them
}

/**
 * Which requests may leave. `none` (shadow) and `paper`: reads only. `live`: reads and cancels always, placements
 * only while `placeBlock()` returns null (it names the reason otherwise: inhibited, kill file), merges only while
 * `mergeBlock()` returns null (the same global refusals, then the merge executor's own check of the body; without it
 * every merge is refused), other writes never.
 */
export function writePolicy(executor: 'none' | 'paper' | 'live', placeBlock: (body?: string) => string | null = () => null, mergeBlock: (body?: string) => string | null = () => 'merge_not_allowed'): (kind: ReqKind, method?: string, url?: string, body?: string) => string | null {
  return (kind, _method, _url, body) => {
    if (kind === 'read') return null;
    if (executor !== 'live') return `${executor}_executor_reads_only`;
    if (kind === 'cancel') return null;
    if (kind === 'place') return placeBlock(body); // the request body: each order in it is checked (src/mm/run.ts sendGuard)
    if (kind === 'merge') return mergeBlock(body); // src/mm/run.ts mergeGuard
    return 'write_not_allowed';
  };
}

/** Every value of a secret-named key in a JSON text (order signatures in placement bodies). */
function secretsIn(text: string): string[] {
  const out: string[] = [];
  let v: unknown;
  try { v = JSON.parse(text); } catch { return out; }
  const walk = (x: unknown): void => {
    if (Array.isArray(x)) { for (const y of x) walk(y); return; }
    if (!x || typeof x !== 'object') return;
    for (const [k, y] of Object.entries(x)) {
      if (isSecretKey(k) && typeof y === 'string' && y) out.push(y);
      else walk(y);
    }
  };
  walk(v);
  return out;
}

/** The refusal looks like a refused connection: the REST client then marks the request as certainly not sent. */
class EdgeRefused extends TypeError {
  readonly code = 'ECONNREFUSED';
  readonly edgeRefused = true;
  constructor(why: string) { super(`refused by the edge: ${why}`); }
}

export interface LoggedFetchOptions {
  emit: Emit;
  nextReqId: () => number;
  inner: typeof fetch;
  /** Reason to refuse a request of this kind, or null to let it go. `body`: the raw request text (never logged raw). */
  guard: (kind: ReqKind, method: string, url: string, body?: string) => string | null;
  onSecret?: (value: string) => void;
}

const NULL_BODY = new Set([101, 103, 204, 205, 304]);

export function loggedFetch(o: LoggedFetchOptions): typeof fetch {
  const fn = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
    const body = typeof init.body === 'string' ? init.body : undefined;
    if (body && o.onSecret) for (const s of secretsIn(body)) o.onSecret(s);
    const id = o.nextReqId();
    o.emit({ k: 'req', id, m: method, u: url, d: body === undefined ? undefined : redactJson(body) });
    const t0 = performance.now();
    const rt = () => Math.round((performance.now() - t0) * 10) / 10;
    const why = o.guard(classify(method, url), method, url, body);
    if (why) {
      o.emit({ k: 'res', id, s: 0, d: `refused: ${why}`, ms: rt() });
      throw new EdgeRefused(why);
    }
    let r: Response;
    let text: string;
    try {
      r = await o.inner(input, { ...init, redirect: 'error' }); // init wins over a Request's own redirect mode
      if (r.type === 'opaqueredirect' || (r.status >= 300 && r.status < 400)) throw new TypeError(`redirect refused by the edge (status ${r.status})`);
      text = await r.text();
    } catch (err) {
      o.emit({ k: 'res', id, s: 0, d: String((err as Error)?.message ?? err), ms: rt() });
      throw err;
    }
    o.emit({ k: 'res', id, s: r.status, d: text, ms: rt() });
    return new Response(NULL_BODY.has(r.status) ? null : text, { status: r.status, statusText: r.statusText, headers: r.headers });
  };
  return fn as typeof fetch;
}

/** Install `f` as the global fetch; returns the function that puts the previous one back. */
export function installFetch(f: typeof fetch): () => void {
  const prev = globalThis.fetch;
  globalThis.fetch = f;
  return () => { globalThis.fetch = prev; };
}
