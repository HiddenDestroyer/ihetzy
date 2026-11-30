// The maker simulator's venue for OUR orders (src/mm/sim.ts). Deterministic: one seeded random stream, one ordered
// queue of venue events. Fill model:
//   - every order is post-only and resting; it reaches the venue `latency + jitter x U(0,1)` ms after the decision
//     (one draw per action, in action order), and every answer reaches the machine one more such delay later;
//   - on arrival an order that would cross the foreign book's opposite top (or one of our own resting orders on the
//     other side) is rejected, as the venue rejects a crossing post-only order; otherwise it rests;
//   - it stands BEHIND everything displayed at its price on arrival. With the recorded world's chunk model
//     (src/mm/simlib/books.ts, `chunks` in VenueWorld) the queue ahead is the chunks that were at the level when it
//     arrived and are still there: a chunk that leaves (a trade, a cancel, another maker's replacement) no longer stands
//     ahead, size that joins later stands behind. A recorded trade that hit the RECORDED account's order consumed no
//     foreign chunk, so its volume is credited against our queue ahead instead. Without a chunk model (unit tests)
//     the older rule applies: `ahead` only shrinks, a trade takes it first, and it never exceeds what is displayed;
//   - it fills (at its own price) by the part of a recorded trade at its price that exceeds the queue ahead, by a
//     recorded trade at a worse price (the taker went through our price first), or entirely when the recorded book
//     moves through it: nothing foreign left at its price or better on its side, and the opposite top at or beyond it;
//   - each recorded trade's volume is used once: our orders take it best price first, then by arrival;
//   - a cancel arriving after a fill does not undo it; GTD orders expire at their time; no fees, no collateral checks.
// Results go back as the edge would log them: ctl `placed` / `cancelled` / `cancel_all_done` / `account`, account
// frames (order_accepted, fill, order_cancelled) on the venue's paper account stream (Agara: "paper-acct", written by the venue's maker section,
// src/venue-api/maker.ts encodeAccount), and a fresh book snapshot.
import type { EventInput } from '../../core/log.ts';
import { rng } from '../../sim/sim.ts';
import { AGARA_MAKER } from '../../venue-api/agara-maker.ts';
import type { MakerVenue, SynthAccountMsg } from '../../venue-api/maker.ts';
import type { Book, CtlIn, MmAction, MmMarket, Outcome, Position, Side } from '../types.ts';
import type { Chunk } from './books.ts';
import { midOf } from './yes.ts';

export interface VenueWorld {
  market(id: string): MmMarket | undefined;
  byToken(token: string): { m: MmMarket; outcome: Outcome } | undefined;
  /** The recorded book without the recorded account's orders (null while unknown). */
  foreign(id: string): Book | null;
  /** The machine-facing book frame of a market as it is now (foreign + our resting orders), or null while unknown. */
  bookEvent(id: string): EventInput | null;
  /** Fair probability of the YES outcome now, or null. */
  fair(m: MmMarket, t: number): number | null;
  /** The recorded world's foreign chunks of one YES level, front first (absent: the simple queue rule). */
  chunks?(id: string, side: 'bid' | 'ask', price: number): readonly Chunk[];
}

/** `venue`: whose wire format the answers are written in (src/venue-api/maker.ts encoders); default Agara. */
export interface VenueCfg { latencyMs: number; jitterMs: number; seed: number; venue?: MakerVenue }

export interface VOrder {
  cid: string; oid: string; marketId: string; token: string; outcome: Outcome; side: Side; price: number; size: number; tag: string;
  yesSide: 'bid' | 'ask'; yesPrice: number; tDec: number; tArr: number; ahead: number; filled: number;
  state: 'flight' | 'resting' | 'done'; end: string; expiresAt?: number;
  /** Chunk model: ids of the foreign chunks that stood ahead on arrival (null: book unknown, set at the next book). */
  front?: Set<number> | null;
  /** Chunk model: trade volume taken from the queue ahead that the recorded book never removed (it hit the recorded account). */
  credit?: number;
}

export interface VFill {
  t: number; cid: string; marketId: string; outcome: Outcome; side: Side; price: number; yesSide: 'bid' | 'ask'; yesPrice: number; size: number; usd: number;
  via: 'trade' | 'through'; fair: number | null; mid: number | null; mid5: number | null; mid60: number | null; mid600: number | null;
}

