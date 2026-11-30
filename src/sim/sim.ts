// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
// Simulator: recorded updates go through the SAME machine; its orders reach a simulated venue
// after a seeded random delay and fill against the recorded book as of arrival time:
//   - displayed size only, prices no worse than the limit; FAK fills what is there, FOK all or nothing, GTC/GTD rest
//     in a simulated own-order book and fill when the recorded book crosses them (no queue model);
//   - liquidity we took is removed from the historical book until the venue changes that level ('change': the
//     recorded size at that price differs from when we took it, or the level is gone) or, with 'episode', until the
//     level disappears (a size change then only adds what exceeds what we took);
//   - the machine sees the recorded book minus what we took, and our fills / cancels / rejects as account updates
//     one more delay after arrival. Positions settle on the recorded result.
// Same seed + same data + same config = same output.
import type { Action } from '../core/events.ts';
import type { TradingMachine } from '../sm/machine.ts';
import { DEFAULT_STATE, SLOT, type Lv, type Side, type Update } from '../sm/state.ts';
import { comp, deci } from '../sm/math.ts';
import { FillBook, type Top } from './book.ts';
export type { Top } from './book.ts';

type Place = Extract<Action, { type: 'place' }>;
export interface SimConfig {
  latencyMs: number; jitterMs: number; seed: number; // delay = latencyMs + jitterMs * U(0,1), each way
  // Predeclared fixed outbound transport delay for places AND cancels, snapshotted at construction.
  // Must be a finite nonnegative number; unset keeps seeded latency/jitter. Return-path delay is unchanged.
  // An overridden outbound delay still consumes its seeded draw, preserving draw positions for the same actions.
  arrivalDelayMs?: number;
  consume: 'change' | 'episode'; fee: (side: Side, price: number, size: number) => number; to?: number;
  // A model of a counterparty that reacts to being hit: the side we took is emptied pullAfterMs (default 70) later and
  // comes back pullMs later. pullMs > 0 makes that side unfillable for our orders for that long. Off by default.
  pullMs?: number; pullAfterMs?: number;
  // Stock cycles: the venue holds a taker order this long before matching it (observed on Agara: status
  // TAKE_ORDER_DELAY, resolved ~120 ms later); an order that cannot cross on arrival is refused at once. 0 / unset = no hold.
  takerDelayMs?: number;
  // true = the hold applies to every symbol, crypto cycles included (Agara was observed to hold crossing crypto orders too).
  takerDelayCrypto?: boolean;
  batchSameMs?: boolean; // decide once per timestamp (after its last update)
  // Warm-up boundary: updates before this time build State and the venue books but the machine makes NO decisions, so a
  // scored period never starts cold (books, references and realised vol already initialised from earlier data).
  scoreFrom?: number;
}

/** A crypto price symbol: it starts with one of `prefixes` (default StateConfig.cryptoSymPrefixes: Agara's 'Crypto.*'
 * and 'X:*'); stocks are everything else. The Simulator uses its machine's State config, which a venue
 * adapter sets in stateDefaults(). */
export const isCryptoSym = (sym: string, prefixes: readonly string[] = DEFAULT_STATE.cryptoSymPrefixes): boolean => prefixes.some((p) => sym.startsWith(p));
export interface SimOrder { cid: string; tag: string; cond: string; series: string; side: Side; up: boolean; price: number; size: number; tif: string; tDec: number; tArr: number; fair: number | null; leftS: number; phase: string; bookDec: Top; filled: number; end: string }
export interface SimFill { cid: string; tag: string; cond: string; series: string; up: boolean; side: Side; price: number; size: number; fee: number; tDec: number; tArr: number; leftS: number; phase: string; fair: number | null; bookDec: Top; bookArr: Top; mid1: number | null; mid5: number | null; mid30: number | null; settle: number | null; pnl: number | null }
interface VCycle { cond: string; up: string; down: string; series: string; sym: string; refAt: number; obsAt: number; outcome: 'Up' | 'Down' | null; booked: boolean }
interface Item { t: number; seq: number; run: () => void }

