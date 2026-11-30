// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
// Machine 1: market state. Two layers so raw capture logs and the old recorder rows both work:
//   Decoder.decode(e: Event) -> Update[]   raw log events -> normalized updates (legacy.ts does the same for recorder rows)
//   State.apply(u: Update)                 books, cycles, prices, own orders, positions, cash, feed health
// Pure and synchronous; time only from `u.t`. Prices are integer cents of the named token (Up books are kept in Up
// space: a Down-token level at q is an Up level at 100 - q), sizes are shares.
//
// Own orders on a SHARED account (a market-maker process may trade on the same account): the decoder learns each order's
// EIP-712 hash from our own logged placement body before it is sent, and the venue id from the placement reply, a
// by-hash lookup or the account stream. Account events are attributed by hash first, then by venue id; anything it
// cannot attribute (the other process's fills, accepts, cancels) is dropped, so it never touches our positions or P&L.
import type { Action, Event, Tif } from '../core/events.ts';
import { decodeFrame, parseJsonLossless } from '../exchange/frames.ts';
import { parsePythPayload } from '../exchange/prices.ts';
import { classifyCancel, classifyLookup, classifyPlace, hashInUrl, idInUrl, reqKind, type ReqKind } from './acct.ts';
import { comp, deci } from './math.ts';

export type Src = 'agara' | 'acct' | 'pyth' | 'bybit' | 'stk-bybit' | 'stk-binance';
/**
 * The core feed slots by ROLE. The string values are historical (Agara was the first venue: its book feed was 'agara',
 * its settlement relay Pyth, its lead Bybit) and are kept because logs and tests use them. A venue adapter maps
 * its connections onto these roles; new code and adapters write `SLOT.venue`, never the literal 'agara'.
 *   venue       the prediction-market book feed (books, trades, cycles)     -> 'agara'
 *   account     our own account stream (fills, order states)                -> 'acct'
 *   settlement  the reference feed a cycle settles on                       -> 'pyth'
 *   lead        the fast exchange price that leads the settlement feed      -> 'bybit'
 */
export const SLOT = { venue: 'agara', account: 'acct', settlement: 'pyth', lead: 'bybit' } as const satisfies Record<string, Src>;
export type Side = 'BUY' | 'SELL';
export type Lv = [price: number, size: number];
export type Meta = Record<string, number>;

export type Update = { t: number } & (
  | { u: 'cycle'; cond: string; up: string; down: string; series: string; sym: string; refAt: number; obsAt: number }
  | { u: 'ref'; cond: string; ref: number }
  | { u: 'result'; cond: string; outcome?: 'Up' | 'Down'; winner?: string } // outcome, or the winning token id
  | { u: 'book'; token: string; snap: boolean; bids: Lv[]; asks: Lv[] } // token's own price space; size 0 removes a level
  | { u: 'trade'; cond: string; price: number; size: number }
  | { u: 'px'; sym: string; p: number; pt: number } // Pyth relay (settlement feed)
  | { u: 'bybit'; sym: string; b: number; a: number; ts?: number } // ts: the exchange's own time (stock perpetuals only)
  | { u: 'tick'; sym: string } // a crypto exchange frame that left the top of book unchanged: only its arrival time counts (feed liveness)
  | { u: 'conn'; src: Src; up: boolean }
  | { u: 'gap'; src: Src; token?: string } // data lost: books (or one book) unknown until the next snapshot
  | { u: 'ack'; cid: string; oid: string; status?: string; terminal?: boolean } // the venue has the order (terminal: already done)
  | { u: 'hash'; cid: string; hash: string } // our placement's order hash, known before it is sent
  | { u: 'accepted'; cid?: string; oid?: string; remaining: number }
  | { u: 'fill'; cid?: string; oid?: string; fillId?: string; token: string; side: Side; price: number; size: number; fee: number; liq?: 'maker' | 'taker' } // liq: our liquidity role, when the venue reports it
  | { u: 'cancelled'; cid?: string; oid?: string; reason: string; remaining?: number } // remaining: unfilled shares per the venue
  | { u: 'rejected'; cid?: string; oid?: string; reason: string }
  | { u: 'terminal'; cid: string; status: string } // REST says the order is done; closed after termSettleMs (late fills)
  | { u: 'resync'; what: 'orders'; reqT: number; scope: string[]; rows: { oid: string; hash: string | null; token: string; remaining: number }[] } // scope: token ids asked about
  | { u: 'resync'; what: 'positions'; reqT: number; scope: string[]; rows: { token: string; shares: number }[] } // scope: condition ids asked about
  | { u: 'ctl'; op: 'kill' | 'unresolved' | 'cancel_unresolved'; why?: string; cid?: string } // operator / edge control input
  | { u: 'sent'; a: Action; meta?: Meta } // our own action, applied by the machine when it emits it
  | { u: 'timer' }
);

export interface Cycle { cond: string; up: string; down: string; series: string; sym: string; refAt: number; obsAt: number; ref: number | null; refT: number; outcome: 'Up' | 'Down' | null; firstBookT: number | null; refOfficial?: boolean }
export interface Book { bids: Map<number, number>; asks: Map<number, number>; t: number; known: boolean; mids: [number, number][] }
export interface PxLast { t: number; pt: number; p: number; sig: number; basis: number; bt: number } // bt: when the basis was last calibrated
interface PxSeries { p: number[]; pt: number[]; r2: number[]; last: PxLast | null; byPt: Map<number, [number, number]>; sec: Map<number, number> }
export interface Order { cid: string; oid?: string; hash?: string; cond: string; token: string; side: Side; price: number; size: number; filled: number; tif: Tif; tag: string; meta?: Meta; live: boolean; sentT: number; cancelSent: boolean; acked: boolean; termAt?: number; termStatus?: string }
export interface FillRec { t: number; cid?: string; oid?: string; cond: string; token: string; side: Side; price: number; size: number; fee: number; tag: string; meta?: Meta }

export interface StateConfig {
  bybitOf: Record<string, string>; // Pyth symbol -> Bybit symbol (crypto only)
  lead: 'bybit' | 'binance-fut'; // which exchange feed drives the fast price (same symbols); the other one is ignored
  // Stock cycles: Pyth symbol -> '<connection>:<instrument>' of the crypto-venue perpetual that leads the venue's
  // once-a-second price relay. Used for CHANGES only, through the running relay/perp ratio.
  // Empty by default: a stock without an entry is priced from the relay alone. A configured stock is priced ONLY while
  // its perpetual quote is valid (leadMid) and the ratio is fresh; it never falls back to the relay silently.
  stockLead: Record<string, string>;
  stockBasisAlpha: number; // weight of each relay print in the relay/perp ratio of a stock (1 = the last print alone)
  stockLeadLagMs: number; // the ratio pairs a relay print with the perpetual this long before the print arrived
  stockRebaseBp: number; // a ratio this far from the running one replaces it (session open, lunch resume, a perp gap)
  stockBasisMaxAgeMs: number; // no stock fair value when the ratio was last calibrated longer ago than this
  stockLeadMaxAgeMs: number; stockLeadMaxSpreadBp: number; stockLeadMaxDelayMs: number; // a usable perp quote: recent, tight, delivered promptly
  graceMs: number; // a feed counts as blind until this long after it reconnects
  volN: number; volH: number; volMin: number; basisAlpha: number; // realised vol and Pyth/Bybit basis
  termSettleMs: number; // after REST reports an order done, wait this long for its last fills on the stream
  restLagMs: number; // REST positions can lag the stream by this much (a position mismatch inside it is not one)
  priceTick: number; // contract-price granularity in cents: 1 = whole-cent (Agara); 0.1 = a venue with deci-cent ticks
  // Who owns a cycle's reference line. 'first' (Agara): the first of the relay print at reference_at and the venue's
  // published reference. 'official': ONLY the venue's published reference ({u:'ref'}); a relay print never claims it,
  // and an official reference replaces any provisional one (for a venue whose line is an average, not a print).
  refAuthority: 'first' | 'official';
  // Venue order rules the risk gate enforces (a venue adapter fills them from its capability table, stateDefaults()):
  sizeStep: number; // share increment of an order (0.01 = Agara)
  minPrice: number | null; // lowest order price in cents; null = priceTick
  maxPrice: number | null; // highest order price in cents; null = 100 - priceTick
  // Which cycle price symbols are crypto (the simulator's taker hold rule, src/sim/sim.ts isCryptoSym). A symbol is
  // crypto when it starts with one of these. The default covers Agara ('Crypto.*') and the 'X:*' prefix.
  cryptoSymPrefixes: string[];
}
export const DEFAULT_STATE: StateConfig = {
  bybitOf: { 'Crypto.BTC/USD': 'BTCUSDT', 'Crypto.ETH/USD': 'ETHUSDT', 'Crypto.SOL/USD': 'SOLUSDT' },
  lead: 'bybit',
  stockLead: {},
  stockBasisAlpha: 0.3, stockLeadLagMs: 250, stockRebaseBp: 20, stockBasisMaxAgeMs: 60_000,
  stockLeadMaxAgeMs: 5000, stockLeadMaxSpreadBp: 20, stockLeadMaxDelayMs: 2000,
  graceMs: 500, volN: 600, volH: 10, volMin: 60, basisAlpha: 1 / 60, termSettleMs: 3000, restLagMs: 35_000,
  priceTick: 1, refAuthority: 'first',
  sizeStep: 0.01, minPrice: null, maxPrice: null, cryptoSymPrefixes: ['Crypto.', 'X:'],
};

