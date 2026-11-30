// 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
// Executors of the maker's live process (src/mm/run.ts): what the edge does with a logged MmAction. Each reports
// results on connection "ctl" exactly as CtlIn in src/mm/types.ts defines them:
//   place      -> { op: 'placed', results: [{ cid, ok, oid?, reason?, uncertain? }] }   (one event per venue batch)
//   cancel     -> { op: 'cancelled', results: [{ cid, gone }] }                          (gone = certainly not resting)
//   cancel_all -> { op: 'cancel_all_done', cid, ok }
//   merge      -> { op: 'merged', cid, status: accepted | settled | failed | uncertain, reason? } (one or two events)
//   refusals   -> { op: 'refused', cid, why }                                           (the edge would not carry it out)
// `resync` actions are not executors' business: the process routes them to its account reads (src/mm/edge/reads.ts).
//
//   none   shadow: nothing is sent and nothing is reported (the machine in shadow mode does not wait for results).
//          It holds no venue object at all, so it cannot reach a write endpoint; on top of that the process's
//          fetch guard (src/mm/edge/fetch.ts) refuses every non-read request and the shadow venue adapter is read-only.
//   paper  a simulated venue inside the process (fill model below); its traffic is logged as synthetic events
//          (`req`/`res` with "paper:" URLs, account frames on connection "paper-acct"), so a replay is exact.
//   live   the existing venue adapter (src/venue/agara.ts) unchanged: place() batches up to 32 orders per pacer slot,
//          looks up unknown outcomes and maps results; cancel(); cancelAll(). The kill file is checked right before
//          each hand-over (and again by the fetch guard right before the HTTP request leaves); after inhibit() only
//          cancels and cancel-alls go out.
//          Placements wait HERE, not in the adapter's queue: they are handed over in batches of up to
//          32 only when the adapter's pacer slot is due and its previous batch is answered, so the request leaves
//          right after the hand-over. At the hand-over each order is checked again (`allow`: market still managed,
//          not past its quote cutoff, book known, machine allowed to place; an order decided as GTD still has enough
//          lead for the adapter to sign it as GTD); one that fails is answered `placed` ok:false (certainly not
//          sent). `sendCheck` repeats the check on the actual request body for the fetch guard, the last point.
//          Deadline (capacity-aware): a waiting placement is answered `placed` ok:false
//          `edge_refused:stale:...` (certainly never sent) once it is older than `placeDeadlineMs` while NO batch has
//          been handed over for `placeDeadlineMs` (the queue is stalled, e.g. an earlier batch's lookups), or older than
//          `placeHardDeadlineMs` in any case; a slow but moving queue (5 s replies) hands its whole start-up wave over.
//          The fetch guard refuses a request handed over more than `sendGraceMs` ago or older than the hard deadline plus
//          that grace. Anything handed over keeps its exposure in the machine until its own reply.
import { existsSync } from 'node:fs';
import type { Event } from '../core/events.ts';
import type { EventInput } from '../core/log.ts';
import type { LiveOrder, NewOrder, PlaceResult } from '../engine/types.ts';
import { makerVenue } from '../venue-api/maker.ts';
import type { MakerVenue } from '../venue-api/maker.ts';
import type { AccountSnap } from './edge/reads.ts';
import type { CtlIn, MmAction, MmMarket, MmOrder, Outcome, Position, Side } from './types.ts';

type Emit = (e: EventInput) => void;
type Place = Extract<MmAction, { type: 'place' }>;
type MergeAct = Extract<MmAction, { type: 'merge' }>;
type MergeStatus = Extract<CtlIn, { op: 'merged' }>['status'];
type PlacedRow = Extract<CtlIn, { op: 'placed' }>['results'][number];
type CancelRow = Extract<CtlIn, { op: 'cancelled' }>['results'][number];

export interface MmExecutor {
  readonly kind: 'none' | 'paper' | 'live';
  /** Called once, after the boot event. */
  start?(): void;
  /** Every event, right after it is logged and before the machine sees it. Never emits synchronously. */
  observe?(e: Event): void;
  /** A logged place / cancel / cancel_all (called during the machine's drain). */
  execute(a: MmAction): void;
  /** Sticky: no placement leaves after this (kill, halt, shutdown). Cancels still do. */
  inhibit(why: string): void;
  readonly inhibited: string | null;
  /** Placements handed over and not yet answered. */
  inFlight(): number;
  /** Time the last placement was handed over or answered (0 = never): the shutdown waits out the REST lag after it. */
  lastPlaceAt(): number;
  /** Placement generation: +1 on every hand-over and every answer. Flat confirmation holds only while it is unchanged. */
  placeGen?(): number;
  /** Shutdown: cancel everything and confirm nothing of the account rests. */
  confirmFlat(o: ShutdownTiming): Promise<boolean>;
  stop?(): Promise<void>;
}

export interface ShutdownTiming {
  restLagMs: number; // REST open orders can lag the matching engine by this much (Engine default 35 s)
  confirmGapMs: number; // gap between the two empty snapshots (Engine default 5 s)
  attempts?: number; // Engine: 6
  /** Space the two empty reads by confirmGapMs even when this executor never placed (a sweep of inherited orders). */
  alwaysGap?: boolean;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  note?: (level: 'info' | 'warn' | 'error', event: string, fields: Record<string, unknown>) => void;
}

const ctlEvent = (c: CtlIn): EventInput => ({ k: 'in', c: 'ctl', d: JSON.stringify(c) });
const merged = (emit: Emit, cid: string, status: MergeStatus, reason?: string): void => emit(ctlEvent({ op: 'merged', cid, status, ...(reason ? { reason } : {}) }));
const SHARE_MICRO = 1_000_000n;
const refuse = (emit: Emit, cid: string, why: string): void => emit(ctlEvent({ op: 'refused', cid, why }));

/**
 * Ids of finished work (cid -> venue order id, rejected cids), kept for `retainMs` after they were last set and at most
 * `max` of them: recent duplicates are still refused, but a long run does not keep every cid it ever used.
 */
