// The outside world of a recorded maker log, as the maker simulator needs it: each managed market's recorded YES
// book (the market stream sends a full `snapshot` on every change; deltas are handled too), the recorded market
// trades (`trades` channel, one subscription per condition: one frame per maker fill), and the RECORDED account's
// resting orders (account stream frames and REST resync rows), which are subtracted from the recorded book to give
// the foreign book: the book as it would have been without the recorded process's orders.
//
// What the venue's frames are (observed in recorded maker logs and public market-stream captures):
//   - book, trade and account frames share ONE engine sequence: a trade, the book that shows it, and the recorded
//     account's own fill / accept / cancel caused by the same engine event carry the same `sequence`. Their arrival
//     order is not fixed (the book often arrives before the trade). src/mm/sim.ts puts same-sequence frames in the
//     order account -> trade -> book before they reach this class (bySequence).
//   - trade `price` is in the TAKER token's space; `side` is the taker's side. NORMAL: taker and maker trade the same
//     token at that price. MINT (both buy) and MERGE (both sell): the maker's order is on the other token at
//     scale - price. So the resting order's YES price is `price` when the taker token is YES, else scale - price.
//   - size and price scales travel in every frame (100 / 100 observed on Agara).
//
// Foreign queue model ("chunks"): every foreign level is a FIFO of chunks (an increase of the level is a new chunk
// at the back: in practice one chunk = one order). A decrease is explained, in this order, by (1) a recorded trade at
// that level that did not hit the recorded account (front first), (2) one chunk of exactly that size (the OLDEST:
// another maker replacing its order places the new one first, then cancels the old one), (3) else from the back (the
// pessimistic default for an unexplained cancel). The simulated venue keeps which chunks stood ahead of each of our
// orders when it arrived (src/mm/simlib/venue.ts).
// Pure and deterministic.
import { AGARA_MAKER } from '../../venue-api/agara-maker.ts';
import type { MakerVenue } from '../../venue-api/maker.ts';
import type { Book, MmMarket, Outcome, Side } from '../types.ts';

interface RBook { bids: Map<number, number>; asks: Map<number, number>; known: boolean; conn: string; seq: bigint }
// A recorded order's remaining size over engine sequences: `steps` = (sequence, remaining from then on), ascending.
// A REST row has sequence 0 (in every book). The book at sequence B shows the remaining of the last step <= B.
interface ROrder { marketId: string; side: 'bid' | 'ask'; price: number; remaining: number; seenT: number; steps: { seq: bigint; rem: number }[] }
/** A recorded order missing from a REST read is kept when the stream showed it this recently before the read (REST lags). */
const REST_LAG_MS = 30_000;
export interface Chunk { id: number; size: number }

/** What a market-stream frame meant to the recorded world. */
export type MktResult =
  | { kind: 'book'; id: string; seq: bigint }
  // YES side of the RESTING (maker) order that was hit, its YES price; ownHit: the recorded account was the maker
  | { kind: 'trade'; id: string; side: 'bid' | 'ask'; price: number; size: number; seq: bigint; fillId: string; ownHit: boolean }
  | { kind: 'gap'; ids: string[] }
  | { kind: 'other' };

const EPS = 1e-6;
const lk = (side: 'bid' | 'ask', price: number) => `${side}|${price}`;

export class RecordedBooks {
  readonly markets = new Map<string, MmMarket>();
  readonly byToken = new Map<string, { m: MmMarket; outcome: Outcome }>();
  private books = new Map<string, RBook>(); // by market id
  private own = new Map<string, ROrder>(); // the recorded account's resting orders by venue id
  private closed = new Set<string>();
  private ownFills = new Set<string>(); // fill ids of the recorded account's own fills (bounded)
  private chunks = new Map<string, Map<string, Chunk[]>>(); // market -> side|price -> FIFO of foreign chunks
  private pend = new Map<string, Map<string, number>>(); // market -> side|price -> foreign trade volume not yet seen in the book
  private cseq = 0;
  /** How each foreign decrease was explained (diagnostics). */
  readonly explained = { trade: 0, exact: 0, back: 0, joined: 0 };
  /** Subtract the recorded account's orders from the book (true for shadow and live logs; a paper log's orders never reached the book). */
  readonly subtract: boolean;
  /** The venue's maker section: decodes the recorded market and account frames (src/venue-api/maker.ts). */
  readonly venue: MakerVenue;
  constructor(subtract: boolean, venue: MakerVenue = AGARA_MAKER) { this.subtract = subtract; this.venue = venue; }

