// Paper executor: a simulated venue inside the live process. Orders fill against the LIVE book (as the edge saw it
// when the order "arrives", one seeded delay after the action), with the offline simulator's fill rules
// (src/sim/book.ts: displayed size only, never worse than the limit, liquidity we took stays gone until the venue
// changes that level). Resting GTC orders fill when the live book crosses them.
//
// Everything it "sends" and "receives" is logged as synthetic traffic in the same shapes the real venue uses, so the
// machine decodes it through the same code path as live orders and a replay of the log is exact:
//   req/res with "paper:/order/v1/..." URLs and "synthetic": true in every body,
//   account frames on connection "paper-acct" (op update / channel account_events, "synthetic": true).
// Timeline per order: action at t; the venue matches at t + d1; the reply and the account frames arrive at t + d1 + d2.
import type { Action, Event } from './events.ts';
import { refuse, type ExecCtx, type Executor } from './exec.ts';
import { FillBook, type Consume } from '../sim/book.ts';
import { rng } from '../sim/sim.ts';
import { Decoder } from '../sm/state.ts';
import type { Lv } from '../sm/state.ts';

type Place = Extract<Action, { type: 'place' }>;
interface PCycle { cond: string; up: string; down: string; obsAt: number; done: boolean }
interface POrder { a: Place; oid: string; hash: string; cond: string; up: boolean; filled: number; resting: boolean; done: boolean }

export interface PaperOptions {
  ctx: ExecCtx;
  latencyMs: number; jitterMs: number; seed: number; // each way: latencyMs + jitterMs * U(0,1)
  consume?: Consume;
  blockedTokens?: Set<string>;
  setTimeout?: (fn: () => void, ms: number) => unknown;
  restore?: { cond: string; up: string; down: string; obsAt: number; positions: Record<string, number> }[]; // the machine's restored holdings
}

export class PaperExecutor implements Executor {
  readonly kind = 'paper';
  private o: PaperOptions;
  private rand: () => number;
  private dec = new Decoder();
  private cycles = new Map<string, PCycle>();
  private tokens = new Map<string, string>(); // token -> cond
  private books = new Map<string, FillBook>();
  private orders = new Map<string, POrder>(); // by cid
  private byOid = new Map<string, POrder>();
  private n = 0;
  private seq = 0;
  private fid = 0;
  private pending = 0; // scheduled venue events not yet delivered
  private positions = new Map<string, number>(); // token -> shares at the paper venue (as delivered to us)
  private inhibited: string | null = null;
  private resyncSoon = false;
  private timer: ReturnType<typeof setInterval> | null = null;
  private later: (fn: () => void, ms: number) => unknown;

  constructor(o: PaperOptions) {
    this.o = o;
    this.rand = rng(o.seed);
    this.later = o.setTimeout ?? ((fn, ms) => setTimeout(fn, ms));
    for (const r of o.restore ?? []) { // the paper venue holds what the machine restored from an earlier run
      this.cycles.set(r.cond, { cond: r.cond, up: r.up, down: r.down, obsAt: r.obsAt, done: false });
      this.tokens.set(r.up, r.cond); this.tokens.set(r.down, r.cond);
      for (const [tk, sh] of Object.entries(r.positions)) if (sh > 1e-9) this.positions.set(tk, sh);
    }
  }

  private delay(): number { return this.o.latencyMs + this.o.jitterMs * this.rand(); }
  private emit = (e: Parameters<ExecCtx['emit']>[0]) => this.o.ctx.emit(e);
  private schedule(ms: number, fn: () => void): void { this.pending++; this.later(() => { this.pending--; fn(); }, ms); }

  start(): void {
    this.emit({ k: 'open', c: 'paper-acct', url: 'paper://account-stream' });
    this.emit({ k: 'in', c: 'paper-acct', d: JSON.stringify({ op: 'subscribed', channel: 'account_events', synthetic: true }) });
    this.resync();
    this.timer = setInterval(() => this.resync(), 30_000); // as the live edge does
    this.timer.unref?.();
  }

  async stop(): Promise<void> { if (this.timer) clearInterval(this.timer); }
  inhibit(why: string): void { this.inhibited ??= why; }

