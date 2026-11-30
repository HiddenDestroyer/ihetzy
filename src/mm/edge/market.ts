// 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
// Market-stream sockets for the maker: the order books of the YES tokens the machine asks for
// (`machine.subscriptions()`), at most 64 subscriptions per socket (src/exchange/stream.ts), connections named
// agara-mkt-0, -1, ... Subscribe / unsubscribe frames go through LoggedSocket, so they are logged as `out` events
// before they leave; on every (re)connect the socket's full set is sent again.
import { MARKET_PATH, MAX_SUBSCRIPTIONS_PER_CONNECTION, wsUrl } from '../../exchange/stream.ts';
import { LoggedSocket, type Emit, type WsCtor } from '../../core/net/ws.ts';

type Wire = { name: 'orderbook'; token_id: string } | { name: 'trades'; condition_id: string };
// A subscription key is a YES token id (its order book) or `trades:<condition id>` (the public trades of a market:
// logged for the simulator's queue model; the machine ignores them).
const wire = (k: string): Wire => (k.startsWith('trades:') ? { name: 'trades', condition_id: k.slice(7) } : { name: 'orderbook', token_id: k });
interface Slot { sock: LoggedSocket; tokens: string[] }

/** Copy of the (unexported) table in src/exchange/stream.ts. */
const ACTIVE_ACTION_BY_CODE: Record<string, [string, string]> = {
  dependency_unavailable: ['reconnect', 'retry'], identity_token_expired: ['reconnect', 'refresh_identity_token'],
  internal_error: ['reconnect', 'none'], server_restarting: ['reconnect', 'retry'],
  slow_consumer: ['reconnect', 'none'], stream_subject_unavailable: ['resubscribe', 'none'],
};
const frame = (op: 'subscribe' | 'unsubscribe', tokens: string[]): string =>
  JSON.stringify({ op, channels: tokens.map(wire) });

export class MarketBooks {
  readonly #base: string;
  readonly #emit: Emit;
  readonly #WS: WsCtor | undefined;
  readonly #per: number;
  readonly #slots: (Slot | null)[] = [];
  #key = '';
  #stopped = false;

  constructor(o: { base: string; emit: Emit; WebSocket?: WsCtor; perSocket?: number }) {
    this.#base = o.base;
    this.#emit = o.emit;
    this.#WS = o.WebSocket;
    this.#per = Math.min(o.perSocket ?? MAX_SUBSCRIPTIONS_PER_CONNECTION, MAX_SUBSCRIPTIONS_PER_CONNECTION);
  }

  /** Tokens subscribed now, by socket. */
  get slots(): string[][] { return this.#slots.map((s) => (s ? [...s.tokens] : [])); }

  /** Make the subscribed set equal to `tokens` (cheap when nothing changed). */
  set(tokens: readonly string[]): void {
    if (this.#stopped) return;
    const want = [...new Set(tokens)].sort();
    const key = want.join(',');
    if (key === this.#key) return;
    this.#key = key;
    const keep = new Set(want);
    for (let i = 0; i < this.#slots.length; i++) {
      const s = this.#slots[i];
      if (!s) continue;
      const gone = s.tokens.filter((t) => !keep.has(t));
      if (!gone.length) continue;
      s.tokens = s.tokens.filter((t) => keep.has(t));
      if (!s.tokens.length) { s.sock.stop(); this.#slots[i] = null; continue; }
      s.sock.send(frame('unsubscribe', gone)); // not logged (and not sent) while closed: the reconnect sends the new set
    }
    const have = new Set(this.#slots.flatMap((s) => s?.tokens ?? []));
    const add = want.filter((t) => !have.has(t));
    while (add.length) {
      let i = this.#slots.findIndex((s) => s !== null && s.tokens.length < this.#per);
      if (i < 0) i = this.#open();
      const s = this.#slots[i]!;
      const batch = add.splice(0, this.#per - s.tokens.length);
      s.tokens.push(...batch);
      s.sock.send(frame('subscribe', batch)); // no-op until open; onOpen sends the full set
    }
  }

  stop(): void {
    this.#stopped = true;
    for (const s of this.#slots) s?.sock.stop();
  }

  #open(): number {
    let i = this.#slots.indexOf(null);
    if (i < 0) i = this.#slots.length;
    const slot: Slot = { tokens: [], sock: null as unknown as LoggedSocket };
    slot.sock = new LoggedSocket({
      c: `agara-mkt-${i}`, url: wsUrl(this.#base, MARKET_PATH), emit: this.#emit, WebSocket: this.#WS,
      ping: '{"op":"ping"}', pingMs: 25_000, silenceMs: 35_000, // src/exchange/stream.ts defaults
      onOpen: () => { if (slot.tokens.length) slot.sock.send(frame('subscribe', slot.tokens)); },
      onMessage: (d) => this.#onError(slot, d),
    });
    this.#slots[i] = slot;
    slot.sock.start();
    return i;
  }

  /** Server error frames that carry a recovery action (src/exchange/stream.ts behaviour). */
  #onError(slot: Slot, d: string): void {
    if (!d.includes('"error"')) return;
    let f: any;
    try { f = JSON.parse(d); } catch { return; }
    if (f?.op !== 'error') return;
    if (f.failure) {
      const want = ACTIVE_ACTION_BY_CODE[f.failure.code];
      if (!want || want[0] !== f.action || want[1] !== f.failure.recovery?.strategy) return;
    }
    if (f.action === 'reconnect') slot.sock.reconnect(`server: ${f.code ?? 'error'}`);
    else if (f.action === 'resubscribe' && slot.tokens.length) slot.sock.send(frame('subscribe', slot.tokens));
  }
}
