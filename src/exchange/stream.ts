// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
// WebSocket streams: public market stream (/trade/v1/market-stream) and the authenticated account
// stream (/trade/v1/account-stream). Port of agara_sdk/streaming.py callback mode, on Node's native
// WebSocket (no `ws` dependency: auth travels in the subscribe frame, not in headers).
//
// Behaviour kept from the SDK: one socket per endpoint, opened lazily; the whole subscription set is
// replayed on every (re)connect; app-level {"op":"ping"} every 25 s and a 35 s silence timeout;
// exponential reconnect backoff 0.25 s → 8 s ±20 %; server error frames carrying an `action` are
// honoured only for the known (code, action, strategy) combinations.
// Added for the maker: an explicit `onGap` signal whenever events may have been missed (the old
// maker's `_mark_stream_gap` triggers) so the engine can pause and resync from REST.

import { decodeFrame, parseJsonLossless } from './frames.ts';
import type { Frame } from './frames.ts';

export type Endpoint = 'market' | 'account';
export type ChannelName = 'orderbook' | 'best_quote' | 'market_status' | 'trades' | 'account_events';

export interface Channel {
  name: ChannelName;
  tokenId?: string;
  conditionId?: string;
}

export const channels = {
  orderbook: (tokenId: string): Channel => ({ name: 'orderbook', tokenId }),
  bestQuote: (tokenId: string): Channel => ({ name: 'best_quote', tokenId }),
  marketStatus: (conditionId: string): Channel => ({ name: 'market_status', conditionId }),
  trades: (conditionId: string): Channel => ({ name: 'trades', conditionId }),
  accountEvents: (): Channel => ({ name: 'account_events' }),
};

export const MARKET_PATH = '/trade/v1/market-stream';
export const ACCOUNT_PATH = '/trade/v1/account-stream';
export const MAX_SUBSCRIPTIONS_PER_CONNECTION = 64;

export type GapReason = 'disconnected' | 'sequence_reset' | 'stream_error' | 'decode_error' | 'silence';

export interface StreamGap {
  endpoint: Endpoint;
  reason: GapReason;
  channel?: string | null;
  tokenId?: string | null;
  conditionId?: string | null;
  detail?: string;
}

export interface ReconnectPolicy {
  initialDelayMs: number;
  maxDelayMs: number;
  jitter: number;
  /** Consecutive failures before giving up on an endpoint; null = forever. */
  maxAttempts: number | null;
}

/** Minimal WebSocket surface (matches the WHATWG / Node global WebSocket). */
export interface WebSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: 'open' | 'message' | 'close' | 'error', listener: (ev: any) => void): void;
}
export type WebSocketCtor = new (url: string) => WebSocketLike;

export interface StreamOptions {
  baseUrl: string;
  /** PAT with account:stream scope; needed only for account_events. */
  token?: string;
  WebSocket?: WebSocketCtor;
  reconnect?: Partial<ReconnectPolicy>;
  pingIntervalMs?: number;
  silenceTimeoutMs?: number;
  /** Opening-handshake watchdog (SDK/websockets default 10 s). */
  connectTimeoutMs?: number;
  onFrame: (frame: Frame, endpoint: Endpoint) => void;
  onConnect?: (info: { endpoint: Endpoint; isReconnect: boolean; attempt: number }) => void;
  onGap?: (gap: StreamGap) => void;
  /** Endpoint permanently stopped (maxAttempts reached). */
  onGiveUp?: (endpoint: Endpoint) => void;
  random?: () => number;
}

const ACTIVE_ACTION_BY_CODE: Record<string, [string, string]> = {
  dependency_unavailable: ['reconnect', 'retry'],
  identity_token_expired: ['reconnect', 'refresh_identity_token'],
  internal_error: ['reconnect', 'none'],
  server_restarting: ['reconnect', 'retry'],
  slow_consumer: ['reconnect', 'none'],
  stream_subject_unavailable: ['resubscribe', 'none'],
};

