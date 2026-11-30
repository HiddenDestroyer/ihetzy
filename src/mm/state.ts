// free signals: https://194-242-56-10.sslip.io/m/gh
// Machine 1 of the maker: what is true right now, decoded from log events. Markets, YES-space books, our orders
// (pending / live / cancelling, plus adopted ones), positions, cash, realized P&L, cooldowns, config documents.
// Pure and deterministic: time is the event's `t`. The rules for account frames, REST resyncs and placement results
// are those of AgaraVenue.onFrame (src/venue/agara.ts) plus Engine.onEvent / applyFill / noteFill / gone / resync /
// send / cancelOrders (src/engine/engine.ts), so the machine sees the account exactly as the live maker does.
//
// `decode(e)` updates the state and returns signals for the machine (a market wants a requote, a resync is needed,
// ...). Policy (when to quote, mode, guards, the gate) lives in machine.ts.
import type { Event } from '../core/events.ts';
import { AGARA_MAKER } from '../venue-api/agara-maker.ts';
import type { MakerVenue } from '../venue-api/maker.ts';
import { acceptMaker, VALIDATORS } from './docs.ts';
import type { MakerConfig, MarketsDoc } from './docs.ts';
import type { Book, CtlIn, MakerView, MmMarket, MmOrder, Mode, Note, Outcome, Position, Side } from './types.ts';

const TTL_MS = 120_000; // how long closed / filled / rejected memories are kept (Engine)
const FILLS_SEEN_MAX = 200_000; // executions remembered for duplicate refusal (insertion order = time order)
const REQ_FUTURE_SLACK_MS = 5_000; // an account read's reqT may not be later than the event that carries its result by more
const BENIGN_CANCEL = /USER|REQUEST|CANCEL_ALL|EXPIR|FILL/i; // any other reason is the venue pulling our order

/** What the machine must react to after an event. */
export type Signal =
  | { s: 'due'; id: string } // requote this market as soon as it is free
  | { s: 'doc'; name: string } // a document changed (accepted)
  | { s: 'resync'; why: string }
  | { s: 'markets'; first: boolean; added: string[]; removed: string[] }
  | { s: 'account'; reqT: number }
  | { s: 'account_failed' }
  | { s: 'account_stale' } // a snapshot requested before one already applied: ignored
  | { s: 'pnl'; status: 'ok' | 'invalid' | 'tripped' }
  | { s: 'cancel_all_done'; cid: string; ok: boolean }
  | { s: 'kill'; why: string }
  | { s: 'merged'; cid: string; status: Extract<CtlIn, { op: 'merged' }>['status']; reason?: string; batch?: string } // a merge's progress (ctl)
  | { s: 'tokens_merged'; conditionId: string; shares: number; batch: string | null }; // the account stream reports a merge settled

interface BookSide { bids: Map<number, number>; asks: Map<number, number> }
// streamT: event time of the last stream frame applied; restT: reqT of the last REST book applied; inT: the later of
// the two (what bookWanted ages); gapT: event time the book was last forgotten (a gap).
interface BookState extends BookSide { known: boolean; conn: string; t: number; unknownSince: number | null; streamT: number; restT: number; inT: number; gapT: number }
const newBook = (conn: string, t: number): BookState => ({ bids: new Map(), asks: new Map(), known: false, conn, t, unknownSince: t, streamT: -Infinity, restT: -Infinity, inT: -Infinity, gapT: -Infinity });

export const okey = (o: { token: string; side: Side; price: number }) => `${o.token}|${o.side}|${o.price}`;
// A market's accounting identity is its token PAIR: a replacement that keeps one token is still a new identity.
const pairKey = (m: MmMarket) => `${m.yesToken}|${m.noToken}`;

export class MakerState implements MakerView {
  // The venue's maker section (src/venue-api/maker.ts): which connections carry market data and our account stream
  // (the venue's own, or the paper executor's / simulator's synthetic one), and how their frames decode. Set by the
  // machine before the first event (MakerMachine.useVenue); Agara by default.
  venue: MakerVenue = AGARA_MAKER;
  now = 0;
  cash = 0;
  mode: Mode = 'normal';
  growthScale = 0;
  ladderScale = 0; // not in MakerView yet: see the report on src/mm/types.ts
  localRealized = 0; // fill-based estimate, used until the venue's figure is known
  lineage: number | undefined = undefined; // venue realized P&L since the baseline (pnl checkpoint)
  pnlBadSince: number | null = null;
  cfg: MakerConfig | null = null;
  acctUp = false; // the account stream counts as up only after its `subscribed` frame for account_events
  acctSubs = 0;
  lastAccountOk = 0;

  readonly mkts = new Map<string, MmMarket>();
  readonly positions = new Map<string, Position>();
  readonly own = new Map<string, MmOrder>(); // our orders by cid
  readonly byOid = new Map<string, string>(); // venue order id -> cid
  readonly lastFillAt = new Map<string, number>();
  readonly coolMarket = new Map<string, number>();
  coolAll = 0;
  readonly rejected = new Map<string, number>(); // (token|side|price) -> do not resend before
  readonly notes: Note[] = [];

  private books = new Map<string, BookState>(); // by market id
  private byToken = new Map<string, { m: MmMarket; outcome: Outcome }>();
  private docs = new Map<string, unknown>();
  private parsed = new Map<string, unknown>(); // what a document's validator made of the accepted copy
  private closed = new Map<string, number>(); // venue ids the stream or a cancel reported gone -> when
  private filled = new Map<string, { shares: number; at: number }>(); // fills seen per venue id
  private missing = new Map<string, number>(); // consecutive mature REST snapshots an order was absent from
  private restFirst = new Set<string>(); // cids first seen in a REST snapshot (no placement time: REST lag does not apply)
  private recentFills: { ts: number; marketId: string; usd: number }[] = [];
  private warned = new Map<string, number>(); // unmanaged tokens already warned about -> when (pruned after TTL_MS)
  // Accounting identity of markets no longer quoted (removed, or replaced by new tokens), by
  // token pair (pairKey): their byToken entries stay so late fills, accepts, results and REST rows are still accounted. Pruned at a
  // successful account resync once nothing needs them (see pruneRetired).
  private retired = new Map<string, { m: MmMarket; at: number }>();
  // A cid that was merged into another order (an early adoption merged into its placement reply) -> that order's cid,
  // so a result naming the old cid (an outstanding cancel) still reaches the order.
  private alias = new Map<string, string>();
  private cancelAt = new Map<string, number>(); // cid -> event time its cancel was sent (deadline)
  // Placements of ours forgotten while their outcome was still unknown (no reply, or an uncertain one), by cid -> the
  // order and when it was forgotten: a late reply naming it is still adopted, and the retired
  // identity of its tokens is kept while it may still answer. Pruned after TTL_MS.
  private lost = new Map<string, { o: MmOrder; at: number }>();
  // Closed SELLs whose last fills may not have reached us yet, by venue id (see gone): r0 = unsold when closed, sold =
  // fill frames since, cancelled = what the venue's cancel frame says it cancelled.
  private doubt = new Map<string, { token: string; r0: number; sold: number; cancelled?: number; at: number }>();
  private readonly restPos = new Map<string, Position>(); // positions of the latest applied account read
  private readonly fillsSeen = new Set<string>(); // `${orderId}|${fillId}` of every execution applied (bounded, oldest first)
  private acctHW = -Infinity; // reqT of the latest account snapshot applied
  private acctGen = -Infinity; // request generation of the latest account snapshot applied
  // Markets whose position the machine set itself at a merge's settlement (settleMerge) -> when: a REST read requested
  // within the REST lag after it may still show the pairs, so it does not replace the local view (as for a fill).
  private readonly localAt = new Map<string, number>();
  private pxs = new Map<string, { t: number; pt: number; p: number; sig: number }>();
  private quotes = new Map<string, { t: number; b: number; a: number }>();
  private marketsSeen = false;
  marketsDocRequired = false; // set by the machine from its profile
  private discovered: MmMarket[] = []; // the latest discovery result as the edge sent it (filtered by setMarkets)
  marketsRev = 0; // accepted markets documents so far: a discovery begun under an older one is refused

