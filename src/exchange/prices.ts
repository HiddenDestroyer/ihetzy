// 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
// Pyth relay SSE price stream: GET {apiUrl}/api/v1/prices/stream?symbols=A,B (sorted, comma-joined),
// no auth. One connection carries every symbol.
// `data:` lines carry {"parsed":[{"id":sym,"price":{"price":int,"expo":int,"publish_time_ms":int}}]}.
// In session the relay emits a frame every second; an idle (out-of-session) feed only gets an SSE
// comment keep-alive every 15 s (observed). A 15 s read timeout therefore races healthy idle feeds;
// this client defaults to 35 s.
// Errors reconnect after 2 s. Changing the symbol set reconnects; a symbol kept across the change
// keeps its last price and frames from the previous connection are dropped.
// Never use /api/v1/prices/point: it shares the provider quota settlement depends on.

export interface PricePoint {
  symbol: string;
  mantissa: bigint; // price = mantissa * 10^expo
  expo: number;
  price: number; // float convenience: mantissa * 10^expo
  publishTimeMs: number;
  receivedAtMs: number;
}

export interface PriceStreamOptions {
  apiUrl: string;
  fetch?: typeof fetch;
  onPrice?: (p: PricePoint) => void;
  onState?: (s: { connected: boolean; error?: string }) => void;
  connectTimeoutMs?: number; // 10 s
  idleTimeoutMs?: number; // 35 s
  reconnectDelayMs?: number; // 2 s
}

/** Parse one SSE `data:` JSON payload into price points (invalid rows skipped). */
export function parsePythPayload(payload: unknown, receivedAtMs = Date.now()): PricePoint[] {
  const out: PricePoint[] = [];
  const parsed = (payload as any)?.parsed;
  if (!Array.isArray(parsed)) return out;
  for (const entry of parsed) {
    const symbol = entry?.id;
    const p = entry?.price ?? {};
    let mantissa: bigint;
    try {
      mantissa = BigInt(p.price);
    } catch {
      continue;
    }
    const expo = Number(p.expo ?? 0);
    const publishTimeMs = Number(p.publish_time_ms ?? 0);
    if (typeof symbol !== 'string' || mantissa <= 0n || !Number.isInteger(expo) || !(publishTimeMs > 0)) continue;
    out.push({ symbol, mantissa, expo, price: Number(mantissa) * 10 ** expo, publishTimeMs, receivedAtMs });
  }
  return out;
}

export class PythPriceStream {
  readonly #o: Required<Omit<PriceStreamOptions, 'onPrice' | 'onState'>> & Pick<PriceStreamOptions, 'onPrice' | 'onState'>;
  #symbols = new Set<string>();
  #latest = new Map<string, PricePoint>();
  #generation = 0;
  #abort: AbortController | null = null;
  #running = false;
  #loop: Promise<void> | null = null;
  #wake: (() => void) | null = null;

  constructor(opts: PriceStreamOptions) {
    this.#o = {
      fetch: globalThis.fetch.bind(globalThis),
      connectTimeoutMs: 10_000,
      idleTimeoutMs: 35_000,
      reconnectDelayMs: 2_000,
      ...opts,
      apiUrl: opts.apiUrl.replace(/\/+$/, ''),
    };
  }

  /** Latest price for a subscribed symbol (null if none yet or unsubscribed). Staleness is the caller's rule. */
  latest(symbol: string): PricePoint | null {
    return this.#symbols.has(symbol) ? (this.#latest.get(symbol) ?? null) : null;
  }

  symbols(): string[] {
    return [...this.#symbols].sort();
  }

  /** Replace the symbol set; reconnects only if it changed. */
  setSymbols(symbols: Iterable<string>): void {
    const next = new Set(symbols);
    if (next.size === this.#symbols.size && [...next].every((s) => this.#symbols.has(s))) return;
    this.#symbols = next;
    for (const s of [...this.#latest.keys()]) if (!next.has(s)) this.#latest.delete(s);
    this.#generation += 1;
    this.#abort?.abort();
    this.#wake?.();
  }

  start(): void {
    if (this.#running) return;
    this.#running = true;
    this.#loop = this.#run();
  }

  async stop(): Promise<void> {
    this.#running = false;
    this.#abort?.abort();
    this.#wake?.();
    await this.#loop;
  }

  /** Apply one decoded payload for a given generation (public for tests). */
  ingest(payload: unknown, generation = this.#generation): void {
    if (generation !== this.#generation) return;
    for (const p of parsePythPayload(payload)) {
      if (this.#symbols.size && !this.#symbols.has(p.symbol)) continue;
      const prev = this.#latest.get(p.symbol);
      if (prev && p.publishTimeMs <= prev.publishTimeMs) continue; // only strictly newer
      this.#latest.set(p.symbol, p);
      this.#o.onPrice?.(p);
    }
  }

  async #run(): Promise<void> {
    while (this.#running) {
      if (this.#symbols.size === 0) {
        await new Promise<void>((r) => (this.#wake = r));
        this.#wake = null;
        continue;
      }
      const generation = this.#generation;
      try {
        await this.#connectOnce(generation);
      } catch (err) {
        if (!this.#running) return;
        if (generation !== this.#generation) continue; // symbol change: reconnect immediately
        this.#o.onState?.({ connected: false, error: String(err) });
        await new Promise<void>((r) => {
          const t = setTimeout(r, this.#o.reconnectDelayMs);
          this.#wake = () => {
            clearTimeout(t);
            r();
          };
        });
        this.#wake = null;
      }
    }
  }

  async #connectOnce(generation: number): Promise<void> {
    const ctrl = new AbortController();
    this.#abort = ctrl;
    const url = `${this.#o.apiUrl}/api/v1/prices/stream?symbols=${encodeURIComponent(this.symbols().join(','))}`;
    const connectTimer = setTimeout(() => ctrl.abort(new Error('connect timeout')), this.#o.connectTimeoutMs);
    let resp: Response;
    try {
      resp = await this.#o.fetch(url, { headers: { Accept: 'text/event-stream' }, signal: ctrl.signal });
    } catch (err) {
      ctrl.abort();
      throw err;
    } finally {
      clearTimeout(connectTimer);
    }
    if (!resp.ok || !resp.body) {
      ctrl.abort();
      resp.body?.cancel().catch(() => {});
      throw new Error(`price stream HTTP ${resp.status}`);
    }
    this.#o.onState?.({ connected: true });
    const reader = resp.body.pipeThrough(new TextDecoderStream()).getReader();
    let idle = setTimeout(() => ctrl.abort(new Error('idle timeout')), this.#o.idleTimeoutMs);
    let buf = '';
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) throw new Error('price stream closed');
        clearTimeout(idle);
        idle = setTimeout(() => ctrl.abort(new Error('idle timeout')), this.#o.idleTimeoutMs);
        buf += value;
        let nl: number;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).replace(/\r$/, '');
          buf = buf.slice(nl + 1);
          if (!line.startsWith('data:')) continue;
          let payload: unknown;
          try {
            payload = JSON.parse(line.slice(5).trim());
          } catch {
            continue;
          }
          this.ingest(payload, generation);
        }
        if (generation !== this.#generation || !this.#running) throw new Error('resubscribe');
      }
    } finally {
      clearTimeout(idle);
      ctrl.abort();
      reader.cancel().catch(() => {});
    }
  }
}