export function wsUrl(baseUrl: string, path: string): string {
  const u = new URL(baseUrl);
  u.protocol = u.protocol === 'http:' ? 'ws:' : u.protocol === 'https:' ? 'wss:' : u.protocol;
  u.pathname = u.pathname.replace(/\/+$/, '') + path;
  return u.toString();
}

export function endpointFor(ch: Channel): Endpoint {
  return ch.name === 'account_events' ? 'account' : 'market';
}

const sameChannel = (a: Channel, b: Channel) => a.name === b.name && a.tokenId === b.tokenId && a.conditionId === b.conditionId;

class Connection {
  readonly kind: Endpoint;
  readonly subs: Channel[] = [];
  ws: WebSocketLike | null = null;
  open = false;
  connections = 0;
  failures = 0;
  lastRx = 0;
  keepalive: ReturnType<typeof setInterval> | null = null;
  handshake: ReturnType<typeof setTimeout> | null = null;
  retryTimer: ReturnType<typeof setTimeout> | null = null;
  stopped = true;
  gapPending = false; // one gap per drop

  constructor(kind: Endpoint) {
    this.kind = kind;
  }
}

export class AgaraStream {
  readonly #opts: StreamOptions;
  readonly #WS: WebSocketCtor;
  readonly #policy: ReconnectPolicy;
  readonly #ping: number;
  readonly #silence: number;
  readonly #connectTimeout: number;
  readonly #conns: Record<Endpoint, Connection> = { market: new Connection('market'), account: new Connection('account') };
  #token: string | undefined;
  #running = false;

  constructor(opts: StreamOptions) {
    this.#opts = opts;
    const WS = opts.WebSocket ?? (globalThis as any).WebSocket;
    if (!WS) throw new Error('no WebSocket implementation available (Node >= 22 has a global WebSocket)');
    this.#WS = WS;
    this.#policy = { initialDelayMs: 250, maxDelayMs: 8000, jitter: 0.2, maxAttempts: null, ...opts.reconnect };
    this.#ping = opts.pingIntervalMs ?? 25_000;
    this.#silence = opts.silenceTimeoutMs ?? 35_000;
    this.#connectTimeout = opts.connectTimeoutMs ?? 10_000;
    this.#token = opts.token;
  }

  /** Replace the bearer for account_events; used on the next (re)subscribe. */
  setToken(token: string | undefined): void {
    this.#token = token;
  }