  note(level: Note['level'], event: string, fields: Record<string, unknown> = {}): void {
    this.notes.push({ level, event, fields });
  }

  // ---- MakerView ----
  markets(): Iterable<MmMarket> { return this.mkts.values(); }
  market(id: string): MmMarket | undefined { return this.mkts.get(id); }
  position(id: string): Position | undefined { return this.positions.get(id); }
  orders(id: string): MmOrder[] { return [...this.own.values()].filter((o) => o.marketId === id); }
  doc(name: string): unknown { return this.docs.get(name); }
  acceptedDoc(name: string): unknown { return this.parsed.get(name); }
  px(sym: string) { return this.pxs.get(sym); }
  quote(key: string) { return this.quotes.get(key); }
  book(id: string): Book | null {
    const b = this.books.get(id);
    if (!b || !b.known) return null;
    const arr = (x: Map<number, number>, dir: number) => [...x].map(([price, size]) => ({ price, size })).sort((p, q) => dir * (p.price - q.price));
    return { bids: arr(b.bids, -1), asks: arr(b.asks, 1), ts: b.t };
  }

  /** Since when a market's book has been unknown (null while known). A market never seen is unknown from `t`. */
  bookUnknownSince(id: string, t: number): number | null {
    const b = this.books.get(id);
    if (b?.known) return null;
    if (!b) { this.books.set(id, newBook('', t)); return t; }
    return (b.unknownSince ??= t);
  }

  /**
   * Markets whose book should be read from REST now: unknown, or no book input (stream or REST) for more than
   * `auditMs` (a silent hole in the deltas, or a stream that stopped talking, must not leave a stale book in use).
   */
  bookWanted(now: number, auditMs: number): string[] {
    const out: string[] = [];
    for (const id of this.mkts.keys()) {
      const b = this.books.get(id);
      if (!b || !b.known || now - b.inT > auditMs) out.push(id);
    }
    return out;
  }

  /** An authoritative REST book (ctl `book`): replaces the book when it is newer than every input applied since the last gap. */
  private restBook(t: number, r: Extract<CtlIn, { op: 'book' }>): Signal[] {
    const m = typeof r.marketId === 'string' ? this.mkts.get(r.marketId) : undefined;
    const lv = (ls: unknown) => Array.isArray(ls) && ls.every((l) => l && Number.isFinite(l.price) && Number.isFinite(l.size));
    if (!m || !Number.isFinite(r.reqT) || !lv(r.bids) || !lv(r.asks)) return [];
    let b = this.books.get(m.id);
    if (!b) this.books.set(m.id, (b = newBook('', t)));
    // Older than what the stream already applied, than an earlier REST book, or than the gap that made the book unknown.
    if (!(r.reqT > b.streamT && r.reqT > b.restT && r.reqT >= b.gapT)) return [];
    b.bids.clear();
    b.asks.clear();
    for (const l of r.bids) if (l.size > 0) b.bids.set(l.price, l.size);
    for (const l of r.asks) if (l.size > 0) b.asks.set(l.price, l.size);
    b.known = true;
    b.unknownSince = null;
    b.restT = r.reqT;
    b.inT = Math.max(b.inT, r.reqT);
    b.t = t;
    return [];
  }

  decode(e: Event): Signal[] {
    this.now = e.t;
    switch (e.k) {
      case 'in':
        if (e.c === 'ctl') return this.ctl(e.t, e.d);
        if (this.isAcct(e.c)) return this.acct(e.t, e.d);
        if (this.venue.conns.market(e.c)) return this.mkt(e.t, e.c, e.d);
        return this.feed(e.t, e.c, e.d);
      case 'close':
        if (this.isAcct(e.c)) this.acctUp = false;
        else if (this.venue.conns.market(e.c)) this.forgetBooks(e.t, (b) => b.conn === e.c);
        return [];
      default:
        return [];
    }
  }

  private isAcct(c: string): boolean { return c === this.venue.conns.account || c === this.venue.conns.paperAccount; }

  /** Extension point for profiles with price feeds (relay / exchange tops): fill `pxs` / `quotes` here. Not used by v2. */
  private feed(_t: number, _c: string, _d: string): Signal[] { return []; }

  private marketOfCondition(id: string): string | undefined {
    const lc = id.toLowerCase();
    for (const k of this.mkts.keys()) if (k.toLowerCase() === lc) return k;
    return undefined;
  }

  // ---- order books (market stream) ----
  // Every matching gap moves gapT (a REST book requested before the LATEST gap cannot heal it), but a book already
  // unknown keeps its first unknownSince, so repeated resets do not postpone the blind cancel.
  private forgetBooks(t: number, which: (b: BookState) => boolean): void {
    for (const b of this.books.values()) {
      if (!which(b)) continue;
      if (b.known) (b.known = false), (b.unknownSince = t), b.bids.clear(), b.asks.clear();
      else b.unknownSince ??= t;
      b.gapT = Math.max(b.gapT, t);
    }
  }