/** Example stock-to-perpetual lead map: a config opts in with `state.stockLead`. */
export const STOCK_LEADS: Record<string, string> = {
  'Equity.US.NVDA/USD': 'stk-bybit:NVDAUSDT', 'Equity.US.SKHY/USD': 'stk-bybit:SKHYUSDT', 'Equity.US.AAPL/USD': 'stk-bybit:AAPLUSDT',
  'Equity.HK.2513/HKD': 'stk-binance:ZHIPUUSDT', 'Equity.HK.0100/HKD': 'stk-binance:MINIMAXUSDT',
};

const sortedLevels = (m: Map<number, number>, desc: boolean): Lv[] => [...m.entries()].sort((a, b) => (desc ? b[0] - a[0] : a[0] - b[0]));

export class State {
  readonly cfg: StateConfig;
  /** Size factor set by the trading machine's trailing protection (1, 0.5 or 0.25): strategies size orders by it. */
  sizeScale = 1;
  /** Extra reconciliation guards enabled only by a trading machine with finite trailing protection. */
  strictReserves = false;
  cycles = new Map<string, Cycle>();
  tokenCond = new Map<string, string>();
  books = new Map<string, Book>(); // by condition id, Up space
  px = new Map<string, PxSeries>();
  // Fast exchange quotes by symbol. mids: [receive time, mid] at each change of the top (5 s). frames (crypto only):
  // [receive time, mid] at EVERY frame, changed or not, for the last FRAME_KEEP_MS: when the quote was last seen alive.
  bybit = new Map<string, { b: number; a: number; mid: number; t: number; mids: [number, number][]; frames: [number, number][]; late?: boolean }>();
  feeds: Record<Src, { down: boolean; upAt: number }> = { agara: { down: false, upAt: -Infinity }, acct: { down: false, upAt: -Infinity }, pyth: { down: false, upAt: -Infinity }, bybit: { down: false, upAt: -Infinity }, 'stk-bybit': { down: false, upAt: -Infinity }, 'stk-binance': { down: false, upAt: -Infinity } };
  private leads = new Map<string, { src: Src; key: string; stock: boolean }>(); // Pyth symbol -> its fast feed
  orders = new Map<string, Order>();
  oidCid = new Map<string, string>();
  closed = new Map<string, Order>(); // recently finished own orders, by cid: late fills are still attributed to them
  orphanBy = new Map<string, string[]>(); // token -> venue ids of open orders there that are not ours (e.g. left by an earlier run)
  posMismatch = new Map<string, { rest: number; own: number }>(); // token -> REST shares differ from our own fills
  orderSyncT = new Map<string, number>(); // token -> request time of the last REST open-orders snapshot that covered it
  posSyncT = new Map<string, number>(); // cond -> request time of the last REST positions snapshot that covered it
  reserve = new Map<string, number>(); // cond -> USD the venue says executed beyond the fills we saw (+ unfinished orders of an earlier run); at risk until settled
  private orderReserve = new Map<string, { cond: string; shares: number; price: number; charged: boolean }>(); // cid -> the per-order part (late fills consume it)
  lastFillT = new Map<string, number>(); // cond -> time of our last fill there
  ctlKill: string | null = null; // kill switch / shutdown seen
  unresolved: string | null = null; // the edge gave up resolving an order (or a cancel): its outcome is unknown
  private seenFills = new Set<string>(); // venue fill ids (a reconnect can replay account events)
  private early = new Map<string, { t: number; u: Update }[]>(); // account events that beat the placement ack, by venue order id
  positions = new Map<string, number>(); // token -> shares
  cash = 0; fees = 0;
  cost = new Map<string, number>(); // cond -> premium paid minus sale proceeds (dollars at risk), until settled
  realized = new Map<string, number>(); // cond -> settled P&L
  lastSent = new Map<string, number>(); // cond -> time of our last place
  lastDone = new Map<string, number>(); // cond -> time our last order there resolved
  sentTimes: number[] = []; // places and cancels, last 60 s
  ackMs: [number, number][] = []; // (time, first response latency)
  fills: FillRec[] = [];
  lastReject: { t: number; reason: string } | null = null;
  now = 0;

  constructor(cfg: Partial<StateConfig> = {}) {
    this.cfg = { ...DEFAULT_STATE, ...cfg };
    for (const [sym, key] of Object.entries(this.cfg.stockLead)) this.leads.set(sym, { src: key.slice(0, key.indexOf(':')) as Src, key, stock: true });
    for (const [sym, key] of Object.entries(this.cfg.bybitOf)) this.leads.set(sym, { src: 'bybit', key, stock: false });
  }