  subscriptions(endpoint?: Endpoint): Channel[] {
    return endpoint ? [...this.#conns[endpoint].subs] : [...this.#conns.market.subs, ...this.#conns.account.subs];
  }

  /** Add channels. Sent immediately on an open socket; opens a needed endpoint if running. */
  subscribe(chs: Channel[]): void {
    const byKind: Record<Endpoint, Channel[]> = { market: [], account: [] };
    for (const ch of chs) {
      const c = this.#conns[endpointFor(ch)];
      if (c.subs.some((x) => sameChannel(x, ch)) || byKind[c.kind].some((x) => sameChannel(x, ch))) continue;
      if (ch.name === 'account_events' && !this.#token) throw new Error('account_events requires a PAT token');
      byKind[c.kind].push(ch);
    }
    for (const kind of ['market', 'account'] as const) {
      const group = byKind[kind];
      if (!group.length) continue;
      const c = this.#conns[kind];
      if (c.subs.length + group.length > MAX_SUBSCRIPTIONS_PER_CONNECTION) throw new Error(`${kind} subscriptions would exceed ${MAX_SUBSCRIPTIONS_PER_CONNECTION}`);
      c.subs.push(...group);
      if (c.open) this.#send(c, this.#op('subscribe', group));
      else if (this.#running && c.stopped) this.#start(c);
    }
  }

  unsubscribe(chs: Channel[]): void {
    for (const kind of ['market', 'account'] as const) {
      const c = this.#conns[kind];
      const removed: Channel[] = [];
      for (const ch of chs) {
        if (endpointFor(ch) !== kind || removed.some((r) => sameChannel(r, ch))) continue;
        const i = c.subs.findIndex((x) => sameChannel(x, ch));
        if (i < 0) continue;
        c.subs.splice(i, 1);
        removed.push(ch);
      }
      if (!removed.length) continue;
      if (c.open) this.#send(c, this.#op('unsubscribe', removed));
    }
  }

  /** Connect every endpoint that has subscriptions; reconnects until stop(). */
  start(): void {
    this.#running = true;
    for (const c of Object.values(this.#conns)) if (c.subs.length && c.stopped) this.#start(c);
  }

  stop(): void {
    this.#running = false;
    for (const c of Object.values(this.#conns)) this.#halt(c);
  }

  ping(): void {
    for (const c of Object.values(this.#conns)) if (c.open) this.#send(c, { op: 'ping' });
  }

  listSubscriptions(): void {
    for (const c of Object.values(this.#conns)) if (c.open) this.#send(c, { op: 'list' });
  }

  isOpen(endpoint: Endpoint): boolean {
    return this.#conns[endpoint].open;
  }

  // ── internals ───────────────────────────────────────────────────────────────────────────

  #op(op: 'subscribe' | 'unsubscribe', chs: Channel[]) {
    return {
      op,
      channels: chs.map((ch) => {
        const w: Record<string, string> = { name: ch.name };
        if (ch.tokenId !== undefined) w.token_id = ch.tokenId;
        if (ch.conditionId !== undefined) w.condition_id = ch.conditionId;
        if (ch.name === 'account_events') {
          if (!this.#token) throw new Error('account_events requires a PAT token');
          w.token = this.#token;
        }
        return w;
      }),
    };
  }

  #send(c: Connection, payload: unknown): boolean {
    try {
      c.ws?.send(JSON.stringify(payload));
      return true;
    } catch {
      this.#drop(c, 'disconnected', 'send failed');
      return false;
    }
  }

  /** User callbacks never break the socket state machine (SDK contains handler exceptions). */
  #safe(fn: () => void): void {
    try {
      fn();
    } catch {
      /* swallow: a consumer bug must not suppress recovery */
    }
  }

  #start(c: Connection): void {
    c.stopped = false;
    this.#connect(c);
  }

  #halt(c: Connection): void {
    c.stopped = true;
    if (c.retryTimer) clearTimeout(c.retryTimer);
    if (c.keepalive) clearInterval(c.keepalive);
    if (c.handshake) clearTimeout(c.handshake);
    c.retryTimer = null;
    c.keepalive = null;
    c.handshake = null;
    const ws = c.ws;
    c.ws = null;
    c.open = false;
    try {
      ws?.close(1000, 'client stop');
    } catch {
      /* ignore */
    }
  }

  #connect(c: Connection): void {
    if (c.stopped) return;
    let ws: WebSocketLike;
    try {
      ws = new this.#WS(wsUrl(this.#opts.baseUrl, c.kind === 'market' ? MARKET_PATH : ACCOUNT_PATH));
    } catch (err) {
      this.#scheduleReconnect(c);
      return;
    }
    c.ws = ws;
    c.handshake = setTimeout(() => {
      c.handshake = null;
      if (c.ws === ws && !c.open) this.#drop(c, 'disconnected', 'handshake timeout');
    }, this.#connectTimeout);
    ws.addEventListener('open', () => {
      if (c.ws !== ws) return;
      if (c.handshake) clearTimeout(c.handshake);
      c.handshake = null;
      c.open = true;
      c.lastRx = Date.now();
      if (c.subs.length && !this.#send(c, this.#op('subscribe', c.subs))) return;
      c.connections += 1;
      c.failures = 0;
      c.gapPending = false;
      c.keepalive = setInterval(() => this.#keepalive(c, ws), this.#ping);
      const info = { endpoint: c.kind, isReconnect: c.connections > 1, attempt: c.connections };
      this.#safe(() => this.#opts.onConnect?.(info));
    });
    ws.addEventListener('message', (ev: { data: unknown }) => {
      if (c.ws !== ws) return;
      c.lastRx = Date.now();
      let raw: any;
      try {
        raw = parseJsonLossless(typeof ev.data === 'string' ? ev.data : String(ev.data));
      } catch {
        return; // SDK: ignore non-JSON
      }
      if (typeof raw !== 'object' || raw === null) return;
      let frame: Frame;
      try {
        frame = decodeFrame(raw);
      } catch (err) {
        this.#gap({ endpoint: c.kind, reason: 'decode_error', channel: raw.channel ?? null, detail: String(err) });
        return;
      }
      this.#safe(() => this.#opts.onFrame(frame, c.kind));
      if (frame.type === 'sequence_reset') {
        this.#gap({ endpoint: c.kind, reason: 'sequence_reset', channel: frame.channel, tokenId: frame.tokenId, conditionId: frame.conditionId, detail: frame.reason ?? undefined });
      } else if (frame.type === 'error' && frame.action !== 'none') {
        this.#handleErrorAction(c, frame);
      }
    });
    ws.addEventListener('close', () => {
      if (c.ws !== ws) return;
      this.#drop(c, 'disconnected');
    });
    ws.addEventListener('error', () => {
      if (c.ws !== ws) return;
      // A close event normally follows; make sure we do not hang if it does not.
      if (!c.open) this.#drop(c, 'disconnected', 'connect failed');
    });
  }

  #handleErrorAction(c: Connection, f: Extract<Frame, { type: 'error' }>): void {
    if (f.failure) {
      const expected = ACTIVE_ACTION_BY_CODE[f.failure.code];
      const strategy = f.failure.recovery.known ? f.failure.recovery.strategy : 'unknown';
      if (!expected || expected[0] !== f.action || expected[1] !== strategy) return;
    }
    if (f.action === 'resubscribe') {
      this.#gap({ endpoint: c.kind, reason: 'stream_error', channel: f.channel, tokenId: f.tokenId, conditionId: f.conditionId, detail: f.code });
      if (c.open && c.subs.length) this.#send(c, this.#op('subscribe', c.subs));
    } else if (f.action === 'reconnect') {
      this.#drop(c, 'stream_error', f.code);
    }
  }

  #keepalive(c: Connection, ws: WebSocketLike): void {
    if (c.ws !== ws) return;
    if (Date.now() - c.lastRx > this.#silence) {
      this.#drop(c, 'silence');
      return;
    }
    this.#send(c, { op: 'ping' });
  }

  #drop(c: Connection, reason: GapReason, detail?: string): void {
    const ws = c.ws;
    const wasOpen = c.open;
    c.ws = null;
    c.open = false;
    if (c.keepalive) clearInterval(c.keepalive);
    if (c.handshake) clearTimeout(c.handshake);
    c.keepalive = null;
    c.handshake = null;
    try {
      ws?.close();
    } catch {
      /* ignore */
    }
    if (c.stopped) return;
    if (wasOpen || !c.gapPending) {
      c.gapPending = true;
      this.#gap({ endpoint: c.kind, reason, detail });
    }
    this.#scheduleReconnect(c);
  }

  #scheduleReconnect(c: Connection): void {
    if (c.stopped || c.retryTimer) return;
    c.failures += 1;
    const cap = this.#policy.maxAttempts;
    if (cap !== null && c.failures >= cap) {
      c.stopped = true;
      this.#safe(() => this.#opts.onGiveUp?.(c.kind));
      return;
    }
    const base = Math.min(this.#policy.maxDelayMs, this.#policy.initialDelayMs * 2 ** (c.failures - 1));
    const spread = base * this.#policy.jitter;
    const delay = Math.max(0, base + ((this.#opts.random ?? Math.random)() * 2 - 1) * spread);
    c.retryTimer = setTimeout(() => {
      c.retryTimer = null;
      this.#connect(c);
    }, delay);
  }

  #gap(g: StreamGap): void {
    this.#safe(() => this.#opts.onGap?.(g));
  }
}