  private mkt(t: number, c: string, d: string): Signal[] {
    const f = this.venue.decodeMarket(d);
    // The same sockets may carry other channels (Agara: public trades): only the order book channel's frames and resets
    // say anything about a book. A frame of another channel, even a broken one, is ignored.
    if (!f.bookChannel) return [];
    if (f.k === 'broken') { this.forgetBooks(t, (b) => b.conn === c); return []; } // a bad frame is a gap
    if (f.k === 'reset') {
      // The book of the token (or condition) the frame names, else every book this connection carries.
      const id = f.token ? this.byToken.get(f.token)?.m.id : f.condition ? this.marketOfCondition(f.condition) : undefined;
      // A scoped reset of a managed market before its first snapshot still marks the gap: a REST book requested
      // before it must not make the book known.
      if ((f.token || f.condition) && id !== undefined && this.mkts.has(id) && !this.books.has(id)) this.books.set(id, newBook(c, t));
      const one = id !== undefined ? this.books.get(id) : undefined;
      this.forgetBooks(t, (b) => (f.token || f.condition ? b === one : b.conn === c));
      return [];
    }
    if (f.k !== 'book') return [];
    const tk = this.byToken.get(f.token);
    if (!tk || tk.outcome !== 'YES') return []; // only the YES book of a managed market: it already mirrors NO orders
    const m = tk.m;
    let b = this.books.get(m.id);
    if (!b) this.books.set(m.id, (b = newBook(c, t)));
    if (f.snapshot) (b.bids.clear(), b.asks.clear(), (b.known = true), (b.unknownSince = null));
    else if (!b.known) return []; // a delta without a snapshot since the gap means nothing
    b.conn = c;
    b.t = t;
    b.streamT = t;
    b.inT = Math.max(b.inT, t);
    for (const [side, ls] of [[b.bids, f.bids], [b.asks, f.asks]] as const) {
      for (const l of ls) {
        const price = (l.price * m.priceScale) / f.priceScale;
        if (l.size <= 0) side.delete(price);
        else side.set(price, l.size / f.sizeScale);
      }
    }
    return [];
  }

  // ---- account stream ----
  private acct(t: number, d: string): Signal[] {
    const f = this.venue.decodeAccount(d);
    switch (f.k) {
      case 'broken':
        this.note('warn', 'stream_gap', { reason: 'decode_error', endpoint: 'account' });
        return [{ s: 'resync', why: 'stream_gap' }];
      case 'subscribed':
        if (!f.account) return [];
        this.acctUp = true;
        // A reconnect only means "re-read state". It never cancels quotes.
        if (this.acctSubs++ === 0) return [];
        this.note('warn', 'stream_reconnected', { endpoint: 'account' });
        return [{ s: 'resync', why: 'stream_reconnected' }];
      case 'gap':
        this.note('warn', 'stream_gap', { reason: f.reason, endpoint: 'account' });
        return [{ s: 'resync', why: 'stream_gap' }];
      case 'fill': case 'order_accepted': case 'order_cancelled': {
        const tk = this.byToken.get(f.token);
        if (!tk || (f.side !== 'BUY' && f.side !== 'SELL')) {
          if (!this.warned.has(f.token)) (this.warned.set(f.token, t), this.note('warn', 'frame_for_unmanaged_token', { type: f.k }));
          return [];
        }
        const price = Math.round((f.price * tk.m.priceScale) / f.priceScale);
        if (f.k === 'fill') {
          // One execution is applied once: the stream may deliver the same fill again (a reconnect
          // replays it). Refused before any accounting field changes; two distinct fill ids of one order both count.
          if (f.fillId) {
            const fid = `${f.orderId}|${f.fillId}`;
            if (this.fillsSeen.has(fid)) { this.note('warn', 'fill_duplicate', { market: tk.m.slug, oid: f.orderId }); return []; }
            this.fillsSeen.add(fid);
            if (this.fillsSeen.size > FILLS_SEEN_MAX) this.fillsSeen.delete(this.fillsSeen.values().next().value!);
          }
          return this.fill(t, tk.m, tk.outcome, f.side, price, f.size / f.sizeScale, f.orderId);
        }
        if (f.k === 'order_accepted') return this.accepted(t, tk.m, tk.outcome, f.token, f.side, price, f.remaining / f.sizeScale, f.orderId);
        if (f.reason && !BENIGN_CANCEL.test(f.reason)) return this.venueCancel(t, tk.m, f.orderId, f.reason);
        this.goneOid(f.orderId, t);
        { const d = this.doubt.get(f.orderId); if (d) d.cancelled = f.remaining / f.sizeScale; }
        return [];
      }
      case 'order_rejected': {
        const tk = f.token ? this.byToken.get(f.token) : undefined;
        return tk ? this.venueCancel(t, tk.m, f.orderId, f.code) : [];
      }
      // Mints, merges, redemptions, deposits and withdrawals change cash / positions: re-read them.
      case 'balance': {
        this.note('info', 'account_event', { type: f.what });
        const out: Signal[] = [{ s: 'resync', why: f.what }];
        // A merge settled: the machine's merge in flight (if it is this one) reads it as its settlement.
        if (f.merged && f.merged.sizeScale > 0) out.push({ s: 'tokens_merged', conditionId: f.merged.conditionId, shares: f.merged.size / f.merged.sizeScale, batch: f.merged.batch });
        return out;
      }
      default:
        return [];
    }
  }

  /** The order is no longer resting: forget it, and never let a stale snapshot bring it back. */
  gone(cid: string, t: number): void {
    cid = this.resolve(cid);
    const o = this.own.get(cid);
    // A SELL that closes with shares still unsold as far as we know may have sold some of them in fills whose frames are
    // still on their way (found by the property test): those shares stay in doubt (not sellable again) until the fills
    // arrive, the venue's cancel frame says how much was cancelled, or an account read requested a REST lag later.
    if (o?.oid && o.side === 'SELL' && o.remaining > 1e-9) this.doubt.set(o.oid, { token: o.token, r0: o.remaining, sold: 0, at: t });
    this.forget(cid);
    if (o?.oid) (this.byOid.delete(o.oid), this.closed.set(o.oid, t));
  }
  /** What may still rest of an order: its size less the fills seen for its id (unknown size: no bound), and at most the
   * latest REST row's remaining. Recomputed, never decremented, so a fill both in a row and on the stream counts once. */
  private refresh(o: MmOrder): void {
    const bySize = o.sizeUnknown || !o.oid ? Infinity : o.size - (this.filled.get(o.oid)?.shares ?? 0);
    const next = Math.min(bySize, o.restRem ?? Infinity);
    if (Number.isFinite(next)) o.remaining = next;
  }
  /**
   * Shares a SELL may offer in a market with reserved (manually held) shares: the lower of the local
   * view and the latest account read (a fill both in a read and, later, on the stream would otherwise count twice and
   * make reserved shares look like the maker's), less what closed SELLs may already have sold (sellDoubt).
   */
  sellPosition(id: string, local: Position | undefined, m: MmMarket): { yes: number; no: number } {
    const rest = this.restPos.get(id);
    const yes = Math.min(local?.yes ?? 0, rest ? rest.yes : Infinity) - this.sellDoubt(m.yesToken);
    const no = Math.min(local?.no ?? 0, rest ? rest.no : Infinity) - this.sellDoubt(m.noToken);
    return { yes: Math.max(0, yes), no: Math.max(0, no) };
  }
  /** Shares of `token` possibly sold by closed SELLs whose fills have not all reached us (see gone). */
  sellDoubt(token: string): number {
    let n = 0;
    for (const d of this.doubt.values()) if (d.token === token) n += Math.max(0, (d.cancelled !== undefined ? d.r0 - d.cancelled : d.r0) - d.sold);
    return n;
  }
  /** The order's cid, following a merge (an alias of a merged order resolves to the order it was merged into). */
  resolve(cid: string): string { return this.own.has(cid) ? cid : (this.alias.get(cid) ?? cid); }
  /** Drop an order and everything kept about it by cid (bookkeeping only: byOid / closed are the caller's). */
  private forget(cid: string): void {
    this.own.delete(cid);
    this.missing.delete(cid);
    this.restFirst.delete(cid);
    this.cancelAt.delete(cid);
    for (const [a, c] of this.alias) if (a === cid || c === cid) this.alias.delete(a);
  }
  /** The machine sent a cancel for this order. */
  markCancelling(o: MmOrder, t: number): void {
    o.state = 'cancelling';
    this.cancelAt.set(o.cid, t);
  }
  /** Fold an order we adopted (`from`) into our own order `into` that turned out to be the same venue order. */
  private merge(from: MmOrder, into: MmOrder): void {
    const at = this.cancelAt.get(from.cid);
    if (from.restRem !== undefined) into.restRem = Math.min(into.restRem ?? Infinity, from.restRem);
    this.forget(from.cid);
    this.alias.set(from.cid, into.cid);
    if (from.state === 'cancelling') (into.state = 'cancelling'), this.cancelAt.set(into.cid, at ?? into.sentT);
  }
  private goneOid(oid: string, t: number): void {
    const cid = this.byOid.get(oid);
    if (cid) this.gone(cid, t);
    else this.closed.set(oid, t);
  }

