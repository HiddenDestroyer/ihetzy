// 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
// Agara public market data: which Up/Down cycles to follow (discovery from the public REST API)
// and the market-stream sockets that carry them. Each
// socket holds at most 64 subscriptions; more cycles open agara-mkt-1, -2, ... All REST traffic
// goes through the logged Http, all frames through LoggedSocket, so every decision made here is
// visible in the log as `res` (what we saw) and `out` subscribe/unsubscribe frames (what we did).
import { MARKET_PATH, MAX_SUBSCRIPTIONS_PER_CONNECTION, wsUrl } from '../../exchange/stream.ts';
import type { Http } from './http.ts';
import { LoggedSocket, type Emit, type WsCtor } from './ws.ts';

const POLL_EVERY_MS = 60_000; // each series is re-read this often
const SERIES_EVERY_MS = 600_000; // the list of recurring series
const LEAD_MS = 90_000; // follow a cycle from this long before it opens
const TAIL_MS = 20_000; // and until this long after it closes

type Wire = { name: string; token_id?: string; condition_id?: string };
interface Cycle { cond: string; up: string; sym: string; series: string; refAt: number; obsAt: number; done: boolean; slot: number | null }
interface Slot { sock: LoggedSocket; subs: Wire[] }

/** Copy of the (unexported) table in src/exchange/stream.ts. */
const ACTIVE_ACTION_BY_CODE: Record<string, [string, string]> = {
  dependency_unavailable: ['reconnect', 'retry'], identity_token_expired: ['reconnect', 'refresh_identity_token'],
  internal_error: ['reconnect', 'none'], server_restarting: ['reconnect', 'retry'],
  slow_consumer: ['reconnect', 'none'], stream_subject_unavailable: ['resubscribe', 'none'],
};
const chansOf = (c: Cycle): Wire[] => [{ name: 'orderbook', token_id: c.up }, { name: 'trades', condition_id: c.cond }];
const frame = (op: string, channels: Wire[]) => JSON.stringify({ op, channels });

export class AgaraMarkets {
  readonly #base: string;
  readonly #emit: Emit;
  readonly #http: Http;
  readonly #WS: WsCtor | undefined;
  readonly #onSymbols: (syms: string[]) => void;
  readonly #cycles = new Map<string, Cycle>(); // by condition id
  readonly #slots: (Slot | null)[] = [];
  readonly #crypto = new Set<string>();
  readonly #timers: ReturnType<typeof setInterval>[] = [];
  #tick: ReturnType<typeof setTimeout> | undefined;
  #series: string[] = [];
  #stopped = false;

  constructor(o: { base: string; emit: Emit; http: Http; WebSocket?: WsCtor; onSymbols: (syms: string[]) => void }) {
    this.#base = o.base.replace(/\/+$/, '');
    this.#emit = o.emit;
    this.#http = o.http;
    this.#WS = o.WebSocket;
    this.#onSymbols = o.onSymbols;
  }