  /** The live edge's REST resync, answered by the paper venue: our resting orders and positions on the followed cycles. */
  private resync(): void {
    const now = Date.now();
    const live = [...this.cycles.values()].filter((c) => c.obsAt + 120_000 > now).sort((a, b) => (a.cond < b.cond ? -1 : 1));
    if (!live.length) return;
    const tokens = live.flatMap((c) => [c.up, c.down]), conds = live.map((c) => c.cond);
    const rest = [...this.orders.values()].filter((o) => o.resting && !o.done && tokens.includes(o.a.token));
    const orders = rest.map((o) => ({ internal_id: o.oid, order_hash: o.hash, token_id: o.a.token, side: o.a.side, remaining_size_micro: String(Math.round((o.a.size - o.filled) * 1e6)), exchange: 'AGARA' }));
    const positions = tokens.filter((tk) => (this.positions.get(tk) ?? 0) > 1e-9).map((tk) => ({ token_id: tk, shares_micro: String(Math.round(this.positions.get(tk)! * 1e6)), exchange: 'AGARA' }));
    for (const [path, req, body] of [['/trade/v1/portfolio/open-orders/list', { token_ids: tokens }, { orders, pagination: { next_cursor: null } }], ['/trade/v1/portfolio/positions/list', { condition_ids: conds }, { positions }]] as const) {
      const id = this.o.ctx.nextReqId();
      this.emit({ k: 'req', id, m: 'POST', u: `paper:${path}`, d: JSON.stringify({ ...req, synthetic: true }) });
      this.emit({ k: 'res', id, s: 200, d: JSON.stringify({ ...body, synthetic: true }), ms: 0 });
    }
  }

  idle(): boolean { return this.pending === 0 && [...this.orders.values()].every((o) => o.done); }
  async confirmFlat(): Promise<boolean> { return this.idle(); }

  private book(cond: string): FillBook { let b = this.books.get(cond); if (!b) this.books.set(cond, (b = new FillBook(this.o.consume ?? 'change'))); return b; }

  /** The live market as the paper venue sees it. Never emits synchronously: crossings are delivered later. */
  observe(e: Event): void {
    if (e.k !== 'res' && e.k !== 'req' && !(e.k === 'in' && e.c.startsWith('agara-mkt')) && !(e.k === 'close' && e.c.startsWith('agara-mkt')) && e.k !== 'boot') return;
    for (const u of this.dec.decode(e)) {
      if (u.u === 'cycle') {
        if (!this.cycles.has(u.cond)) {
          this.cycles.set(u.cond, { cond: u.cond, up: u.up, down: u.down, obsAt: u.obsAt, done: false });
          if (!this.resyncSoon) { this.resyncSoon = true; this.schedule(1000, () => { this.resyncSoon = false; this.resync(); }); } // never emit inside observe
        }
        this.tokens.set(u.up, u.cond); this.tokens.set(u.down, u.cond);
      } else if (u.u === 'result') {
        const c = this.cycles.get(u.cond);
        if (c) { c.done = true; this.positions.delete(c.up); this.positions.delete(c.down); } // redeemed
      } else if (u.u === 'gap' && u.src === 'agara') {
        for (const [cond, b] of this.books) if (!u.token || this.tokens.get(u.token) === cond) b.clear();
      } else if (u.u === 'conn' && u.src === 'agara' && !u.up) {
        for (const b of this.books.values()) b.clear();
      } else if (u.u === 'book') {
        const cond = this.tokens.get(u.token), c = cond ? this.cycles.get(cond) : undefined;
        if (!c) continue;
        this.book(c.cond).apply(u.snap, u.bids, u.asks, u.token === c.down);
        for (const o of this.orders.values()) if (o.resting && !o.done && o.cond === c.cond) this.cross(o, e.t);
      }
    }
  }

  execute(a: Action): void {
    if (a.type === 'cancel') return this.cancel(a.cid);
    if (this.inhibited) return refuse(this.emit, a.cid, `inhibited:${this.inhibited}`);
    if (this.o.blockedTokens?.has(a.token)) return refuse(this.emit, a.cid, 'maker_market');
    if (this.orders.has(a.cid)) return refuse(this.emit, a.cid, 'duplicate_cid');
    const cond = this.tokens.get(a.token) ?? a.market, c = this.cycles.get(cond);
    const o: POrder = { a, oid: `paper-${++this.n}`, hash: `paper:${a.cid}`, cond, up: c?.up === a.token, filled: 0, resting: false, done: false };
    this.orders.set(a.cid, o); this.byOid.set(o.oid, o);
    const id = this.o.ctx.nextReqId();
    this.emit({ k: 'req', id, m: 'POST', u: 'paper:/order/v1/orders/signed', cid: a.cid, d: JSON.stringify({ token_id: a.token, side: a.side, time_in_force: a.tif, price_cents: a.price, shares: a.size, post_only: !!a.postOnly, order_hash: o.hash, synthetic: true }) });
    const t0 = performance.now();
    this.schedule(this.delay(), () => this.arrive(o, id, t0));
  }

  /** Deliver account frames (fills move the paper venue's positions as they reach us). */
  private deliver(frames: string[]): void {
    for (const f of frames) {
      const d = JSON.parse(f).data;
      if (d.kind === 'fill') this.positions.set(d.token_id, (this.positions.get(d.token_id) ?? 0) + (d.side === 'SELL' ? -1 : 1) * d.size / 100);
      this.emit({ k: 'in', c: 'paper-acct', d: f });
    }
  }