  private venueCancel(t: number, m: MmMarket, oid: string, reason: string): Signal[] {
    // The venue pulled our order (typically INSUFFICIENT_COLLATERAL): our cash view is wrong.
    this.note('warn', 'venue_cancelled_order', { market: m.slug, reason });
    this.goneOid(oid, t);
    this.coolMarket.set(m.id, t + (this.cfg?.fillCooldown.marketMs ?? 0));
    return [{ s: 'resync', why: 'venue_cancel' }, { s: 'due', id: m.id }];
  }

  private fill(t: number, m: MmMarket, outcome: Outcome, side: Side, price: number, size: number, oid: string): Signal[] {
    const usd = (size * price) / m.priceScale;
    const p = this.positions.get(m.id) ?? { marketId: m.id, yes: 0, no: 0, costYes: 0, costNo: 0 };
    const sh = outcome === 'YES' ? 'yes' : 'no';
    const cost = outcome === 'YES' ? 'costYes' : 'costNo';
    if (side === 'BUY') (p[sh] += size), (p[cost] += usd), (this.cash -= usd);
    else {
      // The maker sells its own shares at its own average cost: with the reserved shares' basis stated on the market's
      // row (manual_position cost_yes / cost_no) that is (cost - reserved cost) / (shares - reserved shares);
      // without it, the whole position's average (pro rata, as before).
      const man = (this.parsed.get('markets') as MarketsDoc | undefined)?.manual?.get(m.id.toLowerCase());
      const reservedShares = outcome === 'YES' ? man?.yes : man?.no;
      const reservedCost = outcome === 'YES' ? man?.costYes : man?.costNo;
      const makerShares = p[sh] - (reservedShares ?? 0);
      const avg = man && !man.all && reservedCost !== undefined && makerShares > 1e-9 ? Math.max(0, p[cost] - reservedCost) / makerShares
        : p[sh] > 0 ? p[cost] / p[sh] : 0;
      const sold = Math.min(p[sh], size);
      p[sh] -= sold;
      p[cost] -= avg * sold;
      this.localRealized += usd - avg * sold;
      this.cash += usd;
    }
    this.positions.set(m.id, p);
    // Remember the fill by venue id: the placement reply may arrive after it.
    this.filled.set(oid, { shares: (this.filled.get(oid)?.shares ?? 0) + size, at: t });
    const d = this.doubt.get(oid);
    if (d) d.sold += size;
    const cid = this.byOid.get(oid);
    const o = cid ? this.own.get(cid) : undefined;
    if (o) {
      // Found by a property test: a REST row may already include a fill whose stream frame arrives later,
      // so fills are never subtracted from a remaining that came from a row. remaining = min(size - fills seen for its
      // id, the latest row's remaining); an order adopted from a row has no known size and is not reduced by fills
      // (over-reserved until the next row: the safe side) and is never closed by them.
      this.refresh(o);
      if (o.remaining <= 1e-9 && !o.sizeUnknown) this.gone(o.cid, t);
    }
    this.noteFill(t, m.id, usd);
    this.note('info', 'fill', { market: m.slug, outcome, side, price, size });
    return [{ s: 'due', id: m.id }]; // react to fills immediately, not on the next timer
  }

  /** Fill reaction: a burst of fills drops that market (or everything) to minimum size for a while. Never cancels. */
  private noteFill(now: number, marketId: string, usd: number): void {
    const c = this.cfg?.fillCooldown;
    this.lastFillAt.set(marketId, now);
    if (!c) return;
    this.recentFills = this.recentFills.filter((f) => now - f.ts <= c.windowMs);
    this.recentFills.push({ ts: now, marketId, usd });
    const here = this.recentFills.filter((f) => f.marketId === marketId).reduce((s, f) => s + f.usd, 0);
    const all = this.recentFills.reduce((s, f) => s + f.usd, 0);
    if (here >= c.marketUsd) this.coolMarket.set(marketId, now + c.marketMs);
    if (all >= c.allUsd) this.coolAll = now + c.allMs;
  }

  private accepted(t: number, m: MmMarket, outcome: Outcome, token: string, side: Side, price: number, rem: number, oid: string): Signal[] {
    if (this.closed.has(oid)) return [];
    const prev = this.own.get(this.byOid.get(oid) ?? '');
    // The accept can report the pre-fill size: never raise a remaining we already reduced.
    const remaining = Math.min(rem, prev?.remaining ?? Infinity, rem - (this.filled.get(oid)?.shares ?? 0));
    if (remaining <= 1e-9) return [];
    if (prev) prev.remaining = remaining;
    else {
      this.adopt(t, m, outcome, token, side, price, remaining, oid, false);
      this.own.get(`adopt:${oid}`)!.size = rem; // the accept reports the order's size: fills are counted from it (refresh)
    }
    return [];
  }

  /**
   * An order we see resting but did not learn from a placement reply: adopted as an order of its own (an earlier
   * process's order, the live bot's in shadow mode, or ours whose reply is still on its way: the reply then merges it).
   * Never bound to one of our placements by (token, side, price) (a placement's venue id comes only from its
   * own reply); an uncertain placement counts as present while such an unheld row exists (resynced, `unheld`).
   */
  private adopt(t: number, m: MmMarket, outcome: Outcome, token: string, side: Side, price: number, remaining: number, oid: string, rest: boolean): void {
    const cid = `adopt:${oid}`;
    // From a REST row its original size is unknown (the row may already include fills not yet seen on the stream).
    this.own.set(cid, { cid, oid, marketId: m.id, token, outcome, side, price, size: remaining, remaining, state: 'live', adopted: true, sentT: t, placedAt: t, tag: 'adopted', ...(rest ? { sizeUnknown: true, restRem: remaining } : {}) });
    this.byOid.set(oid, cid);
    if (rest) this.restFirst.add(cid);
  }

