// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
// Maker simulator: the SAME maker machine on a recorded event log, with its orders resting at a simulated venue.
//   node src/mm/sim.ts <event-log dir> [--config config/mm.shadow.json] [--latency 20] [--jitter 20] [--seed 1]
//                      [--from ISO] [--to ISO] [--set key=value ...] [--out fills.jsonl] [--quiet] [--venue agara]
// Purpose: judge a quoting change on fills and reward score together. Same log + config + seed = byte-identical output.
//
// What is KEPT from the log (the outside world), in log order:
//   - market-stream frames: order books of the managed YES tokens (and trades, if the log has that channel), stream
//     closes and resets; the book the machine sees is rebuilt as recorded book MINUS the recorded account's resting
//     orders PLUS our simulated resting orders (shadow and live logs; a paper log's orders never were in the book);
//   - config documents (ctl `doc`; --config / --set replace the maker document), discovery results (ctl `markets`),
//     the 1 s timer, operator kills (ctl `kill`), other price feeds;
//   - positions and cash of the FIRST recorded REST resync (with --from: the last one before --from); the machine's
//     first resync is answered with them when that recorded read arrives.
// What is DROPPED and REPLACED by the simulated venue (src/mm/simlib/venue.ts):
//   - the recorded process's decisions (`act`) and their consequences: ctl `placed` / `cancelled` /
//     `cancel_all_done` / `refused`, every account-stream frame (Agara: agara-acct, paper-acct; any venue: its maker section's conns), every later REST resync
//     (`account`, `account_failed`), the P&L checkpoints (`pnl`: they carry the recorded account's realized P&L), and
//     all HTTP / WebSocket traffic (`req`, `res`, `out`, `open`);
//   - in their place the venue answers the machine's place / cancel / cancel_all / resync with the same ctl events and
//     account frames (on the venue's paper account stream, Agara "paper-acct") the live edge would produce, at simulated arrival times.
// Recorded account-stream frames and resync rows are still READ, only to know which recorded orders to subtract.
// Same-sequence order: the venue gives a trade, the book that shows it and the recorded account's own fill / accept /
// cancel of one engine event the SAME sequence, but they arrive in either order (the book often first). Read in
// arrival order, the foreign book dips for a moment on every recorded cancel (the book no longer shows the order, the
// account frame removing it from the subtraction has not arrived) and a trade is counted twice against the queue.
// bySequence() therefore moves an account or trade frame in front of the book frame (and an account frame in front of
// the trade frame) of the same sequence seen up to SEQ_WINDOW_MS earlier.
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import type { Event } from '../core/events.ts';
import type { EventInput } from '../core/log.ts';
import { readEvents } from '../core/log.ts';
import { buildMaker, PROFILES } from '../core/machines/maker.ts';
import { AGARA_MAKER } from '../venue-api/agara-maker.ts';
import { bootVenueName, makerVenue } from '../venue-api/maker.ts';
import type { MakerVenue } from '../venue-api/maker.ts';
import type { MakerMachine } from './machine.ts';
import { RecordedBooks } from './simlib/books.ts';
import { HORIZONS, SimVenue } from './simlib/venue.ts';
import type { VFill } from './simlib/venue.ts';
import { fx, iso, meanSe, midOf, parseTime, pct, rewardShare, table, yesSet } from './simlib/yes.ts';
import type { CtlIn, MmMarket, Position } from './types.ts';

export interface MakerSimOpts {
  latencyMs: number;
  jitterMs: number;
  seed: number;
  profile?: string; // overrides the boot event's profile
  maker?: unknown; // a maker document that replaces every logged one
  set?: [string, unknown][]; // dotted-path overrides applied to the maker document ('quote.targetShare', 0.8)
  from?: number;
  to?: number;
  // The venue whose maker section (src/venue-api/maker.ts) reads the log and writes the simulated venue's frames;
  // overrides the boot event's `cfg.mm.venue`; neither: 'agara'.
  venue?: string;
}

interface MStat { secs: number; two: number; band: number; share: number; reward: number; scored: number }