  setMarkets(list: MmMarket[]): void {
    for (const m of Array.isArray(list) ? list : []) {
      if (!m || typeof m.id !== 'string' || !(m.priceScale > 0)) continue;
      this.markets.set(m.id, m);
      this.byToken.set(m.yesToken, { m, outcome: 'YES' });
      this.byToken.set(m.noToken, { m, outcome: 'NO' });
    }
  }

  conn(id: string): string { return this.books.get(id)?.conn ?? this.venue.conns.defaultMarket; }
  known(id: string): boolean { return this.books.get(id)?.known ?? false; }
  /** Market ids whose recorded books are known. */
  knownIds(): string[] { return [...this.books].filter(([, b]) => b.known).map(([id]) => id); }

  // A gap empties the book but keeps the chunk model: the next snapshot is diffed against it (a reconnect does not
  // move anyone in the queue).
  private forget(which: (b: RBook) => boolean): string[] {
    const ids: string[] = [];
    for (const [id, b] of this.books) if (b.known && which(b)) (b.known = false, b.bids.clear(), b.asks.clear(), ids.push(id));
    return ids;
  }

  /** A market-stream socket closed: its books are unknown until their next snapshot. */
  onClose(c: string): string[] { return this.forget((b) => b.conn === c); }

  onMkt(c: string, d: string): MktResult {
    const f = this.venue.decodeMarket(d);
    if (f.k === 'broken') return { kind: 'gap', ids: this.forget((b) => b.conn === c) };
    if (f.k === 'reset') {
      const one = f.token ? this.byToken.get(f.token)?.m.id : undefined;
      return { kind: 'gap', ids: f.token ? (one && this.books.get(one)?.known ? this.forget((b) => b === this.books.get(one)) : []) : this.forget((b) => b.conn === c) };
    }
    if (f.k === 'trade') {
      const mk = this.byToken.get(f.makerToken);
      const tk = this.byToken.get(f.takerToken);
      if (!mk || !tk || mk.m.id !== tk.m.id || f.size <= 0) return { kind: 'other' };
      const m = mk.m;
      // `side` is the taker's; the maker's is the opposite on NORMAL, the same on MINT (both buy) / MERGE (both sell).
      const makerSide: Side = f.settlement === 'MINT' ? 'BUY' : f.settlement === 'MERGE' ? 'SELL' : f.takerSide === 'BUY' ? 'SELL' : 'BUY';
      const px = Math.round((f.price * m.priceScale) / f.priceScale); // taker token's space
      const bid = (mk.outcome === 'YES') === (makerSide === 'BUY');
      const yesPrice = tk.outcome === 'YES' ? px : m.priceScale - px;
      const side = bid ? 'bid' : 'ask';
      const size = f.size / f.sizeScale;
      const ownHit = this.ownFills.has(f.fillId);
      if (!ownHit) {
        const p = this.pend.get(m.id) ?? new Map<string, number>();
        p.set(lk(side, yesPrice), (p.get(lk(side, yesPrice)) ?? 0) + size);
        this.pend.set(m.id, p);
      }
      return { kind: 'trade', id: m.id, side, price: yesPrice, size, seq: f.seq, fillId: f.fillId, ownHit };
    }
    if (f.k !== 'book') return { kind: 'other' };
    const tk = this.byToken.get(f.token);
    if (!tk || tk.outcome !== 'YES') return { kind: 'other' };
    const m = tk.m;
    let b = this.books.get(m.id);
    if (!b) this.books.set(m.id, (b = { bids: new Map(), asks: new Map(), known: false, conn: c, seq: 0n }));
    if (f.snapshot) (b.bids.clear(), b.asks.clear(), (b.known = true));
    else if (!b.known) return { kind: 'other' };
    b.conn = c;
    if (f.seq > b.seq) b.seq = f.seq;
    for (const [side, ls] of [[b.bids, f.bids], [b.asks, f.asks]] as const) {
      for (const l of ls) {
        const price = (l.price * m.priceScale) / f.priceScale;
        if (l.size <= 0) side.delete(price);
        else side.set(price, l.size / f.sizeScale);
      }
    }
    this.track(m.id);
    this.pend.delete(m.id); // trade volume the book did not show by now was not foreign
    return { kind: 'book', id: m.id, seq: f.seq };
  }

