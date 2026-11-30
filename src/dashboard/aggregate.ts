// 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
// The dashboard's one-pass aggregator. Every event goes through feed(e) exactly once, in log order: generic counters
// (kinds, connections, gaps, order traffic, account events) are updated from the raw event, then the event is given to
// the machine (read-only: its actions are compared with the logged `act` events and otherwise ignored), then the
// machine's state is probed (halts, refusals, P&L ledger, books for markouts). Memory is bounded: tables keep their
// most recent rows, latencies go to fixed-size histograms, per-order maps evict their oldest entries.
//
// `tap` is a Machine wrapping all of this, so src/core/replay.ts's replay(events, agg.tap) drives a batch pass and
// reports its own mismatch count; the incremental checker here mirrors that count for a followed (live) log.
import type { Action, Event, Machine } from '../core/events.ts';
import type { MachineFactory } from '../core/replay.ts';
import { decodeFrame, parseJsonLossless } from '../exchange/frames.ts';
import { classifyCancel, classifyLookup, classifyPlace, hashInUrl, idInUrl, pathOf, reqKind, type ReqKind } from '../sm/acct.ts';
import { composeDecoder } from '../core/paper-frames.ts';
import { DEFAULT_VENUE } from '../sm/machine.ts';
import { SLOT, State, type Update } from '../sm/state.ts';
import { getVenue, hasVenue } from '../venue-api/registry.ts';
import type { VenueDecoder } from '../venue-api/types.ts';
import { Hist, redactCfg, round, stripQuery } from './stats.ts';

export type Outcome = 'pending' | 'acked' | 'filled' | 'rejected' | 'unknown';
export const HORIZONS = [1000, 5000, 30_000] as const;

export interface OrderRow {
  i: number; n: number; t: number; type: string; cid: string;
  market?: string; token?: string; side?: string; price?: number; size?: number; tif?: string; tag?: string;
  reqId?: number; reqT?: number; url?: string; resT?: number; status?: number; rttMs?: number; decideToReqMs?: number; decideToOutcomeMs?: number;
  outcome: Outcome; reason?: string; oid?: string; filled: number; closed?: string; retries: number;
}

export interface FillRow {
  n: number; t: number; cid: string; tag: string; market: string; token: string; side: string; price: number; size: number; fee: number;
  role?: string; mid: number | null; markout: (number | null)[]; // cents per share in our favour at 1 s, 5 s, 30 s
  realized: number; // settled P&L (all tags) after this fill: the machine's ledger when it has one, else ours
}

interface TagStats {
  fills: number; buys: number; sells: number; shares: number; notional: number; fees: number; realized: number;
  mk: { n: number; shares: number; cents: number }[]; mkMissing: number;
}

interface ConnStats {
  opens: number; closes: number; inN: number; outN: number; inBytes: number; firstIn: number | null; lastIn: number | null;
  open: boolean; maxSilenceMs: number; lastCloseT: number | null; downMs: number;
  history: { t: number; k: 'open' | 'close'; url?: string; code?: number; why?: string; downMs?: number }[];
  perMin: Map<number, number>;
}

export interface AggOptions {
  factory?: MachineFactory | null; // the machine to replay with (null: generic statistics only)
  machineName?: string;
  auto?: { trader?: MachineFactory; maker?: MachineFactory }; // choose by the first boot event's config
  gapMs?: number; // an event gap longer than this is listed (default 5000: the timer fires every second)
  maxRows?: number; // order and fill rows kept for the tables (default 5000)
}

const CAP_IDS = 200_000; // cid / hash / venue-id maps: oldest entries evicted beyond this
const setCapped = <K, V>(m: Map<K, V>, k: K, v: V): void => { m.delete(k); m.set(k, v); if (m.size > CAP_IDS) m.delete(m.keys().next().value as K); };
const isAcct = (c: string): boolean => c === 'agara-acct' || c === 'paper-acct' || c.endsWith('-acct');
const isMkt = (c: string): boolean => c.startsWith('agara-mkt');
const TOKEN_RE = /"token_id"\s*:\s*"?([0-9A-Za-z_x-]+)/;
const OUTCOME_RANK: Record<Outcome, number> = { pending: 0, unknown: 1, acked: 2, rejected: 3, filled: 4 };

interface Book { bids: Map<number, number>; asks: Map<number, number>; scale: number; conn: string }

export class Dashboard {
  readonly opts: Required<Pick<AggOptions, 'gapMs' | 'maxRows'>> & AggOptions;
  machineName: string;
  machine: Machine | null = null;
  machineError: { n: number; t: number; message: string } | null = null;
  private machineLines = 0;

  // run
  events = 0; firstT: number | null = null; lastT: number | null = null;
  byKind = new Map<string, number>();
  private prevN: number | null = null; private prevT: number | null = null;
  seqBreaks = 0; seqExamples: { n: number; prev: number; t: number }[] = [];
  gaps: { from: number; to: number; ms: number; n: number }[] = []; gapCount = 0; gapMaxMs = 0;
  boots: { n: number; t: number; cfg: unknown }[] = [];
  conns = new Map<string, ConnStats>();
  reqKinds = new Map<string, number>(); resStatus = new Map<string, number>();

  // orders
  private rowI = 0;
  rows: OrderRow[] = [];
  actCounts = new Map<string, number>();
  outcomes = new Map<string, Map<Outcome, number>>(); // action type -> outcome -> count
  rejectReasons = new Map<string, number>();
  closeReasons = new Map<string, number>();
  lat = { place: { d2r: new Hist(), rtt: new Hist(), d2o: new Hist() }, cancel: { d2r: new Hist(), rtt: new Hist(), d2o: new Hist() }, other: { d2r: new Hist(), rtt: new Hist(), d2o: new Hist() } };
  private byCid = new Map<string, OrderRow>(); // latest place row per cid
  private anyByCid = new Map<string, OrderRow>(); // latest row of any action type per cid
  private awaitingReq = new Map<string, OrderRow[]>(); // action rows waiting for their HTTP request
  private placeQueue: OrderRow[] = []; // place rows waiting for a request that names no cid
  private reqs = new Map<number, { row: OrderRow | null; kind: ReqKind; t: number; first: boolean }>();
  private hashCid = new Map<string, string>();
  private oidCid = new Map<string, string>();
  private tokenCond = new Map<string, string>();
  private followed = new Set<string>(); // tokens we placed on: their books are kept for markouts