  // ── queries ──
  /** The fast exchange feed of a price symbol (crypto: Bybit; some stocks: a perpetual), with its key in `bybit`. */
  leadOf(sym: string): { src: Src; key: string; stock: boolean } | undefined { return this.leads.get(sym); }
  /** The price symbol has a crypto lead in `bybitOf` (what risk.cryptoOnly / stocksOnly mean; the venue sets the map). */
  hasLead(sym: string): boolean { return !!this.cfg.bybitOf[sym]; }
  /** The price symbol counts as crypto for the simulator's taker-hold rule (`cryptoSymPrefixes`). */
  isCryptoSym(sym: string): boolean { return this.cfg.cryptoSymPrefixes.some((p) => sym.startsWith(p)); }
  /** The perpetual mid of a stock lead when it can be trusted at `now`, else NaN: its connection is up, the quote
   * arrived on this connection, promptly (exchange time), recently, and its own spread is tight. */
  leadMid(ld: { src: Src; key: string }, now = this.now): number {
    const q = this.bybit.get(ld.key), c = this.cfg;
    if (!q || q.late || this.blind(ld.src, now) || now - q.t > c.stockLeadMaxAgeMs || !(q.mid > 0) || (1e4 * (q.a - q.b)) / q.mid > c.stockLeadMaxSpreadBp) return NaN;
    return q.mid;
  }
  blind(src: Src, now = this.now): boolean { const f = this.feeds[src]; return f.down || now < f.upAt + this.cfg.graceMs; }
  bestBid(cond: string): Lv | null { return best(this.books.get(cond)?.bids, true); }
  bestAsk(cond: string): Lv | null { return best(this.books.get(cond)?.asks, false); }
  levels(cond: string, side: 'bids' | 'asks'): Lv[] { const b = this.books.get(cond); return b ? sortedLevels(b[side], side === 'bids') : []; }
  mid(cond: string): number { const b = this.bestBid(cond), a = this.bestAsk(cond); return b && a ? (b[0] + a[0]) / 2 : NaN; }
  pxLast(sym: string): PxLast | null { return this.px.get(sym)?.last ?? null; }
  pxSecond(sym: string, sec: number): number | undefined { return this.px.get(sym)?.sec.get(sec); }
  pendingUsd(cond: string): number { let s = 0; for (const o of this.orders.values()) if (o.cond === cond && o.side === 'BUY') s += (o.price * (o.size - o.filled)) / 100; return s; }
  busy(cond: string): boolean { for (const o of this.orders.values()) if (o.cond === cond && (!o.live || o.cancelSent || o.tif === 'FAK' || o.tif === 'FOK')) return true; return false; }
  isUp(token: string): boolean { const c = this.cycles.get(this.tokenCond.get(token) ?? ''); return !!c && c.up === token; }
  /** The account stream is up (past its grace) and our orders and positions were re-read from REST since it came up. */
  synced(now = this.now): boolean { return !this.blind('acct', now); }
  /** This cycle's tokens and positions were re-read from REST since the account stream last came up. */
  condSynced(cond: string, now = this.now): boolean {
    const c = this.cycles.get(cond), up = this.feeds.acct.upAt;
    return !!c && !this.blind('acct', now) && (this.orderSyncT.get(c.up) ?? -Infinity) >= up && (this.orderSyncT.get(c.down) ?? -Infinity) >= up && (this.posSyncT.get(cond) ?? -Infinity) >= up;
  }
  get orphans(): string[] { return [...this.orphanBy.values()].flat().sort(); }
  /** Put back the open positions of an earlier run (cost basis and shares), so its exposure still counts. */
  restore(rows: { cond: string; up: string; down: string; series: string; sym: string; refAt: number; obsAt: number; cost: number; reserve?: number; positions: Record<string, number> }[], t: number): void {
    for (const r of rows) {
      this.apply({ t, u: 'cycle', cond: r.cond, up: r.up, down: r.down, series: r.series, sym: r.sym, refAt: r.refAt, obsAt: r.obsAt });
      this.cost.set(r.cond, (this.cost.get(r.cond) ?? 0) + r.cost);
      if (r.reserve) {
        this.reserve.set(r.cond, (this.reserve.get(r.cond) ?? 0) + r.reserve);
        // Aggregate restart reserves do not retain old hashes/fill identities; require reconciliation.
        if (this.strictReserves) this.unresolved ??= `restored_execution_unknown:${r.cond}`;
      }
      for (const [tk, sh] of Object.entries(r.positions)) this.positions.set(tk, (this.positions.get(tk) ?? 0) + sh);
    }
  }
  /** Open positions to persist (see restore). */
  openRows(): { cond: string; up: string; down: string; series: string; sym: string; refAt: number; obsAt: number; cost: number; reserve: number; positions: Record<string, number> }[] {
    const out = [];
    // an order still unfinished when we stop may yet fill: its notional is carried over as reserve (charged if never explained)
    for (const cond of [...new Set([...this.cost.keys(), ...this.reserve.keys(), ...[...this.orders.values()].map((o) => o.cond)])].sort()) {
      const c = this.cycles.get(cond);
      if (!c || c.outcome) continue;
      const reserve = (this.reserve.get(cond) ?? 0) + this.pendingUsd(cond);
      out.push({ cond, up: c.up, down: c.down, series: c.series, sym: c.sym, refAt: c.refAt, obsAt: c.obsAt, cost: this.cost.get(cond) ?? 0, reserve, positions: { [c.up]: this.positions.get(c.up) ?? 0, [c.down]: this.positions.get(c.down) ?? 0 } });
    }
    return out;
  }
  /** Our own P&L in USD from our own fills: settled cycles plus open positions marked at what the book would pay now
   * (Up shares at the best bid, Down shares at 100 - best ask; no book = worth 0). */
  ownPnl(): { realized: number; open: number } {
    let realized = 0, open = 0;
    for (const v of this.realized.values()) realized += v;
    for (const [cond, cost] of this.cost) {
      const c = this.cycles.get(cond);
      let value = 0;
      if (c) {
        const bb = this.bestBid(cond), ba = this.bestAsk(cond);
        value += (this.positions.get(c.up) ?? 0) * (bb ? bb[0] / 100 : 0);
        value += (this.positions.get(c.down) ?? 0) * (ba ? (100 - ba[0]) / 100 : 0);
      }
      open += value - cost;
    }
    return { realized, open };
  }