export const HORIZONS = [[5_000, 'mid5'], [60_000, 'mid60'], [600_000, 'mid600']] as const;
type Item = { t: number; seq: number; run: () => void };
const SIZE_SCALE = 1_000_000;
const ctl = (c: CtlIn): EventInput => ({ k: 'in', c: 'ctl', d: JSON.stringify(c) });
const floor6 = (x: number) => Math.floor(x * 1e6 + 1e-6) / 1e6;

export class SimVenue {
  readonly orders = new Map<string, VOrder>(); // by cid, in placement order
  readonly fills: VFill[] = [];
  readonly positions = new Map<string, Position>();
  readonly realized = new Map<string, number>();
  readonly counts = new Map<string, Record<string, number>>(); // per market: placed, accepted, rejected:<why>, cancelled, expired, cancel_all
  cash = 0;
  private q: Item[] = [];
  private seq = 0;
  private oseq = 0;
  private fseq = 0;
  private aseq = 0;
  private rand: () => number;
  private readonly cfg: VenueCfg;
  private readonly w: VenueWorld;
  private readonly out: (t: number, e: EventInput) => void;

  constructor(cfg: VenueCfg, world: VenueWorld, out: (t: number, e: EventInput) => void) {
    this.cfg = cfg;
    this.w = world;
    this.out = out;
    this.rand = rng(cfg.seed);
    this.maker = cfg.venue ?? AGARA_MAKER;
  }
  /** The venue's maker section whose wire format the answers use (src/mm/sim.ts sets it from the log's boot event). */
  maker: MakerVenue;

  setAccount(positions: Position[], cash: number): void {
    this.positions.clear();
    for (const p of Array.isArray(positions) ? positions : []) this.positions.set(p.marketId, { ...p });
    this.cash = Number.isFinite(cash) ? cash : 0;
  }

  // ---- the queue ----
  private delay(): number { return this.cfg.latencyMs + this.cfg.jitterMs * this.rand(); }
  at(t: number, run: () => void): void {
    const it = { t, seq: this.seq++, run };
    let i = this.q.length;
    while (i > 0 && this.q[i - 1]!.t > t) i--;
    this.q.splice(i, 0, it);
  }
  /** Run venue events strictly before `t` (a recorded event at T sees the venue as of just before T). */
  drain(t: number): void { while (this.q.length && this.q[0]!.t < t) this.q.shift()!.run(); }
  /** Answers reach the machine one more delay after the venue event; the events are built at delivery. */
  private deliver(T: number, build: () => (EventInput | null)[]): void {
    const when = T + this.delay();
    this.at(when, () => { for (const e of build()) if (e) this.out(when, e); });
  }
  private cnt(id: string, k: string, n = 1): void {
    const c = this.counts.get(id) ?? {};
    c[k] = (c[k] ?? 0) + n;
    this.counts.set(id, c);
  }
  /** One synthetic account frame on the venue's paper account stream, in the venue's own wire format. */
  private acctEvent(m: SynthAccountMsg): EventInput {
    return { k: 'in', c: this.maker.conns.paperAccount, d: this.maker.encodeAccount(m, ++this.aseq, false) };
  }
  private so(o: VOrder) {
    return { oid: o.oid, ref: `sim:${o.cid}`, token: o.token, side: o.side, price: o.price, priceScale: this.w.market(o.marketId)?.priceScale ?? 100 };
  }
  private cancelFrame(o: VOrder, left: number, reason: 'USER_CANCEL' | 'CANCEL_ALL' | 'EXPIRED'): EventInput {
    return this.acctEvent({ k: 'order_cancelled', o: this.so(o), remaining: Math.round(left * SIZE_SCALE), sizeScale: SIZE_SCALE, reason });
  }
  private rem(o: VOrder): number { return floor6(o.size - o.filled); }

  /** Our orders resting at the venue now in one market. */
  resting(id: string): VOrder[] { return [...this.orders.values()].filter((o) => o.state === 'resting' && o.marketId === id); }

  /** The account as a REST read would show it. */
  account(): { orders: { oid: string; token: string; side: Side; price: number; remaining: number }[]; positions: Position[]; cash: number } {
    const orders = [...this.orders.values()].filter((o) => o.state === 'resting').map((o) => ({ oid: o.oid, token: o.token, side: o.side, price: o.price, remaining: this.rem(o) }));
    return { orders, positions: [...this.positions.values()].map((p) => ({ ...p })), cash: this.cash };
  }

  // ---- actions ----
  act(a: MmAction, t: number): void {
    if (a.type === 'place') return this.place(a, t);
    if (a.type === 'cancel') return this.cancel(a.cid, t);
    if (a.type === 'cancel_all') return this.cancelAll(a.cid, t);
    if (a.type === 'resync') return this.resync(t);
    if (a.type === 'merge') return this.merge(a, t);
  }

