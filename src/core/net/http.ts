// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
// Logged HTTP: `req` (method, url, body) before the request leaves, `res` (status, body verbatim,
// round trip) when it is back; status 0 = network error or timeout, with the error text as body.
// Request headers are never logged (and nothing here sends credentials: authenticated order traffic
// goes through src/core/net/orders.ts, which logs a redacted body and keeps headers out of the log).
import type { Emit } from './ws.ts';

export type Http = (m: string, u: string, body?: string, timeoutMs?: number) => Promise<{ s: number; d: string }>;

/** One request-id sequence per process: every logged HTTP client of a log must draw from the same one. */
export function counter(): () => number {
  let id = 0;
  return () => ++id;
}

export function loggedHttp(emit: Emit, fetchFn: typeof fetch = globalThis.fetch, nextId: () => number = counter()): Http {
  return async (m, u, body, timeoutMs = 15_000) => {
    const rid = nextId();
    emit({ k: 'req', id: rid, m, u, d: body });
    const t0 = performance.now();
    let s = 0, d: string;
    try {
      const r = await fetchFn(u, { method: m, body, signal: AbortSignal.timeout(timeoutMs), headers: { accept: 'application/json' } });
      d = await r.text();
      s = r.status;
    } catch (err) {
      d = String((err as Error).message ?? err);
    }
    emit({ k: 'res', id: rid, s, d, ms: Math.round((performance.now() - t0) * 10) / 10 });
    return { s, d };
  };
}