  // ── updates ──
  apply(u: Update): void {
    this.now = Math.max(this.now, u.t);
    if (u.u === 'tick') { const s = this.bybit.get(u.sym); if (s) pushFrame(s.frames, u.t, s.mid); return; } // liveness only: nothing else moves
    for (const o of this.orders.values()) {
      if (o.termAt === undefined || u.t < o.termAt + this.cfg.termSettleMs) continue;
      // REST says it filled, but the stream showed less: keep the missing part at risk until the cycle settles
      if (/^(FILLED|MATCHED)$/.test(o.termStatus ?? '')) {
        this.reserveMissing(o, o.size - o.filled);
        if (this.strictReserves && o.side === 'BUY' && o.filled < o.size - 1e-9) this.unresolved ??= `terminal_fill_unknown:${o.cid}`;
      }
      else if (o.side === 'BUY' && o.filled < o.size - 1e-9) {
        // CANCELLED/KILLED/etc do not imply zero execution. If a complete fill/cancel stream
        // event never arrived, keep the full possible premium and stop for reconciliation.
        this.reserveMissing(o, o.size - o.filled);
        this.unresolved ??= `terminal_fill_unknown:${o.cid}`;
      }
      this.done(o, u.t);
    }
    switch (u.u) {
      case 'cycle': {
        let c = this.cycles.get(u.cond);
        if (!c) { c = { cond: u.cond, up: u.up, down: u.down, series: u.series, sym: u.sym, refAt: u.refAt, obsAt: u.obsAt, ref: null, refT: Infinity, outcome: null, firstBookT: null }; this.cycles.set(u.cond, c); }
        this.tokenCond.set(u.up, u.cond); this.tokenCond.set(u.down, u.cond);
        if (this.cfg.refAuthority === 'first') { // Agara: the relay print at reference_at, if already seen
          const hit = this.px.get(u.sym)?.byPt.get(u.refAt);
          if (hit && c.ref === null) { c.ref = hit[0]; c.refT = Math.max(hit[1], u.t); }
        }
        return;
      }
      case 'ref': {
        const c = this.cycles.get(u.cond);
        if (!c) return;
        if (this.cfg.refAuthority === 'official') { // the published line is authoritative; keep its first receipt time
          if (!c.refOfficial || c.ref !== u.ref) { c.ref = u.ref; c.refT = u.t; c.refOfficial = true; }
        } else if (c.ref === null) { c.ref = u.ref; c.refT = u.t; }
        return;
      }
      case 'result': { const c = this.cycles.get(u.cond); const o = u.outcome ?? (u.winner === c?.up ? 'Up' : u.winner === c?.down ? 'Down' : undefined); return o ? this.settle(u.cond, o, u.t) : undefined; }
      case 'book': return this.applyBook(u);
      case 'px': return this.applyPx(u);
      case 'bybit': {
        const s = this.bybit.get(u.sym) ?? { b: 0, a: 0, mid: NaN, t: 0, mids: [], frames: [] };
        s.b = u.b; s.a = u.a; s.mid = (u.b + u.a) / 2; s.t = u.t; s.mids.push([u.t, s.mid]);
        if (u.ts === undefined) { while (s.mids.length && s.mids[0][0] < u.t - 5000) s.mids.shift(); pushFrame(s.frames, u.t, s.mid); }
        else { // a stock perpetual: keep one mid from before the window (midBefore), and flag a frame delivered late
          s.late = u.t - u.ts > this.cfg.stockLeadMaxDelayMs;
          while (s.mids.length > 1 && s.mids[1][0] < u.t - 5000) s.mids.shift();
        }
        this.bybit.set(u.sym, s);
        return;
      }
      case 'conn': { const f = this.feeds[u.src]; f.down = !u.up; if (u.up) f.upAt = u.t; else if (u.src === SLOT.venue) this.clearBooks(); this.dropLead(u.src); this.dropFrames(u.src); return; }
      case 'gap': {
        if (u.src === SLOT.venue) { if (u.token) { const cond = this.tokenCond.get(u.token); if (cond) this.clearBook(cond, u.t); } else this.clearBooks(); return; }
        this.feeds[u.src].down = true;
        this.dropLead(u.src); this.dropFrames(u.src);
        return;
      }
      case 'hash': { const o = this.orders.get(u.cid); if (o) o.hash = u.hash; return; }
      case 'ack': {
        const o = this.orders.get(u.cid);
        if (!o) return;
        o.oid = u.oid; this.oidCid.set(u.oid, u.cid); this.firstResponse(o, u.t);
        if (u.terminal) { o.termAt ??= u.t; o.termStatus ??= u.status; }
        else if (u.status === 'OPEN' && (o.tif === 'GTC' || o.tif === 'GTD')) o.live = true; // the venue says it rests
        for (const { u: x } of this.early.get(u.oid) ?? []) {
          if (x.u === 'fill') { this.attributeEarlyFill(u.oid, o); o.filled += x.size; if (o.filled >= o.size - 1e-9) this.done(o, u.t); }
          else if (x.u === 'accepted') o.live = true;
          else this.done(o, u.t);
          if (!this.orders.has(o.cid)) break;
        }
        this.early.delete(u.oid);
        return;
      }
      case 'accepted': { const o = this.order(u); if (o) { o.live = true; this.firstResponse(o, u.t); if (u.oid && !o.oid) { o.oid = u.oid; this.oidCid.set(u.oid, o.cid); } } else if (!this.isClosed(u)) this.stash(u); return; }
      case 'fill': return this.applyFill(u);
      case 'cancelled': case 'rejected': {
        const o = this.order(u);
        if (u.u === 'rejected' && (o || !this.isClosed(u))) this.lastReject = { t: u.t, reason: u.reason };
        if (o) {
          this.firstResponse(o, u.t);
          if (u.u === 'cancelled' && u.remaining !== undefined) this.reserveMissing(o, o.size - u.remaining - o.filled); // fills we have not seen yet
          // A rejection is NOT proof of zero execution (the venue also rejects orders it had accepted, and its terminal
          // statuses are provisional): a charge made when the cycle resolved stays until a fill explains it.
          this.done(o, u.t);
        } else if (!this.isClosed(u)) this.stash(u); // a duplicate for a finished order is ignored
        return;
      }
      case 'terminal': { const o = this.orders.get(u.cid); if (o) { this.firstResponse(o, u.t); o.termAt ??= u.t; o.termStatus ??= u.status; } return; }
      case 'resync': return this.applyResync(u);
      case 'ctl': {
        if (u.op === 'kill') this.ctlKill ??= u.why ?? 'kill';
        else this.unresolved ??= `${u.op}:${u.cid ?? ''}`;
        return;
      }
      case 'sent': {
        const a = u.a;
        this.sentTimes.push(u.t);
        while (this.sentTimes.length && this.sentTimes[0] <= u.t - 60_000) this.sentTimes.shift();
        if (a.type === 'cancel') { const o = this.orders.get(a.cid); if (o) o.cancelSent = true; return; }
        const cond = this.tokenCond.get(a.token) ?? a.market;
        this.orders.set(a.cid, { cid: a.cid, cond, token: a.token, side: a.side, price: a.price, size: a.size, filled: 0, tif: a.tif, tag: a.tag, meta: u.meta, live: false, sentT: u.t, cancelSent: false, acked: false });
        this.lastSent.set(cond, u.t);
        return;
      }
      case 'trade': case 'timer': {
        for (const [oid, xs] of this.early) if (xs[0].t < u.t - 60_000) this.early.delete(oid); // never matched: not ours
        return;
      }
    }
  }

  private order(u: { cid?: string; oid?: string }): Order | undefined {
    const cid = u.cid ?? (u.oid ? this.oidCid.get(u.oid) : undefined);
    return cid ? this.orders.get(cid) : undefined;
  }
  private isClosed(u: { cid?: string; oid?: string }): boolean {
    const cid = u.cid ?? (u.oid ? this.oidCid.get(u.oid) : undefined);
    return !!cid && this.closed.has(cid);
  }
  private stash(u: Update): void {
    const oid = (u as { oid?: string }).oid;
    if (oid && !(u as { cid?: string }).cid) this.early.set(oid, [...(this.early.get(oid) ?? []), { t: u.t, u }]);
  }
  private firstResponse(o: Order, t: number): void {
    if (o.acked) return;
    o.acked = true; this.ackMs.push([t, t - o.sentT]);
    while (this.ackMs.length && this.ackMs[0][0] < t - 600_000) this.ackMs.shift();
  }
  private done(o: Order, t: number): void {
    this.orders.delete(o.cid); this.lastDone.set(o.cond, t);
    this.closed.set(o.cid, o); // keep the id mapping: a late fill or a duplicate event must still find it
    if (this.strictReserves && this.closed.size > 500) {
      // The identity must survive while a late fill can replace its reserved premium, even after settlement.
      for (const [cid, old] of this.closed) {
        if (this.orderReserve.has(cid)) continue;
        this.closed.delete(cid); if (old.oid) this.oidCid.delete(old.oid);
        break;
      }
    } else {
    if (this.closed.size > 500) { const first = this.closed.keys().next().value!; const old = this.closed.get(first)!; this.closed.delete(first); if (old.oid) this.oidCid.delete(old.oid); }
    }
  }
  /** The venue says `shares` of our BUY executed that no fill event has shown yet (or, on a cycle that resolved with
   * the order unfinished, may have): keep them at risk (as if lost) until their fills arrive (which consume this) or
   * the cycle settles (which charges what is left as a loss). SETS the order's unseen part to `shares`: calling it
   * again with the same number changes nothing, and a smaller number (a cancel that proves less executed) gives the
   * difference back. */
  private reserveMissing(o: Order, shares: number): void {
    if (o.side !== 'BUY') return;
    const prev = this.orderReserve.get(o.cid), d = Math.max(0, shares) - (prev?.shares ?? 0);
    if (Math.abs(d) <= 1e-9) return;
    const usd = (d * o.price) / 100, charged = prev ? prev.charged : !!this.cycles.get(o.cond)?.outcome;
    if (charged) this.realized.set(o.cond, (this.realized.get(o.cond) ?? 0) - usd);
    else { const v = (this.reserve.get(o.cond) ?? 0) + usd; if (v > 1e-9) this.reserve.set(o.cond, v); else this.reserve.delete(o.cond); }
    if (prev) { prev.shares += d; if (prev.shares <= 1e-9) this.orderReserve.delete(o.cid); }
    else this.orderReserve.set(o.cid, { cond: o.cond, shares: d, price: o.price, charged });
  }
  private consumeReserve(cid: string, size: number): void {
    const r = this.orderReserve.get(cid);
    if (!r) return;
    const x = Math.min(r.shares, size), usd = (x * r.price) / 100;
    r.shares -= x;
    if (r.charged) this.realized.set(r.cond, (this.realized.get(r.cond) ?? 0) + usd); // already charged at settlement: the real fill replaces it
    else { const v = (this.reserve.get(r.cond) ?? 0) - usd; if (v > 1e-9) this.reserve.set(r.cond, v); else this.reserve.delete(r.cond); }
    if (r.shares <= 1e-9) this.orderReserve.delete(cid);
  }

  /** Fills applied before the ack told us they were ours get their order's tag and meta afterwards. */
  private attributeEarlyFill(oid: string, o: Order): void {
    for (const f of this.fills) if (f.oid === oid && f.cid === undefined) { f.cid = o.cid; f.tag = o.tag; f.meta = o.meta; f.cond = o.cond; }
  }