  /**
   * A merge reaches the venue one delay after the decision: if the position holds the pairs beyond what our resting SELLs
   * lock, they become cash at once (cost basis reduced at the average cost, the difference booked as realized, as the
   * venue's directMerges); the answer (`merged` accepted, then `tokens_merged` on the account stream) one delay later.
   * Otherwise it fails (insufficient_balance).
   */
  private merge(a: Extract<MmAction, { type: 'merge' }>, t: number): void {
    const T = t + this.delay();
    this.at(T, () => {
      const m = this.w.market(a.market);
      const p = this.positions.get(a.market);
      const lock = (tok: string) => [...this.orders.values()].filter((o) => o.state === 'resting' && o.side === 'SELL' && o.token === tok).reduce((s, o) => s + this.rem(o), 0);
      const n = a.shares;
      if (!m || !p || p.yes - lock(m.yesToken) < n - 1e-9 || p.no - lock(m.noToken) < n - 1e-9) {
        this.cnt(a.market, 'rejected:merge');
        return this.deliver(T, () => [ctl({ op: 'merged', cid: a.cid, status: 'failed', reason: '422:insufficient_balance' })]);
      }
      const yes = p.yes - n, no = p.no - n;
      const basis = (p.costYes / p.yes + p.costNo / p.no) * n;
      Object.assign(p, { costYes: (p.costYes * yes) / p.yes, costNo: (p.costNo * no) / p.no, yes, no });
      this.cash += n;
      this.realized.set(m.id, (this.realized.get(m.id) ?? 0) + n - basis);
      this.cnt(a.market, 'merged');
      this.deliver(T, () => [
        ctl({ op: 'merged', cid: a.cid, status: 'accepted' }),
        this.acctEvent({ k: 'tokens_merged', conditionId: m.id, size: Math.round(n * SIZE_SCALE), sizeScale: SIZE_SCALE }),
      ]);
    });
  }

  /** A REST read: taken when the request reaches the venue, answered one delay later; reqT = decision time. */
  resync(t: number): void {
    const T = t + this.delay();
    this.at(T, () => { const snap = this.account(); this.deliver(T, () => [ctl({ op: 'account', reqT: t, ...snap })]); });
  }

  private place(a: Extract<MmAction, { type: 'place' }>, t: number): void {
    const tk = this.w.byToken(a.token);
    const scale = tk?.m.priceScale ?? 100;
    const bid = (tk?.outcome === 'YES') === (a.side === 'BUY');
    const o: VOrder = {
      cid: a.cid, oid: `sim-o${++this.oseq}`, marketId: a.market, token: a.token, outcome: tk?.outcome ?? 'YES', side: a.side, price: a.price, size: a.size, tag: a.tag,
      yesSide: bid ? 'bid' : 'ask', yesPrice: tk?.outcome === 'NO' ? scale - a.price : a.price, tDec: t, tArr: NaN, ahead: NaN, filled: 0, state: 'flight', end: 'flight',
      ...(a.expiresAt !== undefined ? { expiresAt: a.expiresAt } : {}),
    };
    this.orders.set(a.cid, o);
    this.cnt(a.market, 'placed');
    const T = t + this.delay();
    this.at(T, () => this.arrive(o, T));
  }

  private reject(o: VOrder, T: number, why: string): void {
    o.state = 'done';
    o.end = why;
    o.tArr = T;
    this.cnt(o.marketId, `rejected:${why}`);
    this.deliver(T, () => [ctl({ op: 'placed', results: [{ cid: o.cid, ok: false, reason: why }] })]);
  }