export function rng(seed: number): () => number { // mulberry32
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

export function phaseOf(refAt: number, obsAt: number, t: number): string {
  const left = obsAt - t;
  return t < refAt ? 'pre' : left <= 10_000 ? 'last10' : left <= 60_000 ? 'last60' : left <= (obsAt - refAt) / 2 ? 'mid' : 'early';
}

export class Simulator {
  readonly orders: SimOrder[] = [];
  readonly fills: SimFill[] = [];
  readonly cycles = new Map<string, VCycle>();
  private tokens = new Map<string, string>();
  private books = new Map<string, FillBook>();
  private resting = new Map<string, { a: Place; o: SimOrder }>();
  private byCid = new Map<string, SimOrder>();
  private pulled = new Map<string, [number, number]>(); // cond + Up-space side -> [from, until]
  private queue: Item[] = [];
  private seq = 0;
  private rand: () => number;
  private readonly arrivalDelayMs: number | undefined;

  readonly machine: TradingMachine;
  readonly cfg: SimConfig;
  constructor(machine: TradingMachine, cfg: SimConfig) {
    const arrivalDelayMs = cfg.arrivalDelayMs;
    if (arrivalDelayMs !== undefined && (typeof arrivalDelayMs !== 'number' || !Number.isFinite(arrivalDelayMs) || arrivalDelayMs < 0)) {
      throw new RangeError('arrivalDelayMs must be a finite nonnegative number');
    }
    this.arrivalDelayMs = arrivalDelayMs;
    this.machine = machine; this.cfg = cfg; this.rand = rng(cfg.seed);
  }

  run(updates: Iterable<Update>): void {
    let prev: Update | null = null;
    const warm = (u: Update) => this.cfg.scoreFrom !== undefined && u.t < this.cfg.scoreFrom;
    const go = (u: Update, decide: boolean) => { this.drain(u.t); this.feed(this.record(u), decide && !warm(u)); };
    for (const u of updates) {
      if (this.cfg.to !== undefined && u.t > this.cfg.to) break;
      if (prev) go(prev, !(this.cfg.batchSameMs && u.t === prev.t));
      prev = u;
    }
    if (prev) go(prev, true);
    if (prev) this.drain(prev.t + 1e-6); // nothing is invented after the data ends: later arrivals and marks stay unset
  }

  private delay(): number { return this.cfg.latencyMs + this.cfg.jitterMs * this.rand(); }
  private outboundDelay(): number {
    const sampled = this.delay(); // consume the usual outbound draw even when its value is overridden
    return this.arrivalDelayMs ?? sampled;
  }
  private at(t: number, run: () => void): void {
    const it = { t, seq: this.seq++, run };
    let i = this.queue.length;
    while (i > 0 && (this.queue[i - 1].t > t || (this.queue[i - 1].t === t && this.queue[i - 1].seq > it.seq))) i--;
    this.queue.splice(i, 0, it);
  }
  /** Run scheduled venue events strictly before `t` (the recorded book at time T includes rows stamped T). */
  private drain(t: number): void { while (this.queue.length && this.queue[0].t < t) this.queue.shift()!.run(); }

  private feed(u: Update | null, decide = true): void {
    if (!u) return;
    for (const a of this.machine.step(u, decide)) this.act(a, u.t);
  }

  /** Venue side of a recorded update; returns what the machine should see. */
  private record(u: Update): Update | null {
    if ((u.u === 'conn' || u.u === 'gap') && u.src === 'acct') return null; // the simulator is the account stream
    if (u.u === 'resync' || u.u === 'hash' || u.u === 'terminal' || (u.u === 'ctl' && u.op !== 'kill')) return null; // recorded order traffic is not ours
    if (u.u === 'cycle') {
      if (!this.cycles.has(u.cond)) this.cycles.set(u.cond, { cond: u.cond, up: u.up, down: u.down, series: u.series, sym: u.sym, refAt: u.refAt, obsAt: u.obsAt, outcome: null, booked: false });
      this.tokens.set(u.up, u.cond); this.tokens.set(u.down, u.cond);
    } else if (u.u === 'result') {
      const c = this.cycles.get(u.cond);
      const o = u.outcome ?? (u.winner === c?.up ? 'Up' : u.winner === c?.down ? 'Down' : null);
      if (c && o && !c.outcome) { c.outcome = o; for (const f of this.fills) if (f.cond === u.cond) this.settle(f, c); }
    } else if (['fill', 'accepted', 'cancelled', 'rejected', 'ack'].includes(u.u)) {
      return null; // recorded account traffic is not ours: the simulator is the account stream
    } else if ((u.u === 'gap' || (u.u === 'conn' && !u.up)) && u.src === SLOT.venue) {
      const tok = u.u === 'gap' ? u.token : undefined;
      for (const [cond, b] of this.books) if (!tok || this.tokens.get(tok) === cond) b.invalidate();
    } else if (u.u === 'book') {
      const cond = this.tokens.get(u.token), c = cond ? this.cycles.get(cond) : undefined;
      if (!c) return u;
      const b = this.book(c.cond);
      b.apply(u.snap, u.bids, u.asks, u.token === c.down);
      c.booked = true;
      for (const { a, o } of [...this.resting.values()]) if (o.cond === c.cond) this.cross(a, o, u.t);
      return b.known ? this.view(c, u.t) : { t: u.t, u: 'gap', src: SLOT.venue, token: c.up }; // a delta after a gap is not a book
    }
    return u;
  }

  private book(cond: string): FillBook { let b = this.books.get(cond); if (!b) this.books.set(cond, (b = new FillBook(this.cfg.consume))); return b; }

  /** The recorded Up book minus what we took, as a snapshot for the machine. */
  private view(c: VCycle, t: number): Update {
    const v = this.book(c.cond).view();
    return { t, u: 'book', token: c.up, snap: true, bids: v.bids, asks: v.asks };
  }
  private top(cond: string, raw: boolean): Top {
    const b = this.books.get(cond);
    return b ? b.top(raw) : { bid: null, bidSz: 0, ask: null, askSz: 0 };
  }
  private mid(cond: string, up: boolean): number | null {
    const t = this.top(cond, true);
    return t.bid === null || t.ask === null ? null : up ? (t.bid + t.ask) / 2 : 100 - (t.bid + t.ask) / 2;
  }

  private act(a: Action, t: number): void {
    if (a.type === 'cancel') {
      const T = t + this.outboundDelay();
      this.at(T, () => {
        const r = this.resting.get(a.cid);
        if (!r) return;
        this.resting.delete(a.cid); r.o.end = 'cancelled';
        this.deliver(T, [{ t: 0, u: 'cancelled', cid: a.cid, reason: 'user_cancel' }]);
      });
      return;
    }
    const cond = this.tokens.get(a.token) ?? a.market, c = this.cycles.get(cond);
    const st = this.machine.st, bb = st.bestBid(cond), ba = st.bestAsk(cond);
    const o: SimOrder = { cid: a.cid, tag: a.tag, cond, series: c?.series ?? '', side: a.side, up: c?.up === a.token, price: a.price, size: a.size, tif: a.tif, tDec: t, tArr: NaN, fair: this.machine.meta.get(a.cid)?.fair ?? null, leftS: c ? (c.obsAt - t) / 1000 : NaN, phase: c ? phaseOf(c.refAt, c.obsAt, t) : '', bookDec: { bid: bb?.[0] ?? null, bidSz: bb?.[1] ?? 0, ask: ba?.[0] ?? null, askSz: ba?.[1] ?? 0 }, filled: 0, end: 'pending' };
    this.orders.push(o); this.byCid.set(a.cid, o);
    const T = t + this.outboundDelay();
    this.at(T, () => this.arrive(a, o, T));
  }

  private arrive(a: Place, o: SimOrder, T: number, held = false): void {
    const c = this.cycles.get(o.cond);
    o.tArr = T;
    if (!c || c.outcome || T >= c.obsAt) { o.end = 'market_closed'; return this.deliver(T, [{ t: 0, u: 'rejected', cid: a.cid, reason: 'market_closed' }]); }
    const sideKey = `${c.cond}:${(a.side === 'BUY') === o.up ? 'asks' : 'bids'}`, pw = this.pulled.get(sideKey);
    const unknown = !this.book(c.cond).known; // no baseline since a gap/reset: unverifiable, never filled
    const m = unknown || (pw && T >= pw[0] && T < pw[1]) ? [] : this.match(a, o, c);
    // the hold starts only for an order that can cross what is really available now; it is matched again when the hold
    // ends. It applies to ANY crossing order (FAK/FOK/GTC/GTD) except post-only, which never takes and is refused at once.
    const hold = this.cfg.takerDelayMs ?? 0;
    if (!held && hold > 0 && m.length && !a.postOnly && (this.cfg.takerDelayCrypto || !this.machine.st.isCryptoSym(c.sym))) return void this.at(T + hold, () => this.arrive(a, o, T + hold, true));
    if (unknown && a.tif !== 'GTC' && a.tif !== 'GTD') { o.end = 'book_unknown'; return this.deliver(T, [{ t: 0, u: 'cancelled', cid: a.cid, reason: 'book_unknown' }]); }
    if (m.length && (this.cfg.pullMs ?? 0) > 0) { const from = T + (this.cfg.pullAfterMs ?? 70); this.pulled.set(sideKey, [from, from + this.cfg.pullMs!]); }
    if (a.postOnly && m.length) { o.end = 'post_only'; return this.deliver(T, [{ t: 0, u: 'rejected', cid: a.cid, reason: 'post_only_would_cross' }]); }
    const total = m.reduce((s, [, x]) => s + x, 0);
    if (a.tif === 'FOK' && total < a.size - 1e-9) { o.end = 'fok_unfilled'; return this.deliver(T, [{ t: 0, u: 'cancelled', cid: a.cid, reason: 'fok_unfilled' }]); }
    const ups = this.commit(a, o, c, m, T);
    if (o.filled < a.size - 1e-9) {
      if (a.tif === 'GTC' || a.tif === 'GTD') { this.resting.set(a.cid, { a, o }); ups.push({ t: 0, u: 'accepted', cid: a.cid, remaining: a.size - o.filled }); o.end = 'resting'; }
      else { ups.push({ t: 0, u: 'cancelled', cid: a.cid, reason: 'unfilled_remainder' }); o.end = o.filled > 0 ? 'partial' : 'unfilled'; }
    } else o.end = 'filled';
    this.deliver(T, ups);
  }

  /** Levels (Up space) this order can take now: [price, shares]. */
  private match(a: Place, o: SimOrder, c: VCycle): Lv[] { return this.book(c.cond).match(a.side, o.up, a.price, a.size - o.filled); }

  private commit(a: Place, o: SimOrder, c: VCycle, m: Lv[], T: number): Update[] {
    const bookArr = this.top(c.cond, true);
    this.book(c.cond).take(a.side, o.up, m);
    const ups: Update[] = [];
    for (const [p, x] of m) {
      const price = o.up ? deci(p) : comp(p), fee = this.cfg.fee(a.side, price, x);
      o.filled += x;
      const f: SimFill = { cid: a.cid, tag: a.tag, cond: c.cond, series: c.series, up: o.up, side: a.side, price, size: x, fee, tDec: o.tDec, tArr: T, leftS: o.leftS, phase: o.phase, fair: o.fair, bookDec: o.bookDec, bookArr, mid1: null, mid5: null, mid30: null, settle: null, pnl: null };
      this.fills.push(f);
      for (const [h, key] of [[1000, 'mid1'], [5000, 'mid5'], [30_000, 'mid30']] as const) this.at(T + h, () => { f[key] = this.mid(c.cond, o.up); });
      ups.push({ t: 0, u: 'fill', cid: a.cid, token: a.token, side: a.side, price, size: x, fee });
    }
    if (m.length) ups.unshift({ t: 0, u: 'book', token: c.up, snap: true, bids: [], asks: [] }); // placeholder: the view is built at delivery
    return ups;
  }

  /** A resting order the recorded book now crosses. */
  private cross(a: Place, o: SimOrder, t: number): void {
    const c = this.cycles.get(o.cond)!;
    if (c.outcome || t >= c.obsAt) return;
    const m = this.match(a, o, c);
    if (!m.length) return;
    const ups = this.commit(a, o, c, m, t);
    if (o.filled >= a.size - 1e-9) { this.resting.delete(a.cid); o.end = 'filled'; }
    this.deliver(t, ups);
  }

  /** Account updates reach the machine one more delay after the venue event. */
  private deliver(t: number, ups: Update[]): void {
    const when = t + this.delay();
    this.at(when, () => {
      for (const u of ups) {
        const c = u.u === 'book' ? this.cycles.get(this.tokens.get(u.token) ?? '') : undefined;
        this.feed(c ? this.view(c, when) : ({ ...u, t: when } as Update)); // the book as it is at delivery, not at the fill
      }
    });
  }

  private settle(f: SimFill, c: VCycle): void {
    f.settle = (c.outcome === 'Up') === f.up ? 1 : 0;
    f.pnl = ((f.side === 'BUY' ? 1 : -1) * (100 * f.settle - f.price) * f.size) / 100 - f.fee;
  }
}