/** Apply dotted-path overrides to a copy of a document. */
export function applySets(body: unknown, sets: [string, unknown][] = []): unknown {
  if (!sets.length || typeof body !== 'object' || body === null) return body;
  const out = structuredClone(body) as Record<string, any>;
  for (const [path, v] of sets) {
    const ks = path.split('.');
    let o = out;
    for (const k of ks.slice(0, -1)) o = (o[k] ??= {});
    o[ks.at(-1)!] = v;
  }
  return out;
}

const SEQ_WINDOW_MS = 500;
type Kind = 'book' | 'trade' | 'acct' | null;
const NO_SEQ = { kind: null, seq: null } as const;
// The engine sequence of a frame comes from the venue's maker section (src/venue-api/maker.ts sequenceOf); a venue
// without one keeps log order.
function seqKind(e: Event, venue: () => MakerVenue): { kind: Kind; seq: string | null } {
  if (e.k !== 'in') return NO_SEQ;
  return venue().sequenceOf?.(e.c, e.d) ?? NO_SEQ;
}

/**
 * Events in log order, except that same-sequence frames come as account -> trade -> book (see the header). `venue`:
 * the maker section that reads the frames' sequences (default Agara; a getter, so a boot event can change it).
 */
export function* bySequence(events: Iterable<Event>, windowMs = SEQ_WINDOW_MS, venue: () => MakerVenue = () => AGARA_MAKER): Generator<Event> {
  const buf: { e: Event; kind: Kind; seq: string | null }[] = [];
  for (const e of events) {
    const x = { e, ...seqKind(e, venue) };
    let at = -1;
    if (x.seq && (x.kind === 'acct' || x.kind === 'trade')) {
      at = buf.findIndex((y) => y.seq === x.seq && (y.kind === 'book' || (x.kind === 'acct' && y.kind === 'trade')));
    }
    if (at >= 0) buf.splice(at, 0, { ...x, e: { ...e, t: buf[at]!.e.t } as Event });
    else buf.push(x);
    while (buf.length && buf[0]!.e.t < e.t - windowMs) yield buf.shift()!.e;
  }
  for (const y of buf) yield y.e;
}

export class MakerSim {
  machine: MakerMachine | null = null;
  /** The venue's maker section in use (opts.venue, else the boot event's, else Agara). */
  mv: MakerVenue;
  venueName: string;
  rec: RecordedBooks;
  readonly venue: SimVenue;
  readonly opts: MakerSimOpts;
  readonly stats = new Map<string, MStat>();
  readonly notes = new Map<string, number>();
  readonly actions = new Map<string, number>();
  /** Called once a second after the sample (src/mm/simlib/reconcile.ts compares the simulated and recorded orders here). */
  observer: ((t: number) => void) | null = null;
  firstT = NaN;
  lastT = NaN;
  executor = '?';
  private n = 0;
  private bseq = 0;
  private started = false;
  private acctInit = false;
  private waitingResync = false;
  private bootSeen = false;
  private warm = { docs: new Map<string, unknown>(), markets: null as MmMarket[] | null, account: null as { positions: Position[]; cash: number } | null };

  constructor(opts: MakerSimOpts) {
    this.opts = opts;
    this.venueName = opts.venue ?? 'agara';
    this.mv = makerVenue(this.venueName);
    this.rec = new RecordedBooks(true, this.mv);
    this.venue = new SimVenue({ latencyMs: opts.latencyMs, jitterMs: opts.jitterMs, seed: opts.seed, venue: this.mv }, {
      market: (id) => this.rec.markets.get(id),
      byToken: (t) => this.rec.byToken.get(t),
      foreign: (id) => this.rec.foreign(id),
      bookEvent: (id) => this.bookEvent(id),
      fair: (m, t) => (this.machine ? this.machine.profile.fairs.fair(m, t, this.machine.st)?.p ?? null : null),
      chunks: (id, side, price) => this.rec.chunksAt(id, side, price),
    }, (t, e) => this.toMachine(t, e));
  }