  private arrive(o: VOrder, T: number): void {
    const m = this.w.market(o.marketId);
    if (!m || !this.w.byToken(o.token) || (m.closeAt !== null && T >= m.closeAt) || (o.expiresAt !== undefined && T >= o.expiresAt)) return this.reject(o, T, 'market_closed');
    const f = this.w.foreign(o.marketId);
    const mine = this.resting(o.marketId).filter((x) => x.yesSide !== o.yesSide).map((x) => x.yesPrice);
    const opp = [...(f ? (o.yesSide === 'bid' ? f.asks : f.bids).map((l) => l.price) : []), ...mine];
    if (opp.some((p) => (o.yesSide === 'bid' ? p <= o.yesPrice : p >= o.yesPrice))) return this.reject(o, T, 'post_only_would_cross');
    o.state = 'resting';
    o.end = 'resting';
    o.tArr = T;
    o.ahead = f ? sizeAt(f, o.yesSide, o.yesPrice) : NaN; // unknown book: set from the next snapshot
    if (this.w.chunks) (o.front = f ? new Set(this.w.chunks(o.marketId, o.yesSide, o.yesPrice).map((c) => c.id)) : null), (o.credit = 0), (o.ahead = this.aheadOf(o));
    this.cnt(o.marketId, 'accepted');
    this.deliver(T, () => [
      ctl({ op: 'placed', results: [{ cid: o.cid, ok: true, oid: o.oid }] }),
      this.acctEvent({ k: 'order_accepted', o: this.so(o), remaining: Math.round(o.size * SIZE_SCALE), sizeScale: SIZE_SCALE, tif: o.expiresAt !== undefined ? 'GTD' : 'GTC' }),
      this.w.bookEvent(o.marketId),
    ]);
  }

  private cancel(cid: string, t: number): void {
    const T = t + this.delay();
    this.at(T, () => {
      const o = this.orders.get(cid);
      if (!o || o.state === 'done') return this.deliver(T, () => [ctl({ op: 'cancelled', results: [{ cid, gone: true }] })]); // filled, rejected or expired: certainly not resting
      if (o.state === 'flight') return this.deliver(T, () => [ctl({ op: 'cancelled', results: [{ cid, gone: false }] })]);
      const left = this.rem(o);
      o.state = 'done';
      o.end = 'cancelled';
      this.cnt(o.marketId, 'cancelled');
      this.deliver(T, () => [
        ctl({ op: 'cancelled', results: [{ cid, gone: true }] }),
        this.cancelFrame(o, left, 'USER_CANCEL'),
        this.w.bookEvent(o.marketId),
      ]);
    });
  }

  private cancelAll(cid: string, t: number): void {
    const T = t + this.delay();
    this.at(T, () => {
      const gone = [...this.orders.values()].filter((o) => o.state === 'resting');
      const rows = gone.map((o) => ({ o, left: this.rem(o) }));
      for (const o of gone) (o.state = 'done', o.end = 'cancel_all', this.cnt(o.marketId, 'cancel_all'));
      const ids = [...new Set(gone.map((o) => o.marketId))];
      this.deliver(T, () => [
        ...rows.map(({ o, left }) => this.cancelFrame(o, left, 'CANCEL_ALL')),
        ctl({ op: 'cancel_all_done', cid, ok: true }),
        ...ids.map((id) => this.w.bookEvent(id)),
      ]);
    });
  }

  /** GTD orders whose time has come. */
  expire(t: number): void {
    for (const o of this.orders.values()) {
      if (o.state !== 'resting' || o.expiresAt === undefined || t < o.expiresAt) continue;
      const left = this.rem(o);
      o.state = 'done';
      o.end = 'expired';
      this.cnt(o.marketId, 'expired');
      this.deliver(t, () => [this.cancelFrame(o, left, 'EXPIRED'), this.w.bookEvent(o.marketId)]);
    }
  }

  // ---- fills ----
  /** Chunk model: foreign size still ahead of an order (Infinity while unknown). */
  private aheadOf(o: VOrder): number {
    if (!o.front) return Infinity;
    let a = 0;
    for (const c of this.w.chunks!(o.marketId, o.yesSide, o.yesPrice)) if (o.front.has(c.id)) a += c.size;
    return Math.max(0, a - (o.credit ?? 0));
  }

  /** The recorded book of a market changed: shrink queues ahead, fill what the book moved through. */
  bookChanged(id: string, T: number): void {
    const f = this.w.foreign(id);
    if (!f) return;
    for (const o of this.resting(id)) {
      const shown = sizeAt(f, o.yesSide, o.yesPrice);
      if (this.w.chunks) {
        if (o.front === null) (o.front = new Set(this.w.chunks(o.marketId, o.yesSide, o.yesPrice).map((c) => c.id))), (o.credit = 0);
        o.ahead = this.aheadOf(o);
      } else o.ahead = Number.isNaN(o.ahead) ? shown : Math.min(o.ahead, shown);
      const bid = o.yesSide === 'bid';
      const reached = bid ? f.asks.length > 0 && f.asks[0]!.price <= o.yesPrice : f.bids.length > 0 && f.bids[0]!.price >= o.yesPrice;
      const clear = bid ? !f.bids.some((l) => l.price >= o.yesPrice) : !f.asks.some((l) => l.price <= o.yesPrice);
      if (reached && clear) this.fill(o, this.rem(o), 'through', T);
    }
  }