  // fills and P&L
  fills: FillRow[] = []; fillCount = 0; foreignFills = 0; dupFills = 0;
  private fillIds = new Set<string>();
  tags = new Map<string, TagStats>();
  private books = new Map<string, Book>();
  // A trader log whose boot names another registered venue adapter (trader.venue other than Agara): its frames are read
  // through that adapter's decoder (src/venue-api) instead of Agara's frame parser. Null for Agara logs (the registry
  // holds only the Agara adapter today, so this is the seam a second adapter would use).
  private venueDec: VenueDecoder | null = null;
  private venueLegs = new Map<string, { up: string; down: string }>(); // cond -> tokens (results name the outcome)
  private due: { fill: FillRow; size: number; tag: string; at: number }[][] = HORIZONS.map(() => []);
  private dueHead = HORIZONS.map(() => 0);
  private pos = new Map<string, Map<string, { cash: number; shares: Map<string, number> }>>(); // cond -> tag -> open cash/shares
  realized = 0; settled = 0;
  pnlSeries: [number, number][] = [];
  private justFilled: FillRow[] = [];
  private settledAt: number[] = []; // settlements of this event: charted after the machine has processed it

  // risk
  halts: { n: number; t: number; why: string }[] = [];
  latches: { n: number; t: number; why: string }[] = [];
  kills: { n: number; t: number; why: string }[] = [];
  ctlOps = new Map<string, number>();
  refusals = new Map<string, number>(); // machine gate refusals by reason
  edgeRefusals = new Map<string, number>(); // the edge refused an order (ctl "refused")
  notes = new Map<string, number>(); // machine notes by "level event"
  lastNotes: string[] = [];
  private inner: any = undefined;
  private lastHalted: string | null = null;
  private lastKilled = false;
  private blockedBase = new Map<string, number>();

  // replay check (mirrors src/core/replay.ts)
  check = { acts: 0, mismatches: 0, examples: [] as { n: number; t: number; logged: string | null; expected: string | null }[] };
  private expected: string[] = [];

  readonly tap: Machine;

  constructor(opts: AggOptions = {}) {
    this.opts = { ...opts, gapMs: opts.gapMs ?? 5000, maxRows: opts.maxRows ?? 5000 };
    this.machineName = opts.machineName ?? (opts.factory ? 'custom' : opts.auto ? 'auto' : 'none');
    if (opts.factory) this.machine = opts.factory((l) => this.onLine(l));
    this.tap = { update: (e) => this.feed(e), finish: () => this.finish() };
  }

  /** One event, in log order. Returns the machine's actions (for replay()); nothing is ever sent. */
  feed(e: Event): Action[] {
    this.sampleMarkouts(e.t);
    this.generic(e);
    if (!this.machine && !this.machineError && e.k === 'boot' && this.opts.auto && this.machineName === 'auto') this.pickAuto(e.cfg);
    let acts: Action[] = [];
    if (this.machine) {
      try { acts = this.machine.update(e) ?? []; } catch (err) { this.fail(e, err); acts = []; }
      this.checkActs(e, acts);
      this.probe(e);
    }
    if (this.justFilled.length) { const r = this.ledgerRealized(); for (const f of this.justFilled) f.realized = round(r, 6); this.justFilled = []; }
    if (this.settledAt.length) { const r = round(this.ledgerRealized(), 6); for (const t of this.settledAt) this.pnlSeries.push([t, r]); this.settledAt = []; this.compactPnl(); }
    return acts;
  }

  /** After the last event of a batch: lets the machine refuse an impossible input (replay() calls this). */
  finish(): void {
    if (!this.machine) return;
    try { this.machine.finish?.(); } catch (err) { this.fail(null, err); }
  }

  private fail(e: Event | null, err: unknown): void {
    this.machineError ??= { n: e?.n ?? -1, t: e?.t ?? this.lastT ?? 0, message: err instanceof Error ? err.message : String(err) };
    this.machine = null; // a machine that threw is not trusted for the rest of the log
  }

  private pickAuto(cfg: Record<string, unknown>): void {
    const a = this.opts.auto!;
    const kind = cfg && typeof cfg === 'object' ? ('trader' in cfg ? 'trader' : 'mm' in cfg ? 'maker' : null) : null;
    const f = kind ? a[kind] : undefined;
    this.machineName = kind && f ? `auto:${kind}` : 'auto:none';
    if (f) this.machine = f((l) => this.onLine(l));
  }

  private onLine(line: string): void {
    this.machineLines++;
    const i = line.indexOf(' note ');
    if (i < 0) return;
    const m = /^(\S+) (\S+)/.exec(line.slice(i + 6));
    if (!m) return;
    const k = `${m[1]} ${m[2]}`;
    this.notes.set(k, (this.notes.get(k) ?? 0) + 1);
    if (m[1] !== 'info' && m[1] !== 'debug') { this.lastNotes.push(line.length > 300 ? line.slice(0, 297) + '...' : line); if (this.lastNotes.length > 50) this.lastNotes.shift(); }
  }

  // ── replay check ──
  private checkActs(e: Event, out: Action[]): void {
    if (e.k === 'boot' || e.k === 'in' || e.k === 'timer' || e.k === 'open' || e.k === 'close' || e.k === 'res') {
      for (const x of this.expected) this.mismatch(e, null, x);
      this.expected.length = 0;
    }
    if (e.k === 'act') {
      this.check.acts++;
      const want = this.expected.shift(), got = JSON.stringify(e.a);
      if (want !== got) this.mismatch(e, got, want ?? null);
    }
    for (const a of out) this.expected.push(JSON.stringify(a));
  }
  private mismatch(e: Event, logged: string | null, expected: string | null): void {
    this.check.mismatches++;
    if (this.check.examples.length < 20) this.check.examples.push({ n: e.n, t: e.t, logged, expected });
  }