  private frame(data: Record<string, unknown>): string {
    return JSON.stringify({ op: 'update', channel: 'account_events', sequence: ++this.seq, data, synthetic: true });
  }
  private orderData(o: POrder, kind: string, extra: Record<string, unknown>): Record<string, unknown> {
    return { kind, order_id: o.oid, order_hash: o.hash, token_id: o.a.token, side: o.a.side, price: o.a.price, price_scale: 100, size_scale: 100, ...extra };
  }
  private fillFrames(o: POrder, m: Lv[]): string[] {
    return m.map(([p, x]) => this.frame(this.orderData(o, 'fill', { role: 'TAKER', fill_id: `paper-f${++this.fid}`, price: o.up ? p : 100 - p, size: Math.round(x * 100), settlement_mode: 'NORMAL', fee_micro: 0 })));
  }

  /** The order reaches the paper venue: match now, deliver the reply and the account frames one delay later. */
  private arrive(o: POrder, id: number, t0: number): void {
    const c = this.cycles.get(o.cond), a = o.a;
    const reply = (s: number, body: Record<string, unknown>, frames: string[]) => this.schedule(this.delay(), () => {
      this.emit({ k: 'res', id, s, d: JSON.stringify({ ...body, synthetic: true }), ms: Math.round((performance.now() - t0) * 10) / 10 });
      this.deliver(frames);
    });
    if (!c || c.done || Date.now() >= c.obsAt) { o.done = true; return reply(400, { code: 'market_closed' }, []); }
    const b = this.book(o.cond);
    const m = b.known ? b.match(a.side, o.up, a.price, a.size) : [];
    if (a.postOnly && m.length) { o.done = true; return reply(400, { code: 'post_only_would_cross' }, []); }
    const total = m.reduce((s, [, x]) => s + x, 0);
    if (a.tif === 'FOK' && total < a.size - 1e-9) { o.done = true; return reply(200, { order_id: o.oid, status: 'CANCELLED' }, [this.frame(this.orderData(o, 'order_cancelled', { remaining_size: Math.round(a.size * 100), reason: 'FOK_UNFILLED' }))]); }
    b.take(a.side, o.up, m);
    o.filled = total;
    const frames = this.fillFrames(o, m);
    const rem = a.size - total;
    let status: string;
    if (rem <= 1e-9) { o.done = true; status = 'FILLED'; }
    else if (a.tif === 'GTC' || a.tif === 'GTD') { o.resting = true; status = 'OPEN'; frames.push(this.frame(this.orderData(o, 'order_accepted', { remaining_size: Math.round(rem * 100), tif: a.tif }))); }
    else { o.done = true; status = 'CANCELLED'; frames.push(this.frame(this.orderData(o, 'order_cancelled', { remaining_size: Math.round(rem * 100), reason: 'UNFILLED_REMAINDER' }))); }
    reply(200, { order_id: o.oid, status }, frames);
  }

  /** A resting order the live book now crosses (matched at the venue now, reported one delay later). */
  private cross(o: POrder, _t: number): void {
    const c = this.cycles.get(o.cond);
    if (!c || c.done || Date.now() >= c.obsAt) return;
    const b = this.book(o.cond), m = b.match(o.a.side, o.up, o.a.price, o.a.size - o.filled);
    if (!m.length) return;
    b.take(o.a.side, o.up, m);
    o.filled += m.reduce((s, [, x]) => s + x, 0);
    if (o.filled >= o.a.size - 1e-9) { o.resting = false; o.done = true; }
    const frames = this.fillFrames(o, m);
    this.schedule(this.delay(), () => this.deliver(frames));
  }

  private cancel(cid: string): void {
    const o = this.orders.get(cid);
    if (!o) return refuse(this.emit, cid, 'cancel_not_ours');
    const id = this.o.ctx.nextReqId();
    this.emit({ k: 'req', id, m: 'DELETE', u: `paper:/order/v1/orders/${o.oid}`, cid, d: undefined });
    const t0 = performance.now();
    this.schedule(this.delay(), () => {
      const wasResting = o.resting && !o.done;
      if (wasResting) { o.resting = false; o.done = true; }
      const frames = wasResting ? [this.frame(this.orderData(o, 'order_cancelled', { remaining_size: Math.round((o.a.size - o.filled) * 100), reason: 'USER_CANCEL' }))] : [];
      this.schedule(this.delay(), () => {
        this.emit({ k: 'res', id, s: wasResting ? 200 : 409, d: JSON.stringify({ ...(wasResting ? { status: 'CANCELLED', order_id: o.oid } : { code: 'ORDER_NOT_OPEN' }), synthetic: true }), ms: Math.round((performance.now() - t0) * 10) / 10 });
        this.deliver(frames);
      });
    });
  }
}