  /**
   * What is left of our placement of `size` once its venue id `oid` is known: what the order already holding that id
   * says (`known`: an adopted twin, updated by every fill since), else the size less the fills already seen for the id
   * (the stream may report fills before the reply). The one rule for replies, deadline settlement and takeovers.
   */
  private replyRemaining(size: number, oid: string, known?: MmOrder): number {
    // Our order's own size less the fills seen for its id is exact; an adopted twin (possibly from a lagging REST row)
    // can only lower it (never raise it from a stale row).
    return Math.min(known ? known.remaining : Infinity, size - (this.filled.get(oid)?.shares ?? 0));
  }

  /**
   * A merge of ours settled at `t`: take `n` pairs off the market's position (cost basis at the average cost; n = 0 when
   * the position already shows it) and keep this view against REST reads requested within the REST lag, which may still
   * show the pairs. Cash is NOT credited here: it comes from the account read (never over-stated).
   */
  settleMerge(marketId: string, n: number, t: number): void {
    const p = this.positions.get(marketId);
    if (p && n > 0) {
      const yes = Math.max(0, p.yes - n), no = Math.max(0, p.no - n);
      this.positions.set(marketId, { ...p, yes, no, costYes: p.yes > 0 ? (p.costYes * yes) / p.yes : 0, costNo: p.no > 0 ? (p.costNo * no) / p.no : 0 });
    }
    this.localAt.set(marketId, t);
  }

  /** Our placement went out (the machine registers it before the action leaves). */
  addPending(o: MmOrder): void { this.own.set(o.cid, o); }

  // ---- ctl inputs ----
  private ctl(t: number, d: string): Signal[] {
    let m: CtlIn;
    try { m = JSON.parse(d); } catch { return []; }
    switch (m?.op) {
      case 'doc': return this.acceptDoc(m.name, m.body);
      case 'markets':
        // A discovery that started before a newer markets document was accepted read the older rows
        // (and their quote_until): it must not overwrite the newer data. The edge runs a follow-up under the new document.
        if (typeof m.rev === 'number' && m.rev < this.marketsRev) { this.note('warn', 'discovery_stale', { rev: m.rev, accepted: this.marketsRev }); return []; }
        return this.setMarkets(t, m.markets);
      case 'book': return this.restBook(t, m);
      case 'account': return this.resynced(t, m);
      case 'account_failed':
        this.note('error', 'resync_failed', { err: m.why });
        return [{ s: 'account_failed' }];
      case 'pnl':
        // The figure is taken as given; "invalid" starts (or continues) the bad-checkpoint clock.
        this.lineage = typeof m.lineageUsd === 'number' ? m.lineageUsd : undefined;
        this.pnlBadSince = m.status !== 'invalid' ? null : (this.pnlBadSince ?? t);
        return [{ s: 'pnl', status: m.status }];
      case 'placed': return this.placed(t, m.results);
      case 'cancelled': return this.cancelled(t, m.results);
      case 'cancel_all_done': return [{ s: 'cancel_all_done', cid: m.cid, ok: m.ok }];
      case 'kill': return [{ s: 'kill', why: m.why ?? 'kill' }];
      case 'refused': return this.refused(t, m.cid, m.why);
      case 'merged': return typeof m.cid === 'string' && ['accepted', 'settled', 'failed', 'uncertain'].includes(m.status) ? [{ s: 'merged', cid: m.cid, status: m.status, ...(typeof m.reason === 'string' ? { reason: m.reason } : {}), ...(typeof m.batch === 'string' ? { batch: m.batch.toLowerCase() } : {}) }] : [];
      default: return [];
    }
  }

  private acceptDoc(name: string, body: unknown): Signal[] {
    if (typeof name !== 'string') return [];
    if (name === 'maker') {
      try {
        const first = this.cfg === null;
        this.cfg = acceptMaker(body, this.cfg);
        this.docs.set(name, body);
        if (!first) this.note('info', 'config_reloaded', { portfolioBuyMultiple: this.cfg.portfolioBuyMultiple, quote: this.cfg.quote, limits: this.cfg.limits });
      } catch (err) {
        this.note('error', 'config_reload_failed', { err: String((err as Error)?.message ?? err) });
        return [];
      }
      return [{ s: 'doc', name }];
    }
    const check = VALIDATORS[name];
    try {
      const parsed = check ? check(body, this.parsed.get(name), this.now) : null;
      this.docs.set(name, body);
      this.parsed.set(name, parsed);
      if (name === 'fairs') this.note('info', 'fairs_loaded', { count: (parsed as Map<string, unknown>).size });
    } catch (err) {
      this.note('error', name === 'fairs' ? 'fairs_reload_failed' : 'doc_rejected', { name, err: String((err as Error)?.message ?? err) });
      return [];
    }
    // A newly accepted market list re-filters the latest discovery at once: removed rows stop now, and an
    // earlier quote_until applies now (a later one waits for the next discovery).
    if (name === 'markets') {
      this.marketsRev++;
      const ids = (this.parsed.get(name) as MarketsDoc).ids;
      const cut = this.quoteUntil();
      const earlier = (id: string) => { const qu = cut.get(id.toLowerCase()), cur = this.mkts.get(id); return qu !== undefined && cur !== undefined && (cur.closeAt === null || qu < cur.closeAt); };
      if (this.marketsSeen && this.discovered.some((m) => m && typeof m.id === 'string' && (this.mkts.has(m.id) !== ids.has(m.id.toLowerCase()) || earlier(m.id)))) {
        return [{ s: 'doc', name }, ...this.setMarkets(this.now, this.discovered)];
      }
    }
    return [{ s: 'doc', name }];
  }

