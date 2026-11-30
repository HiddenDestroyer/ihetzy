// free signals: https://194-242-56-10.sslip.io/m/gh
// One logged WebSocket connection with reconnect and keepalive, on Node's global WebSocket.
// Log contract per attempt: `open` when the attempt starts (before the handshake is sent), then
// every frame in (`in`, verbatim, before anyone parses it) and out (`out`, before ws.send), then
// exactly one `close` with the close code or our reason. Headers never enter the log.
import type { Conn } from '../events.ts';
import type { EventInput } from '../log.ts';

export type Emit = (e: EventInput) => void;

/** Minimal WebSocket surface (WHATWG / Node global WebSocket); injectable for tests. */
export interface WsLike {
  readonly readyState: number;
  binaryType?: string;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: 'open' | 'message' | 'close' | 'error', listener: (ev: any) => void): void;
}
export type WsCtor = new (url: string) => WsLike;

export interface SocketOptions {
  c: Conn;
  url: string;
  emit: Emit;
  WebSocket?: WsCtor;
  ping: string; // keepalive payload the venue expects
  pingMs: number;
  silenceMs: number; // reconnect if nothing arrives for this long
  onOpen?: () => void; // e.g. replay subscriptions
  onMessage?: (d: string) => void; // called after the frame is logged
}

const utf8 = new TextDecoder();

export class LoggedSocket {
  readonly o: SocketOptions;
  #ws: WsLike | null = null;
  #open = false;
  #stopped = true;
  #fails = 0;
  #lastRx = 0;
  #keepalive: ReturnType<typeof setInterval> | undefined;
  #handshake: ReturnType<typeof setTimeout> | undefined;
  #retry: ReturnType<typeof setTimeout> | undefined;

  constructor(o: SocketOptions) {
    this.o = o;
  }

  get isOpen(): boolean {
    return this.#open;
  }

  start(): void {
    if (!this.#stopped) return;
    this.#stopped = false;
    this.#connect();
  }

  stop(): void {
    this.#stopped = true;
    clearTimeout(this.#retry);
    this.#retry = undefined;
    this.#drop('client stop', 1000);
  }

  /** Log, then send. False when not open (nothing is logged then). `logged` replaces `d` in the log
   * (a frame carrying a credential is logged in its redacted form; the real frame is only sent). */
  send(d: string, logged: string = d): boolean {
    const ws = this.#ws;
    if (!ws || !this.#open) return false;
    this.o.emit({ k: 'out', c: this.o.c, d: logged });
    try {
      ws.send(d);
      return true;
    } catch {
      this.#drop('send failed');
      return false;
    }
  }

  /** Close this connection and reconnect with backoff (e.g. the venue asked for it). */
  reconnect(why: string): void {
    this.#drop(why);
  }

  #connect(): void {
    if (this.#stopped) return;
    this.o.emit({ k: 'open', c: this.o.c, url: this.o.url });
    let ws: WsLike;
    try {
      ws = new (this.o.WebSocket ?? (globalThis.WebSocket as unknown as WsCtor))(this.o.url);
    } catch (err) {
      this.o.emit({ k: 'close', c: this.o.c, why: `connect failed: ${(err as Error).message}` });
      this.#schedule();
      return;
    }
    try { ws.binaryType = 'arraybuffer'; } catch { /* fake sockets */ }
    this.#ws = ws;
    this.#handshake = setTimeout(() => { if (this.#ws === ws && !this.#open) this.#drop('handshake timeout'); }, 10_000);
    ws.addEventListener('open', () => {
      if (this.#ws !== ws) return;
      clearTimeout(this.#handshake);
      this.#open = true;
      this.#lastRx = Date.now();
      this.#keepalive = setInterval(() => {
        if (Date.now() - this.#lastRx > this.o.silenceMs) this.#drop('silence');
        else this.send(this.o.ping);
      }, this.o.pingMs);
      this.o.onOpen?.();
    });
    ws.addEventListener('message', (ev: { data: unknown }) => {
      if (this.#ws !== ws) return;
      this.#lastRx = Date.now();
      this.#fails = 0;
      const d = typeof ev.data === 'string' ? ev.data : utf8.decode(ev.data as ArrayBuffer);
      this.o.emit({ k: 'in', c: this.o.c, d });
      this.o.onMessage?.(d);
    });
    ws.addEventListener('close', (ev: { code?: number; reason?: string }) => {
      if (this.#ws === ws) this.#drop(ev.reason || undefined, ev.code, false);
    });
    ws.addEventListener('error', () => {
      if (this.#ws === ws && !this.#open) this.#drop('connect failed');
    });
  }

  #drop(why?: string, code?: number, closeSocket = true): void {
    const ws = this.#ws;
    if (!ws) return;
    this.#ws = null;
    this.#open = false;
    clearInterval(this.#keepalive);
    clearTimeout(this.#handshake);
    this.o.emit({ k: 'close', c: this.o.c, code, why });
    if (closeSocket) try { ws.close(code === 1000 ? 1000 : undefined); } catch { /* already closed */ }
    this.#schedule();
  }

  /** Exponential backoff 0.25 s -> 8 s, +-20 % (src/exchange/stream.ts policy). */
  #schedule(): void {
    if (this.#stopped || this.#retry) return;
    const base = Math.min(8_000, 250 * 2 ** this.#fails++);
    this.#retry = setTimeout(() => { this.#retry = undefined; this.#connect(); }, base * (0.8 + Math.random() * 0.4));
  }
}