  /** The machine-facing book of a market: recorded foreign book plus our resting orders, as one snapshot frame. */
  private bookEvent(id: string): EventInput | null {
    const m = this.rec.markets.get(id);
    const f = this.rec.foreign(id);
    if (!m || !f) return null;
    const ours = yesSet(this.venue.resting(id).map((o) => ({ ...o, remaining: o.size - o.filled })), m.priceScale);
    const add = (ls: { price: number; size: number }[], more: { price: number; size: number }[]) => {
      const x = new Map<number, number>();
      for (const l of [...ls, ...more]) x.set(l.price, (x.get(l.price) ?? 0) + l.size);
      return [...x].sort((a, b) => a[0] - b[0]).map(([p, s]): [number, number] => [Math.round(p), Math.round(s * 1e6)]);
    };
    const bids = add(f.bids, ours.bid), asks = add(f.asks, ours.ask);
    return { k: 'in', c: this.rec.conn(id), d: this.mv.encodeBook({ token: m.yesToken, seq: ++this.bseq, bids, asks, priceScale: m.priceScale, sizeScale: 1e6 }) };
  }

  private toMachine(t: number, body: EventInput | null): void {
    const mm = this.machine;
    if (!body || !mm) return;
    const acts = mm.update({ ...body, n: ++this.n, t } as Event);
    for (const nt of mm.drainNotes()) this.notes.set(nt.event, (this.notes.get(nt.event) ?? 0) + 1);
    for (const a of acts) {
      this.actions.set(a.type, (this.actions.get(a.type) ?? 0) + 1);
      if (a.type === 'resync' && !this.acctInit) { this.waitingResync = true; continue; } // answered with the first recorded read
      this.venue.act(a, t);
    }
  }

  private ctlTo(t: number, c: CtlIn): void { this.toMachine(t, { k: 'in', c: 'ctl', d: JSON.stringify(c) }); }

  private initAccount(t: number, positions: Position[], cash: number): void {
    this.venue.setAccount(positions, cash);
    this.acctInit = true;
    if (this.waitingResync) (this.waitingResync = false), this.ctlTo(t, { op: 'account', reqT: t, ...this.venue.account() });
  }

  private onBoot(e: Extract<Event, { k: 'boot' }>): void {
    if (this.bootSeen) return; // a restart of the recorded process: our simulated process keeps running
    this.bootSeen = true;
    const mm = (e.cfg as any)?.mm ?? {};
    this.executor = String(mm.executor ?? (mm.shadow ? 'none' : '?'));
    this.pickVenue(e);
    this.rec = new RecordedBooks(this.executor !== 'paper', this.mv);
    this.profileName = this.opts.profile ?? mm.profile ?? 'v2';
  }
  private profileName: string | undefined;

  /** The first boot event's venue (cfg.mm.venue), unless opts.venue chose one. */
  private pickVenue(e: Extract<Event, { k: 'boot' }>): void {
    if (this.opts.venue !== undefined) return;
    const name = bootVenueName(e.cfg) ?? 'agara';
    // A restart of the recorded process keeps the simulated one running: it must be on the same venue.
    if (this.venuePicked) { if (name !== this.venueName) throw new Error(`maker sim: a later boot event names venue ${name}, the log started on ${this.venueName}`); return; }
    this.venuePicked = true;
    if (name === this.venueName) return;
    this.venueName = name;
    this.mv = makerVenue(name);
    this.venue.maker = this.mv;
  }
  private venuePicked = false;

  private start(t: number): void {
    this.started = true;
    this.firstT = t;
    this.machine = buildMaker({ mm: { profile: this.profileName ?? this.opts.profile ?? 'v2', cidPrefix: 'sim-', shadow: false } });
    this.machine.useVenue(this.venueName);
    // The simulated venue's account stream is up from the start (as the paper executor's): the recorded one is dropped.
    // The first subscription changes nothing but the machine's account-stream flag (read only by merges).
    this.toMachine(t, { k: 'in', c: this.mv.conns.paperAccount, d: this.mv.encodeSubscribed() });
    for (const [name, body] of this.warm.docs) this.ctlTo(t, { op: 'doc', name, body });
    if (this.warm.markets) this.ctlTo(t, { op: 'markets', reqT: t, markets: this.warm.markets });
    for (const id of this.rec.knownIds()) this.toMachine(t, this.bookEvent(id));
    if (this.warm.account) this.initAccount(t, this.warm.account.positions, this.warm.account.cash);
  }