  // ---- the recorded account's resting orders ----
  // Own-order events are applied to the subtraction AS OF the book's sequence: an accept (or cancel, fill) with sequence
  // S is in the book at S, whether its account frame arrives before or after that book frame (both happen).
  private put(oid: string, token: string, side: Side, price: number, remaining: number, t: number, seq = 0n): void {
    const tk = this.byToken.get(token);
    if (!tk || this.closed.has(oid)) return;
    const old = this.own.get(oid);
    if (old) { this.step(old, seq, remaining); old.seenT = Math.max(old.seenT, t); return; }
    if (remaining <= 1e-9) return;
    const bid = (tk.outcome === 'YES') === (side === 'BUY');
    this.own.set(oid, { marketId: tk.m.id, side: bid ? 'bid' : 'ask', price: tk.outcome === 'YES' ? price : tk.m.priceScale - price, remaining, seenT: t, steps: [{ seq, rem: remaining }] });
  }

  private step(o: ROrder, seq: bigint, rem: number): void {
    o.remaining = Math.max(0, rem);
    const i = o.steps.findIndex((x) => x.seq > seq);
    if (i < 0) o.steps.push({ seq, rem: o.remaining });
    else o.steps.splice(i, 0, { seq, rem: o.remaining });
  }

  /** Remaining size of a recorded order in the book at sequence `b` (0 before it was accepted). */
  private remAt(o: ROrder, b: bigint): number {
    let r = 0;
    for (const x of o.steps) if (x.seq <= b) r = x.rem;
    return r;
  }

  /** Forget orders that are gone in every book already seen. */
  private prune(): void {
    for (const [oid, o] of this.own) {
      if (o.remaining > 1e-9) continue;
      const b = this.books.get(o.marketId);
      if (!b || o.steps.at(-1)!.seq <= b.seq) this.own.delete(oid);
    }
  }

  /**
   * A recorded account-stream frame (the recorded process's own orders). Returns the market whose foreign book it
   * changed (an own order whose sequence a book already shown had passed), else null: the caller re-sends that book.
   */
  onAcct(t: number, d: string): string | null {
    const f = this.venue.decodeAccount(d);
    if (f.k === 'broken') return null; // unreadable: nothing changes (not even the prune below)
    let id: string | undefined;
    if (f.k === 'order_accepted') {
      const tk = this.byToken.get(f.token);
      if (tk && (f.side === 'BUY' || f.side === 'SELL')) this.put(f.orderId, f.token, f.side, Math.round((f.price * tk.m.priceScale) / f.priceScale), f.remaining / f.sizeScale, t, f.seq);
      id = tk?.m.id;
    } else if (f.k === 'fill') {
      this.ownFills.add(f.fillId);
      if (this.ownFills.size > 10_000) this.ownFills.delete(this.ownFills.values().next().value!);
      const o = this.own.get(f.orderId);
      if (o) this.step(o, f.seq, o.remaining - f.size / f.sizeScale);
      if (o && o.remaining <= 1e-9) this.closed.add(f.orderId);
      id = o?.marketId ?? this.byToken.get(f.token)?.m.id;
    } else if (f.k === 'order_cancelled' || f.k === 'order_rejected') {
      const o = this.own.get(f.orderId);
      id = o?.marketId;
      // a router rejection has sequence 0: it never was in a book
      if (o) f.seq > 0n ? this.step(o, f.seq, 0) : this.own.delete(f.orderId);
      this.closed.add(f.orderId);
    }
    const changed = id ? this.track(id) : false;
    this.prune();
    return changed ? id! : null;
  }