  private applyFill(u: Extract<Update, { u: 'fill' }>): void {
    if (u.fillId) { if (this.seenFills.has(u.fillId)) return; this.seenFills.add(u.fillId); }
    const o = this.order(u);
    const late = o ? undefined : this.closed.get(u.cid ?? (u.oid ? this.oidCid.get(u.oid) ?? '' : ''));
    const rec = o ?? late;
    const cond = rec?.cond ?? this.tokenCond.get(u.token) ?? '';
    const sgn = u.side === 'BUY' ? 1 : -1, usd = (u.price * u.size) / 100;
    this.positions.set(u.token, (this.positions.get(u.token) ?? 0) + sgn * u.size);
    this.cash -= sgn * usd + u.fee; this.fees += u.fee;
    this.cost.set(cond, (this.cost.get(cond) ?? 0) + sgn * usd + u.fee);
    this.lastFillT.set(cond, u.t);
    this.fills.push({ t: u.t, cid: rec?.cid, oid: u.oid ?? rec?.oid, cond, token: u.token, side: u.side, price: u.price, size: u.size, fee: u.fee, tag: rec?.tag ?? '', meta: rec?.meta });
    if (o) { this.firstResponse(o, u.t); o.filled += u.size; this.consumeReserve(o.cid, u.size); if (o.filled >= o.size - 1e-9) this.done(o, u.t); } // the reserve exists only if the cycle resolved first (settle)
    else if (late) { late.filled += u.size; this.consumeReserve(late.cid, u.size); }
    else this.stash(u);
    const c = this.cycles.get(cond);
    if (c?.outcome) { const o2 = c.outcome; c.outcome = null; this.settle(cond, o2, u.t); } // a fill reported after the result
  }

  /** REST snapshot of our markets after the account stream (re)connected. Our own resting orders are confirmed live;
   * any other open order there is an orphan (we cannot prove it is ours, so we never cancel it, but we stop trading).
   * A REST position that differs from our own fills, with no fill of ours inside the REST lag, blocks that cycle. */
  private applyResync(u: Extract<Update, { u: 'resync' }>): void {
    if (u.what === 'orders') {
      const byHash = new Map<string, Order>(), closedHash = new Set<string>();
      for (const o of this.orders.values()) if (o.hash) byHash.set(o.hash, o);
      for (const o of this.closed.values()) if (o.hash) closedHash.add(o.hash);
      // only tokens this snapshot covered, and only if it is newer than what we already applied for them
      const fresh = new Set(u.scope.filter((tk) => u.reqT >= (this.orderSyncT.get(tk) ?? -Infinity)));
      for (const tk of fresh) { this.orderSyncT.set(tk, u.reqT); this.orphanBy.delete(tk); }
      for (const r of u.rows) {
        if (!fresh.has(r.token)) continue;
        const h = r.hash?.toLowerCase() ?? '';
        const own = byHash.get(h) ?? (this.oidCid.has(r.oid) ? this.orders.get(this.oidCid.get(r.oid)!) : undefined);
        if (own) { own.live = true; if (!own.oid) { own.oid = r.oid; this.oidCid.set(r.oid, own.cid); } }
        else if (!closedHash.has(h) && !this.isClosed({ oid: r.oid })) this.orphanBy.set(r.token, [...(this.orphanBy.get(r.token) ?? []), r.oid]); // a finished order of ours can lag in REST
      }
      return;
    }
    const rest = new Map(u.rows.map((r) => [r.token, r.shares]));
    for (const cond of u.scope) {
      if (u.reqT < (this.posSyncT.get(cond) ?? -Infinity)) continue; // an older snapshot never overwrites a newer one
      this.posSyncT.set(cond, u.reqT);
      const c = this.cycles.get(cond);
      if (!c) continue;
      // any difference blocks the cycle until a later snapshot agrees (inside the REST lag too: unexplained either way)
      for (const tk of [c.up, c.down]) {
        const own = this.positions.get(tk) ?? 0, r = rest.get(tk) ?? 0;
        if (Math.abs(own - r) > 1e-6 && !c.outcome) this.posMismatch.set(tk, { rest: r, own }); else this.posMismatch.delete(tk);
      }
    }
  }

  private settle(cond: string, outcome: 'Up' | 'Down', t: number): void {
    const c = this.cycles.get(cond);
    if (!c || c.outcome) return;
    c.outcome = outcome;
    const win = outcome === 'Up' ? c.up : c.down;
    let pay = 0;
    for (const tok of [c.up, c.down]) { const sh = this.positions.get(tok) ?? 0; if (tok === win) pay += sh; this.positions.delete(tok); }
    this.cash += pay;
    this.realized.set(cond, (this.realized.get(cond) ?? 0) + pay - (this.cost.get(cond) ?? 0));
    // The cycle is over while a BUY of ours on it is unfinished (held, or finished by REST with fills still missing
    // inside the grace): nothing more can execute, but what did execute has not been reported. Charge its whole
    // unseen part NOW, so a checkpoint taken before the fill arrives already carries the possible loss (a crash in
    // that gap used to forget it: the restarted ledger showed 0 for a lost order), and stop for reconciliation.
    // A later fill, cancel or rejection of that order gives back what it disproves.
    if (this.strictReserves) for (const o of this.orders.values()) if (o.cond === cond && o.side === 'BUY' && o.filled < o.size - 1e-9) {
      this.reserveMissing(o, o.size - o.filled);
      this.unresolved ??= `result_before_fill:${o.cid}`;
    }
    this.realized.set(cond, (this.realized.get(cond) ?? 0) - (this.reserve.get(cond) ?? 0)); // a reserve we could not explain counts as lost
    this.cost.delete(cond); this.reserve.delete(cond);
    for (const r of this.orderReserve.values()) if (r.cond === cond) r.charged = true;
    for (const tk of [c.up, c.down]) this.posMismatch.delete(tk);
    this.books.delete(cond);
    void t;
  }

  private applyBook(u: Extract<Update, { u: 'book' }>): void {
    const cond = this.tokenCond.get(u.token);
    const c = cond ? this.cycles.get(cond) : undefined;
    if (!c || c.outcome) return;
    const down = u.token === c.down;
    let b = this.books.get(c.cond);
    if (!b) { b = { bids: new Map(), asks: new Map(), t: u.t, known: false, mids: [] }; this.books.set(c.cond, b); }
    if (u.snap) { b.bids.clear(); b.asks.clear(); b.known = true; }
    const put = (m: Map<number, number>, lv: Lv[], flip: boolean) => { for (const [p, s] of lv) { const q = flip ? comp(p) : deci(p); if (s > 1e-9) m.set(q, s); else m.delete(q); } };
    put(down ? b.asks : b.bids, u.bids, down); put(down ? b.bids : b.asks, u.asks, down);
    b.t = u.t;
    if (c.firstBookT === null) c.firstBookT = u.t;
    const m = this.mid(c.cond);
    if (Number.isFinite(m)) { b.mids.push([u.t, m]); while (b.mids.length && b.mids[0][0] < u.t - 5000) b.mids.shift(); }
  }
  private clearBook(cond: string, t: number): void { const b = this.books.get(cond); if (b) { b.bids.clear(); b.asks.clear(); b.known = false; b.t = t; } }
  /** A stock feed connected, dropped or lost data: its quotes are gone until a new frame arrives on the new connection. */
  private dropLead(src: Src): void { if (src.startsWith('stk-')) for (const k of [...this.bybit.keys()]) if (k.startsWith(src + ':')) this.bybit.delete(k); }
  private clearBooks(): void { for (const [cond, b] of this.books) this.clearBook(cond, b.t); }
  /** The crypto exchange feed (re)connected or lost data: frames seen before say nothing about the new connection. */
  private dropFrames(src: Src): void { if (src === 'bybit') for (const s of this.bybit.values()) s.frames.length = 0; }
  /** The mid of the last frame of `sym` received at or before `t`, if that frame is at most `maxAgeMs` older than `t`
   * (the feed was seen alive then), else NaN. Crypto symbols only; looks back at most FRAME_KEEP_MS. */
  frameMid(sym: string, t: number, maxAgeMs: number): number {
    const f = this.bybit.get(sym)?.frames;
    if (!f) return NaN;
    for (let i = f.length - 1; i >= 0; i--) if (f[i][0] <= t) return t - f[i][0] <= maxAgeMs ? f[i][1] : NaN;
    return NaN;
  }