  private docBody(name: string, body: unknown): unknown {
    if (name !== 'maker') return body;
    return applySets(this.opts.maker ?? body, this.opts.set);
  }

  /** One recorded event, in log order. */
  feed(e: Event): void {
    if (this.opts.to !== undefined && e.t >= this.opts.to) return;
    if (e.k === 'boot') return this.onBoot(e);
    const warm = this.opts.from !== undefined && e.t < this.opts.from;
    if (!warm && !this.started) this.start(e.t);
    if (this.started) this.venue.drain(e.t);
    this.lastT = e.t;
    const t = e.t;
    switch (e.k) {
      case 'timer':
        if (warm) return;
        this.venue.expire(t);
        this.toMachine(t, { k: 'timer' });
        this.sample(t);
        return this.observer?.(t);
      case 'close':
        if (this.mv.conns.market(e.c)) (this.rec.onClose(e.c), warm || this.toMachine(t, { k: 'close', c: e.c, ...(e.code !== undefined ? { code: e.code } : {}) }));
        else if (!this.isAcct(e.c) && !warm) this.toMachine(t, { k: 'close', c: e.c });
        return;
      case 'in':
        break;
      default:
        return; // act, req, res, out, open: the recorded process's own traffic
    }
    const { c, d } = e;
    if (c === 'ctl') {
      let m: CtlIn;
      try { m = JSON.parse(d); } catch { return; }
      switch (m?.op) {
        case 'doc': {
          const body = this.docBody(m.name, m.body);
          if (warm) this.warm.docs.set(m.name, body);
          else this.ctlTo(t, { op: 'doc', name: m.name, body });
          return;
        }
        case 'markets':
          this.rec.setMarkets(m.markets);
          if (warm) this.warm.markets = m.markets;
          else this.toMachine(t, { k: 'in', c, d });
          return;
        case 'account':
          this.rec.onAccount(m.reqT, m.orders);
          if (warm) this.warm.account = { positions: m.positions, cash: m.cash };
          else if (!this.acctInit) this.initAccount(t, m.positions, m.cash);
          return;
        case 'kill':
          if (!warm) this.toMachine(t, { k: 'in', c, d });
          return;
        default:
          return; // placed, cancelled, cancel_all_done, refused, account_failed, pnl
      }
    }
    if (this.isAcct(c)) {
      // an own order the book already showed but the subtraction did not yet know: the foreign book changed
      const id = this.rec.onAcct(t, d);
      if (id && !warm && this.started) (this.venue.bookChanged(id, t), this.toMachine(t, this.bookEvent(id)));
      return;
    }
    if (this.mv.conns.market(c)) {
      const r = this.rec.onMkt(c, d);
      if (warm) return;
      if (r.kind === 'book') (this.venue.bookChanged(r.id, t), this.toMachine(t, this.bookEvent(r.id)));
      else if (r.kind === 'trade') this.venue.trade(r.id, r.side, r.price, r.size, t, r.ownHit);
      else if (r.kind === 'gap') this.toMachine(t, { k: 'in', c, d });
      return;
    }
    if (!warm) this.toMachine(t, { k: 'in', c, d }); // other feeds (relay, exchange tops)
  }

  /** Once a second: two-sided, inside the reward band, modelled reward share. */
  private sample(t: number): void {
    const mm = this.machine;
    if (!mm?.running) return;
    for (const m of mm.st.mkts.values()) {
      const s = this.stats.get(m.id) ?? { secs: 0, two: 0, band: 0, share: 0, reward: 0, scored: 0 };
      this.stats.set(m.id, s);
      const rest = this.venue.resting(m.id);
      const ours = yesSet(rest.map((o) => ({ ...o, remaining: o.size - o.filled })), m.priceScale);
      s.secs++;
      if (ours.bid.length && ours.ask.length) s.two++;
      const f = this.rec.foreign(m.id);
      if (!f) continue;
      // the venue's minimum applies per order: our orders one by one, the foreign book's approximated by its chunks
      const ownOrders = { bid: rest.filter((o) => o.yesSide === 'bid').map((o) => ({ price: o.yesPrice, size: o.size - o.filled })), ask: rest.filter((o) => o.yesSide === 'ask').map((o) => ({ price: o.yesPrice, size: o.size - o.filled })) };
      const chunked = (side: 'bid' | 'ask', ls: { price: number; size: number }[]) => ls.flatMap((l) => {
        const cs = this.rec.chunksAt(m.id, side, l.price);
        return cs.length ? cs.map((c) => ({ price: l.price, size: c.size })) : [l];
      });
      const r = rewardShare(m, f, ours, { ours: ownOrders, foreign: { bid: chunked('bid', f.bids), ask: chunked('ask', f.asks) } });
      if (r.inBand) s.band++;
      if (!r.scored) continue; // the venue drops samples where nobody scores
      s.scored++;
      s.share += r.share;
      s.reward += r.share * (m.lp?.poolPerDay ?? 0);
    }
    void t;
  }

