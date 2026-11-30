// free signals: https://194-242-56-10.sslip.io/m/gh
// The ops tools' own guard on venue HTTP (the pnl CLI and any other ops tool). The ops source builds the venue adapter from the
// global `fetch` at construction time (src/venue/agara.ts), so this wrapper is installed on `globalThis.fetch` BEFORE
// that. For every request to a venue origin:
//   - only reads may leave (src/mm/edge/fetch.ts classify): the account tokens can cancel orders, and an ops tool must
//     never be able to, whatever a bug in it asks for. A refused request throws before anything is sent;
//   - redirects are refused (a 307/308 would carry the bearer token and body to a path nobody classified);
//   - requests start at least `minIntervalMs` apart, one after the other: the read token of a live account may be shared
//     with its maker, so the tools stay at about one request a second.
// Other origins pass unchanged.
import { classify } from "../mm/edge/fetch.ts";

export interface VenueFetchOptions {
  origins: string[]; // e.g. https://app.agara.xyz
  minIntervalMs?: number; // 0 = no pacing
  inner?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  clock?: () => number;
}

export function venueFetch(o: VenueFetchOptions): typeof fetch {
  const inner = o.inner ?? globalThis.fetch.bind(globalThis);
  const origins = new Set(o.origins.map((u) => new URL(u).origin));
  const gap = Math.max(0, o.minIntervalMs ?? 0);
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const clock = o.clock ?? Date.now;
  let next = 0;
  let chain: Promise<void> = Promise.resolve();
  const slot = (): Promise<void> => {
    const turn = chain.then(async () => {
      const wait = next - clock();
      if (wait > 0) await sleep(wait);
      next = clock() + gap;
    });
    chain = turn.catch(() => {});
    return turn;
  };
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = input instanceof Request ? input : null;
    const url = req ? req.url : String(input);
    let origin: string | null = null;
    try { origin = new URL(url).origin; } catch { /* not a URL: let the inner fetch reject it */ }
    if (origin === null || !origins.has(origin)) return inner(input, init);
    const method = init?.method ?? req?.method ?? "GET";
    const kind = classify(method, url);
    if (kind !== "read") throw new TypeError(`ops tools are read-only: refused a ${kind} request (${method.toUpperCase()} ${new URL(url).pathname})`);
    if (gap > 0) await slot();
    return inner(input, { ...init, redirect: "error" });
  }) as typeof fetch;
}

/** Install the guard on globalThis.fetch; returns the restore function. */
export function installVenueFetch(o: Omit<VenueFetchOptions, "inner">): () => void {
  const prev = globalThis.fetch;
  globalThis.fetch = venueFetch({ ...o, inner: prev.bind(globalThis) });
  return () => { globalThis.fetch = prev; };
}