  // ── generic, from the raw event ──
  private generic(e: Event): void {
    this.events++;
    this.byKind.set(e.k, (this.byKind.get(e.k) ?? 0) + 1);
    this.firstT ??= e.t;
    this.lastT = e.t;
    if (this.prevN !== null && e.k !== 'boot' && e.n !== this.prevN + 1) { this.seqBreaks++; if (this.seqExamples.length < 20) this.seqExamples.push({ n: e.n, prev: this.prevN, t: e.t }); }
    if (this.prevT !== null && e.t - this.prevT > this.opts.gapMs) {
      const ms = e.t - this.prevT;
      this.gapCount++; this.gapMaxMs = Math.max(this.gapMaxMs, ms);
      this.gaps.push({ from: this.prevT, to: e.t, ms: round(ms, 1), n: e.n });
      if (this.gaps.length > 500) { this.gaps.sort((a, b) => b.ms - a.ms); this.gaps.length = 250; this.gaps.sort((a, b) => a.from - b.from); }
    }
    this.prevN = e.n; this.prevT = e.t;
    if (e.k === 'boot') this.pickVenue(e.cfg);
    if (this.venueDec && e.k !== 'act') this.venueEvent(e);
    switch (e.k) {
      case 'boot': this.boot(e); break;
      case 'open': case 'close': this.connEvent(e); break;
      case 'in': this.inEvent(e); break;
      case 'out': this.conn(e.c).outN++; if (isMkt(e.c) && e.d.includes('subscribe')) this.subscribed(e.d); break;
      case 'act': this.actEvent(e); break;
      case 'req': this.reqEvent(e); break;
      case 'res': this.resEvent(e); break;
      default: break;
    }
  }

  private boot(e: Extract<Event, { k: 'boot' }>): void {
    if (this.boots.length < 50) this.boots.push({ n: e.n, t: e.t, cfg: redactCfg(e.cfg) });
    const cfg = e.cfg as any;
    const latched = cfg?.latched ?? cfg?.mm?.latched;
    if (typeof latched === 'string' && latched) this.latches.push({ n: e.n, t: e.t, why: latched });
    for (const c of this.conns.values()) if (c.open) { c.open = false; c.lastCloseT = e.t; c.history.push({ t: e.t, k: 'close', why: 'restart (boot)' }); }
    this.books.clear();
    this.reqs.clear(); // request ids restart with the process
    this.placeQueue = [];
  }

  private conn(c: string): ConnStats {
    let s = this.conns.get(c);
    if (!s) this.conns.set(c, (s = { opens: 0, closes: 0, inN: 0, outN: 0, inBytes: 0, firstIn: null, lastIn: null, open: false, maxSilenceMs: 0, lastCloseT: null, downMs: 0, history: [], perMin: new Map() }));
    return s;
  }

  private connEvent(e: Extract<Event, { k: 'open' | 'close' }>): void {
    const s = this.conn(e.c);
    if (e.k === 'open') {
      s.opens++; s.open = true;
      const downMs = s.lastCloseT !== null ? e.t - s.lastCloseT : undefined;
      if (downMs !== undefined) s.downMs += downMs;
      s.history.push({ t: e.t, k: 'open', url: stripQuery(e.url), downMs: downMs === undefined ? undefined : round(downMs, 1) });
    } else {
      s.closes++; s.open = false; s.lastCloseT = e.t;
      s.history.push({ t: e.t, k: 'close', code: e.code, why: e.why });
      if (isMkt(e.c)) for (const [tok, b] of this.books) if (b.conn === e.c) this.books.delete(tok);
    }
    if (s.history.length > 400) s.history.splice(0, s.history.length - 300);
  }

  private inEvent(e: Extract<Event, { k: 'in' }>): void {
    const s = this.conn(e.c);
    s.inN++; s.inBytes += e.d.length;
    if (s.lastIn !== null) s.maxSilenceMs = Math.max(s.maxSilenceMs, e.t - s.lastIn);
    s.firstIn ??= e.t;
    s.lastIn = e.t;
    const min = Math.floor(e.t / 60_000);
    s.perMin.set(min, (s.perMin.get(min) ?? 0) + 1);
    if (e.c === 'ctl') return this.ctl(e);
    if (this.venueDec) return; // another venue: read in venueEvent()
    if (isAcct(e.c)) return this.account(e);
    if (isMkt(e.c)) {
      if (e.d.includes('market_resolved') || e.d.includes('sequence_reset')) this.marketFrame(e); // resets may name no token
      else if (this.followed.size) { const m = TOKEN_RE.exec(e.d); if (m && this.followed.has(m[1])) this.marketFrame(e); }
    }
  }

  /** Our subscribe frames: those tokens' books are kept (for markouts) unless the machine keeps books itself. */
  private subscribed(d: string): void {
    if (this.state()) return;
    let m: any;
    try { m = JSON.parse(d); } catch { return; }
    if (m?.op !== 'subscribe' || !Array.isArray(m.channels)) return;
    for (const ch of m.channels) if (ch?.name === 'orderbook' && typeof ch.token_id === 'string') this.followed.add(ch.token_id);
  }

  private ctl(e: Extract<Event, { k: 'in' }>): void {
    let m: any;
    try { m = JSON.parse(e.d); } catch { return; }
    const op = typeof m?.op === 'string' ? m.op : '?', why = typeof m?.why === 'string' ? m.why : '';
    this.ctlOps.set(op, (this.ctlOps.get(op) ?? 0) + 1);
    if (op === 'kill') this.kills.push({ n: e.n, t: e.t, why: why || 'kill' });
    if (op === 'refused') {
      const k = why || 'edge';
      this.edgeRefusals.set(k, (this.edgeRefusals.get(k) ?? 0) + 1);
      const row = typeof m.cid === 'string' ? this.anyByCid.get(m.cid) : undefined;
      if (row) this.setOutcome(row, 'rejected', `refused:${k}`);
    }
    // the maker's executors report results here (src/mm/exec.ts): placed / cancelled batches, cancel_all_done, merged
    const rows = Array.isArray(m?.results) ? m.results : [];
    if (op === 'placed') for (const r of rows) {
      const row = typeof r?.cid === 'string' ? this.byCid.get(r.cid) : undefined;
      if (!row) continue;
      if (r.ok) { if (typeof r.oid === 'string') { setCapped(this.oidCid, r.oid, row.cid); row.oid ??= r.oid; } this.setOutcome(row, 'acked'); }
      else if (r.uncertain) this.setOutcome(row, 'unknown', typeof r.reason === 'string' ? r.reason : undefined);
      else this.setOutcome(row, 'rejected', typeof r.reason === 'string' ? r.reason : 'rejected');
    }
    if (op === 'cancelled') for (const r of rows) {
      const row = typeof r?.cid === 'string' ? this.anyByCid.get(r.cid) : undefined;
      if (row && row.type === 'cancel') this.setOutcome(row, r.gone ? 'acked' : 'unknown');
    }
    const one = typeof m?.cid === 'string' ? this.anyByCid.get(m.cid) : undefined;
    if (one && op === 'cancel_all_done') this.setOutcome(one, m.ok ? 'acked' : 'unknown');
    if (one && op === 'merged') this.setOutcome(one, m.status === 'failed' ? 'rejected' : m.status === 'uncertain' ? 'unknown' : 'acked', m.status === 'failed' ? `merge:${m.reason ?? 'failed'}` : undefined);
  }