  private isAcct(c: string): boolean { return c === this.mv.conns.account || c === this.mv.conns.paperAccount; }

  /** Run over a whole event stream. */
  run(events: Iterable<Event>): this {
    // The first boot event picks the venue before bySequence reads any frame's sequence (it buffers ahead of feed).
    const self = this;
    const pre = function* (): Generator<Event> { for (const e of events) { if (e.k === 'boot') self.pickVenue(e); yield e; } };
    for (const e of bySequence(pre(), SEQ_WINDOW_MS, () => this.mv)) this.feed(e);
    if (this.started && Number.isFinite(this.lastT)) this.venue.drain(this.lastT + 1e-6); // nothing is invented after the data ends
    return this;
  }

  // ---- results ----
  /** Fair (probability) at the end of the run, else the last recorded mid, else null. */
  private endValue(id: string): number | null {
    const m = this.rec.markets.get(id);
    const mm = this.machine;
    if (!m) return null;
    const f = mm ? mm.profile.fairs.fair(m, this.lastT, mm.st) : null;
    if (f) return f.p;
    const mid = midOf(this.rec.foreign(id));
    return mid === null ? null : mid / m.priceScale;
  }

  result(): SimResult {
    const ids = [...new Set([...this.stats.keys(), ...this.venue.counts.keys(), ...this.venue.fills.map((f) => f.marketId)])];
    const markets = ids.map((id) => this.marketRow(id, this.venue.fills.filter((f) => f.marketId === id), [id]));
    const all = this.marketRow('ALL', this.venue.fills, ids);
    return { markets, all };
  }

  private marketRow(id: string, F: VFill[], ids: string[]): SimRow {
    const one = ids.length === 1 ? this.rec.markets.get(id) : undefined;
    const c: Record<string, number> = {};
    for (const x of ids) for (const [k, v] of Object.entries(this.venue.counts.get(x) ?? {})) c[k] = (c[k] ?? 0) + v;
    const rejected = Object.entries(c).filter(([k]) => k.startsWith('rejected:')).reduce((a, [, v]) => a + v, 0);
    const scaleOf = (f: VFill) => this.rec.markets.get(f.marketId)?.priceScale ?? 100;
    const sgn = (f: VFill) => (f.yesSide === 'bid' ? 1 : -1);
    let mtf = 0, edge = 0, noEnd = 0;
    for (const f of F) {
      const v = this.endValue(f.marketId);
      if (v === null) noEnd++;
      else mtf += sgn(f) * f.size * (v - f.yesPrice / scaleOf(f));
      if (f.fair !== null) edge += sgn(f) * f.size * (f.fair - f.yesPrice / scaleOf(f));
    }
    const mo = Object.fromEntries(HORIZONS.map(([, k]) => [k, meanSe(F.filter((f) => f[k] !== null).map((f) => sgn(f) * (f[k]! - f.yesPrice)))])) as Record<'mid5' | 'mid60' | 'mid600', ReturnType<typeof meanSe>>;
    const st = ids.map((x) => this.stats.get(x)).filter((s): s is MStat => !!s);
    const secs = st.reduce((a, s) => a + s.secs, 0);
    const realized = ids.reduce((a, x) => a + (this.venue.realized.get(x) ?? 0), 0);
    return {
      market: one?.slug ?? id, placed: c.placed ?? 0, accepted: c.accepted ?? 0, rejected, cancelled: (c.cancelled ?? 0) + (c.cancel_all ?? 0), expired: c.expired ?? 0,
      fills: F.length, shares: F.reduce((a, f) => a + f.size, 0), usd: F.reduce((a, f) => a + f.usd, 0), realized, mtf, mtfUnvalued: noEnd, edge,
      mo5: mo.mid5, mo60: mo.mid60, mo600: mo.mid600,
      secs, twoSided: secs ? st.reduce((a, s) => a + s.two, 0) / secs : NaN, inBand: secs ? st.reduce((a, s) => a + s.band, 0) / secs : NaN,
      share: st.reduce((a, s) => a + s.scored, 0) ? st.reduce((a, s) => a + s.share, 0) / st.reduce((a, s) => a + s.scored, 0) : NaN,
      // per market: mean share over scored samples x pool; overall: the sum of the markets' figures
      rewardPerDay: st.reduce((a, s) => a + (s.scored ? s.reward / s.scored : 0), 0),
    };
  }
}

