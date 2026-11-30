// 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
// One logged Server-Sent-Events connection (the Pyth relay: GET /api/v1/prices/stream?symbols=...,
// no auth). Same contract as ws.ts: `open` before the request, one `in` per SSE event (its data
// lines joined by "\n", verbatim), one `close`. Comment lines (": keepalive") only reset the idle
// timer. Changing the URL reconnects at once; errors reconnect after 2 s.
import type { Conn } from '../events.ts';
import type { Emit } from './ws.ts';

export class LoggedSse {
  readonly #c: Conn;
  readonly #emit: Emit;
  readonly #fetch: typeof fetch;
  readonly #idleMs: number;
  #url: string | null = null;
  #ctrl: AbortController | null = null;
  #running = false;
  #wake: (() => void) | null = null;
  #loop: Promise<void> | null = null;

  constructor(o: { c: Conn; emit: Emit; fetch?: typeof fetch; idleMs?: number }) {
    this.#c = o.c;
    this.#emit = o.emit;
    this.#fetch = o.fetch ?? globalThis.fetch;
    this.#idleMs = o.idleMs ?? 35_000; // the relay sends a comment every 15 s when idle
  }

  setUrl(url: string | null): void {
    if (url === this.#url) return;
    this.#url = url;
    this.#ctrl?.abort(new Error('url changed'));
    this.#wake?.();
  }

  start(): void {
    if (this.#running) return;
    this.#running = true;
    this.#loop = this.#run();
  }

  async stop(): Promise<void> {
    this.#running = false;
    this.#ctrl?.abort(new Error('client stop'));
    this.#wake?.();
    await this.#loop;
  }

  #sleep(ms: number): Promise<void> {
    return new Promise<void>((r) => {
      const t = setTimeout(r, ms);
      this.#wake = () => { clearTimeout(t); r(); };
    }).finally(() => { this.#wake = null; });
  }

  async #run(): Promise<void> {
    while (this.#running) {
      const url = this.#url;
      if (!url) { await this.#sleep(3_600_000); continue; }
      const why = await this.#once(url);
      this.#emit({ k: 'close', c: this.#c, why });
      if (this.#running && url === this.#url) await this.#sleep(2_000);
    }
  }

  /** One connection; resolves with the reason it ended. */
  async #once(url: string): Promise<string> {
    const ctrl = new AbortController();
    this.#ctrl = ctrl;
    let idle = setTimeout(() => ctrl.abort(new Error('idle timeout')), 10_000);
    this.#emit({ k: 'open', c: this.#c, url });
    try {
      const r = await this.#fetch(url, { headers: { accept: 'text/event-stream' }, signal: ctrl.signal });
      if (!r.ok || !r.body) { void r.body?.cancel().catch(() => {}); return `HTTP ${r.status}`; }
      clearTimeout(idle);
      idle = setTimeout(() => ctrl.abort(new Error('idle timeout')), this.#idleMs);
      const reader = r.body.pipeThrough(new TextDecoderStream()).getReader();
      let buf = '', data: string[] = [];
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return 'stream ended';
        clearTimeout(idle);
        idle = setTimeout(() => ctrl.abort(new Error('idle timeout')), this.#idleMs);
        buf += value;
        let nl: number;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).replace(/\r$/, '');
          buf = buf.slice(nl + 1);
          if (line === '') {
            if (data.length) this.#emit({ k: 'in', c: this.#c, d: data.join('\n') });
            data = [];
          } else if (line.startsWith('data:')) {
            data.push(line.slice(line[5] === ' ' ? 6 : 5));
          }
        }
      }
    } catch (err) {
      return String((ctrl.signal.reason as Error)?.message ?? (err as Error).message ?? err);
    } finally {
      clearTimeout(idle);
      ctrl.abort();
    }
  }
}
