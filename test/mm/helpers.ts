// Test helpers for the maker machine: documents, frames, and a minimal in-test edge. The edge plays the venue the way
// PaperVenue does (orders rest locally, post-only is checked against the foreign book) and turns the machine's actions
// into what the live process would log: `ctl` results, order book snapshots and account frames.
import type { Event } from '../../src/core/events.ts';
import { yesView } from '../../src/engine/orders.ts';
import type { Book } from '../../src/engine/types.ts';
import { MakerMachine } from '../../src/mm/machine.ts';
import type { MakerMachineCfg } from '../../src/mm/machine.ts';
import { V2_PROFILE } from '../../src/mm/quoters/v2.ts';
import type { MmAction, MmMarket, Note, Outcome, Position, Side } from '../../src/mm/types.ts';

export const T0 = Date.UTC(2026, 10, 17, 12);

export const mkt = (i: number | string, over: Partial<MmMarket> = {}): MmMarket => ({
  id: `0xc${i}`, slug: `m${i}`, title: `M${i}`, family: 'economics', eventSlug: `e${i}`, groupId: `e${i}`, yesToken: `${i}1`, noToken: `${i}2`,
  priceScale: 100, minTick: 1, maxTick: 99, sizeStep: 1, minNotional: 0.1, closeAt: null, lp: { minShares: 10, maxSpreadTicks: 4, poolPerDay: 1 }, ...over,
});

// Illustrative round test values (not a recommendation for any account).
export const QUOTE = {
  targetShare: 0.8, relaxTicks: 2, minPairMaxThroughTicks: 4, maxShares: 150, marketCap: 50, marketCapNoLp: 12, staleCap: 6, heldCap: 35,
  fallbackShares: 10, fallbackHalfWidth: 2, cashBuffer: 20, ladderLevels: 2, ladderStepTicks: 1, ladderShares: 10, ladderCap: 10, ladderBuyMultiple: 2,
};

export const makerDoc = (over: Record<string, unknown> = {}) => ({
  _doc: 'test', refreshMs: 1000, resyncMs: 20_000, discoveryMs: 60_000, heartbeatMs: 30_000, quoteCutoffMs: 90_000, portfolioBuyMultiple: 5,
  fillCooldown: { marketUsd: 3, allUsd: 75, windowMs: 45_000, marketMs: 30_000, allMs: 90_000 },
  quote: { ...QUOTE }, limits: { totalHeldCap: 100, realizedStop: 150, markSoft: 20, groupCap: 120 }, ...over,
});

const iso = (ms: number) => new Date(ms).toISOString();
/** fairs.json shape. A number is a fresh fair reviewed an hour before T0 for 5 days; [p, deadline ms] sets the deadline. */
export const fairsDoc = (rows: Record<string, number | [number, number]>, asOf = T0 - 3_600_000) => ({
  fairs: Object.fromEntries(Object.entries(rows).map(([id, r]) => {
    const deadline = Array.isArray(r) ? r[1] : asOf + 5 * 86_400_000;
    const at = Math.min(asOf, deadline - 86_400_000);
    return [id, { probability: Array.isArray(r) ? r[0] : r, asOf: iso(at), effective_deadline: iso(deadline) }];
  })),
});
export const marketsDoc = (ms: MmMarket[]) => ({ markets: ms.map((m) => ({ condition_id: m.id, slug: m.slug })) });

export const bookFrame = (token: string, bids: [number, number][], asks: [number, number][], seq = 1, kind: 'snapshot' | 'delta' = 'snapshot') =>
  JSON.stringify({ op: 'update', channel: 'orderbook', token_id: token, sequence: seq, data: { kind, bids: bids.map(([p, s]) => [p, Math.round(s * 1000)]), asks: asks.map(([p, s]) => [p, Math.round(s * 1000)]), tick_size: 1, price_scale: 100, size_scale: 1000 } });
export const acctFrame = (kind: string, data: Record<string, unknown>) => JSON.stringify({ op: 'update', channel: 'account_events', sequence: 1, data: { kind, ...data } });
// Each call is a distinct execution unless a fill id is given (the state applies one (order id, fill id) once).
let fillSeq = 0;
export const fillFrame = (oid: string, token: string, side: Side, price: number, size: number, fillId = `f-${oid}-${size}-${++fillSeq}`) =>
  acctFrame('fill', { role: 'MAKER', fill_id: fillId, order_id: oid, order_hash: '0x0', token_id: token, side, price, size: Math.round(size * 1000), price_scale: 100, size_scale: 1000, settlement_mode: 'NORMAL', fee_micro: 0 });
export const acceptFrame = (oid: string, token: string, side: Side, price: number, remaining: number) =>
  acctFrame('order_accepted', { order_id: oid, order_hash: '0x0', token_id: token, side, price, remaining_size: Math.round(remaining * 1000), price_scale: 100, size_scale: 1000, tif: 'GTC' });
export const cancelFrame = (oid: string, token: string, side: Side, price: number, reason: string) =>
  acctFrame('order_cancelled', { order_id: oid, order_hash: '0x0', token_id: token, side, price, remaining_size: 0, price_scale: 100, size_scale: 1000, reason });