  async start(): Promise<void> {
    await this.#refreshSeries();
    let i = 0;
    for (; i < this.#series.length && !this.#stopped; i++) await this.#poll(this.#series[i]); // first pass now
    if (this.#stopped) return;
    const tick = (): void => {
      if (this.#stopped) return;
      const next = this.#series.length ? this.#poll(this.#series[i++ % this.#series.length]) : Promise.resolve();
      void next.finally(() => { if (!this.#stopped) this.#tick = setTimeout(tick, Math.max(2_000, POLL_EVERY_MS / Math.max(1, this.#series.length))); });
    };
    tick();
    this.#timers.push(setInterval(() => void this.#refreshSeries(), SERIES_EVERY_MS), setInterval(() => this.#sync(), 5_000));
  }

  stop(): void {
    this.#stopped = true;
    for (const t of this.#timers) clearInterval(t);
    clearTimeout(this.#tick);
    for (const s of this.#slots) s?.sock.stop();
  }

  async #json(path: string): Promise<any> {
    const r = await this.#http('GET', this.#base + path);
    if (r.s !== 200) return null;
    try { return JSON.parse(r.d); } catch { return null; }
  }

  async #refreshSeries(): Promise<void> {
    const events: any[] = [];
    const seen = new Set<string>();
    for (let cursor: string | null = null, page = 0; page < 20 && !this.#stopped; page++) {
      const d = await this.#json(`/api/v1/events?limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
      if (!d) return; // keep the previous list on any failure
      events.push(...(d.events ?? []));
      cursor = d.pagination?.next_cursor ?? null;
      if (!cursor || seen.has(cursor)) break;
      seen.add(cursor);
    }
    // Stock series are INACTIVE outside their exchange's hours; keeping them means a session is followed from its first cycle.
    const live = events.filter((e) => e.event_type === 'RECURRING_PROPOSITION' && (e.state === 'ACTIVE' || (e.state === 'INACTIVE' && e.primary_category?.slug === 'stocks')));
    for (const e of live) if (e.primary_category?.slug === 'crypto') this.#crypto.add(String(e.slug));
    if (live.length) this.#series = live.map((e) => String(e.slug)).sort((a, b) => this.#rank(a) - this.#rank(b));
  }

  #rank(series: string): number { return this.#crypto.has(series) ? 0 : 1; } // crypto first

  async #poll(series: string): Promise<void> {
    const d = await this.#json(`/api/v1/events/${encodeURIComponent(series)}`);
    const now = Date.now();
    for (const m of (d?.markets ?? []) as any[]) {
      const disp = m.display ?? {};
      const refAt = Date.parse(disp.reference_at), obsAt = Date.parse(disp.observe_at);
      const cond = String(m.condition_id ?? '');
      if (!cond || !Number.isFinite(refAt) || !Number.isFinite(obsAt)) continue;
      let c = this.#cycles.get(cond);
      if (!c) {
        if (m.state === 'RESOLVED' || obsAt + TAIL_MS < now || refAt - LEAD_MS > now) continue; // not in our window
        const up = (m.outcomes ?? []).find((o: any) => o.index === 0)?.token_id;
        if (!up) continue;
        c = { cond, up: String(up), sym: String(disp.pyth_pro_symbol ?? ''), series, refAt, obsAt, done: false, slot: null };
        this.#cycles.set(cond, c);
      }
      if (m.state === 'RESOLVED') c.done = true;
    }
    this.#sync();
  }

  /** Subscribe cycles inside [refAt - LEAD, obsAt + TAIL], unsubscribe the rest, forget old ones. */
  #sync(): void {
    if (this.#stopped) return;
    const now = Date.now();
    for (const c of this.#cycles.values()) {
      if (c.slot !== null && now > c.obsAt + TAIL_MS) this.#unsubscribe(c);
      if (c.slot === null && now > c.obsAt + TAIL_MS && (c.done || now > c.obsAt + 3_600_000)) this.#cycles.delete(c.cond);
    }
    const want = [...this.#cycles.values()].filter((c) => c.slot === null && now >= c.refAt - LEAD_MS && now <= c.obsAt + TAIL_MS)
      .sort((a, b) => this.#rank(a.series) - this.#rank(b.series) || a.refAt - b.refAt);
    for (const c of want) this.#subscribe(c);
    this.#onSymbols([...new Set([...this.#cycles.values()].map((c) => c.sym).filter(Boolean))].sort());
  }

  #subscribe(c: Cycle): void {
    const chans = chansOf(c);
    let i = this.#slots.findIndex((s) => s !== null && s.subs.length + chans.length <= MAX_SUBSCRIPTIONS_PER_CONNECTION);
    if (i < 0) {
      i = this.#slots.indexOf(null);
      if (i < 0) i = this.#slots.length;
      const slot: Slot = { subs: [], sock: null as unknown as LoggedSocket };
      slot.sock = new LoggedSocket({
        c: `agara-mkt-${i}`, url: wsUrl(this.#base, MARKET_PATH), emit: this.#emit, WebSocket: this.#WS,
        ping: '{"op":"ping"}', pingMs: 25_000, silenceMs: 35_000, // src/exchange/stream.ts defaults
        onOpen: () => { if (slot.subs.length) slot.sock.send(frame('subscribe', slot.subs)); },
        onMessage: (d) => this.#onError(slot, d),
      });
      this.#slots[i] = slot;
      slot.sock.start();
    }
    const slot = this.#slots[i]!;
    slot.subs.push(...chans);
    c.slot = i;
    slot.sock.send(frame('subscribe', chans)); // no-op until open; onOpen sends the full set
  }

  #unsubscribe(c: Cycle): void {
    const slot = this.#slots[c.slot!]!;
    const chans = chansOf(c);
    slot.subs = slot.subs.filter((w) => !chans.some((x) => x.name === w.name && x.token_id === w.token_id && x.condition_id === w.condition_id));
    slot.sock.send(frame('unsubscribe', chans)); // logged (and seen by the machine) when open
    if (!slot.subs.length) { slot.sock.stop(); this.#slots[c.slot!] = null; }
    c.slot = null;
  }

  /** Server error frames that carry a recovery action (src/exchange/stream.ts behaviour). */
  #onError(slot: Slot, d: string): void {
    if (!d.includes('"error"')) return;
    let f: any;
    try { f = JSON.parse(d); } catch { return; }
    if (f?.op !== 'error') return;
    if (f.failure) { // honour only the known (code, action, strategy) combinations
      const want = ACTIVE_ACTION_BY_CODE[f.failure.code];
      if (!want || want[0] !== f.action || want[1] !== f.failure.recovery?.strategy) return;
    }
    if (f.action === 'reconnect') slot.sock.reconnect(`server: ${f.code ?? 'error'}`);
    else if (f.action === 'resubscribe' && slot.subs.length) slot.sock.send(frame('subscribe', slot.subs));
  }
}