  private marketFrame(e: Extract<Event, { k: 'in' }>): void {
    let f: any;
    try { f = decodeFrame(parseJsonLossless(e.d)); } catch { return; }
    if (f.type === 'market_resolved') return this.settle(f.conditionId, f.winningTokenId, e.t);
    if (f.type === 'orderbook_snapshot' || f.type === 'orderbook_delta') {
      if (!this.followed.has(f.tokenId)) return;
      let b = this.books.get(f.tokenId);
      if (f.type === 'orderbook_snapshot') this.books.set(f.tokenId, (b = { bids: new Map(), asks: new Map(), scale: f.priceScale, conn: e.c }));
      if (!b) return; // a delta without its snapshot: wait for the next snapshot
      b.conn = e.c;
      for (const [side, levels] of [[b.bids, f.bids], [b.asks, f.asks]] as const) for (const l of levels) { if (l.size <= 0) side.delete(l.price); else side.set(l.price, l.size); }
    } else if (f.type === 'sequence_reset') {
      // the venue lost history: drop the named book, or every book of this connection; deltas wait for a snapshot
      if (f.tokenId) this.books.delete(f.tokenId);
      else for (const [tok, b] of this.books) if (b.conn === e.c) this.books.delete(tok);
    }
  }

  /** A trader boot naming a venue other than Agara: read its frames with that venue's decoder (unknown names: none). */
  private pickVenue(cfg: unknown): void {
    const v = (cfg as { trader?: { venue?: unknown } } | null)?.trader?.venue;
    this.venueDec = typeof v === 'string' && v !== DEFAULT_VENUE && hasVenue(v) ? composeDecoder(getVenue(v).newDecoder(), { ctl: false }) : null;
  }

  /** Order outcomes, fills and results of a non-Agara trader log, from the venue's normalized updates. */
  private venueEvent(e: Event): void {
    let us: Update[];
    try { us = this.venueDec!.decode(e); } catch { return; }
    for (const u of us) {
      switch (u.u) {
        case 'cycle': this.venueLegs.set(u.cond, { up: u.up, down: u.down }); setCapped(this.tokenCond, u.up, u.cond); setCapped(this.tokenCond, u.down, u.cond); break;
        case 'ack': { setCapped(this.oidCid, u.oid, u.cid); const row = this.byCid.get(u.cid); if (row) { row.oid ??= u.oid; this.setOutcome(row, 'acked'); } break; }
        case 'accepted': { const row = this.rowOf(u.cid, u.oid); if (row) this.setOutcome(row, 'acked'); break; }
        case 'rejected': { const row = this.rowOf(u.cid, u.oid); if (row) this.setOutcome(row, 'rejected', u.reason); break; }
        case 'cancelled': {
          const row = this.rowOf(u.cid, u.oid);
          if (row && !row.closed) { row.closed = u.reason || 'cancelled'; this.closeReasons.set(row.closed, (this.closeReasons.get(row.closed) ?? 0) + 1); }
          if (row) { this.setOutcome(row, 'acked'); for (const r of this.awaitingCancelRows(row.cid)) this.setOutcome(r, 'acked'); }
          break;
        }
        case 'fill': {
          const cid = u.cid ?? (u.oid ? this.oidCid.get(u.oid) : undefined);
          if (!cid || !this.byCid.has(cid)) { this.foreignFills++; break; } // only orders we logged a placement for
          if (u.oid) setCapped(this.oidCid, u.oid, cid);
          this.fill(e, { orderId: u.oid ?? cid, fillId: u.fillId, price: u.price, priceScale: 100, size: u.size, sizeScale: 1, feeMicro: u.fee * 1e6, tokenId: u.token, side: u.side, role: u.liq }, cid, this.byCid.get(cid));
          break;
        }
        case 'book': { // our own copy of the book, for markouts when no machine keeps one (token's own price space, cents)
          let b = this.books.get(u.token);
          if (u.snap || !b) this.books.set(u.token, (b = { bids: new Map(), asks: new Map(), scale: 100, conn: '' }));
          for (const [side, levels] of [[b.bids, u.bids], [b.asks, u.asks]] as const) for (const [p, x] of levels) { if (x <= 0) side.delete(p); else side.set(p, x); }
          break;
        }
        case 'gap': case 'conn': if (u.src === SLOT.venue && (u.u === 'gap' || !u.up)) { if (u.u === 'gap' && u.token) this.books.delete(u.token); else this.books.clear(); } break;
        case 'result': {
          const l = this.venueLegs.get(u.cond);
          const winner = u.winner ?? (l && u.outcome ? (u.outcome === 'Up' ? l.up : l.down) : undefined);
          if (winner) this.settle(u.cond, winner, e.t);
          break;
        }
        default: break;
      }
    }
  }
  private rowOf(cid: string | undefined, oid: string | undefined): OrderRow | undefined {
    // an id we never logged a placement for is another user's: byCid has no row for it
    const c = cid ?? (oid ? this.oidCid.get(oid) : undefined);
    return c ? this.byCid.get(c) : undefined;
  }

  private cidOf(hash: string | null | undefined, oid: string | null | undefined): string | undefined {
    let byHash = hash ? this.hashCid.get(hash.toLowerCase()) : undefined;
    if (!byHash && hash?.startsWith('paper:') && this.anyByCid.has(hash.slice(6))) byHash = hash.slice(6); // the paper executor's synthetic hash
    if (byHash && oid) setCapped(this.oidCid, oid, byHash);
    return byHash ?? (oid ? this.oidCid.get(oid) : undefined);
  }