export const SUBSCRIBED = JSON.stringify({ op: 'subscribed', channel: 'account_events' });

export interface VOrder { oid: string; marketId: string; token: string; outcome: Outcome; side: Side; price: number; size: number; remaining: number }

/** Venue book in YES space: foreign levels plus our resting orders, like PaperVenue.getBook. */
export function fullBook(m: MmMarket, foreign: Book, own: Iterable<VOrder>): Book {
  const bids = new Map(foreign.bids.map((l) => [l.price, l.size]));
  const asks = new Map(foreign.asks.map((l) => [l.price, l.size]));
  for (const o of own) {
    if (o.marketId !== m.id) continue;
    const v = yesView(o, m.priceScale);
    const side = v.side === 'bid' ? bids : asks;
    side.set(v.price, (side.get(v.price) ?? 0) + o.remaining);
  }
  const arr = (x: Map<number, number>, dir: number) => [...x].map(([price, size]) => ({ price, size })).sort((p, q) => dir * (p.price - q.price));
  return { bids: arr(bids, -1), asks: arr(asks, 1), ts: 0 };
}

export const EMPTY: Book = { bids: [], asks: [], ts: 0 };

export interface EdgeOpts { markets: MmMarket[]; fairs?: Record<string, number | [number, number]>; fairsBody?: unknown; maker?: Record<string, unknown>; cash?: number; positions?: Position[]; foreign?: Map<string, Book>; machine?: MakerMachineCfg; t0?: number }

/** A minimal live process: feeds events to the machine, carries out its actions on a local venue, reports results. */
export class Edge {
  t: number;
  n = 0;
  readonly m: MakerMachine;
  readonly events: Event[] = [];
  readonly acts: { t: number; a: MmAction }[] = [];
  readonly notes: Note[] = [];
  readonly orders = new Map<string, VOrder>(); // resting at the venue, by venue id
  readonly positions = new Map<string, Position>();
  cash: number;
  markets: MmMarket[];
  foreign: Map<string, Book>;
  manual = false; // queue replies until flush() is called
  readsFail = false; // every REST resync fails
  placeResult: ((o: VOrder) => { ok: boolean; oid?: string; reason?: string; uncertain?: boolean } | null) | null = null; // override
  private queue: (() => void)[] = [];
  private oseq = 0;
  private bseq = 0;

  constructor(o: EdgeOpts) {
    this.t = o.t0 ?? T0;
    this.m = new MakerMachine(V2_PROFILE, { cidPrefix: 'k', ...o.machine });
    this.markets = o.markets;
    this.foreign = o.foreign ?? new Map(o.markets.map((m) => [m.id, EMPTY]));
    this.cash = o.cash ?? 1000;
    for (const p of o.positions ?? []) this.positions.set(p.marketId, { ...p });
    this.opts = o;
  }
  private opts: EdgeOpts;

  feed(e: Record<string, unknown>, t = this.t): MmAction[] {
    const ev = { ...e, n: ++this.n, t } as Event;
    this.events.push(ev);
    const out = this.m.update(ev);
    this.notes.push(...this.m.drainNotes());
    for (const a of out) this.acts.push({ t, a });
    this.respond(out);
    if (!this.manual) this.flush();
    return out;
  }
  ctl(body: Record<string, unknown>, t = this.t): MmAction[] { return this.feed({ k: 'in', c: 'ctl', d: JSON.stringify(body) }, t); }
  acct(d: string): MmAction[] { return this.feed({ k: 'in', c: 'agara-acct', d }); }
  timer(dt = 1000): MmAction[] { this.t += dt; return this.feed({ k: 'timer' }); }

  /** Replies waiting (manual mode). */
  get waiting(): number { return this.queue.length; }
  /** Deliver the oldest waiting reply only (manual mode). */
  step(): void { this.queue.shift()?.(); }
  /** Drop every waiting reply: the actions were never carried out (shadow / lost). */
  drop(): void { this.queue.length = 0; }

  flush(): void {
    for (let i = 0; this.queue.length; i++) {
      if (i > 100_000) throw new Error('edge does not settle');
      this.queue.shift()!();
    }
  }

  /** Feed a fresh snapshot of a market's YES book (foreign + our resting orders). */
  snapshot(id: string): void {
    const m = this.markets.find((x) => x.id === id);
    if (!m) return;
    const b = fullBook(m, this.foreign.get(id) ?? EMPTY, this.orders.values());
    this.feed({ k: 'in', c: 'agara-mkt-0', d: bookFrame(m.yesToken, b.bids.map((l) => [l.price, l.size]), b.asks.map((l) => [l.price, l.size]), ++this.bseq) });
  }

  account(): Record<string, unknown> {
    return { op: 'account', reqT: this.t, orders: [...this.orders.values()].map((o) => ({ oid: o.oid, token: o.token, side: o.side, price: o.price, remaining: o.remaining })), positions: [...this.positions.values()].map((p) => ({ ...p })), cash: this.cash };
  }