  private setMarkets(t: number, list: MmMarket[]): Signal[] {
    const first = !this.marketsSeen;
    this.marketsSeen = true;
    this.discovered = Array.isArray(list) ? list : [];
    // The venue adapter discovers from the markets FILE, which the state may have refused. Only conditions of
    // the last ACCEPTED markets document are managed: a refused row never becomes a market, and a row removed from an
    // accepted document stops being quoted at once (its accounting identity is retired as for any removal).
    const accepted = (this.parsed.get('markets') as MarketsDoc | undefined)?.ids ?? (this.marketsDocRequired ? new Set<string>() : undefined);
    const keep = new Set<string>();
    const added: string[] = [];
    const removed: string[] = [];
    const cut = this.quoteUntil();
    for (let m of this.discovered) {
      if (!m || typeof m.id !== 'string' || typeof m.yesToken !== 'string' || typeof m.noToken !== 'string' || !(m.priceScale > 0)) continue;
      if (accepted && !accepted.has(m.id.toLowerCase())) continue;
      // The accepted document's quote_until bounds the close at once, whatever rows the discovery read.
      const qu = cut.get(m.id.toLowerCase());
      if (qu !== undefined && (m.closeAt === null || qu < m.closeAt)) m = { ...m, closeAt: qu };
      keep.add(m.id);
      const old = this.mkts.get(m.id);
      if (old && (old.yesToken !== m.yesToken || old.noToken !== m.noToken)) {
        // The condition's tokens changed: a replacement. The old identity is retired like a removed
        // market (its orders are cancelled, its late fills still counted); the book of the old token is dropped.
        this.note('warn', 'market_replaced', { slug: m.slug });
        this.retire(old, t);
        removed.push(m.id);
      }
      if (!this.mkts.has(m.id)) (added.push(m.id), this.note('info', 'market_added', { slug: m.slug, family: m.family, lp: m.lp }));
      this.mkts.set(m.id, m);
      this.retired.delete(pairKey(m)); // quoted again under the same identity
      this.byToken.set(m.yesToken, { m, outcome: 'YES' });
      this.byToken.set(m.noToken, { m, outcome: 'NO' });
    }
    for (const [id, m] of this.mkts) {
      if (keep.has(id)) continue;
      this.note('info', 'market_removed', { slug: m.slug });
      this.retire(m, t);
      removed.push(id);
    }
    return [{ s: 'markets', first, added, removed }];
  }

  /** quote_until (ms) of each row of the accepted markets document, by lower-case condition id. */
  private quoteUntil(): Map<string, number> {
    const out = new Map<string, number>();
    if (!this.parsed.has('markets')) return out;
    const body = this.docs.get('markets') as { markets?: { condition_id?: unknown; quote_until?: unknown }[] } | undefined;
    for (const r of Array.isArray(body?.markets) ? body!.markets : []) {
      if (!r || typeof r.condition_id !== 'string' || typeof r.quote_until !== 'string') continue;
      const ms = Date.parse(r.quote_until);
      if (Number.isFinite(ms)) out.set(r.condition_id.toLowerCase(), ms);
    }
    return out;
  }

  /** Stop quoting a market but keep its accounting identity (token -> market, scale) until pruneRetired lets it go. */
  private retire(m: MmMarket, t: number): void {
    this.mkts.delete(m.id);
    this.books.delete(m.id);
    this.retired.set(pairKey(m), { m, at: t });
  }

  /**
   * Markets of event `groupId` no longer quoted (removed from the markets document, or retired by a replacement under
   * another id) that still have an order of ours (pending, live, cancelling, unresolved) or a position: their
   * liability stays in the event's budget until then.
   */
  retiredMembers(groupId: string): MmMarket[] {
    const out = new Map<string, MmMarket>();
    for (const { m } of this.retired.values()) {
      if (m.groupId !== groupId || this.mkts.has(m.id) || out.has(m.id)) continue;
      const p = this.positions.get(m.id);
      const holds = (p !== undefined && (Math.abs(p.yes) > 1e-9 || Math.abs(p.no) > 1e-9)) || [...this.own.values()].some((o) => o.marketId === m.id);
      if (holds) out.set(m.id, m);
    }
    return [...out.values()];
  }

  /** A market by condition id, quoted or not: the current one, else its latest retained accounting identity. */
  identity(id: string): MmMarket | undefined {
    const cur = this.mkts.get(id);
    if (cur) return cur;
    let found: MmMarket | undefined;
    for (const r of this.retired.values()) if (r.m.id === id) found = r.m;
    return found;
  }

  /**
   * At a successful account resync (requested at `started`): forget a retired identity once nothing can still need it:
   * retired for at least the REST lag, no order of ours on its tokens (pending, live, cancelling: so no result is still
   * outstanding), no fill within the REST lag, and no position left (unless the market is quoted again under the same
   * id). Its fill time and cooldown go with it when the market is not quoted any more. So the retained set is bounded
   * by the markets with orders, recent fills or positions.
   */
  private pruneRetired(started: number, lag: number): void {
    for (const [k, r] of this.retired) {
      const id = r.m.id;
      const current = this.mkts.has(id);
      const p = this.positions.get(id);
      // The tokens still resolving to this identity (a token kept by a replacement belongs to the new one).
      const toks = [r.m.yesToken, r.m.noToken].filter((tok) => this.byToken.get(tok)?.m === r.m);
      const busy = started - r.at < lag
        || [...this.own.values()].some((o) => toks.includes(o.token))
        || [...this.lost.values()].some((l) => toks.includes(l.o.token)) // a placement that may still answer
        || started - (this.lastFillAt.get(id) ?? -Infinity) < lag
        || (!current && p !== undefined && (Math.abs(p.yes) > 1e-9 || Math.abs(p.no) > 1e-9));
      if (busy) continue;
      this.retired.delete(k);
      for (const tok of toks) this.byToken.delete(tok);
      if (!current) (this.lastFillAt.delete(id), this.coolMarket.delete(id));
    }
  }