  private account(e: Extract<Event, { k: 'in' }>): void {
    if (!/"(fill|order_accepted|order_cancelled|order_rejected|market_resolved)"/.test(e.d)) return;
    let f: any;
    try { f = decodeFrame(parseJsonLossless(e.d)); } catch { return; }
    if (f.type === 'market_resolved') return this.settle(f.conditionId, f.winningTokenId, e.t);
    if (f.type !== 'fill' && f.type !== 'order_accepted' && f.type !== 'order_cancelled' && f.type !== 'order_rejected') return;
    const cid = this.cidOf(f.orderHash, f.orderId);
    if (!cid) { if (f.type === 'fill') this.foreignFills++; return; } // another user of the account (e.g. the market maker)
    const row = this.byCid.get(cid);
    if (row && f.orderId) row.oid ??= f.orderId;
    if (f.type === 'order_accepted') { if (row) this.setOutcome(row, 'acked'); }
    else if (f.type === 'order_rejected') { if (row) this.setOutcome(row, 'rejected', f.failure?.code ?? 'rejected'); }
    else if (f.type === 'order_cancelled') {
      if (row && !row.closed) { row.closed = f.reason || 'cancelled'; this.closeReasons.set(row.closed!, (this.closeReasons.get(row.closed!) ?? 0) + 1); }
      if (row) this.setOutcome(row, 'acked');
      for (const r of this.awaitingCancelRows(cid)) this.setOutcome(r, 'acked');
    } else this.fill(e, f, cid, row);
  }

  private awaitingCancelRows(cid: string): OrderRow[] {
    // cancel rows of this cid whose own reply has not settled them
    const out: OrderRow[] = [];
    for (let i = this.rows.length - 1; i >= 0 && i >= this.rows.length - 200; i--) { const r = this.rows[i]; if (r.cid === cid && r.type === 'cancel' && (r.outcome === 'pending' || r.outcome === 'unknown')) out.push(r); }
    return out;
  }

  private fill(e: Event, f: any, cid: string, row: OrderRow | undefined): void {
    const fid = `${f.orderId}|${f.fillId}`;
    if (f.fillId) {
      if (this.fillIds.has(fid)) { this.dupFills++; return; }
      this.fillIds.add(fid);
      if (this.fillIds.size > CAP_IDS) this.fillIds.delete(this.fillIds.values().next().value as string);
    }
    const price = (f.price * 100) / f.priceScale, size = f.size / f.sizeScale, fee = f.feeMicro / 1e6;
    const tag = row?.tag ?? '(untagged)', token = String(f.tokenId), market = row?.market ?? this.tokenCond.get(token) ?? '';
    if (row) { row.filled = round(row.filled + size, 6); this.setOutcome(row, 'filled'); }
    const side = f.side === 'SELL' ? 'SELL' : 'BUY';
    const mid = this.midOf(token);
    const fr: FillRow = { n: e.n, t: e.t, cid, tag, market, token, side, price: round(price, 6), size: round(size, 6), fee, role: f.role, mid: Number.isFinite(mid) ? round(mid, 4) : null, markout: HORIZONS.map(() => null), realized: 0 };
    this.fillCount++;
    this.fills.push(fr);
    if (this.fills.length > this.opts.maxRows) this.fills.splice(0, this.fills.length - this.opts.maxRows);
    this.justFilled.push(fr);
    const ts = this.tag(tag);
    ts.fills++; ts.shares += size; ts.notional += (price * size) / 100; ts.fees += fee;
    if (side === 'BUY') ts.buys++; else ts.sells++;
    HORIZONS.forEach((h, i) => this.due[i].push({ fill: fr, size, tag, at: e.t + h }));
    // open position per market and tag: cash now, shares paid at the result
    if (!this.tokenCond.has(token) && market) this.tokenCond.set(token, market);
    let m = this.pos.get(market);
    if (!m) this.pos.set(market, (m = new Map()));
    let p = m.get(tag);
    if (!p) m.set(tag, (p = { cash: 0, shares: new Map() }));
    p.cash += (side === 'BUY' ? -1 : 1) * (price * size) / 100 - fee;
    p.shares.set(token, (p.shares.get(token) ?? 0) + (side === 'BUY' ? size : -size));
  }

  private tag(t: string): TagStats {
    let s = this.tags.get(t);
    if (!s) this.tags.set(t, (s = { fills: 0, buys: 0, sells: 0, shares: 0, notional: 0, fees: 0, realized: 0, mk: HORIZONS.map(() => ({ n: 0, shares: 0, cents: 0 })), mkMissing: 0 }));
    return s;
  }

  /** A market resolved: each tag's open cash plus its winning shares at 1 USD become realized. */
  private settle(cond: string, winner: string, t: number): void {
    const m = this.pos.get(cond);
    if (!m) return;
    this.pos.delete(cond);
    for (const [tag, p] of m) {
      let pay = 0;
      for (const [tok, sh] of p.shares) if (tok === winner) pay += sh;
      const r = p.cash + pay;
      this.tag(tag).realized += r;
      this.realized += r;
    }
    this.settled++;
    this.settledAt.push(t); // charted at the end of feed(), from the post-event ledger
  }

  private compactPnl(): void {
    if (this.pnlSeries.length > 4000) this.pnlSeries = this.pnlSeries.filter((_, i) => i % 2 === 0 || i === this.pnlSeries.length - 1);
  }

  private actEvent(e: Extract<Event, { k: 'act' }>): void {
    const a = e.a as any;
    const type = String(a?.type ?? '?');
    this.actCounts.set(type, (this.actCounts.get(type) ?? 0) + 1);
    const row: OrderRow = { i: ++this.rowI, n: e.n, t: e.t, type, cid: String(a?.cid ?? ''), outcome: 'pending', filled: 0, retries: 0 };
    if (type === 'place') {
      Object.assign(row, { market: a.market, token: a.token, side: a.side, price: a.price, size: a.size, tif: a.tif, tag: a.tag });
      setCapped(this.byCid, row.cid, row);
      if (a.token) { setCapped(this.tokenCond, String(a.token), String(a.market)); this.followed.add(String(a.token)); }
      this.placeQueue.push(row);
      if (this.placeQueue.length > 1000) this.placeQueue.shift();
    } else {
      const placed = this.byCid.get(row.cid);
      if (placed) Object.assign(row, { market: placed.market, token: placed.token, side: placed.side, tag: placed.tag });
      if (type === 'merge') Object.assign(row, { market: a.market, size: a.shares });
      if (a.why) row.reason = String(a.why);
    }
    setCapped(this.anyByCid, row.cid, row);
    const q = this.awaitingReq.get(row.cid);
    if (q) q.push(row); else setCapped(this.awaitingReq, row.cid, [row]);
    this.bump(row, null, 'pending');
    this.rows.push(row);
    if (this.rows.length > this.opts.maxRows) this.rows.splice(0, this.rows.length - this.opts.maxRows);
  }