  /** A recorded REST resync: its rows replace the recorded orders, except orders the stream showed after the read started. */
  // An order the stream knows keeps its sequence history (a REST row only adds orders the stream never showed); a
  // stream-known order missing from the read is kept if the stream showed it within REST_LAG_MS before the read.
  onAccount(reqT: number, rows: { oid: string; token: string; side: Side; price: number; remaining: number }[]): void {
    const listed = new Set<string>();
    for (const r of Array.isArray(rows) ? rows : []) {
      if (!r || typeof r.oid !== 'string') continue;
      listed.add(r.oid);
      if (!this.own.has(r.oid)) this.put(r.oid, r.token, r.side, r.price, r.remaining, reqT);
    }
    for (const [oid, o] of this.own) if (!listed.has(oid) && o.remaining > 1e-9 && o.seenT < reqT - REST_LAG_MS) this.own.delete(oid);
    for (const id of this.books.keys()) this.track(id);
  }

  /** The recorded account's resting orders in one market (YES space). */
  recordedOwn(id: string): { side: 'bid' | 'ask'; price: number; remaining: number }[] {
    return [...this.own.values()].filter((o) => o.marketId === id && o.remaining > 1e-9);
  }

  /** The recorded book without the recorded account's orders; null while unknown. */
  foreign(id: string): Book | null {
    const b = this.books.get(id);
    if (!b?.known) return null;
    const mine = new Map<string, number>();
    if (this.subtract) for (const o of this.own.values()) if (o.marketId === id) mine.set(lk(o.side, o.price), (mine.get(lk(o.side, o.price)) ?? 0) + this.remAt(o, b.seq));
    const arr = (x: Map<number, number>, side: 'bid' | 'ask', dir: number) =>
      [...x].map(([price, size]) => ({ price, size: size - (mine.get(lk(side, price)) ?? 0) })).filter((l) => l.size > 1e-9).sort((p, q) => dir * (p.price - q.price));
    return { bids: arr(b.bids, 'bid', -1), asks: arr(b.asks, 'ask', 1), ts: 0 };
  }

  // ---- foreign queue model ----
  /** The foreign chunks of one YES level, front (oldest) first. */
  chunksAt(id: string, side: 'bid' | 'ask', price: number): readonly Chunk[] { return this.chunks.get(id)?.get(lk(side, price)) ?? []; }

  /** Bring the chunk model of a market in line with its foreign book; true when the foreign book changed. */
  private track(id: string): boolean {
    const f = this.foreign(id);
    if (!f) return false;
    let changed = false;
    let cm = this.chunks.get(id);
    if (!cm) this.chunks.set(id, (cm = new Map()));
    const shown = new Map<string, number>();
    for (const l of f.bids) shown.set(lk('bid', l.price), l.size);
    for (const l of f.asks) shown.set(lk('ask', l.price), l.size);
    const pend = this.pend.get(id);
    for (const key of new Set([...cm.keys(), ...shown.keys()])) {
      const q = cm.get(key) ?? [];
      const cur = q.reduce((a, c) => a + c.size, 0);
      const delta = (shown.get(key) ?? 0) - cur;
      if (Math.abs(delta) > EPS) changed = true;
      if (delta > EPS) { q.push({ id: ++this.cseq, size: delta }); this.explained.joined++; }
      else if (delta < -EPS) {
        let need = -delta;
        const p = pend?.get(key) ?? 0;
        if (p > EPS) { // a recorded trade at this level: the front of the queue went first
          let c = Math.min(p, need);
          pend!.set(key, p - c);
          need -= c;
          while (c > EPS && q.length) { const x = Math.min(c, q[0]!.size); q[0]!.size -= x; c -= x; if (q[0]!.size <= EPS) q.shift(); }
          this.explained.trade++;
        }
        if (need > EPS) {
          const i = q.findIndex((x) => Math.abs(x.size - need) <= EPS);
          if (i >= 0) { q.splice(i, 1); this.explained.exact++; }
          else {
            this.explained.back++;
            while (need > EPS && q.length) { const last = q[q.length - 1]!; const x = Math.min(need, last.size); last.size -= x; need -= x; if (last.size <= EPS) q.pop(); }
          }
        }
      }
      if (q.length) cm.set(key, q);
      else cm.delete(key);
    }
    return changed;
  }
}