export interface SimRow {
  market: string; placed: number; accepted: number; rejected: number; cancelled: number; expired: number;
  fills: number; shares: number; usd: number; realized: number; mtf: number; mtfUnvalued: number; edge: number;
  mo5: { n: number; mean: number; se: number }; mo60: { n: number; mean: number; se: number }; mo600: { n: number; mean: number; se: number };
  secs: number; twoSided: number; inBand: number; share: number; rewardPerDay: number;
}
export interface SimResult { markets: SimRow[]; all: SimRow }

const ms = (x: { n: number; mean: number; se: number }) => (x.n ? `${fx(x.mean)}±${fx(x.se)} (${x.n})` : '-');
const row = (r: SimRow) => ({
  market: r.market, placed: r.placed, rejected: r.rejected, cancelled: r.cancelled, expired: r.expired, fills: r.fills, shares: fx(r.shares), usd: fx(r.usd),
  realized: fx(r.realized), mtf: fx(r.mtf), edgeAtFill: fx(r.edge), 'mo5s': ms(r.mo5), 'mo60s': ms(r.mo60), 'mo600s': ms(r.mo600),
  twoSided: pct(r.twoSided), inBand: pct(r.inBand), share: pct(r.share), 'reward$/day': fx(r.rewardPerDay),
});

/** The one line two runs are compared on. */
export function summaryLine(r: SimRow, o: MakerSimOpts): string {
  return `summary latency=${o.latencyMs} jitter=${o.jitterMs} seed=${o.seed} placed=${r.placed} rejected=${r.rejected} cancelled=${r.cancelled} fills=${r.fills} shares=${fx(r.shares)} usd=${fx(r.usd)} realized=${fx(r.realized)} mtf=${fx(r.mtf)} edge=${fx(r.edge)} mo5=${fx(r.mo5.mean)} mo60=${fx(r.mo60.mean)} mo600=${fx(r.mo600.mean)} twoSided=${pct(r.twoSided)} inBand=${pct(r.inBand)} reward=${fx(r.rewardPerDay)}/day`;
}