  /** Pyth print: realised vol over the last volN prints of overlapping volH-print returns, and the Pyth/Bybit basis EMA. */
  private applyPx(u: Extract<Update, { u: 'px' }>): void {
    const { volN, volH, volMin, basisAlpha } = this.cfg;
    let s = this.px.get(u.sym);
    if (!s) { s = { p: [], pt: [], r2: [], last: null, byPt: new Map(), sec: new Map() }; this.px.set(u.sym, s); }
    if (s.last && u.pt <= s.last.pt) return; // only strictly newer publish times
    s.p.push(u.p); s.pt.push(u.pt);
    const n = s.p.length;
    let r2 = NaN;
    if (n > volH) { const dt = (u.pt - s.pt[n - 1 - volH]) / 1000; if (dt > 0) r2 = Math.log(u.p / s.p[n - 1 - volH]) ** 2 / dt; }
    s.r2.push(r2);
    if (n > volN + volH + 5) { s.p.shift(); s.pt.shift(); s.r2.shift(); }
    let sum = 0, cnt = 0;
    for (let i = Math.max(0, s.r2.length - volN); i < s.r2.length; i++) if (!Number.isNaN(s.r2[i])) { sum += s.r2[i]; cnt++; }
    const sig = cnt >= volMin ? Math.sqrt(sum / cnt) : NaN;
    let basis = s.last?.basis ?? NaN, bt = s.last?.bt ?? -Infinity;
    const ld = this.leads.get(u.sym), by = ld ? this.bybit.get(ld.key) : undefined;
    if (ld?.stock) {
      // Stock: only a print whose price CHANGED is a new observation (outside exchange hours the relay repeats the last
      // price with new timestamps), paired with a valid perpetual mid from stockLeadLagMs earlier (the perp leads).
      const c = this.cfg, m = by && s.last && u.p !== s.last.p && this.leadMid(ld, u.t) > 0 ? midBefore(by.mids, u.t - c.stockLeadLagMs) : NaN;
      if (m > 0) { const x = u.p / m; basis = !Number.isFinite(basis) || Math.abs(x / basis - 1) > c.stockRebaseBp / 1e4 ? x : basis + c.stockBasisAlpha * (x - basis); bt = u.t; }
    } else if (ld && by && !this.blind('bybit', u.t)) { const x = u.p / by.mid; basis = Number.isNaN(basis) ? x : basis + basisAlpha * (x - basis); bt = u.t; }
    s.last = { t: u.t, pt: u.pt, p: u.p, sig, basis, bt };
    s.byPt.set(u.pt, [u.p, u.t]);
    const sec = Math.floor(u.pt / 1000);
    if (!s.sec.has(sec)) s.sec.set(sec, u.p);
    if (s.byPt.size > 4000) { for (const k of s.byPt.keys()) { if (k >= u.pt - 3_900_000) break; s.byPt.delete(k); } for (const k of s.sec.keys()) { if (k >= sec - 3900) break; s.sec.delete(k); } }
    if (this.cfg.refAuthority === 'first') for (const c of this.cycles.values()) if (c.sym === u.sym && c.ref === null && c.refAt === u.pt) { c.ref = u.p; c.refT = u.t; }
  }
}

/** How long a crypto quote's frame history is kept (State.frameMid looks back at most this far). */
export const FRAME_KEEP_MS = 2000;
function pushFrame(f: [number, number][], t: number, mid: number): void {
  f.push([t, mid]);
  while (f.length > 1 && f[1][0] < t - FRAME_KEEP_MS) f.shift(); // keep one frame from before the window
}

/** The last mid at or before `t` in a [time, mid] history, or NaN when the history starts later. */
function midBefore(mids: [number, number][], t: number): number {
  for (let i = mids.length - 1; i >= 0; i--) if (mids[i][0] <= t) return mids[i][1];
  return NaN;
}

function best(m: Map<number, number> | undefined, max: boolean): Lv | null {
  if (!m || m.size === 0) return null;
  let bp = max ? -Infinity : Infinity;
  for (const p of m.keys()) if (max ? p > bp : p < bp) bp = p;
  return [bp, m.get(bp)!];
}

// ── raw capture events -> updates ──────────────────────────────────────────────────────────
/** Connection name -> source. "paper-acct" is the paper executor's simulated account stream. */
export const srcOf = (c: string): Src | null => (c.startsWith('agara-mkt') ? 'agara' : c === 'agara-acct' || c === 'paper-acct' ? 'acct' : c === 'pyth' ? 'pyth' : c === 'bybit' ? 'bybit' : c === 'stk-bybit' || c === 'stk-binance' ? c : null);
const num = (v: unknown): number => (typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : typeof v === 'bigint' ? Number(v) : NaN);
const micro = (v: unknown): number => { const x = num(v); return Number.isFinite(x) ? x / 1e6 : NaN; };

interface Req { url: string; m: string; kind: ReqKind; cid?: string; t: number; scope?: string[] }

/** Turns raw log events into updates. Keeps only what decoding needs across events (requests in flight, Bybit top
 * of book, our orders' hashes and venue ids, the cid of the place action an order request belongs to). */
export class Decoder {
  private lead: 'bybit' | 'binance-fut';
  /** `lead: 'binance-fut'`: Binance futures best bid/ask takes the place of Bybit's (observed to move 10-20 ms earlier). */
  constructor(o: { lead?: 'bybit' | 'binance-fut' } = {}) { this.lead = o.lead ?? 'bybit'; }
  private src(c: string): Src | null { return this.lead === 'binance-fut' ? (c === 'binance-fut' ? 'bybit' : c === 'bybit' ? null : srcOf(c)) : srcOf(c); }
  private reqs = new Map<number, Req>();
  private bybit = new Map<string, { b: number; a: number }>();
  private placeCids: string[] = []; // place actions waiting for their order request, in order (logs without req.cid)
  private hashCid = new Map<string, string>(); // our order hashes (lower case) -> cid
  private oidCid = new Map<string, string>(); // venue order ids of our orders -> cid
  // Public market sockets (agara-mkt-0, -1, ...; src/core/net/agara.ts opens one per 64 subscriptions). Which are open,
  // and which socket carries each token's book (our subscribe frames and the book frames themselves; the latest wins,
  // an unsubscribe retires it). A close of one socket while others stay open loses only that socket's books (a token
  // gap each); only the last open socket closing takes the whole public feed down.
  private mktOpen = new Set<string>();
  private mktRoute = new Map<string, string>(); // token -> socket
  private mktDown = false; // the whole public feed was reported down (every socket closed)

  decode(e: Event): Update[] {
    const t = e.t;
    switch (e.k) {
      case 'boot':
        this.reqs.clear(); this.bybit.clear(); this.placeCids = []; this.hashCid.clear(); this.oidCid.clear();
        this.mktOpen.clear(); this.mktRoute.clear(); this.mktDown = false;
        return (['agara', 'acct', 'pyth', 'bybit', 'stk-bybit', 'stk-binance'] as Src[]).map((src) => ({ t, u: 'gap', src }));
      case 'open': case 'close': {
        const src = this.src(e.c);
        if (src === 'agara') return this.mktConn(t, e.c, e.k === 'open');
        if (src?.startsWith('stk-')) for (const k of [...this.bybit.keys()]) if (k.startsWith(src + ':')) this.bybit.delete(k); // a new connection starts from nothing
        // the account stream counts as up only once the venue confirms the account_events subscription
        return src ? [{ t, u: 'conn', src, up: e.k === 'open' && src !== 'acct' }] : [];
      }
      case 'out': if (this.src(e.c) === 'agara') this.mktOut(e.c, e.d); return [];
      case 'timer': return [{ t, u: 'timer' }];
      case 'act': if (e.a.type === 'place') this.placeCids.push(e.a.cid); return [];
      case 'req': return this.request(e.t, e.id, e.m, e.u, e.d, e.cid);
      case 'res': return this.response(t, e.id, e.s, e.d);
      case 'in': {
        if (e.c === 'ctl') return this.ctl(t, e.d);
        const src = this.src(e.c);
        if (src === 'agara') return this.mktIn(t, e.c, e.d);
        try {
          if (src === 'pyth') return parsePythPayload(JSON.parse(e.d), t).map((p) => ({ t, u: 'px', sym: p.symbol, p: p.price, pt: p.publishTimeMs }));
          if (src === 'bybit') return e.c === 'binance-fut' ? this.binanceMsg(t, JSON.parse(e.d)) : this.bybitMsg(t, JSON.parse(e.d));
          if (src === 'stk-bybit') return this.bybitMsg(t, JSON.parse(e.d), 'stk-bybit:');
          if (src === 'stk-binance') return this.binanceMsg(t, JSON.parse(e.d), 'stk-binance:');
          if (src === 'acct') return this.agara(t, src, parseJsonLossless(e.d));
        } catch { return src ? [{ t, u: 'gap', src }] : []; }
        return [];
      }
      default: return [];
    }
  }