  /** One REST resync, with Engine.resync's rules for a REST view that lags the matching engine. */
  private resynced(t: number, r: Extract<CtlIn, { op: 'account' }>): Signal[] {
    const started = r.reqT;
    // A snapshot requested before one already applied describes an older account: it changes nothing (it
    // could resurrect an order a newer snapshot settled). Nothing is blacklisted, so genuinely new orders in a
    // later snapshot are still adopted. Checked before ANY bookkeeping (absence counts, freshness):
    //   - reqT must be a finite time not after this event (a read starts before its result is logged; the edge takes
    //     reqT from the event log's own monotonic clock: 5 s slack), so a malformed or wall-clock reqT cannot poison
    //     the ordering for good;
    //   - a duplicate is refused: the same request generation (`gen`, from src/mm/edge/reads.ts) or, in logs without it,
    //     the same reqT, would otherwise count one absence twice.
    const gen = r.gen;
    const why = typeof started !== 'number' || !Number.isFinite(started) ? 'bad_reqT'
      : started > t + REQ_FUTURE_SLACK_MS ? 'reqT_in_future'
      : gen !== undefined && !(typeof gen === 'number' && Number.isInteger(gen) && gen > this.acctGen) ? 'stale_or_duplicate_gen'
      : gen === undefined ? (started > this.acctHW ? null : 'stale_or_duplicate') : (started >= this.acctHW ? null : 'stale');
    if (why) {
      this.note('warn', 'account_stale', { reqT: Number.isFinite(started) ? started : String(started), applied: this.acctHW, why });
      return [{ s: 'account_stale' }];
    }
    this.acctHW = started;
    if (gen !== undefined) this.acctGen = gen;
    const lag = this.cfg?.restLagMs ?? 35_000;
    const rows = Array.isArray(r.orders) ? r.orders : [];
    const seen = new Set(rows.map((o) => o.oid));
    const out: Signal[] = [{ s: 'account', reqT: r.reqT }];
    // Operation deadlines: a placement whose reply never came must not keep its market busy
    // forever, and its silence proves nothing (the executor may still be pacing or signing it). Once the operation is
    // older than the deadline, this (successful) snapshot starts the recovery: a placement present on the account (a
    // row at its token, side and price not already ours) becomes that live order; otherwise it becomes an UNRESOLVED
    // order (live, uncertain, no venue id): its exposure still counts, its market is free again, its key is not quoted
    // twice (plan.ts), and while no reply has come it is never taken as absent (`placedAt` Infinity); after
    // an uncertain reply, only from snapshots requested at least the REST lag after that reply (the loop below). A late
    // reply, a refusal or the stream still resolves it at any time; its GTD expiry ends it.
    // A cancel still outstanding on an order the snapshot shows is retried: the order is live again and its market
    // requoted.
    const deadline = this.cfg?.orderDeadlineMs ?? 35_000;
    for (const o of [...this.own.values()]) {
      if (o.state !== 'pending' || started - o.sentT < deadline) continue;
      out.push({ s: 'due', id: o.marketId });
      // No reply yet: no time proves it absent, and no venue order at its (token, side, price) is proof of its identity
      // (such a row may be another order, smaller, or already filled). It stays unresolved under its own cid
      // with its FULL size reserved until its own reply (which binds its venue id; a row adopted meanwhile merges into it
      // then), a certain refusal, or its GTD expiry. Rows at its key are adopted as orders of their own (below).
      Object.assign(o, { state: 'live', uncertain: true, placedAt: Infinity });
      this.missing.delete(o.cid);
      this.note('warn', 'place_unresolved', { cid: o.cid, absentFrom: null });
    }
    for (const o of this.own.values()) {
      if (o.state !== 'cancelling' || !o.oid || !seen.has(o.oid) || started - (this.cancelAt.get(o.cid) ?? o.sentT) < deadline) continue;
      o.state = 'live';
      this.cancelAt.delete(o.cid);
      this.note('warn', 'cancel_retry', { cid: o.cid });
      out.push({ s: 'due', id: o.marketId });
    }
    // An order is only forgotten when it is old enough for REST to show it AND absent from two snapshots in a row;
    // the stream and cancel replies are the fast path. Placements still waiting for their reply are judged above.
    // An order without a venue id (uncertain) is present when a row at its key that is no other order's exists: the
    // rows below hand it that id.
    const unheld = (o: MmOrder) => rows.some((x) => x.token === o.token && x.side === o.side && x.price === o.price && x.remaining > 1e-9 && !this.byOid.has(x.oid) && !this.closed.has(x.oid));
    for (const o of [...this.own.values()]) {
      if (o.state === 'pending') continue;
      if (o.oid ? seen.has(o.oid) : unheld(o)) { this.missing.delete(o.cid); continue; }
      // An unanswered placement (placedAt Infinity) is judged by its GTD expiry instead: once the venue has expired it
      // (plus the REST lag), it cannot rest.
      const expired = !o.oid && o.placedAt === Infinity && o.expiresAt !== undefined && started - o.expiresAt >= lag;
      if (!expired && !this.restFirst.has(o.cid) && started - o.placedAt < lag) continue;
      const n = (this.missing.get(o.cid) ?? 0) + 1;
      if (n >= 2) {
        this.forget(o.cid);
        // The documented close path. A venue order proven absent by a MATURE read (requested at least
        // the REST lag after it was placed or first seen) is closed like a cancelled one, so a stale accept or row cannot
        // recreate it as a phantom. A row-adopted order dropped by younger reads (restFirst) is only forgotten: such a
        // read may show the account as it was before the order appeared, and the next row re-adopts it.
        if (o.oid) (this.byOid.delete(o.oid), started - o.placedAt >= lag && this.closed.set(o.oid, t));
        else {
          // Absent long enough after the last moment it could have been accepted: gone. Still remembered for a while,
          // so a reply that arrives anyway is adopted, not ignored; its key may be quoted again.
          this.lost.set(o.cid, { o, at: t });
          this.note('warn', 'place_settled_by_account', { cid: o.cid, present: false });
          out.push({ s: 'due', id: o.marketId });
        }
      } else this.missing.set(o.cid, n);
    }
    for (const row of rows) {
      if (this.closed.has(row.oid)) continue; // a stale snapshot must not resurrect an order the stream closed
      const tk = this.byToken.get(row.token);
      if (!tk) continue; // not one of our markets (e.g. the taker's orders on a shared account)
      const prev = this.own.get(this.byOid.get(row.oid) ?? '');
      if (prev) (prev.restRem = row.remaining), this.refresh(prev);
      // Adopted at the row's remaining, never less: the row may or may not already include fills the stream reported
      // (subtracting them could count a fill twice: property test). Its own reply, if it is ours, settles the size.
      else if (row.remaining > 1e-9) this.adopt(t, tk.m, tk.outcome, row.token, row.side, row.price, row.remaining, row.oid, true);
    }
    // Positions and cash from REST can be older than fills already applied from the stream: keep the local view of a
    // market (and of cash) that filled within the lag window.
    const fresh = (id: string) => started - (this.lastFillAt.get(id) ?? -Infinity) < lag || started - (this.localAt.get(id) ?? -Infinity) < lag;
    const next = new Map<string, Position>();
    for (const p of Array.isArray(r.positions) ? r.positions : []) next.set(p.marketId, { ...p });
    // The latest account read's own positions, kept whatever the fill rule below decides (sellPosition).
    this.restPos.clear();
    for (const p of Array.isArray(r.positions) ? r.positions : []) this.restPos.set(p.marketId, { ...p });
    for (const [id, p] of this.positions) if (fresh(id)) next.set(id, p);
    for (const id of [...next.keys()]) if (!this.positions.has(id) && fresh(id)) next.delete(id);
    this.positions.clear();
    for (const [id, p] of next) this.positions.set(id, p);
    if (![...this.lastFillAt.values()].some((x) => started - x < lag) && Number.isFinite(r.cash)) this.cash = r.cash;
    this.lastAccountOk = t;
    for (const m of [this.closed, this.rejected]) for (const [k, x] of m) if (started - x > TTL_MS) m.delete(k);
    for (const [k, f] of this.filled) if (started - f.at > TTL_MS && !this.byOid.has(k)) this.filled.delete(k); // kept while an order holds the id (refresh)
    for (const [k, l] of this.lost) if (started - l.at > TTL_MS) this.lost.delete(k);
    for (const [k, d] of this.doubt) if (started - d.at >= lag) this.doubt.delete(k); // positions from here on show it
    // Lifetime bounds: warnings may repeat after TTL_MS, expired cooldowns read like absent ones,
    // aliases only live as long as the order they name, retired identities go once nothing needs them.
    for (const [k, x] of this.warned) if (started - x > TTL_MS) this.warned.delete(k);
    for (const [k, x] of this.localAt) if (started - x >= lag) this.localAt.delete(k);
    for (const [k, x] of this.coolMarket) if (x <= t) this.coolMarket.delete(k);
    for (const [a, c] of this.alias) if (!this.own.has(c)) this.alias.delete(a);
    this.pruneRetired(started, lag);
    return out;
  }