  private bump(row: OrderRow, from: Outcome | null, to: Outcome): void {
    let m = this.outcomes.get(row.type);
    if (!m) this.outcomes.set(row.type, (m = new Map()));
    if (from) m.set(from, (m.get(from) ?? 1) - 1);
    m.set(to, (m.get(to) ?? 0) + 1);
  }

  private setOutcome(row: OrderRow, to: Outcome, reason?: string): void {
    const from = row.outcome;
    if (from === to || (OUTCOME_RANK[to] < OUTCOME_RANK[from] && from !== 'pending')) return; // never downgrade (a late "unknown" after a fill)
    row.outcome = to;
    if (from === 'pending') { row.decideToOutcomeMs = round((this.lastT ?? row.t) - row.t, 3); this.latOf(row.type).d2o.add((this.lastT ?? row.t) - row.t); }
    if (reason) row.reason = reason;
    if (to === 'rejected' && reason) this.rejectReasons.set(reason, (this.rejectReasons.get(reason) ?? 0) + 1);
    this.bump(row, from, to);
  }

  private latOf(type: string): { d2r: Hist; rtt: Hist; d2o: Hist } { return type === 'place' ? this.lat.place : type === 'cancel' ? this.lat.cancel : this.lat.other; }

  private reqEvent(e: Extract<Event, { k: 'req' }>): void {
    const kind = reqKind(e.m, e.u);
    this.reqKinds.set(kind, (this.reqKinds.get(kind) ?? 0) + 1);
    let cid = e.cid;
    if (!cid && kind === 'lookup') cid = this.hashCid.get(hashInUrl(e.u) ?? '');
    else if (!cid && (kind === 'cancel' || kind === 'read')) cid = this.oidCid.get(idInUrl(e.u) ?? '');
    let row: OrderRow | null = null, first = false;
    if (kind === 'lookup' || kind === 'read') row = cid ? this.byCid.get(cid) ?? null : null; // resolving an earlier placement
    else if (cid) {
      const q = this.awaitingReq.get(cid);
      const i = q ? q.findIndex((r) => r.reqId === undefined && (kind !== 'place' || r.type === 'place')) : -1;
      if (q && i >= 0) { row = q[i]; q.splice(i, 1); if (!q.length) this.awaitingReq.delete(cid); first = true; }
      else { row = this.byCid.get(cid) ?? null; if (row) row.retries++; } // a resend of the same order
    } else if (kind === 'place') {
      row = this.placeQueue.shift() ?? null;
      if (row) { cid = row.cid; const q = this.awaitingReq.get(cid); if (q) { const i = q.indexOf(row); if (i >= 0) q.splice(i, 1); if (!q.length) this.awaitingReq.delete(cid); } first = true; }
    }
    if (row && first) {
      if (row.type === 'place') { const k = this.placeQueue.indexOf(row); if (k >= 0) this.placeQueue.splice(k, 1); }
      row.reqId = e.id; row.reqT = e.t; row.url = pathOf(stripQuery(e.u));
      row.decideToReqMs = round(e.t - row.t, 3);
      this.latOf(row.type).d2r.add(e.t - row.t);
    }
    if (kind === 'place' && cid && e.d) {
      try { const h = JSON.parse(e.d)?.order_hash; if (typeof h === 'string' && h) setCapped(this.hashCid, h.toLowerCase(), cid); } catch { /* not JSON */ }
    } else if (cid && e.d && row?.type === 'place' && e.d.includes('order_hash')) {
      try { const h = JSON.parse(e.d)?.order_hash; if (typeof h === 'string' && h) setCapped(this.hashCid, h.toLowerCase(), cid); } catch { /* not JSON */ }
    }
    this.reqs.set(e.id, { row, kind, t: e.t, first });
    if (this.reqs.size > 50_000) this.reqs.delete(this.reqs.keys().next().value as number);
  }

  private resEvent(e: Extract<Event, { k: 'res' }>): void {
    const cls = e.s === 0 ? '0 (network)' : `${Math.floor(e.s / 100)}xx`;
    this.resStatus.set(cls, (this.resStatus.get(cls) ?? 0) + 1);
    const r = this.reqs.get(e.id);
    if (!r) return;
    this.reqs.delete(e.id);
    const row = r.row;
    if (!row) return;
    const rtt = typeof e.ms === 'number' ? e.ms : e.t - r.t;
    if (r.first) { row.resT = e.t; row.status = e.s; row.rttMs = round(rtt, 3); this.latOf(row.type).rtt.add(rtt); }
    if (this.venueDec) return; // another venue: outcomes come from its decoder's updates (venueEvent), not Agara's rules
    if (r.kind === 'lookup' || r.kind === 'read') {
      const o = classifyLookup(e.s, e.d);
      if (o?.kind === 'ack') { setCapped(this.oidCid, o.oid, row.cid); row.oid ??= o.oid; this.setOutcome(row, 'acked'); }
      else if (o?.kind === 'rejected') this.setOutcome(row, 'rejected', o.reason);
      return;
    }
    if (row.type === 'place' && r.kind === 'place') {
      const o = classifyPlace(e.s, e.d);
      if (o.kind === 'ack') { setCapped(this.oidCid, o.oid, row.cid); row.oid ??= o.oid; this.setOutcome(row, 'acked'); }
      else if (o.kind === 'rejected') this.setOutcome(row, 'rejected', o.reason);
      else this.setOutcome(row, 'unknown');
      return;
    }
    if (row.type === 'cancel' && r.kind === 'cancel') {
      const c = classifyCancel(e.s, e.d);
      if (c === 'cancelled') this.setOutcome(row, 'acked'); else this.setOutcome(row, 'unknown', c === 'check' ? `check:http_${e.s}` : undefined);
      return;
    }
    // anything else carrying an action (batch placement, cancel-all, merge): by HTTP status
    if (e.s >= 200 && e.s < 300) this.setOutcome(row, 'acked');
    else if (e.s === 0 || e.s === 408 || e.s === 425 || e.s >= 500) this.setOutcome(row, 'unknown');
    else this.setOutcome(row, 'rejected', `http_${e.s}`);
  }