  /** A public market socket opened or closed. The first to open brings the feed up; the last to close takes it down. */
  private mktConn(t: number, c: string, open: boolean): Update[] {
    if (open) {
      const first = this.mktOpen.size === 0;
      this.mktOpen.add(c);
      if (!first) return [];
      this.mktDown = false;
      return [{ t, u: 'conn', src: 'agara', up: true }];
    }
    this.mktOpen.delete(c);
    if (this.mktOpen.size === 0) { this.mktRoute.clear(); this.mktDown = true; return [{ t, u: 'conn', src: 'agara', up: false }]; }
    const out: Update[] = [];
    for (const [token, s] of this.mktRoute) if (s === c) { out.push({ t, u: 'gap', src: 'agara', token }); this.mktRoute.delete(token); }
    return out;
  }

  /** Our own subscribe / unsubscribe frames on a public socket: which socket carries which book. */
  private mktOut(c: string, d: string): void {
    let m: any;
    try { m = JSON.parse(d); } catch { return; }
    if ((m?.op !== 'subscribe' && m?.op !== 'unsubscribe') || !Array.isArray(m.channels)) return;
    for (const ch of m.channels) {
      if (ch?.name !== 'orderbook' || typeof ch.token_id !== 'string') continue;
      if (m.op === 'subscribe') this.mktRoute.set(ch.token_id, c);
      else if (this.mktRoute.get(ch.token_id) === c) this.mktRoute.delete(ch.token_id);
    }
  }

  /** A public socket's message. A socket seen without its open (a log read from the middle) counts as open; an
   * unscoped loss of data on one socket while others are open loses only that socket's books when they are known. */
  private mktIn(t: number, c: string, d: string): Update[] {
    const pre: Update[] = [];
    if (!this.mktOpen.has(c)) {
      this.mktOpen.add(c);
      if (this.mktDown) { this.mktDown = false; pre.push({ t, u: 'conn', src: 'agara', up: true }); }
    }
    let us: Update[];
    try { us = this.agara(t, 'agara', parseJsonLossless(d)); } catch { us = [{ t, u: 'gap', src: 'agara' }]; }
    for (const u of us) if (u.u === 'book') this.mktRoute.set(u.token, c);
    if (this.mktOpen.size > 1 && us.some((u) => u.u === 'gap' && !u.token)) {
      const mine = [...this.mktRoute].filter(([, s]) => s === c).map(([token]) => token);
      if (mine.length) us = us.flatMap((u): Update[] => (u.u === 'gap' && !u.token ? mine.map((token) => ({ t: u.t, u: 'gap', src: 'agara', token })) : [u]));
    }
    return pre.length ? [...pre, ...us] : us;
  }

  /** Our cid for an account event: by order hash first (known before the order was sent), then by venue id. */
  private cidOf(hash: string | null | undefined, oid: string | null | undefined): string | undefined {
    const byHash = hash ? this.hashCid.get(hash.toLowerCase()) : undefined;
    if (byHash && oid) this.oidCid.set(oid, byHash);
    return byHash ?? (oid ? this.oidCid.get(oid) : undefined);
  }

  private agara(t: number, src: Src, raw: any): Update[] {
    const f = decodeFrame(raw);
    const px = (p: number, scale: number) => (p * 100) / scale;
    switch (f.type) {
      case 'orderbook_snapshot': case 'orderbook_delta':
        return [{ t, u: 'book', token: f.tokenId, snap: f.type === 'orderbook_snapshot', bids: f.bids.map((l) => [px(l.price, f.priceScale), l.size / f.sizeScale]), asks: f.asks.map((l) => [px(l.price, f.priceScale), l.size / f.sizeScale]) }];
      case 'trade': return [{ t, u: 'trade', cond: f.conditionId, price: px(f.price, f.priceScale), size: f.size / f.sizeScale }];
      case 'sequence_reset': return [{ t, u: 'gap', src, token: f.tokenId ?? undefined }];
      case 'error': return f.action === 'reconnect' ? [{ t, u: 'gap', src }] : [];
      case 'subscribed': return src === 'acct' && f.channel === 'account_events' ? [{ t, u: 'conn', src, up: true }] : [];
      case 'market_resolved': return [{ t, u: 'result', cond: f.conditionId, winner: f.winningTokenId }];
      // Account events. Only ours become updates: on a shared account another process's events arrive here too.
      case 'fill': {
        const cid = this.cidOf(f.orderHash, f.orderId);
        return cid ? [{ t, u: 'fill', cid, oid: f.orderId, fillId: f.fillId, token: f.tokenId, side: f.side === 'SELL' ? 'SELL' : 'BUY', price: px(f.price, f.priceScale), size: f.size / f.sizeScale, fee: f.feeMicro / 1e6 }] : [];
      }
      case 'order_accepted': { const cid = this.cidOf(f.orderHash, f.orderId); return cid ? [{ t, u: 'accepted', cid, oid: f.orderId, remaining: f.remainingSize / f.sizeScale }] : []; }
      case 'order_cancelled': { const cid = this.cidOf(f.orderHash, f.orderId); return cid ? [{ t, u: 'cancelled', cid, oid: f.orderId, reason: f.reason, remaining: f.remainingSize / f.sizeScale }] : []; }
      case 'order_rejected': { const cid = this.cidOf(f.orderHash, f.orderId); return cid ? [{ t, u: 'rejected', cid, oid: f.orderId, reason: f.failure.code }] : []; }
      default: return [];
    }
  }

  /** Control input on connection "ctl" (written by the trader process; see src/core/trader.ts). */
  private ctl(t: number, d: string): Update[] {
    let m: any;
    try { m = JSON.parse(d); } catch { return []; }
    const cid = typeof m?.cid === 'string' ? m.cid : undefined, why = typeof m?.why === 'string' ? m.why : undefined;
    switch (m?.op) {
      case 'kill': return [{ t, u: 'ctl', op: 'kill', why: why ?? 'kill' }];
      case 'refused': return cid ? [{ t, u: 'rejected', cid, reason: `refused:${why ?? 'edge'}` }] : [];
      case 'unresolved': case 'cancel_unresolved': return [{ t, u: 'ctl', op: m.op, cid }];
      default: return [];
    }
  }