export class Recent<V> {
  readonly #m = new Map<string, { v: V; at: number }>();
  readonly #now: () => number;
  readonly #retainMs: number;
  readonly #max: number;
  constructor(o: { now: () => number; retainMs?: number; max?: number }) { this.#now = o.now; this.#retainMs = o.retainMs ?? 3_600_000; this.#max = o.max ?? 20_000; }
  get size(): number { return this.#m.size; }
  has(k: string): boolean { this.#prune(); return this.#m.has(k); }
  get(k: string): V | undefined { this.#prune(); return this.#m.get(k)?.v; }
  set(k: string, v: V): void { this.#m.delete(k); this.#m.set(k, { v, at: this.#now() }); this.#prune(); }
  delete(k: string): void { this.#m.delete(k); }
  #prune(): void { // insertion order is time order: drop from the front
    const old = this.#now() - this.#retainMs;
    for (const [k, x] of this.#m) { if (this.#m.size > this.#max || x.at < old) this.#m.delete(k); else break; }
  }
}

/** Results resolved in the same turn of the event loop leave as one `placed` / `cancelled` event. */
class Batch<T> {
  #rows: T[] = [];
  #armed = false;
  readonly #flush: (rows: T[]) => void;
  constructor(flush: (rows: T[]) => void) { this.#flush = flush; }
  push(r: T): void {
    this.#rows.push(r);
    if (this.#armed) return;
    this.#armed = true;
    setImmediate(() => { this.#armed = false; const rows = this.#rows; this.#rows = []; if (rows.length) this.#flush(rows); });
  }
}

// ---------------------------------------------------------------------------------------------------------------
// none (shadow)

export class ShadowExecutor implements MmExecutor {
  readonly kind = 'none';
  inhibited: string | null = null;
  sent = 0; // stays 0: there is nothing to send with
  execute(_a: MmAction): void { /* shadow: the action is only logged */ }
  inhibit(why: string): void { this.inhibited ??= why; }
  inFlight(): number { return 0; }
  lastPlaceAt(): number { return 0; }
  async confirmFlat(): Promise<boolean> { return true; }
}

// ---------------------------------------------------------------------------------------------------------------
// shared: which token belongs to which market (from the `markets` ctl events the process logged)

class MarketTable {
  readonly byToken = new Map<string, { m: MmMarket; outcome: Outcome }>();
  readonly byId = new Map<string, MmMarket>();
  /** Feed every logged event; picks up the discovery results. */
  observe(e: Event): void {
    if (e.k !== 'in' || e.c !== 'ctl' || !e.d.includes('"markets"')) return;
    let c: CtlIn;
    try { c = JSON.parse(e.d); } catch { return; }
    if (c.op !== 'markets') return;
    for (const m of c.markets) {
      this.byId.set(m.id, m);
      this.byToken.set(m.yesToken, { m, outcome: 'YES' });
      this.byToken.set(m.noToken, { m, outcome: 'NO' });
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------
// live

/** The part of src/venue/agara.ts AgaraVenue the live executor uses (the real adapter is passed in unchanged). */
export interface VenueWrites {
  place(orders: NewOrder[]): Promise<PlaceResult[]>;
  cancel(ids: string[]): Promise<string[]>;
  cancelAll(): Promise<void>;
  listOpenOrders(): Promise<LiveOrder[]>;
}

export interface LiveOptions {
  emit: Emit;
  venue: VenueWrites;
  killFile: string;
  /** The machine's view of one of its orders (for the venue id of an order to cancel; adopted orders included). */
  orderOf: (cid: string) => MmOrder | undefined;
  now?: () => number;
  /** How long finished cids are remembered for duplicate refusal and cancels (default 1 h, at most 20 000). */
  retainMs?: number;
  /**
   * May this placement still go out now? Null = yes, else the reason. Asked for each order right before it is handed
   * to the adapter, and again (sendCheck) right before its request leaves. The process passes the machine's current
   * per-market permission (src/mm/run.ts placementPermission). Default: always.
   */
  allow?: (a: Place, now: number) => string | null;
  /** The adapter's placement pacer interval (src/venue/agara.ts batchIntervalMs; the process: 1000). 0 = hand over as
   * soon as the previous batch is answered. */
  batchIntervalMs?: number;
  /** Extra seconds of GTD lead required at the hand-over, above the adapter's 60 s (pacer penalty + signing). */
  gtdMarginS?: number;
  /** The venue's merge and batch-status calls (src/exchange/rest.ts mergePosition, getBatch). Without them every merge
   * is answered failed (certainly not sent). */
  merges?: { merge(conditionId: string, sharesMicro: bigint): Promise<unknown>; batch?(batchHash: string): Promise<unknown> };
  /** May this merge still go out now? Null = yes (src/mm/run.ts mergePermission). Asked before the call and again by the
   * fetch guard (mergeCheck). Default: yes. */
  allowMerge?: (a: MergeAct, now: number) => string | null;
  mergePollMs?: number; // batch status poll period after an accepted merge (default 3 s)
  mergePollMaxMs?: number; // stop polling after this long (default 300 s: the machine's settleMs)
  /**
   * A placement is handed to the adapter only within this long of reaching the executor (the machine's
   * decision: execute() runs in the drain of the deciding event); older, it is answered `placed` ok:false with reason
   * `edge_refused:stale:<age>` (certainly never sent), as every hand-over refusal.
   * The fetch guard refuses a request carrying one older than this plus `sendGraceMs` (the adapter's pacer and signing
   * come between the hand-over and the request). Default 30 s, below the machine's operation deadline (35 s).
   */
  placeDeadlineMs?: number;
  placeHardDeadlineMs?: number; // default 120 s: never handed over later than this after reaching the executor
  sendGraceMs?: number; // default 10 s
}

/** Orders per placement request (src/exchange/rest.ts MAX_BATCH_ORDERS; src/venue/agara.ts splices 32 per slot). */
const MAX_BATCH = 32;
/** The adapter signs GTD only with at least this much lead to the market's close (src/venue/agara.ts sendBatch). */
const ADAPTER_GTD_LEAD_S = 60;
const MICRO = 1_000_000;

/** Why an action that said GTD could not be signed GTD at `now` (the adapter would silently sign GTC), or null. */
export function gtdLeadProblem(a: Place, m: MmMarket | undefined, now: number, marginS: number): string | null {
  if (a.tif !== 'GTD') return null;
  if (a.expiresAt === undefined || !Number.isFinite(a.expiresAt)) return 'gtd_without_expiry';
  if (!m || m.closeAt === null || m.closeAt !== a.expiresAt) return 'gtd_expiry_changed'; // the adapter signs at ITS closeAt
  if (Math.floor(a.expiresAt / 1000) < Math.floor(now / 1000) + ADAPTER_GTD_LEAD_S + marginS) return 'gtd_lead_too_short';
  return null;
}

/** The fields a signed request body carries for one order (src/exchange/signing.ts orderRequestBody), as text. */
const bodyKey = (token: unknown, side: unknown, priceMicro: unknown, sharesMicro: unknown): string => `${token}|${side}|${priceMicro}|${sharesMicro}`;

interface Waiting { a: Place; settle: () => void; at: number } // at: when it reached the executor (decision)

export class LiveMmExecutor implements MmExecutor {
  readonly kind = 'live';
  inhibited: string | null = null;
  readonly #o: LiveOptions;
  readonly #markets = new MarketTable();
  readonly #oids: Recent<string>; // cid -> venue order id, from placement replies (older ones: the machine's view)
  readonly #placing = new Map<string, Promise<void>>(); // cid -> placement not yet answered (waiting here or handed over)
  readonly #handed = new Map<string, { a: Place; key: string; at: number; handedAt: number }>(); // handed to the adapter, not yet answered
  #waiting: Waiting[] = []; // accepted, not yet handed over (the next pacer slot)
  #slotAt = -Infinity; // time the current pacer slot started
  #slotRoom = 0; // hand-overs still allowed in the slot opened in this turn of the event loop (0 = closed)
  #timer: ReturnType<typeof setTimeout> | null = null;
  #expiry: ReturnType<typeof setTimeout> | null = null; // refuses waiting placements at their deadline
  readonly #refused: Recent<true>; // cids the venue rejected outright
  readonly #placed: Batch<PlacedRow>;
  readonly #cancelled: Batch<CancelRow>;
  #cancelQ: { cid: string; oid: string }[] = [];
  #cancelArmed = false;
  #lastPlaceAt = 0;
  #gen = 0;
  #now: () => number;
  #merging: { a: MergeAct; key: string } | null = null; // the one merge whose request may leave now
  readonly #mergeCids: Recent<true>;
  readonly #polls = new Set<ReturnType<typeof setTimeout>>();
  #stopped = false;

  constructor(o: LiveOptions) {
    this.#o = o;
    this.#now = o.now ?? Date.now;
    this.#oids = new Recent({ now: this.#now, retainMs: o.retainMs });
    this.#refused = new Recent({ now: this.#now, retainMs: o.retainMs });
    this.#mergeCids = new Recent({ now: this.#now, retainMs: o.retainMs });
    this.#placed = new Batch((results) => o.emit(ctlEvent({ op: 'placed', results })));
    this.#cancelled = new Batch((results) => o.emit(ctlEvent({ op: 'cancelled', results })));
  }

  observe(e: Event): void { this.#markets.observe(e); }
  inhibit(why: string): void {
    this.inhibited ??= why;
    // nothing still waiting for its slot may leave: it never reached the adapter, so it is certainly not placed
    const w = this.#waiting;
    this.#waiting = [];
    for (const x of w) { this.#placing.delete(x.a.cid); x.settle(); refuse(this.#o.emit, x.a.cid, `inhibited:${this.inhibited}`); }
  }
  inFlight(): number { return this.#placing.size; }
  lastPlaceAt(): number { return this.#lastPlaceAt; }
  placeGen(): number { return this.#gen; }
  /** Finished cids remembered (tests: the lifetime bound). */
  remembered(): number { return this.#oids.size + this.#refused.size; }
  killed(): boolean { return existsSync(this.#o.killFile); }

  execute(a: MmAction): void {
    if (a.type === 'place') return this.#place(a);
    if (a.type === 'cancel') return this.#cancel(a.cid);
    if (a.type === 'cancel_all') return void this.#cancelAll(a.cid);
    if (a.type === 'merge') return this.#merge(a);
  }

  /**
   * One merge at a time (the venue's wallet runs one batch at a time anyway). Answered `failed` whenever it certainly
   * did not reach the venue (inhibited, kill file, unknown market, not permitted, refused by the fetch guard, a 4xx
   * other than 408); `uncertain` when the reply was lost or the venue failed without saying (5xx, timeout); `accepted`
   * on the venue's 201, then `settled` or `failed` from its batch status (SETTLED; FAILED with unwound_at) when known.
   */
  #merge(a: MergeAct): void {
    const fail = (why: string) => merged(this.#o.emit, a.cid, 'failed', why);
    if (this.inhibited) return fail(`inhibited:${this.inhibited}`);
    if (this.killed()) { this.inhibit('kill_file'); return fail('kill_file'); }
    if (!this.#markets.byId.has(a.market)) return fail('unknown_market');
    if (!this.#o.merges) return fail('merge_unavailable');
    if (this.#mergeCids.has(a.cid)) return fail('duplicate_cid');
    if (this.#merging) return fail('merge_in_flight');
    if (!(Number.isInteger(a.shares) && a.shares > 0)) return fail('bad_size');
    const why = this.#o.allowMerge?.(a, this.#now());
    if (why) return fail(`edge_refused:${why}`);
    this.#mergeCids.set(a.cid, true);
    const micro = BigInt(a.shares) * SHARE_MICRO;
    this.#merging = { a, key: `${a.market.toLowerCase()}|${micro}` };
    const p = this.#o.merges.merge(a.market, micro).then(
      (d) => {
        const hash = (d as { batch_hash?: unknown } | null)?.batch_hash;
        if (typeof hash !== 'string' || !hash) return merged(this.#o.emit, a.cid, 'uncertain', 'no_batch_hash');
        this.#o.emit(ctlEvent({ op: 'merged', cid: a.cid, status: 'accepted', batch: hash }));
        this.#poll(a.cid, hash, this.#now());
      },
      (err) => {
        const e = err as { definitelyUnsubmitted?: boolean; status?: number; code?: string | null; kind?: string; message?: string };
        const reason = `${e?.status ?? 0}:${e?.code ?? e?.kind ?? String(e?.message ?? err).slice(0, 80)}`;
        merged(this.#o.emit, a.cid, e?.definitelyUnsubmitted === true ? 'failed' : 'uncertain', reason);
      },
    ).finally(() => { this.#merging = null; });
    this.#track(p);
  }

  /** Poll an accepted merge's batch until it settles or fails for good (FAILED counts only with unwound_at). */
  #poll(cid: string, hash: string, from: number): void {
    const batch = this.#o.merges?.batch;
    if (!batch || !/^0x[0-9a-fA-F]{64}$/.test(hash)) return; // a hash the status call cannot take: the stream frame or an account read decide
    const every = this.#o.mergePollMs ?? 3_000, max = this.#o.mergePollMaxMs ?? 300_000;
    // Fast for `mergePollMaxMs`, then once a minute until the batch is final (the machine keeps the pairs set aside
    // until it learns the outcome), at most a day.
    const next = (): void => {
      if (this.#stopped || this.#now() - from > 86_400_000) return;
      const h = setTimeout(() => {
        this.#polls.delete(h);
        if (this.#stopped) return;
        void batch(hash).then((d) => {
          if (this.#stopped) return;
          const b = d as { status?: unknown; unwound_at?: unknown } | null;
          const st = typeof b?.status === 'string' ? b.status.toUpperCase() : '';
          if (st === 'SETTLED') return merged(this.#o.emit, cid, 'settled');
          if (st === 'FAILED' && b?.unwound_at) return merged(this.#o.emit, cid, 'failed', 'batch_failed');
          next();
        }, () => next());
      }, this.#now() - from > max ? Math.max(every, 60_000) : every);
      h.unref?.();
      this.#polls.add(h);
    };
    next();
  }

  /**
   * The fetch guard's last check of a merge request body: it must be the merge this executor is carrying out right now
   * (same condition and shares) and still permitted. Null = it may leave.
   */
  mergeCheck(body: string | undefined): string | null {
    let b: Record<string, unknown>;
    try { b = JSON.parse(body ?? ''); } catch { return 'unreadable_merge'; }
    const cur = this.#merging;
    if (!cur || !b || typeof b !== 'object' || `${String(b.condition_id).toLowerCase()}|${String(b.shares_micro)}` !== cur.key) return 'unknown_merge';
    return this.#o.allowMerge?.(cur.a, this.#now()) ?? null;
  }

  #place(a: Place): void {
    if (this.inhibited) return refuse(this.#o.emit, a.cid, `inhibited:${this.inhibited}`);
    if (this.killed()) { this.inhibit('kill_file'); return refuse(this.#o.emit, a.cid, 'kill_file'); } // right before the hand-over
    const t = this.#markets.byToken.get(a.token);
    if (!t || t.m.id !== a.market) return refuse(this.#o.emit, a.cid, 'unknown_market'); // never outside the discovered list
    if (this.#placing.has(a.cid) || this.#oids.has(a.cid)) return refuse(this.#o.emit, a.cid, 'duplicate_cid');
    if (!(Number.isInteger(a.price) && a.price >= t.m.minTick && a.price <= t.m.maxTick && a.size > 0)) return refuse(this.#o.emit, a.cid, 'bad_order');
    let settle!: () => void;
    this.#placing.set(a.cid, new Promise<void>((r) => { settle = r; }));
    this.#waiting.push({ a, settle, at: this.#now() });
    this.#pump();
  }

  /** Why this placement must not be handed over / leave now (null = it may). `lead`: also require the GTD margin. */
  #check(a: Place, now: number, margin: boolean): string | null {
    const t = this.#markets.byToken.get(a.token);
    if (!t || t.m.id !== a.market) return 'unknown_market';
    const lead = gtdLeadProblem(a, t.m, now, margin ? (this.#o.gtdMarginS ?? 5) : 0);
    if (lead) return lead;
    return this.#o.allow?.(a, now) ?? null;
  }

  /** Hand waiting placements to the adapter when its pacer slot is due and its previous batch is answered. */
  #deadline(): number { return this.#o.placeDeadlineMs ?? 30_000; }
  #hard(): number { return Math.max(this.#deadline(), this.#o.placeHardDeadlineMs ?? 120_000); }
  #handedAt = -Infinity; // last hand-over: the queue's progress
  /** Stale: past the hard deadline, or past the deadline while the queue has not moved for that long. */
  #stale(w: Waiting, now: number): boolean {
    const age = now - w.at;
    return age > this.#hard() || (age > this.#deadline() && now - Math.max(this.#handedAt, w.at) > this.#deadline());
  }

  /** Refuse every waiting placement past its deadline (certainly never sent); arm the next expiry while some wait. */
  #expire(now: number): void {
    const keep: Waiting[] = [];
    for (const w of this.#waiting) {
      if (!this.#stale(w, now)) { keep.push(w); continue; }
      // never reached the adapter: certainly not placed (the hand-over check's own reason first, if it has one)
      this.#placing.delete(w.a.cid);
      this.#refused.set(w.a.cid, true);
      w.settle();
      this.#placed.push({ cid: w.a.cid, ok: false, reason: `edge_refused:${this.#check(w.a, now, true) ?? `stale:${Math.round(now - w.at)}ms`}` });
    }
    this.#waiting = keep;
    if (this.#expiry) clearTimeout(this.#expiry);
    this.#expiry = null;
    if (keep.length && !this.#stopped) {
      const next = Math.min(keep[0]!.at + this.#hard(), Math.max(keep[0]!.at, this.#handedAt) + this.#deadline());
      this.#expiry = setTimeout(() => { this.#expiry = null; this.#pump(); }, Math.max(1, next - now + 1));
      this.#expiry.unref?.();
    }
  }

  #pump(): void {
    if (!this.#waiting.length) return;
    if (this.inhibited) return this.inhibit(this.inhibited);
    if (this.killed()) return this.inhibit('kill_file');
    const now = this.#now();
    this.#expire(now); // even while an earlier batch is still unanswered (its lookups can take minutes)
    if (!this.#waiting.length) return;
    if (this.#slotRoom <= 0) {
      if (this.#handed.size > 0) return; // its answer pumps again
      const due = this.#slotAt + (this.#o.batchIntervalMs ?? 0);
      if (now < due) return this.#arm(due - now);
      this.#slotAt = now;
      this.#slotRoom = MAX_BATCH;
      // Everything handed over in this turn joins one adapter batch: the adapter splices its queue only after this
      // microtask (its flush awaits the pacer first), so the slot closes before that.
      queueMicrotask(() => { this.#slotRoom = 0; this.#pump(); });
    }
    while (this.#waiting.length && this.#slotRoom > 0) {
      const w = this.#waiting.shift()!;
      const why = this.#check(w.a, now, true);
      if (why) { // never reached the adapter: certainly not placed; the machine re-plans
        this.#placing.delete(w.a.cid);
        this.#refused.set(w.a.cid, true);
        w.settle();
        this.#placed.push({ cid: w.a.cid, ok: false, reason: `edge_refused:${why}` });
        continue;
      }
      this.#slotRoom--;
      this.#handOver(w, now);
    }
  }

  #arm(ms: number): void {
    if (this.#timer) return;
    this.#timer = setTimeout(() => { this.#timer = null; this.#pump(); }, Math.max(1, ms));
    this.#timer.unref?.();
  }

  #handOver(w: Waiting, now: number): void {
    const a = w.a;
    const t = this.#markets.byToken.get(a.token)!; // #check found it
    // The adapter decides the time in force (GTD at the market's cutoff, else GTC) and always posts only.
    const order: NewOrder = { marketId: a.market, token: a.token, outcome: t.outcome, side: a.side, price: a.price, size: a.size };
    const key = bodyKey(a.token, a.side, BigInt(Math.round((a.price * MICRO) / t.m.priceScale)), BigInt(Math.round(a.size * MICRO)));
    this.#handed.set(a.cid, { a, key, at: w.at, handedAt: now });
    this.#handedAt = now;
    this.#lastPlaceAt = now;
    this.#gen++;
    const p = this.#o.venue.place([order]).then((r) => r[0] ?? { ok: false, uncertain: true, reason: 'missing_result' }, (err): PlaceResult => ({ ok: false, uncertain: true, reason: `client_error:${String((err as Error)?.message ?? err).slice(0, 80)}` }));
    void p.then((r) => {
      this.#handed.delete(a.cid);
      this.#placing.delete(a.cid);
      w.settle();
      this.#lastPlaceAt = this.#now();
      this.#gen++;
      if (r.ok && r.id) this.#oids.set(a.cid, r.id);
      else if (!r.uncertain) this.#refused.set(a.cid, true); // rejected: certainly not resting
      const row: PlacedRow = { cid: a.cid, ok: !!(r.ok && r.id) };
      if (r.id) row.oid = r.id;
      if (r.reason) row.reason = r.reason;
      if (r.uncertain) row.uncertain = true;
      this.#placed.push(row);
      this.#pump();
    });
  }

  /**
   * The fetch guard's last check of a placement request body (src/mm/edge/fetch.ts, wired by src/mm/run.ts sendGuard):
   * every order in it must be one this executor handed over and still unanswered, still allowed now (`allow`), and an
   * order decided as GTD must be signed GTD with exactly the logged expiry. Null = the request may leave; otherwise the
   * whole request is refused (it fails as not sent: each of its orders is answered `placed` ok:false). The hand-over
   * already checked each order a moment earlier, so this refuses only what changed while it was being signed.
   */
  sendCheck(body: string | undefined): string | null {
    let orders: unknown[];
    try {
      const j = JSON.parse(body ?? '');
      orders = j && typeof j === 'object' && Array.isArray(j.orders) ? j.orders : [j];
    } catch { return 'unreadable_placement'; }
    if (!orders.length) return 'empty_placement';
    const now = this.#now();
    for (const o of orders) {
      if (!o || typeof o !== 'object') return 'unreadable_placement';
      const b = o as Record<string, unknown>;
      const key = bodyKey(b.token_id, b.side, b.price_micro, b.shares_micro);
      let h: { a: Place; key: string; at: number; handedAt: number } | undefined;
      for (const x of this.#handed.values()) if (x.key === key) { h = x; break; }
      if (!h) return 'unknown_placement';
      const grace = this.#o.sendGraceMs ?? 10_000;
      if (now - h.handedAt > grace || now - h.at > this.#hard() + grace) return `stale:${h.a.cid}`; // never sent late
      const why = this.#check(h.a, now, false);
      if (why) return `${why}:${h.a.cid}`;
      if (h.a.tif === 'GTD' && (b.time_in_force !== 'GTD' || Number(b.expiration_unix_seconds) !== Math.floor(h.a.expiresAt! / 1000))) return `gtd_not_kept:${h.a.cid}`;
    }
    return null;
  }

  #cancel(cid: string): void {
    const pending = this.#placing.get(cid);
    if (pending) { // still being placed: cancel it as soon as the venue answers
      void pending.then(() => setImmediate(() => this.#cancel(cid)));
      return;
    }
    // The machine's current binding first (its order may hold a venue id other than its own reply's, and
    // that is the order the machine means); the reply cache only for an order the machine no longer shows.
    const oid = this.#o.orderOf(cid)?.oid ?? this.#oids.get(cid);
    if (!oid && this.#refused.has(cid)) return this.#cancelled.push({ cid, gone: true });
    if (!oid) return refuse(this.#o.emit, cid, 'no_venue_id'); // e.g. an uncertain placement: the next resync settles it
    this.#cancelQ.push({ cid, oid });
    if (this.#cancelArmed) return;
    this.#cancelArmed = true;
    setImmediate(() => {
      this.#cancelArmed = false;
      const q = this.#cancelQ;
      this.#cancelQ = [];
      this.#track(this.#o.venue.cancel([...new Set(q.map((x) => x.oid))]).then(
        // each result names the venue order the request acted on: the machine closes only that one
        (gone) => { const g = new Set(gone); for (const x of q) this.#cancelled.push({ cid: x.cid, gone: g.has(x.oid), oid: x.oid }); },
        () => { for (const x of q) this.#cancelled.push({ cid: x.cid, gone: false, oid: x.oid }); },
      ));
    });
  }

  async #cancelAll(cid: string): Promise<void> {
    let ok = true;
    const p = this.#o.venue.cancelAll().then(() => true, () => false);
    this.#track(p);
    ok = await p;
    this.#o.emit(ctlEvent({ op: 'cancel_all_done', cid, ok }));
  }

  /** Cancel requests still on their way (the adapter paces them): stop() waits for them. */
  readonly #writes = new Set<Promise<unknown>>();
  #track(p: Promise<unknown>): void { this.#writes.add(p); void p.then(() => this.#writes.delete(p)); }

  /** The process's last step: no cancel of this executor may still leave after it returns (bounded wait, 10 s). */
  async stop(): Promise<void> {
    this.#stopped = true; // no merge poll is scheduled, sent or answered after this
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
    if (this.#expiry) clearTimeout(this.#expiry);
    this.#expiry = null;
    for (const h of this.#polls) clearTimeout(h);
    this.#polls.clear();
    for (const until = Date.now() + 10_000; (this.#writes.size > 0 || this.#cancelArmed) && Date.now() < until;) {
      await Promise.race([Promise.allSettled([...this.#writes]), new Promise((r) => setTimeout(r, 50))]);
    }
  }

  /**
   * Engine.stop() ported, and stricter: cancel-all, wait out the REST lag since the latest placement hand-over OR
   * answer, two empty open-order reads a gap apart, then the final cancel-all (up to six attempts). An attempt confirms
   * only when no placement is unresolved at its start and the placement generation stays the same through the lag
   * wait, both reads and the final cancel-all; otherwise it starts again (a late answer restarts the lag). Without a
   * confirmation the final cancel-all is still sent. True only when confirmed.
   */
  async confirmFlat(t: ShutdownTiming): Promise<boolean> {
    const sleep = t.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    const now = t.now ?? this.#now;
    const note = t.note ?? (() => {});
    let confirmed = false;
    for (let attempt = 1; attempt <= (t.attempts ?? 6) && !confirmed; attempt++) {
      try {
        await this.#o.venue.cancelAll();
        if (this.inFlight() > 0) { // an unanswered placement can still come to rest after any sweep
          note('warn', 'shutdown_placements_unresolved', { attempt, inFlight: this.inFlight() });
          await sleep(1000 * attempt);
          continue;
        }
        const gen = this.#gen;
        const last = this.#lastPlaceAt;
        const lag = last ? Math.max(0, last + t.restLagMs - now()) : 0;
        if (lag > 0) note('info', 'shutdown_waiting_for_rest_lag', { ms: lag });
        await sleep(lag);
        const first = await this.#o.venue.listOpenOrders();
        await sleep(last || t.alwaysGap ? t.confirmGapMs : 0);
        const second = await this.#o.venue.listOpenOrders();
        if (first.length !== 0 || second.length !== 0) { note('warn', 'cancel_all_incomplete', { attempt, open: Math.max(first.length, second.length) }); continue; }
        await this.#o.venue.cancelAll(); // the final sweep
        if (this.#gen !== gen || this.inFlight() > 0) { note('warn', 'shutdown_placement_changed', { attempt }); continue; }
        confirmed = true;
      } catch (err) {
        note('error', 'cancel_all_failed', { attempt, err: String((err as Error)?.message ?? err) });
        await sleep(1000 * attempt);
      }
    }
    if (!confirmed) try { await this.#o.venue.cancelAll(); } catch (err) { note('warn', 'final_cancel_all_failed', { err: String((err as Error)?.message ?? err) }); }
    note('info', confirmed ? 'cancel_all_confirmed' : 'cancel_all_unconfirmed', {});
    return confirmed;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// paper
//
// Fill model (deliberately simple): the paper venue keeps the live order book of each managed YES token as the
// market stream shows it (snapshot + deltas, in YES space; a socket close forgets the books it carried until the
// next snapshot). Every order is post-only: on arrival (one `latencyMs` after the action) an order that would cross
// the book is rejected ("post_only_would_cross"); otherwise it rests. A resting order fills, at its own price, when
// the recorded book trades through it: a YES-space bid at P fills against displayed asks at <= P, an ask at P
// against displayed bids at >= P (a NO order is the mirrored YES order at scale - P). The fill size is at most the
// displayed size there, and liquidity we took stays used until the venue changes that level. No queue position, no
// collateral checks, no fees. Cash starts at `cash`; positions and cash move when a fill frame is delivered.

interface PBook { bids: Map<number, number>; asks: Map<number, number>; known: boolean; conn: string }
interface POrder { a: Place; oid: string; m: MmMarket; outcome: Outcome; filled: number; resting: boolean; done: boolean; yesSide: 'bid' | 'ask'; yesPrice: number }

export interface PaperMmOptions {
  emit: Emit;
  nextReqId: () => number;
  latencyMs?: number;
  cash: number;
  later?: (fn: () => void, ms: number) => void;
  /** How long done orders are remembered (duplicate cids, late cancels): default 1 h, at most `maxFinished` (20 000). */
  retainMs?: number;
  maxFinished?: number;
  /** The venue whose maker section reads the market stream and writes the paper account stream (default 'agara'). */
  venue?: string;
}

export class PaperMmExecutor implements MmExecutor {
  readonly kind = 'paper';
  inhibited: string | null = null;
  readonly #o: PaperMmOptions;
  readonly #mv: MakerVenue;
  readonly #markets = new MarketTable();
  readonly #books = new Map<string, PBook>(); // by YES token
  readonly #orders = new Map<string, POrder>(); // by cid, until done
  readonly #finished: Recent<POrder>; // done orders (duplicate cids, late cancels), bounded in time and number
  // yesToken -> `${bid|ask}|${price}` -> liquidity we took at that level; an entry goes when the level changes
  readonly #used = new Map<string, Map<string, { shown: number; taken: number }>>();
  readonly #pos = new Map<string, Position>(); // by market id
  readonly #placed: Batch<PlacedRow>;
  readonly #cancelled: Batch<CancelRow>;
  #cash: number;
  #n = 0;
  #seq = 0;
  #fid = 0;
  #pending = 0;
  #lastPlaceAt = 0;
  #later: (fn: () => void, ms: number) => void;

  constructor(o: PaperMmOptions) {
    this.#o = o;
    this.#mv = makerVenue(o.venue ?? 'agara');
    this.#cash = o.cash;
    this.#later = o.later ?? ((fn, ms) => void setTimeout(fn, ms));
    this.#finished = new Recent({ now: Date.now, retainMs: o.retainMs, max: o.maxFinished });
    this.#placed = new Batch((results) => o.emit(ctlEvent({ op: 'placed', results })));
    this.#cancelled = new Batch((results) => o.emit(ctlEvent({ op: 'cancelled', results })));
  }

  #emit = (e: EventInput): void => this.#o.emit(e);
  #delay(): number { return this.#o.latencyMs ?? 50; }
  #schedule(fn: () => void, ms = this.#delay()): void { this.#pending++; this.#later(() => { this.#pending--; fn(); }, ms); }

  start(): void {
    this.#emit({ k: 'open', c: this.#mv.conns.paperAccount, url: this.#mv.conns.paperAccountUrl });
    this.#emit({ k: 'in', c: this.#mv.conns.paperAccount, d: this.#mv.encodeSubscribed() });
  }

  inhibit(why: string): void { this.inhibited ??= why; }
  inFlight(): number { return this.#pending; }
  lastPlaceAt(): number { return this.#lastPlaceAt; }
  /** Sizes of the per-order and per-level tables (tests: the lifetime bound). */
  tables(): { orders: number; finished: number; used: number } {
    let used = 0;
    for (const m of this.#used.values()) used += m.size;
    return { orders: this.#orders.size, finished: this.#finished.size, used };
  }

  /** An order is done: it leaves the live table for the bounded memory of finished ones. */
  #done(o: POrder): void {
    o.resting = false;
    o.done = true;
    this.#orders.delete(o.a.cid);
    this.#finished.set(o.a.cid, o);
  }

  /** Drop the taken-liquidity entries of one book whose level no longer shows the size they were taken from. */
  #pruneUsed(yesToken: string, b: PBook | undefined): void {
    const u = this.#used.get(yesToken);
    if (!u) return;
    for (const [k, x] of u) {
      const [side, p] = k.split('|');
      const shown = b?.known ? (side === 'bid' ? b.bids : b.asks).get(Number(p)) : undefined;
      if (shown !== x.shown) u.delete(k);
    }
    if (!u.size) this.#used.delete(yesToken);
  }

  /** The paper account, as a REST resync would show it. */
  async account(): Promise<AccountSnap> {
    const orders = [...this.#orders.values()].filter((o) => o.resting && !o.done)
      .map((o) => ({ oid: o.oid, token: o.a.token, side: o.a.side, price: o.a.price, remaining: o.a.size - o.filled }));
    return { orders, positions: [...this.#pos.values()].map((p) => ({ ...p })), cash: this.#cash };
  }

  observe(e: Event): void {
    this.#markets.observe(e);
    if (e.k === 'close' && this.#mv.conns.market(e.c)) {
      for (const [tok, b] of this.#books) if (b.conn === e.c) { b.known = false; b.bids.clear(); b.asks.clear(); this.#pruneUsed(tok, b); }
      return;
    }
    if (e.k !== 'in' || !this.#mv.conns.market(e.c)) return;
    const f = this.#mv.decodeMarket(e.d);
    if (f.k !== 'book' || !f.bookChannel) return;
    const t = this.#markets.byToken.get(f.token);
    if (!t || t.outcome !== 'YES') return;
    let b = this.#books.get(f.token);
    if (!b) this.#books.set(f.token, (b = { bids: new Map(), asks: new Map(), known: false, conn: e.c }));
    if (f.snapshot) { b.bids.clear(); b.asks.clear(); b.known = true; }
    else if (!b.known) return;
    b.conn = e.c;
    const ticks = (p: number) => Math.round((p * t.m.priceScale) / f.priceScale);
    for (const [side, lv] of [[b.bids, f.bids], [b.asks, f.asks]] as const) {
      for (const l of lv) { const p = ticks(l.price), sz = l.size / f.sizeScale; if (sz > 1e-9) side.set(p, sz); else side.delete(p); }
    }
    this.#pruneUsed(f.token, b);
    // never emit inside observe: crossings are matched and delivered later
    const id = t.m.id;
    if ([...this.#orders.values()].some((o) => o.resting && !o.done && o.m.id === id)) this.#schedule(() => this.#crossAll(id), 0);
  }

  execute(a: MmAction): void {
    if (a.type === 'place') return this.#place(a);
    if (a.type === 'cancel') return this.#cancel(a.cid);
    if (a.type === 'cancel_all') return this.#cancelAll(a.cid);
    if (a.type === 'merge') return this.#merge(a);
  }

  /**
   * A merge at the paper venue: one delay later, if the paper position holds the pairs beyond what our resting SELLs
   * lock, they become cash (cost basis reduced at the average cost) and the paper account stream reports
   * `tokens_merged`; otherwise it fails with insufficient_balance, as the venue's 422.
   */
  #merge(a: MergeAct): void {
    if (this.inhibited) return merged(this.#emit, a.cid, 'failed', `inhibited:${this.inhibited}`);
    const m = this.#markets.byId.get(a.market);
    if (!m) return merged(this.#emit, a.cid, 'failed', 'unknown_market');
    const id = this.#o.nextReqId();
    this.#emit({ k: 'req', id, m: 'POST', u: 'paper:/trade/v1/portfolio/positions/merge', cid: a.cid, d: JSON.stringify({ condition_id: a.market, shares_micro: String(BigInt(a.shares) * SHARE_MICRO), synthetic: true }) });
    this.#schedule(() => {
      const p = this.#pos.get(m.id);
      const lock = (tok: string) => [...this.#orders.values()].filter((o) => o.resting && !o.done && o.a.side === 'SELL' && o.a.token === tok).reduce((s, o) => s + o.a.size - o.filled, 0);
      const n = a.shares;
      if (!p || p.yes - lock(m.yesToken) < n - 1e-9 || p.no - lock(m.noToken) < n - 1e-9) {
        this.#emit({ k: 'res', id, s: 422, d: JSON.stringify({ code: 'insufficient_balance', synthetic: true }), ms: this.#delay() });
        return merged(this.#emit, a.cid, 'failed', '422:insufficient_balance');
      }
      const yes = p.yes - n, no = p.no - n;
      Object.assign(p, { costYes: (p.costYes * yes) / p.yes, costNo: (p.costNo * no) / p.no, yes, no });
      this.#cash += n;
      this.#emit({ k: 'res', id, s: 201, d: JSON.stringify({ batch_hash: `paper-b${id}`, status: 'PENDING', synthetic: true }), ms: this.#delay() });
      merged(this.#emit, a.cid, 'accepted');
      this.#emit({ k: 'in', c: this.#mv.conns.paperAccount, d: this.#mv.encodeAccount({ k: 'tokens_merged', conditionId: m.id, size: Math.round(n * 100), sizeScale: 100 }, ++this.#seq, true) });
    });
  }

  #place(a: Place): void {
    if (this.inhibited) return refuse(this.#emit, a.cid, `inhibited:${this.inhibited}`);
    const t = this.#markets.byToken.get(a.token);
    if (!t || t.m.id !== a.market) return refuse(this.#emit, a.cid, 'unknown_market');
    if (this.#orders.has(a.cid) || this.#finished.has(a.cid)) return refuse(this.#emit, a.cid, 'duplicate_cid');
    const scale = t.m.priceScale;
    const yesSide = (t.outcome === 'YES') === (a.side === 'BUY') ? 'bid' : 'ask';
    const o: POrder = { a, oid: `paper-${++this.#n}`, m: t.m, outcome: t.outcome, filled: 0, resting: false, done: false, yesSide, yesPrice: t.outcome === 'YES' ? a.price : scale - a.price };
    this.#orders.set(a.cid, o);
    const id = this.#o.nextReqId();
    this.#emit({ k: 'req', id, m: 'POST', u: 'paper:/order/v1/orders/signed/batch', cid: a.cid, d: JSON.stringify({ token_id: a.token, side: a.side, price: a.price, size: a.size, post_only: true, synthetic: true }) });
    this.#lastPlaceAt = Date.now();
    this.#schedule(() => {
      const b = this.#books.get(t.m.yesToken);
      const cross = b?.known && (yesSide === 'bid' ? [...b.asks.keys()].some((p) => p <= o.yesPrice) : [...b.bids.keys()].some((p) => p >= o.yesPrice));
      if (cross) {
        this.#done(o);
        this.#emit({ k: 'res', id, s: 200, d: JSON.stringify({ results: [{ index: 0, outcome: 'rejected', failure: { code: 'post_only_would_cross' } }], synthetic: true }), ms: this.#delay() });
        this.#placed.push({ cid: a.cid, ok: false, reason: 'post_only_would_cross' });
        return;
      }
      o.resting = true;
      this.#lastPlaceAt = Date.now();
      this.#emit({ k: 'res', id, s: 200, d: JSON.stringify({ results: [{ index: 0, outcome: 'accepted', order_id: o.oid, status: 'OPEN' }], synthetic: true }), ms: this.#delay() });
      this.#placed.push({ cid: a.cid, ok: true, oid: o.oid });
      this.#frame(o, { k: 'order_accepted', remaining: Math.round(a.size * 100), tif: a.tif });
    });
  }

  #cancel(cid: string): void {
    const o = this.#orders.get(cid) ?? this.#finished.get(cid);
    const id = this.#o.nextReqId();
    this.#emit({ k: 'req', id, m: 'DELETE', u: `paper:/order/v1/orders/${o?.oid ?? cid}`, cid, d: undefined });
    this.#schedule(() => {
      const was = !!o && o.resting && !o.done;
      if (o && was) this.#done(o);
      this.#emit({ k: 'res', id, s: was ? 200 : 404, d: JSON.stringify({ ...(was ? { status: 'CANCELLED', order_id: o!.oid } : { code: 'ORDER_NOT_FOUND' }), synthetic: true }), ms: this.#delay() });
      if (o && was) this.#frame(o, { k: 'order_cancelled', remaining: Math.round((o.a.size - o.filled) * 100), reason: 'USER_CANCEL' });
      this.#cancelled.push({ cid, gone: true }); // after this, certainly not resting at the paper venue
    });
  }

  #cancelAll(cid: string): void {
    const id = this.#o.nextReqId();
    this.#emit({ k: 'req', id, m: 'POST', u: 'paper:/order/v1/orders/cancel-all', cid, d: JSON.stringify({ synthetic: true }) });
    this.#schedule(() => {
      const rest = [...this.#orders.values()].filter((o) => o.resting && !o.done);
      for (const o of rest) this.#done(o);
      this.#emit({ k: 'res', id, s: 200, d: JSON.stringify({ status: 'COMPLETED', cancelled_count: rest.length, synthetic: true }), ms: this.#delay() });
      for (const o of rest) this.#frame(o, { k: 'order_cancelled', remaining: Math.round((o.a.size - o.filled) * 100), reason: 'CANCEL_ALL' });
      this.#o.emit(ctlEvent({ op: 'cancel_all_done', cid, ok: true }));
    });
  }

  /** Match every resting order of one market against its book now; fills reach us one delay later. */
  #crossAll(marketId: string): void {
    for (const o of this.#orders.values()) {
      if (!o.resting || o.done || o.m.id !== marketId) continue;
      const b = this.#books.get(o.m.yesToken);
      if (!b?.known) continue;
      const other = o.yesSide === 'bid' ? b.asks : b.bids;
      const otherSide = o.yesSide === 'bid' ? 'ask' : 'bid';
      let want = o.a.size - o.filled, got = 0;
      const levels = [...other.entries()].filter(([p]) => (o.yesSide === 'bid' ? p <= o.yesPrice : p >= o.yesPrice)).sort((x, y) => (o.yesSide === 'bid' ? x[0] - y[0] : y[0] - x[0]));
      for (const [p, shown] of levels) {
        if (want <= 1e-9) break;
        const k = `${otherSide}|${p}`;
        let used = this.#used.get(o.m.yesToken);
        const u = used?.get(k);
        const free = shown - (u && u.shown === shown ? u.taken : 0);
        const x = Math.min(free, want);
        if (x <= 1e-9) continue;
        if (!used) this.#used.set(o.m.yesToken, (used = new Map()));
        used.set(k, { shown, taken: (u && u.shown === shown ? u.taken : 0) + x });
        want -= x; got += x;
      }
      if (got <= 1e-9) continue;
      const size = Math.floor(got * 100) / 100; // the venue's size scale
      if (size <= 0) continue;
      o.filled += size;
      if (o.filled >= o.a.size - 1e-9) this.#done(o);
      this.#schedule(() => this.#fill(o, size));
    }
  }

  #fill(o: POrder, size: number): void {
    const scale = o.m.priceScale, usd = (size * o.a.price) / scale;
    const p = this.#pos.get(o.m.id) ?? { marketId: o.m.id, yes: 0, no: 0, costYes: 0, costNo: 0 };
    const sh = o.outcome === 'YES' ? 'yes' : 'no', cost = o.outcome === 'YES' ? 'costYes' : 'costNo';
    if (o.a.side === 'BUY') { p[sh] += size; p[cost] += usd; this.#cash -= usd; }
    else { const avg = p[sh] > 0 ? p[cost] / p[sh] : 0, sold = Math.min(p[sh], size); p[sh] -= sold; p[cost] -= avg * sold; this.#cash += usd; }
    this.#pos.set(o.m.id, p);
    this.#frame(o, { k: 'fill', fillId: `paper-f${++this.#fid}`, size: Math.round(size * 100) });
  }

  /** One synthetic account frame in the venue's wire format (sizes at the paper venue's scale of 100). */
  #frame(o: POrder, m: { k: 'order_accepted'; remaining: number; tif: string } | { k: 'order_cancelled'; remaining: number; reason: 'USER_CANCEL' | 'CANCEL_ALL' } | { k: 'fill'; fillId: string; size: number }): void {
    const so = { oid: o.oid, ref: `paper:${o.a.cid}`, token: o.a.token, side: o.a.side as Side, price: o.a.price, priceScale: o.m.priceScale };
    this.#emit({ k: 'in', c: this.#mv.conns.paperAccount, d: this.#mv.encodeAccount({ ...m, o: so, sizeScale: 100 }, ++this.#seq, true) });
  }

  /** Shutdown: everything resting at the paper venue is cancelled at once; nothing can be left behind. */
  async confirmFlat(t: ShutdownTiming): Promise<boolean> {
    for (const o of [...this.#orders.values()]) if (o.resting && !o.done) {
      this.#done(o);
      this.#frame(o, { k: 'order_cancelled', remaining: Math.round((o.a.size - o.filled) * 100), reason: 'CANCEL_ALL' });
    }
    t.note?.('info', 'cancel_all_confirmed', { paper: true });
    return true;
  }
}