  // ── machine probe ──
  private probe(e: Event): void {
    const m: any = this.machine;
    const inner = m && 'inner' in m ? m.inner : m;
    if (!inner) return;
    if (inner !== this.inner) { this.inner = inner; this.lastHalted = null; this.lastKilled = false; this.blockedBase.clear(); }
    const h = typeof inner.halted === 'string' ? inner.halted : null;
    if (h !== this.lastHalted) { if (h) this.halts.push({ n: e.n, t: e.t, why: h }); this.lastHalted = h; if (this.halts.length > 500) this.halts.shift(); }
    if (inner.killed === true && !this.lastKilled) { this.lastKilled = true; this.kills.push({ n: e.n, t: e.t, why: 'machine killed' }); }
    const b = inner.blocked;
    if (b instanceof Map && this.blockedBase.size > b.size) for (const k of [...this.blockedBase.keys()]) if (!b.has(k)) this.blockedBase.delete(k); // reset (the maker clears it per heartbeat)
    if (b instanceof Map && b.size) {
      for (const [k, v] of b as Map<string, number>) {
        const prev = this.blockedBase.get(k) ?? 0;
        if (v !== prev) { this.refusals.set(k, (this.refusals.get(k) ?? 0) + (v > prev ? v - prev : v)); this.blockedBase.set(k, v); }
      }
    }
    // a result the machine learned another way (discovery reply): settle our open positions there too
    if (this.pos.size && (e.k === 'res' || e.k === 'in')) {
      const st = this.state();
      if (st) for (const cond of [...this.pos.keys()]) { const c = st.cycles.get(cond); if (c?.outcome) this.settle(cond, c.outcome === 'Up' ? c.up : c.down, e.t); }
    }
  }

  /** The machine's market state, when it is the taker's (src/sm/state.ts). */
  private state(): State | null {
    const m: any = this.machine;
    const inner = m && 'inner' in m ? m.inner : m;
    return inner?.st instanceof State ? inner.st : null;
  }

  /** Settled P&L: the machine's own ledger when it keeps one (earlier runs included), else ours from fills and results. */
  ledgerRealized(): number {
    const m: any = this.machine;
    const inner = m && 'inner' in m ? m.inner : m;
    if (inner && this.state() && typeof inner.pnl === 'function') { try { return inner.pnl().realized; } catch { /* fall through */ } }
    return this.realized;
  }

  /** Mid of a token in cents of its own price space: the machine's book first, else ours from the market stream. */
  midOf(token: string): number {
    const st = this.state();
    if (st) {
      const cond = st.tokenCond.get(token), c = cond ? st.cycles.get(cond) : undefined;
      if (c) { const m = st.mid(c.cond); if (Number.isFinite(m)) return token === c.up ? m : 100 - m; }
    }
    let b = this.books.get(token), flip = false;
    if (!b && this.venueDec) { // another venue's book is kept for the UP token: the DOWN token's mid is 100 minus it
      const cond = this.tokenCond.get(token), l = cond ? this.venueLegs.get(cond) : undefined;
      if (l && l.down === token) { b = this.books.get(l.up); flip = true; }
    }
    if (!b || !b.bids.size || !b.asks.size) return NaN;
    let bid = -Infinity, ask = Infinity;
    for (const p of b.bids.keys()) if (p > bid) bid = p;
    for (const p of b.asks.keys()) if (p < ask) ask = p;
    const mid = ((bid + ask) / 2) * 100 / b.scale;
    return flip ? 100 - mid : mid;
  }

  private sampleMarkouts(t: number): void {
    for (let i = 0; i < HORIZONS.length; i++) {
      const q = this.due[i];
      let h = this.dueHead[i];
      while (h < q.length && q[h].at <= t) {
        const d = q[h++];
        const mid = this.midOf(d.fill.token);
        const ts = this.tag(d.tag);
        if (Number.isFinite(mid)) {
          const mk = d.fill.side === 'BUY' ? mid - d.fill.price : d.fill.price - mid;
          d.fill.markout[i] = round(mk, 4);
          const a = ts.mk[i]; a.n++; a.shares += d.size; a.cents += mk * d.size;
        } else if (i === 0) ts.mkMissing++;
      }
      if (h > 1024 && h * 2 > q.length) { q.splice(0, h); h = 0; }
      this.dueHead[i] = h;
    }
  }