  private request(t: number, id: number, m: string, u: string, body: string | undefined, reqCid: string | undefined): Update[] {
    const kind = reqKind(m, u);
    let cid = reqCid;
    if (kind === 'place') {
      if (cid) { const i = this.placeCids.indexOf(cid); if (i >= 0) this.placeCids.splice(i, 1); }
      else cid = this.placeCids.shift();
    } else if (!cid && kind === 'lookup') cid = this.hashCid.get(hashInUrl(u) ?? '');
    else if (!cid && (kind === 'cancel' || kind === 'read')) cid = this.oidCid.get(idInUrl(u) ?? '');
    let scope: string[] | undefined;
    if (kind === 'openOrders' || kind === 'positions') {
      try { const b = JSON.parse(body ?? ''); const v = kind === 'openOrders' ? b?.token_ids : b?.condition_ids; if (Array.isArray(v) && v.length && v.every((x: unknown) => typeof x === 'string')) scope = v; } catch { /* no scope: not a resync */ }
    }
    this.reqs.set(id, { url: u, m, kind, cid, t, scope });
    if (kind !== 'place' || !cid || !body) return [];
    let hash: unknown;
    try { hash = JSON.parse(body)?.order_hash; } catch { return []; }
    if (typeof hash !== 'string' || !hash) return [];
    this.hashCid.set(hash.toLowerCase(), cid);
    return [{ t, u: 'hash', cid, hash: hash.toLowerCase() }];
  }

  /** Binance combined stream, <symbol>@bookTicker: {"stream": ..., "data": {"s": "BTCUSDT", "b": "...", "a": "..."}}. */
  private binanceMsg(t: number, m: any, pre = ''): Update[] {
    const d = m?.data, b = Number(d?.b), a = Number(d?.a);
    if (!d?.s || !(b > 0) || !(a > 0)) return [];
    const sym = pre + d.s;
    const prev = this.bybit.get(sym);
    if (!pre && prev && prev.b === b && prev.a === a) return [{ t, u: 'tick', sym }]; // a stock frame is always passed on: it refreshes the quote's age
    this.bybit.set(sym, { b, a });
    return pre ? [{ t, u: 'bybit', sym, b, a, ts: Number(d.T ?? d.E) }] : [{ t, u: 'bybit', sym, b, a }];
  }

  private bybitMsg(t: number, m: any, pre = ''): Update[] {
    const d = m?.data;
    if (!d?.s || !String(m.topic ?? '').startsWith('orderbook')) return [];
    const sym = pre + d.s;
    const prev = this.bybit.get(sym);
    const st = m.type === 'snapshot' || !prev ? { b: 0, a: 0 } : { ...prev };
    for (const [p, s] of d.b ?? []) if (Number(s) > 0) st.b = Number(p);
    for (const [p, s] of d.a ?? []) if (Number(s) > 0) st.a = Number(p);
    this.bybit.set(sym, st);
    if (pre) return st.b && st.a ? [{ t, u: 'bybit', sym, b: st.b, a: st.a, ts: Number(m.cts ?? m.ts) }] : []; // every frame: it refreshes the quote's age
    if (!st.b || !st.a) return [];
    return st.b !== prev?.b || st.a !== prev?.a ? [{ t, u: 'bybit', sym, b: st.b, a: st.a }] : [{ t, u: 'tick', sym }];
  }

  /** POST /trade/v1/portfolio/open-orders/list and /positions/list replies (one page each: we ask only about the few
   * tokens of our own cycles). An incomplete snapshot is no resync. */
  private resync(at: number, req: Req, body: string): Update[] {
    if (!req.scope) return []; // a list call without an explicit token / condition filter is not a resync of ours
    let d: any;
    try { d = JSON.parse(body); } catch { return []; }
    if (!d || typeof d !== 'object' || (d.unavailable_exchanges !== undefined && (!Array.isArray(d.unavailable_exchanges) || d.unavailable_exchanges.includes('AGARA')))) return [];
    const okNum = (x: number) => Number.isFinite(x) && x >= 0;
    if (req.kind === 'openOrders') {
      // complete snapshots only: an orders array and an explicit final page
      if (!Array.isArray(d.orders) || !d.pagination || typeof d.pagination !== 'object' || d.pagination.next_cursor !== null) return [];
      const rows: { oid: string; hash: string | null; token: string; remaining: number }[] = [];
      for (const r of d.orders) {
        if (!r || typeof r.internal_id !== 'string' || !r.internal_id || !(typeof r.token_id === 'string' && /^[A-Za-z0-9]{1,100}$/.test(r.token_id))) return []; // canonical ids only
        const rem = r.remaining_size_micro !== undefined && r.remaining_size_micro !== null ? micro(r.remaining_size_micro) : micro(r.original_size_micro) - (micro(r.size_matched_micro) || 0);
        if (!okNum(rem)) return [];
        rows.push({ oid: r.internal_id, hash: typeof r.order_hash === 'string' ? r.order_hash.toLowerCase() : null, token: String(r.token_id), remaining: rem });
      }
      return [{ t: at, u: 'resync', what: 'orders', reqT: req.t, scope: req.scope, rows }];
    }
    if (!Array.isArray(d.positions)) return [];
    const rows: { token: string; shares: number }[] = [];
    for (const r of d.positions) {
      if (r?.exchange !== undefined && r.exchange !== 'AGARA') continue;
      const sh = micro(r?.shares_micro);
      if (!r || typeof r.token_id !== 'string' || !/^[A-Za-z0-9]{1,100}$/.test(r.token_id) || !okNum(sh)) return []; // one bad row rejects the snapshot
      rows.push({ token: r.token_id, shares: sh });
    }
    return [{ t: at, u: 'resync', what: 'positions', reqT: req.t, scope: req.scope, rows }];
  }


  /** Market discovery (/api/v1/events/<slug>), our order traffic and REST resyncs of our markets. */
  private response(t: number, id: number, status: number, body: string): Update[] {
    const req = this.reqs.get(id);
    this.reqs.delete(id);
    if (!req) return [];
    const cid = req.cid;
    switch (req.kind) {
      case 'place': {
        if (!cid) return [];
        const o = classifyPlace(status, body);
        if (o.kind === 'ack') { this.oidCid.set(o.oid, cid); return [{ t, u: 'ack', cid, oid: o.oid, status: o.status, terminal: o.terminal }]; }
        // unknown (status 0, timeout, 202 UNKNOWN, 5xx): the order may be live; it stays unresolved until a lookup says
        return o.kind === 'rejected' ? [{ t, u: 'rejected', cid, reason: o.reason }] : [];
      }
      case 'lookup': case 'read': {
        if (!cid) return [];
        const o = classifyLookup(status, body);
        if (!o || o.kind === 'unknown') return [];
        if (o.kind === 'rejected') return [{ t, u: 'rejected', cid, reason: o.reason }];
        this.oidCid.set(o.oid, cid);
        return [{ t, u: 'ack', cid, oid: o.oid, status: o.status, terminal: o.terminal }];
      }
      case 'cancel': return cid && classifyCancel(status, body) === 'cancelled' ? [{ t, u: 'terminal', cid, status: 'CANCELLED' }] : [];
      case 'openOrders': case 'positions': return status === 200 ? this.resync(t, req, body) : [];
      default: break;
    }
    let d: any;
    try { d = JSON.parse(body); } catch { d = null; }
    const slug = /\/api\/v1\/events\/([^/?]+)/.exec(req.url)?.[1];
    if (!slug || !d || !Array.isArray(d.markets)) return [];
    const out: Update[] = [];
    for (const m of d.markets) {
      const disp = m.display ?? {}, cond = String(m.condition_id ?? '');
      const refAt = Date.parse(disp.reference_at), obsAt = Date.parse(disp.observe_at);
      const outs = Array.isArray(m.outcomes) ? m.outcomes : [];
      const up = outs.find((o: any) => o.index === 0)?.token_id, down = outs.find((o: any) => o.index === 1)?.token_id;
      if (!cond || !up || !down || !Number.isFinite(refAt) || !Number.isFinite(obsAt)) continue;
      out.push({ t, u: 'cycle', cond, up: String(up), down: String(down), series: slug, sym: String(disp.pyth_pro_symbol ?? ''), refAt, obsAt });
      const ref = num(m.resolution?.reference_value ?? disp.reference_price);
      if (Number.isFinite(ref) && ref > 0) out.push({ t, u: 'ref', cond, ref });
      if (m.state === 'RESOLVED' && (m.resolution_outcome === 'Up' || m.resolution_outcome === 'Down')) out.push({ t, u: 'result', cond, outcome: m.resolution_outcome });
    }
    return out;
  }
}