  /**
   * A recorded trade that hit resting `side` orders at YES price `price`. `ownHit`: the recorded account was its maker
   * (its fill frame carried the same fill id), so the recorded foreign queue did not lose that volume.
   */
  trade(id: string, side: 'bid' | 'ask', price: number, size: number, T: number, ownHit = false): void {
    const bid = side === 'bid';
    const hit = this.resting(id).filter((o) => o.yesSide === side && (bid ? o.yesPrice >= price : o.yesPrice <= price))
      .sort((x, y) => (bid ? y.yesPrice - x.yesPrice : x.yesPrice - y.yesPrice) || x.tArr - y.tArr);
    let left = size;
    if (this.w.chunks) {
      for (const o of hit) {
        let x: number;
        if (o.yesPrice !== price) x = Math.min(left, this.rem(o)); // the taker went through our price: we were first
        else {
          const ahead = this.aheadOf(o);
          x = Math.min(Math.max(0, left - ahead), this.rem(o));
          if (ownHit && Number.isFinite(ahead)) o.credit = (o.credit ?? 0) + Math.min(left, ahead);
        }
        x = floor6(Math.max(0, x));
        left -= x;
        if (x > 1e-9) this.fill(o, x, 'trade', T);
        o.ahead = this.aheadOf(o);
      }
      return;
    }
    for (const o of hit) {
      if (left <= 1e-9) break;
      let x: number;
      if (o.yesPrice !== price) x = Math.min(left, this.rem(o)); // the taker went through our price: we were first
      else {
        const ahead = Number.isNaN(o.ahead) ? Infinity : o.ahead;
        x = Math.min(Math.max(0, left - ahead), this.rem(o));
        o.ahead = Math.max(0, ahead - left);
      }
      x = floor6(x);
      if (x <= 1e-9) continue;
      left -= x;
      this.fill(o, x, 'trade', T);
    }
    // The queue at the trade price moved up for orders the volume did not reach.
    for (const o of this.resting(id)) if (o.yesSide === side && o.yesPrice === price && !hit.includes(o)) o.ahead = Math.max(0, (Number.isNaN(o.ahead) ? Infinity : o.ahead) - size);
  }

  private fill(o: VOrder, x: number, via: 'trade' | 'through', T: number): void {
    if (x <= 1e-9 || o.state !== 'resting') return;
    const m = this.w.market(o.marketId)!;
    o.filled = floor6(o.filled + x);
    if (this.rem(o) <= 1e-9) (o.state = 'done', o.end = 'filled');
    const usd = (x * o.price) / m.priceScale;
    const p = this.positions.get(m.id) ?? { marketId: m.id, yes: 0, no: 0, costYes: 0, costNo: 0 };
    const sh = o.outcome === 'YES' ? 'yes' : 'no';
    const cost = o.outcome === 'YES' ? 'costYes' : 'costNo';
    if (o.side === 'BUY') (p[sh] += x), (p[cost] += usd), (this.cash -= usd);
    else {
      const avg = p[sh] > 0 ? p[cost] / p[sh] : 0;
      const sold = Math.min(p[sh], x);
      p[sh] -= sold;
      p[cost] -= avg * sold;
      this.realized.set(m.id, (this.realized.get(m.id) ?? 0) + usd - avg * sold);
      this.cash += usd;
    }
    this.positions.set(m.id, p);
    const fl: VFill = { t: T, cid: o.cid, marketId: m.id, outcome: o.outcome, side: o.side, price: o.price, yesSide: o.yesSide, yesPrice: o.yesPrice, size: x, usd, via, fair: this.w.fair(m, T), mid: midOf(this.w.foreign(m.id)), mid5: null, mid60: null, mid600: null };
    this.fills.push(fl);
    for (const [h, k] of HORIZONS) this.at(T + h, () => { fl[k] = midOf(this.w.foreign(m.id)); });
    const fid = ++this.fseq;
    this.deliver(T, () => [
      this.acctEvent({ k: 'fill', o: this.so(o), fillId: `sim-f${fid}`, size: Math.round(x * SIZE_SCALE), sizeScale: SIZE_SCALE }),
      this.w.bookEvent(o.marketId),
    ]);
  }
}

/** Displayed size of a YES-space level. */
export function sizeAt(b: Book, side: 'bid' | 'ask', price: number): number {
  return (side === 'bid' ? b.bids : b.asks).find((l) => l.price === price)?.size ?? 0;
}