export function report(sim: MakerSim, o: { quiet?: boolean; source?: string } = {}): string {
  const r = sim.result();
  const mm = sim.machine;
  const sets = (sim.opts.set ?? []).map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(' ');
  const fillRows = sim.venue.fills.map((f) => {
    const m = sim.rec.markets.get(f.marketId);
    const mk = (x: number | null) => (x === null ? '-' : fx((f.yesSide === 'bid' ? 1 : -1) * (x - f.yesPrice), 1));
    return { t: iso(f.t), market: m?.slug ?? f.marketId, order: `${f.side} ${f.outcome} ${fx(f.size)}@${f.price}`, yes: `${f.yesSide} ${f.yesPrice}`, via: f.via, fair: f.fair === null ? '-' : fx(f.fair * (m?.priceScale ?? 100), 1), mid: f.mid === null ? '-' : fx(f.mid, 1), mo5s: mk(f.mid5), mo60s: mk(f.mid60), mo600s: mk(f.mid600) };
  });
  const lines = [
    `# Maker simulator${o.source ? `: ${o.source}` : ''}`,
    '',
    `recorded executor ${sim.executor}; profile ${mm?.profile.name ?? '-'}; maker document ${sim.opts.maker ? 'from --config' : 'as logged'}${sets ? `, --set ${sets}` : ''}; latency ${sim.opts.latencyMs} ms + ${sim.opts.jitterMs} ms jitter, seed ${sim.opts.seed}`,
    `window ${Number.isFinite(sim.firstT) ? iso(sim.firstT) : '-'} .. ${Number.isFinite(sim.lastT) ? iso(sim.lastT) : '-'} UTC; machine started ${mm?.running ? 'yes' : 'NO (no discovery / account read in the log?)'}; halted ${mm?.halted ?? 'no'}; gate blocks ${JSON.stringify(Object.fromEntries(mm?.blocked ?? []))}`,
    `machine actions ${JSON.stringify(Object.fromEntries([...sim.actions].sort()))}; notes ${JSON.stringify(Object.fromEntries([...sim.notes].sort()))}`,
    '',
    'P&L in USD (realized: average cost, starting positions included; mtf: simulated fills marked to the fair at the end, else the last mid; edgeAtFill: against the fair at the fill).',
    'Markouts moN: mid of the recorded foreign book N seconds after the fill minus the fill price, YES ticks, + = good for us (mean±se (n)).',
    'twoSided / inBand / share: once a second while quoting; reward$/day = mean modelled share x the market\'s daily pool.',
    '',
    table([...r.markets.map(row), row(r.all)]),
  ];
  if (!o.quiet) lines.push('', '## Fills', '', table(fillRows));
  lines.push('', summaryLine(r.all, sim.opts));
  return lines.join('\n') + '\n';
}

function main(): void {
  const { values: a, positionals } = parseArgs({ allowPositionals: true, options: {
    config: { type: 'string' }, latency: { type: 'string', default: '20' }, jitter: { type: 'string', default: '20' }, seed: { type: 'string', default: '1' },
    from: { type: 'string' }, to: { type: 'string' }, set: { type: 'string', multiple: true }, out: { type: 'string' }, quiet: { type: 'boolean' }, venue: { type: 'string' },
  } });
  const path = positionals[0];
  if (!path) { console.error('usage: node src/mm/sim.ts <event-log dir> [--config config/mm.shadow.json] [--latency 20] [--jitter 20] [--seed 1] [--from ISO] [--to ISO] [--set key=value ...] [--out fills.jsonl] [--quiet] [--venue agara]'); process.exit(2); }
  let profile: string | undefined, maker: unknown;
  if (a.config) {
    const cfg = JSON.parse(readFileSync(a.config, 'utf8'));
    profile = cfg.profile;
    if (profile && !PROFILES[profile]) { console.error(`unknown profile ${profile}`); process.exit(2); }
    maker = JSON.parse(readFileSync(join(cfg.configDir ?? 'config', 'maker.json'), 'utf8')); // configDir is relative to the working directory, as for src/mm/run.ts
  }
  const sets = (a.set ?? []).map((kv): [string, unknown] => {
    const i = kv.indexOf('=');
    if (i <= 0) { console.error(`--set needs key=value: ${kv}`); process.exit(2); }
    const v = kv.slice(i + 1);
    let val: unknown = v;
    try { val = JSON.parse(v); } catch { /* a plain string */ }
    return [kv.slice(0, i), val];
  });
  const opts: MakerSimOpts = { latencyMs: Number(a.latency), jitterMs: Number(a.jitter), seed: Number(a.seed), profile, maker, set: sets, from: parseTime(a.from), to: parseTime(a.to), ...(a.venue ? { venue: a.venue } : {}) };
  const sim = new MakerSim(opts).run(readEvents(path, { to: opts.to })); // events before --from build the starting state
  if (a.out) writeFileSync(a.out, sim.venue.fills.map((f) => JSON.stringify(f)).join('\n') + (sim.venue.fills.length ? '\n' : ''));
  process.stdout.write(report(sim, { quiet: a.quiet, source: path }));
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) main();