  /** Results of one placement batch, with Engine.send's rules. */
  private placed(t: number, results: Extract<CtlIn, { op: 'placed' }>['results']): Signal[] {
    const out: Signal[] = [];
    for (const r of Array.isArray(results) ? results : []) {
      const o = this.own.get(r.cid);
      if (!o) { out.push(...this.lateReply(t, r)); continue; }
      // Defensive (a second reply for a cid that already has a venue id, naming another one): both orders exist. The one
      // it holds stays (with any cancel outstanding); the reply's id becomes an order of its own, never dropped.
      if (o.oid && r.ok && r.oid && r.oid !== o.oid && !this.byOid.has(r.oid) && !this.closed.has(r.oid)) {
        const tk = this.byToken.get(o.token);
        const remaining = this.replyRemaining(o.size, r.oid);
        this.note('warn', 'place_reply_other_order', { cid: o.cid, held: o.oid, reply: r.oid });
        if (tk && remaining > 1e-9) (this.adopt(t, tk.m, tk.outcome, o.token, o.side, o.price, remaining, r.oid, false), out.push({ s: 'due', id: tk.m.id }));
        continue;
      }
      // Still waiting for its reply: pending, or unresolved after the operation deadline (live, uncertain, no venue id).
      const unresolved = o.state !== 'pending' && o.uncertain === true && !o.oid;
      if (o.state !== 'pending' && !unresolved) continue;
      const m = this.mkts.get(o.marketId);
      if (unresolved) out.push({ s: 'due', id: o.marketId }); // its key may be planned normally again
      if (r.ok && r.oid) {
        // A fill, a close or the accept may have reached us on the stream before this reply.
        const known = this.own.get(this.byOid.get(r.oid) ?? '');
        const remaining = this.replyRemaining(o.size, r.oid, known);
        if (this.closed.has(r.oid) || remaining <= 1e-9) {
          if (known) this.forget(known.cid);
          this.forget(o.cid);
          continue;
        }
        Object.assign(o, { oid: r.oid, remaining, state: 'live', placedAt: t, uncertain: false });
        this.missing.delete(o.cid); // a count started by the operation deadline (absent while the reply was on its way)
        if (known && known !== o) this.merge(known, o); // one order, one identity: an outstanding cancel of `known` reaches `o`
        this.byOid.set(r.oid, o.cid);
      } else if (r.uncertain && unresolved) {
        o.placedAt = t; // the reply bounds the moment it could have been accepted
      } else if (r.uncertain) {
        // Outcome unknown: assume it is resting (counts for planning and risk) until REST or the stream settles it.
        Object.assign(o, { state: 'live', uncertain: true, placedAt: t });
        this.note('warn', 'place_uncertain', { slug: m?.slug, outcome: o.outcome, side: o.side, price: o.price, size: o.size });
        out.push({ s: 'resync', why: 'place_uncertain' });
      } else {
        this.rejected.set(okey(o), t + (this.cfg?.rejectCooldownMs ?? 30_000));
        this.note('warn', 'place_rejected', { slug: m?.slug, outcome: o.outcome, side: o.side, price: o.price, size: o.size, reason: r.reason });
        this.forget(o.cid);
        out.push({ s: 'due', id: o.marketId });
      }
    }
    return out;
  }

  /**
   * The reply to a placement we already forgot (its outcome was unknown for longer than it could take). Never
   * ignored: a fill was accounted by token anyway; an order that rests is adopted, so the plan keeps or cancels it.
   */
  private lateReply(t: number, r: Extract<CtlIn, { op: 'placed' }>['results'][number]): Signal[] {
    const l = this.lost.get(r?.cid);
    if (!l) return [];
    this.note('warn', 'place_late_reply', { cid: r.cid, ok: r.ok, uncertain: r.uncertain === true });
    // Still uncertain: it may rest after all. It comes back as unresolved under its own cid (dollars,
    // key and the retired identity of its tokens kept) and the absence rule restarts from this reply.
    if (r.uncertain && !r.ok) {
      this.lost.delete(r.cid);
      this.own.set(l.o.cid, { ...l.o, state: 'live', uncertain: true, oid: undefined, placedAt: t });
      return [{ s: 'due', id: l.o.marketId }];
    }
    this.lost.delete(r.cid);
    // Not placed: nothing to add.
    if (!(r.ok && r.oid) || this.closed.has(r.oid) || this.byOid.has(r.oid)) return [];
    const remaining = this.replyRemaining(l.o.size, r.oid);
    if (!this.byToken.has(l.o.token) || remaining <= 1e-9) return [];
    // Its own identity: matched by cid and venue id, never by (token, side, price) onto another order.
    this.own.set(l.o.cid, { ...l.o, oid: r.oid, remaining, state: 'live', uncertain: false, placedAt: t });
    this.byOid.set(r.oid, l.o.cid);
    return [{ s: 'due', id: l.o.marketId }];
  }

  /** Results of cancels: `gone` = certainly no longer resting; anything else is still resting as far as we know. */
  private cancelled(t: number, results: Extract<CtlIn, { op: 'cancelled' }>['results']): Signal[] {
    const out: Signal[] = [];
    for (const r of Array.isArray(results) ? results : []) {
      const o = this.own.get(this.resolve(r.cid));
      // The result names the venue order the cancel ACTED on. Only that order's fate is known: when the cid now
      // stands for another venue id (an alias merged, a reply bound later), that other order is untouched.
      if (typeof r.oid === 'string' && r.oid !== o?.oid) {
        const holder = this.own.get(this.byOid.get(r.oid) ?? '');
        if (r.gone) { if (holder) this.gone(holder.cid, t); else this.closed.set(r.oid, t); }
        else if (holder?.state === 'cancelling') (holder.state = 'live'), this.cancelAt.delete(holder.cid), out.push({ s: 'due', id: holder.marketId });
        if (o?.state === 'cancelling') (o.state = 'live'), this.cancelAt.delete(o.cid), out.push({ s: 'due', id: o.marketId }); // its cancel was for another order
        continue;
      }
      if (!o) continue;
      if (r.gone) this.gone(o.cid, t);
      else if (o.state === 'cancelling') (o.state = 'live'), this.cancelAt.delete(o.cid), out.push({ s: 'due', id: o.marketId });
    }
    return out;
  }

  private refused(t: number, cid: string, why: string): Signal[] {
    cid = this.resolve(cid);
    const o = this.own.get(cid);
    if (!o) return [];
    this.note('warn', 'action_refused', { cid, why, state: o.state });
    if (o.state === 'pending' || (o.uncertain === true && !o.oid && why !== 'no_venue_id')) { // never sent (an unresolved one too)
      this.rejected.set(okey(o), t + (this.cfg?.rejectCooldownMs ?? 30_000));
      this.forget(cid);
    } else if (o.state === 'cancelling') (o.state = 'live'), this.cancelAt.delete(cid);
    return [{ s: 'due', id: o.marketId }];
  }
}