  private respond(out: MmAction[]): void {
    const places = out.filter((a) => a.type === 'place');
    const cancels = out.filter((a) => a.type === 'cancel');
    if (places.length) this.queue.push(() => {
      const touched = new Set<string>();
      const results = places.map((a) => {
        const m = this.markets.find((x) => x.id === a.market)!;
        const outcome: Outcome = a.token === m.yesToken ? 'YES' : 'NO';
        const o: VOrder = { oid: '', marketId: m.id, token: a.token, outcome, side: a.side, price: a.price, size: a.size, remaining: a.size };
        const forced = this.placeResult?.(o);
        if (forced) {
          if (forced.ok && forced.oid) (this.orders.set(forced.oid, { ...o, oid: forced.oid }), touched.add(m.id));
          return { cid: a.cid, ...forced };
        }
        const v = yesView(o, m.priceScale);
        const b = this.foreign.get(m.id) ?? EMPTY;
        if (v.side === 'bid' ? b.asks.some((l) => l.price <= v.price) : b.bids.some((l) => l.price >= v.price)) return { cid: a.cid, ok: false, reason: 'post_only_would_cross' };
        o.oid = `v${++this.oseq}`;
        this.orders.set(o.oid, o);
        touched.add(m.id);
        return { cid: a.cid, ok: true, oid: o.oid };
      });
      for (const id of touched) this.snapshot(id);
      this.ctl({ op: 'placed', results });
    });
    if (cancels.length) this.queue.push(() => {
      const touched = new Set<string>();
      const results = cancels.map((a) => {
        const o = this.m.st.own.get(a.cid);
        if (o?.oid && this.orders.has(o.oid)) (touched.add(o.marketId), this.orders.delete(o.oid));
        return { cid: a.cid, gone: true };
      });
      for (const id of touched) this.snapshot(id);
      this.ctl({ op: 'cancelled', results });
    });
    for (const a of out) {
      if (a.type === 'cancel_all') this.queue.push(() => {
        const touched = new Set([...this.orders.values()].map((o) => o.marketId));
        this.orders.clear();
        for (const id of touched) this.snapshot(id);
        this.ctl({ op: 'cancel_all_done', cid: a.cid, ok: true });
      });
      if (a.type === 'resync') this.queue.push(() => this.ctl(this.readsFail ? { op: 'account_failed', reqT: this.t, why: 'http_503' } : this.account()));
    }
  }

  /** Boot: documents, discovery, books, account stream, then let the machine settle. */
  boot(): void {
    this.feed({ k: 'boot', v: 1, cfg: { mm: { profile: 'v2', cidPrefix: 'k', shadow: this.opts.machine?.shadow ?? false } } });
    this.ctl({ op: 'doc', name: 'maker', body: makerDoc(this.opts.maker) });
    this.ctl({ op: 'doc', name: 'fairs', body: this.opts.fairsBody ?? fairsDoc(this.opts.fairs ?? {}) });
    this.ctl({ op: 'doc', name: 'markets', body: marketsDoc(this.markets) });
    const manual = this.manual;
    this.manual = true; // books arrive before the account reply, as on a real connection
    this.ctl({ op: 'markets', reqT: this.t, markets: this.markets });
    for (const m of this.markets) this.snapshot(m.id);
    this.acct(SUBSCRIBED);
    this.manual = manual;
    this.flush();
  }

  /** The stream reports a fill of one of our resting orders (book first, as PaperVenue.getBook would show it). */
  fill(oid: string, size?: number): void {
    const o = this.orders.get(oid)!;
    const sz = Math.min(size ?? o.remaining, o.remaining);
    o.remaining -= sz;
    if (o.remaining <= 1e-9) this.orders.delete(oid);
    const m = this.markets.find((x) => x.id === o.marketId)!;
    const p = this.positions.get(o.marketId) ?? { marketId: o.marketId, yes: 0, no: 0, costYes: 0, costNo: 0 };
    const usd = (sz * o.price) / m.priceScale;
    const sh = o.outcome === 'YES' ? 'yes' : 'no';
    const cost = o.outcome === 'YES' ? 'costYes' : 'costNo';
    if (o.side === 'BUY') (p[sh] += sz), (p[cost] += usd), (this.cash -= usd);
    else {
      const avg = p[sh] > 0 ? p[cost] / p[sh] : 0;
      (p[sh] -= sz), (p[cost] -= avg * sz), (this.cash += usd);
    }
    this.positions.set(o.marketId, p);
    const manual = this.manual;
    this.manual = true;
    this.snapshot(o.marketId);
    this.manual = manual;
    this.acct(fillFrame(oid, o.token, o.side, o.price, sz));
  }

  /** Resting orders at the venue as comparable strings. */
  resting(): string[] {
    return [...this.orders.values()].map((o) => `${o.token}|${o.side}|${o.price}|${o.remaining}`).sort();
  }
  placesSince(i: number) { return this.acts.slice(i).filter((x) => x.a.type === 'place').map((x) => x.a as Extract<MmAction, { type: 'place' }>); }
  notesOf(event: string) { return this.notes.filter((n) => n.event === event); }
}