  // ── output ──
  snapshot(o: { rows?: number; tag?: string; live?: boolean } = {}): Summary {
    const nRows = Math.max(0, Math.floor(Number.isFinite(o.rows) ? o.rows! : 200)); // fractions round down; 0 = no rows
    const last = <T>(xs: T[]): T[] => (nRows ? xs.slice(-nRows).reverse() : []);
    const wall = Date.now(), end = this.lastT ?? 0;
    const span = this.firstT !== null && this.lastT !== null ? this.lastT - this.firstT : 0;
    const bucketMs = 60_000 * Math.max(1, Math.ceil(span / 60_000 / 240));
    const start = this.firstT === null ? 0 : Math.floor(this.firstT / bucketMs) * bucketMs;
    const nb = this.lastT === null ? 0 : Math.floor((this.lastT - start) / bucketMs) + 1;
    const feeds = [...this.conns].sort((a, b) => a[0].localeCompare(b[0])).map(([c, s]) => {
      const counts = new Array(nb).fill(0);
      for (const [min, k] of s.perMin) { const i = Math.floor((min * 60_000 - start) / bucketMs); if (i >= 0 && i < nb) counts[i] += k; }
      const activeMs = s.firstIn !== null && s.lastIn !== null ? s.lastIn - s.firstIn : 0;
      return {
        conn: c, open: s.open, opens: s.opens, closes: s.closes, disconnects: s.closes, in: s.inN, out: s.outN, inBytes: s.inBytes,
        ratePerSec: activeMs > 0 ? round(s.inN / (activeMs / 1000), 3) : null,
        lastInT: s.lastIn, lastAgeLogMs: s.lastIn !== null ? round(end - s.lastIn, 1) : null, lastAgeNowMs: s.lastIn !== null ? Math.round(wall - s.lastIn) : null,
        maxSilenceMs: round(s.maxSilenceMs, 1), downMs: round(s.downMs, 1),
        history: s.history.slice(-100), rate: { start, bucketMs, perSec: counts.map((k) => round(k / (bucketMs / 1000), 3)) },
      };
    });
    const outcomeObj = Object.fromEntries([...this.outcomes].map(([k, m]) => [k, Object.fromEntries([...m].filter(([, v]) => v > 0))]));
    const tagRows = [...this.tags].sort((a, b) => b[1].fills - a[1].fills).map(([tag, s]) => ({
      tag, fills: s.fills, buys: s.buys, sells: s.sells, shares: round(s.shares, 4), notionalUsd: round(s.notional, 4), feesUsd: round(s.fees, 6), realizedUsd: round(s.realized, 4),
      markout: HORIZONS.map((h, i) => ({ ms: h, n: s.mk[i].n, centsPerShare: s.mk[i].shares ? round(s.mk[i].cents / s.mk[i].shares, 4) : null, usd: round(s.mk[i].cents / 100, 4) })),
      markoutMissing: s.mkMissing,
    }));
    const st = this.state();
    const m: any = this.machine;
    const inner = m && 'inner' in m ? m.inner : m;
    let ledger: { realized: number; open: number; total: number } | null = null;
    if (st && inner && typeof inner.pnl === 'function') { try { const p = inner.pnl(); ledger = { realized: round(p.realized, 6), open: round(p.open, 6), total: round(p.total, 6) }; } catch { /* none */ } }
    const filt = <T extends { tag?: string }>(xs: T[]) => (o.tag ? xs.filter((x) => x.tag === o.tag) : xs);
    const sortMap = (mp: Map<string, number>) => Object.fromEntries([...mp].filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]));
    return {
      generatedAt: wall,
      run: {
        machine: this.machineName, machineError: this.machineError, events: this.events, firstT: this.firstT, lastT: this.lastT, spanMs: round(span, 1),
        byKind: Object.fromEntries([...this.byKind].sort((a, b) => b[1] - a[1])), boots: this.boots,
        gaps: { thresholdMs: this.opts.gapMs, count: this.gapCount, maxMs: round(this.gapMaxMs, 1), list: this.gaps.slice(-100) },
        seqBreaks: { count: this.seqBreaks, examples: this.seqExamples },
        http: { requests: sortMap(this.reqKinds), responses: sortMap(this.resStatus) },
      },
      feeds,
      orders: {
        actions: sortMap(this.actCounts), outcomes: outcomeObj, rejectReasons: sortMap(this.rejectReasons), closeReasons: sortMap(this.closeReasons),
        latency: {
          place: { decideToRequestMs: this.lat.place.d2r.json(), requestToResponseMs: this.lat.place.rtt.json(), decideToOutcomeMs: this.lat.place.d2o.json() },
          cancel: { decideToRequestMs: this.lat.cancel.d2r.json(), requestToResponseMs: this.lat.cancel.rtt.json(), decideToOutcomeMs: this.lat.cancel.d2o.json() },
          other: { decideToRequestMs: this.lat.other.d2r.json(), requestToResponseMs: this.lat.other.rtt.json(), decideToOutcomeMs: this.lat.other.d2o.json() },
        },
        rowsKept: this.rows.length, rows: last(filt(this.rows)),
      },
      fills: {
        count: this.fillCount, foreign: this.foreignFills, duplicates: this.dupFills, markoutSource: st ? 'machine books (src/sm/state.ts), else market stream' : 'market stream books',
        realizedUsd: round(this.realized, 6), settledMarkets: this.settled, openMarkets: this.pos.size, ledger,
        byTag: tagRows, pnlSeries: this.pnlSeries, rowsKept: this.fills.length, rows: last(filt(this.fills)),
      },
      replay: this.machine || this.machineError
        ? { machine: this.machineName, checked: true, acts: this.check.acts, mismatches: this.check.mismatches, pending: this.expected.length, examples: this.check.examples, machineLines: this.machineLines, error: this.machineError }
        : { machine: this.machineName, checked: false, acts: this.byKind.get('act') ?? 0, mismatches: null, pending: 0, examples: [], machineLines: 0, error: null },
      risk: {
        halted: this.lastHalted, halts: this.halts, latches: this.latches, kills: this.kills, ctl: sortMap(this.ctlOps),
        refusals: sortMap(this.refusals), edgeRefusals: sortMap(this.edgeRefusals), rejections: sortMap(this.rejectReasons),
        notes: sortMap(this.notes), lastNotes: this.lastNotes.slice(-20),
      },
    };
  }
}

export interface Summary {
  generatedAt: number;
  run: { machine: string; machineError: unknown; events: number; firstT: number | null; lastT: number | null; spanMs: number; byKind: Record<string, number>; boots: { n: number; t: number; cfg: unknown }[]; gaps: { thresholdMs: number; count: number; maxMs: number; list: { from: number; to: number; ms: number; n: number }[] }; seqBreaks: { count: number; examples: unknown[] }; http: { requests: Record<string, number>; responses: Record<string, number> } };
  feeds: { conn: string; open: boolean; opens: number; closes: number; disconnects: number; in: number; out: number; inBytes: number; ratePerSec: number | null; lastInT: number | null; lastAgeLogMs: number | null; lastAgeNowMs: number | null; maxSilenceMs: number; downMs: number; history: unknown[]; rate: { start: number; bucketMs: number; perSec: number[] } }[];
  orders: { actions: Record<string, number>; outcomes: Record<string, Record<string, number>>; rejectReasons: Record<string, number>; closeReasons: Record<string, number>; latency: Record<string, { decideToRequestMs: ReturnType<Hist['json']>; requestToResponseMs: ReturnType<Hist['json']>; decideToOutcomeMs: ReturnType<Hist['json']> }>; rowsKept: number; rows: OrderRow[] };
  fills: { count: number; foreign: number; duplicates: number; markoutSource: string; realizedUsd: number; settledMarkets: number; openMarkets: number; ledger: { realized: number; open: number; total: number } | null; byTag: { tag: string; fills: number; buys: number; sells: number; shares: number; notionalUsd: number; feesUsd: number; realizedUsd: number; markout: { ms: number; n: number; centsPerShare: number | null; usd: number }[]; markoutMissing: number }[]; pnlSeries: [number, number][]; rowsKept: number; rows: FillRow[] };
  replay: { machine: string; checked: boolean; acts: number; mismatches: number | null; pending: number; examples: unknown[]; machineLines: number; error: unknown; replayMismatches?: number };
  risk: { halted: string | null; halts: { n: number; t: number; why: string }[]; latches: { n: number; t: number; why: string }[]; kills: { n: number; t: number; why: string }[]; ctl: Record<string, number>; refusals: Record<string, number>; edgeRefusals: Record<string, number>; rejections: Record<string, number>; notes: Record<string, number>; lastNotes: string[] };
}
