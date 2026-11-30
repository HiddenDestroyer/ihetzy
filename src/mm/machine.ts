// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
// The maker machine: decode -> state -> fair model -> quoter -> orders -> plan -> gate -> actions + operator notes.
// A one-for-one port of src/engine/engine.ts (plus the P&L guard of the original process wrapper) driven by event time only: pure,
// synchronous, deterministic. Overview: src/mm/README.md. Where it differs from the engine, comments below say so.
//
// How the engine's async tick maps onto events. Engine.tick awaits send(placeFirst), then cancels, then
// send(placeAfter); while it runs the market is "busy" and requote requests only mark it dirty. Here a market is busy
// while any placement of it waits for its reply, any of its cancels waits for confirmation, or its replacement is in
// flight. A tick sends placeFirst now; its cancels go once no placement of the market is pending; once every one of
// those cancels is confirmed gone the market is re-planned at once under today's rules, topping up what the first
// pieces already rest (deliberately unlike the engine, which sends the saved placeAfter); otherwise
// it is simply re-planned. A requote asked for while busy runs as soon as the market is free.
import type { Action, Event } from '../core/events.ts';
import { levelsToOrders, yesView } from '../engine/orders.ts';
import { heldExposure, markToFair, sampleMode } from '../engine/risk.ts';
import type { Book, Market, NewOrder, Position } from '../engine/types.ts';
import { MERGE_DEFAULTS } from './docs.ts';
import type { MakerConfig, MergeConfig } from './docs.ts';
import { allocate, groupEval, groupMode, isExclusive, jointWorst, roomsFromOthers } from './group.ts';
import type { GroupEntry, GroupMode, QuoteInputX } from './group.ts';
import { machineSideCap, planMarket } from './plan.ts';
import type { MarketPlan } from './plan.ts';
import { MakerState } from './state.ts';
import type { Signal } from './state.ts';
import type { MakerMachineLike, MakerProfile, MmAction, MmMarket, MmOrder, Mode, Note, QuoteInput, QuoteOutput } from './types.ts';
import { bootVenueName, makerVenue } from '../venue-api/maker.ts';

/** External guard from the P&L checkpoints (src/mm/run.ts): ok, minimum size only, or cancel and hold. */
export type Guard = 'ok' | 'minimum_only' | 'hold';

/** What buildLevels returns on top of QuoteOutput: the ladder's need and the pair-only worst case (group room). */
type QuoteOut = QuoteOutput & { worstCore?: number; need: { min: number; growth: number; ladder?: number } };

interface Flight { phase: 'placing' | 'cancelling'; cancel: string[]; after: NewOrder[]; tag: string }

/**
 * The one merge under way (at most one per account at a time). Phases:
 *   reserve   the pairs are set aside: the market is quoted as if they were already gone, so the plan replaces the
 *             SELLs they back by BUYs (make-before-break, as every reprice); the merge goes once no order locks them;
 *   sent      the merge action left; no reply yet;
 *   accepted  the venue took it; waiting for its settlement (`tokens_merged`, or the executor's batch poll);
 *   settled   settled at `doneT`; the pairs stay set aside until an account read shows the merge (see release);
 *   unknown   no settlement seen by `settleMs` (or the reply was lost): the same, from `doneT` = sent + settleMs.
 * The pairs stay subtracted from the maker's position in quoting until the account read shows them gone, so a SELL is
 * never planned on shares that are about to vanish, and never twice once they have (`reflected`).
 */
interface MergeJob {
  marketId: string;
  shares: number;
  phase: 'reserve' | 'sent' | 'accepted' | 'settled' | 'unknown';
  since: number; // reservation time
  ticked: boolean; // the market was re-planned with the reservation in force
  cid?: string;
  batch?: string; // the venue's batch hash, from the accepted reply
  sentT?: number;
  doneT?: number;
  pre?: { yes: number; no: number }; // the whole position when the merge left
}

export interface MakerMachineCfg {
  cidPrefix?: string; // client ids are `${cidPrefix}${n}`
  shadow?: boolean; // send nothing: adopt the account's orders and report what the plan would change
  latched?: string | null; // a halt carried over from an earlier run
  // The venue whose maker section (src/venue-api/maker.ts, through the adapter registry) decodes the market and account
  // streams. Default 'agara'. A boot event naming one in `cfg.mm.venue` sets it too (replay rebuilds it from the log).
  venue?: string;
}

const DEFAULT_MAX_ACTIONS_PER_SEC = 300; // generous: a whole boot (dozens of markets x 6 orders) fits in one second
const PNL_MIN_ONLY_MS = 120_000; // the legacy loop: a P&L checkpoint unreadable this long -> minimum size only
const PNL_HOLD_MS = 300_000; // ... this long -> cancel everything and hold
const UNRESOLVED_ALARM_MS = 180_000; // a placement unresolved this long after its decision raises an operator alarm

/** A position less `n` YES+NO pairs, cost basis reduced at the average cost (the venue's own rule). */
function lessPairs(p: Position, n: number): Position {
  const yes = Math.max(0, p.yes - n), no = Math.max(0, p.no - n);
  return { ...p, yes, no, costYes: p.yes > 0 ? (p.costYes * yes) / p.yes : 0, costNo: p.no > 0 ? (p.costNo * no) / p.no : 0 };
}

export class MakerMachine implements MakerMachineLike {
  readonly st = new MakerState();
  readonly profile: MakerProfile;
  readonly shadow: boolean;
  halted: string | null; // sticky: realized-loss stop, kill, or a latch from an earlier run
  running = false; // quoting has started (boot sequence complete)
  guard: Guard = 'ok';
  blind = false; // account unreadable for too long: everything cancelled, nothing placed
  readonly lastInfo = new Map<string, Record<string, unknown>>();
  readonly wanted = new Map<string, NewOrder[]>(); // what the quoter wanted per market at its last tick
  readonly lastPlan = new Map<string, ReturnType<typeof planMarket>>(); // the plan of each market's last tick (parity tool)
  readonly blocked = new Map<string, number>(); // gate refusals by reason since the last heartbeat

  private prefix: string;
  private n = 0;
  private out: MmAction[] = [];
  private started = false;
  private boot: { cid: string; done: boolean; failed: boolean; at: number } | null = null;
  private marketsT: number | null = null;
  private acctReqT: number | null = null;
  private need = new Map<string, { min: number; growth: number; ladder?: number }>();
  private worst = new Map<string, number>();
  private worstCore = new Map<string, number>();
  private grp = new Map<string, GroupEntry>(); // per market, only while a group rule of src/mm/group.ts is on
  private modeVotes = 0;
  private due = new Set<string>();
  private flights = new Map<string, Flight>();
  private cont = new Set<string>(); // markets whose replacement's cancels are confirmed: next tick tops up (advance)
  private next = { refresh: 0, resync: 0, heartbeat: 0 };
  private resyncAt: number | null = null;
  private resyncAgain = false;
  private actTimes: number[] = [];
  private diffs = new Map<string, string>();
  // ---- merges (all idle unless the maker document has `merge.enabled`) ----
  private mergeJob: MergeJob | null = null;
  private mergeNext = 0; // earliest time the next merge may start
  private readonly mergeCool = new Map<string, number>(); // market -> not tried again before
  private mergeOff: string | null = null; // merging stopped for this run (an unsettled or uncertain merge)
  private lastMergeSentT: number | null = null;
  private pnlBadAt = -Infinity; // last P&L checkpoint that was not ok
  private throttleKnown = false; // the last portfolio throttle was computed with every market's need known

  constructor(profile: MakerProfile, cfg: MakerMachineCfg = {}) {
    this.profile = profile;
    this.shadow = cfg.shadow ?? false;
    this.prefix = cfg.cidPrefix ?? `${profile.name}-`;
    this.halted = cfg.latched ?? null;
    this.st.marketsDocRequired = profile.marketsDocRequired === true;
    if (cfg.venue !== undefined) this.useVenue(cfg.venue);
  }

  /** The venue this machine reads (its adapter's maker section); default 'agara'. Only before the first event. */
  venueName = 'agara';
  useVenue(name: string): void {
    if (this.started) throw new Error(`maker venue can only be chosen before the first event (asked: ${name})`);
    this.st.venue = makerVenue(name);
    this.venueName = name;
  }

  // ---- read-only accessors for the live process ----
  drainNotes(): Note[] { return this.st.notes.splice(0); }
  openOrders(): MmOrder[] { return [...this.st.own.values()]; }
  /** YES tokens whose books the machine needs. */
  subscriptions(): string[] { return [...this.st.mkts.values()].map((m) => m.yesToken); }
  /**
   * Coverage snapshot (Engine.coverage): orders the venue acknowledged, by YES-space side. An unresolved
   * placement (no reply, or an uncertain one; no venue id) may or may not rest, so it is not CONFIRMED coverage: the
   * counts use acknowledged orders only, and the markets whose side is covered only by such possible orders are listed
   * in `possibleOnly` (with `unresolved`, their count). Both keys appear only when there is something to say.
   */
  coverage(): { markets: number; twoSided: number; oneSided: string[]; dark: string[]; orders: number; possibleOnly?: string[]; unresolved?: number } {
    const oneSided: string[] = [];
    const dark: string[] = [];
    const possibleOnly: string[] = [];
    let twoSided = 0;
    const unresolved = (o: MmOrder) => o.uncertain === true && !o.oid;
    const acked = [...this.st.own.values()].filter((o) => o.state !== 'pending' && !unresolved(o));
    const maybe = [...this.st.own.values()].filter((o) => o.state !== 'pending' && unresolved(o));
    for (const m of this.st.mkts.values()) {
      let bid = false;
      let ask = false;
      for (const o of acked) if (o.marketId === m.id) yesView(o, m.priceScale).side === 'bid' ? (bid = true) : (ask = true);
      if (bid && ask) twoSided++;
      else if (bid || ask) oneSided.push(m.slug);
      else dark.push(m.slug);
      if (!(bid && ask) && maybe.some((o) => o.marketId === m.id && (yesView(o, m.priceScale).side === 'bid' ? !bid : !ask))) possibleOnly.push(m.slug);
    }
    return { markets: this.st.mkts.size, twoSided, oneSided, dark, orders: acked.length, ...(maybe.length ? { possibleOnly, unresolved: maybe.length } : {}) };
  }

  update(e: Event): MmAction[] {
    this.out = [];
    const t = e.t;
    // A boot event that names the venue (cfg.mm.venue) picks it before anything is decoded; without one: as constructed.
    // A later boot (a restart in one log: replay builds a fresh machine for it) naming another venue is refused loudly.
    if (e.k === 'boot') {
      const v = bootVenueName(e.cfg);
      if (v !== null && v !== this.venueName) {
        if (this.started) throw new Error(`maker: a boot event names venue ${v} but this machine reads ${this.venueName}`);
        this.useVenue(v);
      }
    }
    if (!this.started) {
      // Clean slate: anything resting from a previous process is unknown state. Shadow mode adopts it instead.
      this.started = true;
      if (!this.shadow) this.boot = { cid: this.cancelAll('boot'), done: false, failed: false, at: 0 };
    }
    for (const s of this.st.decode(e)) this.react(s, t);
    if (e.k === 'timer') this.onTimer(t);
    this.maybeStart(t);
    for (const [id, f] of [...this.flights]) this.advance(id, f, t);
    // A removed market's orders, and orders on tokens a replaced market no longer has. Their fills are still accounted
    // (the state keeps the retired market's identity), but nothing new is placed there: the gate needs a current market.
    if (!this.shadow) for (const o of [...this.st.own.values()]) if (!this.current(o)) this.cancelOrder(o, t);
    if (this.mergeJob || (e.k === 'timer' && this.st.cfg?.merge?.enabled)) this.mergeStep(t);
    this.runDue(t);
    return this.out;
  }

  private cid(): string { return `${this.prefix}${++this.n}`; }
  private current(o: MmOrder): boolean {
    const m = this.st.mkts.get(o.marketId);
    return m !== undefined && (o.token === m.yesToken || o.token === m.noToken);
  }

  /**
   * Markets whose book the edge should read from REST now (ctl `book`): the book is unknown, or no book input (stream
   * or REST) for more than the maker document's `bookAuditMs` (default 30 s).
   */
  bookWanted(now: number): string[] { return this.st.bookWanted(now, this.st.cfg?.bookAuditMs ?? 30_000); }
  private get cfg(): MakerConfig { return this.st.cfg!; }
  private isHalted(): boolean { return this.halted !== null || this.st.mode === 'stopped' || this.blind || this.guard === 'hold'; }
  /** Why nothing may be placed right now, or null (read by the live process's last guard before a request leaves). */
  placeBlock(): string | null { return this.halted !== null ? `halted:${this.halted}` : this.st.mode === 'stopped' ? 'mode_stopped' : this.blind ? 'account_blind' : this.guard === 'hold' ? 'guard_hold' : null; }
  private bootDone(): boolean { return !this.boot || this.boot.done; }

  private react(s: Signal, t: number): void {
    switch (s.s) {
      case 'due': this.due.add(s.id); return;
      case 'doc': for (const id of this.st.mkts.keys()) this.due.add(id); return; // a changed document: requote everything
      case 'resync': this.requestResync(s.why, t); return;
      case 'markets':
        if (s.first) (this.marketsT = t), this.bootDone() && this.requestResync('boot', t);
        // Removed first: a market replaced by new tokens is in both lists and is then quoted afresh.
        // Everything kept per market goes with it; its orders are cancelled in update().
        for (const id of s.removed) {
          for (const m of [this.need, this.worst, this.worstCore, this.flights, this.wanted, this.lastPlan, this.lastInfo, this.diffs, this.cont]) m.delete(id);
          this.due.delete(id);
        }
        for (const id of s.added) this.due.add(id); // quote a new listing immediately
        return;
      case 'account':
        this.acctReqT = s.reqT;
        if (this.blind) (this.st.note('warn', 'account_visible_again'), (this.blind = false));
        this.resyncDone(t);
        if (this.st.cfg) this.updateAccount(t);
        if (this.mergeJob) this.mergeAccount(t);
        return;
      case 'merged': return this.mergeResult(s.cid, s.status, s.reason, s.batch, t);
      case 'tokens_merged': return this.mergeFrame(s.conditionId, s.shares, s.batch, t);
      case 'account_failed': case 'account_stale': this.resyncDone(t); return;
      case 'pnl': {
        if (s.status === 'tripped') return this.stop('realized_loss_stop', 'realized_loss_stop');
        if (s.status !== 'ok') this.pnlBadAt = t;
        // Without a readable realized figure there is no loss stop: shrink after 2 min, cancel and hold after 5 (plus the
        // merge grace when the checkpoint went bad right after a merge of ours: the venue holds it while one settles).
        const bad = this.st.pnlBadSince === null ? 0 : t - this.st.pnlBadSince;
        const grace = this.mergeGrace();
        return this.setGuard(bad > PNL_HOLD_MS + grace ? 'hold' : bad > PNL_MIN_ONLY_MS + grace ? 'minimum_only' : 'ok', t);
      }
      case 'cancel_all_done':
        if (!s.ok) this.st.note('error', 'cancel_all_failed', { cid: s.cid });
        if (this.boot && s.cid === this.boot.cid && !this.boot.done) {
          if (!s.ok) { this.boot.failed = true; return; } // retried on the next timer
          (this.boot.done = true), (this.boot.at = t);
          if (this.marketsT !== null) this.requestResync('boot', t);
        }
        return;
      case 'kill': return this.stop(`kill:${s.why}`, s.why);
    }
  }

  private stop(halt: string, why: string): void {
    this.halted ??= halt;
    if (halt === 'realized_loss_stop') this.st.mode = 'stopped';
    this.st.note('info', 'shutdown', { why });
    this.cancelAll(halt);
    for (const id of this.st.mkts.keys()) this.due.add(id);
  }

  /** Quote only after the boot cancel-all, the first discovery result AND an account resync asked for after both. */
  private maybeStart(t: number): void {
    if (this.running || !this.st.cfg || !this.bootDone() || this.marketsT === null || this.acctReqT === null) return;
    if (this.acctReqT < this.marketsT || (this.boot && this.acctReqT < this.boot.at)) return;
    const c = this.cfg;
    this.running = true;
    this.next = { refresh: t + c.refreshMs, resync: t + c.resyncMs, heartbeat: t + c.heartbeatMs };
    this.requoteAll(t);
    this.st.note('info', 'engine_started', { markets: this.st.mkts.size, cash: this.st.cash, positions: this.st.positions.size });
  }

  private onTimer(t: number): void {
    if (this.boot && !this.boot.done && this.boot.failed) (this.boot.failed = false), (this.boot.cid = this.cancelAll('boot'));
    // A resync reply that never came must not block resyncs forever.
    if (this.resyncAt !== null && t - this.resyncAt > Math.max(60_000, 2 * (this.st.cfg?.resyncMs ?? 0))) this.resyncDone(t);
    if (!this.running) return;
    const c = this.cfg;
    const step = (at: number, every: number) => at + every * (Math.floor((t - at) / every) + 1);
    if (t >= this.next.refresh) (this.next.refresh = step(this.next.refresh, c.refreshMs)), this.requoteAll(t);
    if (t >= this.next.resync) (this.next.resync = step(this.next.resync, c.resyncMs)), this.requestResync('timer', t);
    if (t >= this.next.heartbeat) (this.next.heartbeat = step(this.next.heartbeat, c.heartbeatMs)), this.heartbeat(t);
  }

  // ---- account-level rules (Engine.updateAccount, Engine.setGuard, Engine.requestResync) ----
  private requoteAll(t: number): void {
    this.updateAccount(t);
    for (const id of this.st.mkts.keys()) this.due.add(id);
  }

  private setGuard(g: Guard, t: number): void {
    if (g === this.guard) return;
    this.st.note('warn', 'guard_changed', { from: this.guard, to: g });
    this.guard = g;
    if (g === 'hold') this.cancelAll('hold');
    this.requoteAll(t);
  }

  /** One resync at a time; requests made while one runs are coalesced into a single follow-up. */
  private requestResync(why: string, t: number): void {
    if (this.resyncAt !== null) { this.resyncAgain = true; return; }
    this.resyncAt = t;
    this.out.push({ type: 'resync', cid: this.cid(), why });
  }
  private resyncDone(t: number): void {
    this.resyncAt = null;
    if (this.resyncAgain) (this.resyncAgain = false), this.requestResync('again', t);
  }

  /** Account-level mode (debounced), the portfolio throttles, and the blind rule. */
  private updateAccount(t: number): void {
    const st = this.st;
    const c = this.cfg;
    let mark = 0;
    let held = 0;
    for (const [id, whole] of st.positions) {
      const m = st.market(id);
      // Reserved (manually held) shares are not ours to cap (types.ts), whether the market is quoted or not:
      // the rule is looked up by condition id, through the current market, else its retained accounting identity, else
      // the bare id (the v2 rule reads nothing else). Unmarked exposure stays counted; only a quoted market is marked.
      const ident = m ?? st.identity(id) ?? ({ id } as MmMarket);
      const p = this.profile.ownPosition ? this.profile.ownPosition(ident, whole, st) : whole;
      if (!p) continue;
      held += heldExposure(p);
      const f = m && this.profile.fairs.fair(m, t, st);
      if (f) mark += markToFair(p, f.p);
    }
    const realized = st.lineage ?? st.localRealized;
    const sample = sampleMode(realized, mark, held, c.limits);
    if (sample === 'stopped' && st.mode !== 'stopped') {
      // The realized-loss stop is immediate and final for this process.
      st.note('error', 'realized_loss_stop', { realized, limit: c.limits.realizedStop });
      st.mode = 'stopped';
      this.halted ??= 'realized_loss_stop';
      this.cancelAll('realized_loss_stop');
    } else if (st.mode !== 'stopped' && sample !== st.mode) {
      // normal <-> minimum-only needs several consecutive samples, in both directions.
      if (++this.modeVotes >= (c.modeConfirmations ?? 3)) {
        st.note('warn', 'mode_changed', { from: st.mode, to: sample, realized, mark, held });
        st.mode = sample;
        this.modeVotes = 0;
      }
    } else this.modeVotes = 0;

    // Portfolio throttle: minimum pairs are always funded; growth shares what is left of k x cash. Until every market
    // has reported what it needs there is no growth at all. Ladder rungs get what is left, plus their own budget.
    const known = st.mkts.size > 0 && [...st.mkts.keys()].every((id) => this.need.has(id));
    const budget = Math.max(0, st.cash * c.portfolioBuyMultiple);
    let minNeed = 0;
    let growthNeed = 0;
    let ladderNeed = 0;
    for (const id of st.mkts.keys()) {
      const n = this.need.get(id);
      if (n) (minNeed += n.min), (growthNeed += n.growth), (ladderNeed += n.ladder ?? 0);
    }
    this.throttleKnown = known;
    st.growthScale = !known ? 0 : growthNeed > 0 ? Math.min(1, Math.max(0, (budget - minNeed) / growthNeed)) : 1;
    const ladderBudget = Math.max(0, budget - minNeed - growthNeed * st.growthScale) + Math.max(0, st.cash * (c.quote.ladderBuyMultiple ?? 0));
    st.ladderScale = !known ? 0 : ladderNeed > 0 ? Math.min(1, ladderBudget / ladderNeed) : 1;

    // Blind for too long: pull everything rather than rest quotes on a stale view of the account.
    if (this.running && !this.blind && st.lastAccountOk && t - st.lastAccountOk > (c.blindMs ?? 60_000)) {
      st.note('error', 'account_blind', { forMs: t - st.lastAccountOk });
      this.blind = true;
      this.cancelAll('blind');
    }
  }

  private heartbeat(t: number): void {
    const c = this.coverage();
    // A placement unresolved for minutes (its reply never came, or an uncertain one not yet proven absent) is
    // an alarm, not quiet coverage. Its dollars stay reserved (never released by a timer); an operator must look.
    // A placement still pending past the limit counts too: without a successful account read it is
    // never turned unresolved, and a failing read must not silence this alarm.
    const old = [...this.st.own.values()].filter((o) => !o.oid && (o.state === 'pending' || o.uncertain === true) && t - o.sentT > UNRESOLVED_ALARM_MS);
    if (old.length) this.st.note('error', 'placements_unresolved_long', { count: old.length, oldestMs: Math.max(...old.map((o) => t - o.sentT)), markets: [...new Set(old.map((o) => this.st.identity(o.marketId)?.slug ?? o.marketId))] });
    // Modelled reward: our share of each market's in-band score times its daily pool.
    let rewardPerDay = 0;
    for (const [id, info] of this.lastInfo) rewardPerDay += (Number(info.share) || 0) * (this.st.market(id)?.lp?.poolPerDay ?? 0);
    const st = this.st;
    st.note('info', 'heartbeat', { rewardPerDay: Number(rewardPerDay.toFixed(2)), mode: st.mode, guard: this.guard, blind: this.blind, cash: st.cash, growthScale: st.growthScale, ladderScale: st.ladderScale, realized: st.lineage ?? st.localRealized, ...c });
    if (this.blocked.size) (st.note('warn', 'gate_blocked', Object.fromEntries(this.blocked)), this.blocked.clear());
  }

  // ---- per-market requote (Engine.requote / Engine.tick) ----
  private busy(id: string): boolean {
    if (this.flights.has(id)) return true;
    for (const o of this.st.own.values()) if (o.marketId === id && (o.state === 'pending' || o.state === 'cancelling')) return true;
    return false;
  }

  private runDue(t: number): void {
    if (!this.running) return;
    for (const id of [...this.due]) if (!this.st.mkts.has(id)) this.due.delete(id);
    for (const id of this.st.mkts.keys()) {
      if (!this.due.has(id) || this.busy(id)) continue;
      this.due.delete(id);
      this.tick(id, t, this.cont.delete(id));
    }
  }

  /** The venue book without our own resting orders: never chase our own quotes. */
  private foreign(m: Market, book: Book, own: MmOrder[]): Book {
    const mine = new Map<string, number>();
    for (const o of own) {
      if (o.state === 'pending') continue; // not on the book yet
      const v = yesView(o, m.priceScale);
      const k = `${v.side}|${v.price}`;
      mine.set(k, (mine.get(k) ?? 0) + o.remaining);
    }
    const strip = (side: 'bid' | 'ask', ls: Book['bids']) => ls.map((l) => ({ price: l.price, size: l.size - (mine.get(`${side}|${l.price}`) ?? 0) })).filter((l) => l.size > 1e-9);
    return { bids: strip('bid', book.bids), asks: strip('ask', book.asks), ts: book.ts };
  }

  /** Worst-case loss the other markets of this market's event leave to it. */
  private groupRoom(m: MmMarket): number {
    if (!m.groupId) return Infinity;
    let others = 0;
    for (const [id, x] of this.st.mkts) if (id !== m.id && x.groupId === m.groupId) others += this.worstCore.get(id) ?? this.worst.get(id) ?? 0;
    return this.cfg.limits.groupCap - others - this.retiredWorst(m.groupId);
  }

  /**
   * Markets of this event no longer in the markets document whose orders (pending, live, cancelling,
   * unresolved) or positions remain still owe their loss. Each counts at its own worst case max(loss if NO, loss if YES),
   * which bounds its part of any joint outcome whatever the event's exclusivity.
   */
  private retiredWorst(groupId: string): number {
    let w = 0;
    for (const x of this.st.retiredMembers(groupId)) { const s = this.obligationSides(x); w += Math.max(s.no, s.yes, 0); }
    return w;
  }

  /**
   * What may actually rest in a market, as group sides: loss if NO wins / if YES wins from the maker's own
   * held position plus EVERY order of ours (pending, live, cancelling, unresolved), at its remaining size.
   */
  private obligationSides(x: MmMarket): { no: number; yes: number } {
    const whole = this.st.position(x.id);
    const p = this.profile.ownPosition ? this.profile.ownPosition(x, whole, this.st) : whole;
    const cost = (p?.costYes ?? 0) + (p?.costNo ?? 0);
    const s = { no: cost - (p?.no ?? 0), yes: cost - (p?.yes ?? 0) };
    for (const o of this.st.orders(x.id)) {
      const premium = (o.remaining * o.price) / x.priceScale;
      if (o.side === 'BUY') s[o.outcome === 'YES' ? 'no' : 'yes'] += premium;
      else s[o.outcome === 'YES' ? 'yes' : 'no'] += o.remaining - premium;
    }
    return s;
  }

  /**
   * Event-level admission while a group rule is on: every placement the plan sends now must keep the
   * event's joint worst case of ACTUAL obligations (obligationSides of every member, this plan's admitted placements
   * included) within groupCap + each member's ladder allowance (ladderCap when ladders are on). What does not fit waits
   * for the cancels (placeAfter, re-planned once they are confirmed) or is dropped. Removed members that still hold
   * orders or positions count too (retiredWorst). One exception keeps a market from going dark on a side: a minimum piece
   * may still go on a side where nothing of this market rests, but only within a FIXED spare allowance on top of the
   * bound: spare = sum over the event's members of two minimum pieces at the dearest price. A BUY
   * fill never raises the joint worst case (it turns a resting order's loss into the same held loss), so fills on our
   * bids cannot replenish it: once held risk has used groupCap + ladders + spare, an emptied side stays dark until risk
   * falls. (A SELL fill can raise this accounted figure by the profit it realizes; admission recomputes it each time.)
   * Guarantee: no placement of ours takes the event's held + resting worst case above groupCap + sum of ladder
   * allowances + spare.
   */
  private groupAdmit(m: MmMarket, p: MarketPlan, minShares: number): void {
    const c = this.cfg;
    const g = groupMode(c.limits)!;
    const sibs = [...this.st.mkts.values()].filter((x) => x.groupId === m.groupId);
    const excl = g.scenario && isExclusive(sibs, this.st);
    const ladder = (c.quote.ladderLevels ?? 0) > 0 ? (c.quote.ladderCap ?? 0) : 0;
    const bound = c.limits.groupCap + sibs.length * ladder;
    const piece = (x: MmMarket) => Math.max(10, x.lp?.minShares ?? c.quote.fallbackShares) * Math.max(x.maxTick, x.priceScale - x.minTick) / x.priceScale;
    const spare = sibs.reduce((t, x) => t + 2 * piece(x), 0);
    const retired = this.retiredWorst(m.groupId!);
    const sides = new Map(sibs.map((x) => [x.id, this.obligationSides(x)]));
    const worst = () => jointWorst([...sides.values()], excl) + retired;
    const mine = sides.get(m.id)!;
    const add = (o: NewOrder, size: number, sign: number) => {
      const premium = (size * o.price) / m.priceScale;
      if (o.side === 'BUY') mine[o.outcome === 'YES' ? 'no' : 'yes'] += sign * premium;
      else mine[o.outcome === 'YES' ? 'yes' : 'no'] += sign * (size - premium);
    };
    const covered = { bid: false, ask: false };
    for (const o of this.st.orders(m.id)) if (o.state !== 'cancelling') covered[yesView(o, m.priceScale).side] = true;
    const first: NewOrder[] = [];
    for (const o of p.placeFirst) {
      add(o, o.size, 1);
      if (worst() <= bound + 1e-9) { first.push(o); covered[yesView(o, m.priceScale).side] = true; continue; }
      add(o, o.size, -1);
      const side = yesView(o, m.priceScale).side;
      add(o, minShares, 1);
      if (!covered[side] && o.size >= minShares && worst() <= bound + spare + 1e-9) { // never dark: one minimum piece on an otherwise empty side, within the spare
        first.push({ ...o, size: minShares });
        covered[side] = true;
        if (p.cancel.length && o.size > minShares) p.placeAfter.push({ ...o, size: o.size - minShares });
        continue;
      }
      add(o, minShares, -1);
      if (p.cancel.length) p.placeAfter.push(o); // the cancels free room; the continuation re-plans it
    }
    p.placeFirst = first;
  }

  /** The group rule of src/mm/group.ts (maker document `limits.groupScenario` / `limits.groupAlloc`): sets the rooms. */
  private groupRooms(m: MmMarket, q: MakerProfile['quoters'][number], input: QuoteInputX, g: GroupMode): void {
    const sibs = [...this.st.mkts.values()].filter((x) => x.groupId === m.groupId);
    const excl = g.scenario && isExclusive(sibs, this.st);
    const G = this.cfg.limits.groupCap - this.retiredWorst(m.groupId!); // removed members still owing
    const zero = { no: 0, yes: 0 };
    const r = !g.alloc
      ? roomsFromOthers(G, sibs.filter((x) => x.id !== m.id).map((x) => this.grp.get(x.id)?.sides ?? zero), excl)
      : allocate(G, sibs.map((x) => (x.id === m.id ? { id: x.id, fixed: zero, quote: groupEval(q, input) } : { id: x.id, fixed: this.grp.get(x.id)?.sides ?? zero, quote: this.grp.get(x.id)?.quote })), excl, g.alloc).get(m.id)!;
    input.groupRoom = Math.min(r.bid, r.ask);
    if (excl) (input.groupRoomBid = r.bid), (input.groupRoomAsk = r.ask);
  }

  private tick(id: string, t: number, cont = false): void {
    const st = this.st;
    const c = this.cfg;
    const m = st.market(id)!;
    const own = st.orders(id);
    let desired: NewOrder[] = [];
    let minShares = m.lp?.minShares ?? c.quote.fallbackShares;
    let tag = this.profile.name;
    const closed = m.closeAt !== null && t >= m.closeAt - c.quoteCutoffMs;
    const halted = this.isHalted();
    if (!closed && !halted) {
      const since = st.bookUnknownSince(id, t);
      if (since !== null) {
        if (t - since <= (c.blindMs ?? 60_000)) return; // keep resting quotes through a short outage
        const doomed = own.filter((o) => o.state === 'live');
        if (doomed.length) st.note('error', 'book_blind_cancel_market', { slug: m.slug, forMs: t - since });
        for (const o of doomed) this.cancelOrder(o, t);
        return;
      }
      const q = this.profile.quoters.find((x) => x.owns(m, this.st));
      if (q) {
        tag = `${this.profile.name}:${q.name}`;
        const fair = this.profile.fairs.fair(m, t, st);
        // A fair past its deadline keeps quoting (no growth through fair, smaller cap): it never darkens a book.
        const staleDays = fair && fair.expiresAt !== null && t > fair.expiresAt ? (t - fair.expiresAt) / 86_400_000 : 0;
        const cooling = t < st.coolAll || t < (st.coolMarket.get(id) ?? 0);
        const mode: Mode = st.mode === 'normal' && (cooling || this.guard === 'minimum_only') ? 'minimum_only' : st.mode;
        const book = st.book(id)!;
        // The maker's own part: sized, capped and sold; reserved shares are neither. Pairs set aside for a merge are left
        // out (they are about to become cash): what they backed as SELLs is quoted as BUYs instead.
        const pos = this.mergeView(m, this.profile.ownPosition ? this.profile.ownPosition(m, st.position(id), st) : st.position(id));
        const input: QuoteInputX & { ladderScale: number } = {
          market: m, now: t, fair, book, foreign: this.foreign(m, book, own), position: pos, mode, growthScale: st.growthScale, ladderScale: st.ladderScale,
          cash: st.cash, staleDays, groupRoom: this.groupRoom(m), view: st,
        };
        const g = m.groupId ? groupMode(c.limits) : null;
        if (g) this.groupRooms(m, q, input, g);
        const r = q.quote(input) as QuoteOut;
        this.need.set(id, r.need);
        this.worst.set(id, r.worst);
        this.worstCore.set(id, r.worstCore ?? r.worst);
        // Recorded whether a group rule is on or not, so switching one on by a document reload starts from current sides.
        for (const k of this.grp.keys()) if (!st.mkts.has(k)) this.grp.delete(k); // removed markets
        this.grp.set(id, { sides: (r as QuoteOut & { core?: GroupEntry['sides'] }).core ?? { no: r.worstCore ?? r.worst, yes: r.worstCore ?? r.worst }, quote: groupEval(q, input) });
        this.lastInfo.set(id, r.info);
        // Shares a closed SELL may already have sold (fills still on their way) are not offered again, in a market with
        // reserved shares: there the venue's balance includes them, so an oversell would sell the reserved ones.
        // Elsewhere the venue itself refuses a SELL beyond the shares held.
        const whole = st.position(id);
        const reserved = !!this.profile.ownPosition && this.profile.ownPosition(m, whole, st) !== whole;
        let sellPos = pos;
        if (reserved && pos && whole) {
          // the whole sellable position (local vs latest read, less doubt), then the reserved shares off as quoting does
          const sw = st.sellPosition(id, whole, m);
          const so = this.profile.ownPosition!(m, { ...whole, yes: sw.yes, no: sw.no }, st);
          sellPos = { ...pos, yes: Math.min(pos.yes, so?.yes ?? 0), no: Math.min(pos.no, so?.no ?? 0) };
        }
        desired = levelsToOrders(m, r.levels, sellPos);
      } else (this.need.set(id, { min: 0, growth: 0 }), this.worst.set(id, 0), this.worstCore.set(id, 0), this.grp.delete(id)); // nobody prices it: no quotes
      minShares = Math.max(10, minShares);
    }
    if (closed || halted) (this.need.set(id, { min: 0, growth: 0 }), this.worst.set(id, 0), this.worstCore.set(id, 0), this.grp.delete(id));
    this.wanted.set(id, desired);
    if (this.mergeJob?.marketId === id) this.mergeJob.ticked = true;
    const p = planMarket(m, desired, own, { sideCap: machineSideCap(c.quote), minShares, topUp: cont }, (k) => st.rejected.get(k) ?? 0, t);
    if (m.groupId && groupMode(c.limits)) this.groupAdmit(m, p, minShares);
    this.lastPlan.set(id, p);
    if (this.shadow) return this.reportDiff(m, p);
    if (!p.placeFirst.length && !p.cancel.length && !p.placeAfter.length) return;
    this.place(m, p.placeFirst, tag, t);
    if (!p.cancel.length && !p.placeAfter.length) return;
    const f: Flight = { phase: 'placing', cancel: p.cancel.map((o) => o.cid), after: p.placeAfter, tag };
    this.flights.set(id, f);
    this.advance(id, f, t);
  }

  /**
   * Make-before-break, one step at a time: cancels once nothing of the market is pending, then what waited for them.
   * What waited is NOT sent from the saved plan (config, mode, fair, position or book may
   * have changed since). Once every cancel is confirmed the market is ticked again at once in CONTINUATION mode: the
   * quoter and the plan run against the surviving orders under today's rules, and a key that already rests part of its
   * wanted size (the first piece of a split replacement) is topped up instead of cancelled and split again, so a
   * replacement converges in two rounds (plan.ts `topUp`). A cancel that is not confirmed gone re-plans normally.
   */
  private advance(id: string, f: Flight, t: number): void {
    const own = this.st.orders(id);
    if (f.phase === 'placing') {
      if (own.some((o) => o.state === 'pending')) return;
      f.phase = 'cancelling';
      for (const cid of f.cancel) {
        const o = this.st.own.get(cid);
        if (o) this.cancelOrder(o, t);
      }
    }
    if (f.cancel.some((cid) => this.st.own.get(this.st.resolve(cid))?.state === 'cancelling')) return;
    this.flights.delete(id);
    if (!f.cancel.every((cid) => !this.st.own.has(this.st.resolve(cid)))) this.due.add(id);
    else if (f.after.length) (this.due.add(id), this.cont.add(id));
  }

  private reportDiff(m: MmMarket, p: MarketPlan): void {
    const fmt = (o: { side: string; outcome: string; size: number; price: number }) => `${o.side} ${o.outcome} ${o.size}@${o.price}`;
    const place = [...p.placeFirst, ...p.placeAfter].map(fmt).sort();
    const cancel = p.cancel.map((o) => fmt({ ...o, size: o.remaining })).sort();
    const key = JSON.stringify([place, cancel]);
    if ((this.diffs.get(m.id) ?? '[[],[]]') === key) return;
    this.diffs.set(m.id, key);
    this.st.note('info', 'shadow_diff', { market: m.slug, place, cancel });
  }

  // ---- merges (maker document `merge`; design in the MergeJob comment above) ----
  // What a held pair costs today: its dollar is locked until the market resolves, while the account's resting BUYs are
  // funded from cash (the portfolio throttle hands out k x cash, buildLevels caps each market's buys at cash - buffer).
  // Its risk is nil (heldExposure counts a pair as cost - 1 <= 0, buildLevels' heldIfNo / heldIfYes the same) and it
  // backs SELLs on both sides that quote exactly what BUYs would. So a merge is worth doing only while cash binds
  // somewhere (growth or ladder throttled): then each merged pair adds one dollar of resting-buy budget.

  /** Why no merge may start or go now (account level), or null. */
  private mergeBlock(t: number, c: MergeConfig): string | null {
    const st = this.st;
    if (!this.running || this.isHalted() || this.guard !== 'ok') return 'account_not_ok';
    if (!st.acctUp) return 'account_stream_down'; // the settlement frame must be able to reach us
    if (!st.lastAccountOk || t - st.lastAccountOk > 2 * this.cfg.resyncMs) return 'account_stale';
    if (st.pnlBadSince !== null || t - this.pnlBadAt < c.quietMs) return 'pnl_not_quiet';
    if (t < st.coolAll) return 'fill_cooldown';
    return null;
  }

  /** Why this market may not merge now, or null. */
  private mergeMarketBlock(m: MmMarket, t: number, c: MergeConfig): string | null {
    const st = this.st;
    if (!this.profile.quoters.some((q) => q.owns(m, st))) return 'unmanaged';
    if (m.closeAt !== null && t >= m.closeAt - this.cfg.quoteCutoffMs - c.closeMarginMs) return 'near_close';
    if (t < (st.coolMarket.get(m.id) ?? 0)) return 'fill_cooldown';
    if (t - (st.lastFillAt.get(m.id) ?? -Infinity) < c.quietMs) return 'recent_fill';
    if (st.book(m.id) === null) return 'book_unknown';
    return null;
  }

  /**
   * Whole pairs of the maker's OWN position (never reserved shares) worth merging, or null: none, unknown cost, or a
   * realized loss at the average cost beyond `maxLossUsd`. The venue books a merge FIFO, not at the average, so a merge
   * can still realize a loss of up to $1 a pair: never more pairs than the realized-loss stop's headroom less $1, so no
   * merge can trip the stop by itself.
   */
  private pairsOf(m: MmMarket, c: MergeConfig): { n: number; own: Position } | null {
    const whole = this.st.position(m.id);
    const own = this.profile.ownPosition ? this.profile.ownPosition(m, whole, this.st) : whole;
    if (!own || own.unknownCost || !(own.yes > 0 && own.no > 0)) return null;
    const headroom = (this.st.lineage ?? this.st.localRealized) + this.cfg.limits.realizedStop - 1;
    const n = Math.floor(Math.min(own.yes, own.no, headroom) + 1e-9);
    if (n < c.minShares) return null;
    if (n * (own.costYes / own.yes + own.costNo / own.no - 1) > c.maxLossUsd + 1e-9) return null;
    return { n, own };
  }

  /** Shares of each token our SELLs lock, in every state (pending, resting, cancelling, unresolved). */
  private sellLocks(m: MmMarket): { yes: number; no: number } {
    let yes = 0, no = 0;
    for (const o of this.st.own.values()) {
      if (o.side !== 'SELL') continue;
      if (o.token === m.yesToken) yes += o.remaining;
      else if (o.token === m.noToken) no += o.remaining;
    }
    return { yes, no };
  }

  /** The maker's own position as quoting sees it: less the pairs a merge has set aside, until the account shows them gone. */
  private mergeView(m: MmMarket, p: Position | undefined): Position | undefined {
    const j = this.mergeJob;
    if (!j || j.marketId !== m.id || !p || this.reflected(j)) return p;
    return lessPairs(p, j.shares);
  }

  /** The account read already shows the merge: the position fell by the merged pairs on both sides, no fill since it left. */
  private reflected(j: MergeJob): boolean {
    if (!j.pre || j.sentT === undefined || (this.st.lastFillAt.get(j.marketId) ?? -Infinity) >= j.sentT) return false;
    const p = this.st.position(j.marketId);
    const yes = p?.yes ?? 0, no = p?.no ?? 0;
    return yes <= j.pre.yes - j.shares + 1e-6 && no <= j.pre.no - j.shares + 1e-6;
  }

  /** Extra P&L-checkpoint grace: the checkpoint went bad within `settleMs` after a merge of ours left. */
  private mergeGrace(): number {
    const c = this.st.cfg?.merge, at = this.lastMergeSentT, bad = this.st.pnlBadSince;
    if (!c || at === null || bad === null || bad < at || bad - at > c.settleMs) return 0;
    return c.pnlGraceMs;
  }

  /** On every timer (and every event while a merge is under way): start a reservation, or move the current merge on. */
  private mergeStep(t: number): void {
    const j = this.mergeJob;
    if (j) return this.mergeAdvance(j, t);
    const c = this.st.cfg?.merge;
    if (!c?.enabled || this.shadow || this.mergeOff || t < this.mergeNext || this.mergeBlock(t, c)) return;
    // No benefit while cash does not bind (see above): the swap of SELLs for BUYs would only churn quotes. The throttle
    // means something only once every market has reported what it needs (before that it reads 0: updateAccount).
    if (!this.throttleKnown) return;
    if (!(this.st.growthScale < 1 - 1e-9 || this.st.ladderScale < 1 - 1e-9)) return;
    // Pairs no SELL of ours backs go as they are; each pair that does back SELLs needs its replacement BUYs funded (at most
    // $1 a pair, both sides), so only as many of those as cash above the buffer pays for: a BUY the venue refuses for
    // collateral must never be what replaces a SELL.
    const funded = Math.max(0, Math.floor(this.st.cash - this.cfg.quote.cashBuffer + 1e-9));
    let best: { m: MmMarket; n: number } | null = null;
    for (const m of this.st.mkts.values()) { // largest first; ties: the first market of the discovery list
      if (t < (this.mergeCool.get(m.id) ?? 0) || this.busy(m.id) || this.mergeMarketBlock(m, t, c)) continue;
      const x = this.pairsOf(m, c);
      if (!x) continue;
      const lock = this.sellLocks(m);
      const free = Math.max(0, Math.floor(Math.min(x.own.yes - lock.yes, x.own.no - lock.no) + 1e-9));
      const n = Math.min(x.n, free + funded);
      if (n >= c.minShares && (!best || n > best.n)) best = { m, n };
    }
    if (!best) return;
    this.mergeJob = { marketId: best.m.id, shares: best.n, phase: 'reserve', since: t, ticked: false };
    this.mergeNext = t + c.everyMs;
    this.st.note('info', 'merge_reserved', { market: best.m.slug, shares: best.n });
    this.due.add(best.m.id); // re-plan now: the SELLs these pairs back become BUYs, make-before-break
  }

  private mergeAdvance(j: MergeJob, t: number): void {
    const c = this.st.cfg?.merge;
    if (j.phase === 'reserve') {
      const m = this.st.mkts.get(j.marketId);
      const why = !c?.enabled ? 'disabled' : this.mergeOff ? 'merging_off' : !m ? 'market_removed' : t - j.since > c.reserveMs ? 'reserve_timeout' : (this.mergeBlock(t, c) ?? this.mergeMarketBlock(m, t, c));
      if (why) return this.mergeEnd(j, t, 'merge_abandoned', { why });
      // A placement of the market refused since the reservation (a replacement BUY the venue would not take): give the
      // pairs back to the SELLs at once rather than leave a side thinner.
      const cool = this.cfg.rejectCooldownMs ?? 30_000;
      for (const [k, until] of this.st.rejected) {
        const tok = k.slice(0, k.indexOf('|'));
        if ((tok === m!.yesToken || tok === m!.noToken) && until - cool >= j.since) return this.mergeEnd(j, t, 'merge_abandoned', { why: 'replacement_refused' });
      }
      if (!j.ticked || this.due.has(j.marketId) || this.busy(j.marketId)) return; // the replan goes first and must have settled
      const x = this.pairsOf(m!, c!);
      if (!x) return this.mergeEnd(j, t, 'merge_abandoned', { why: 'no_pairs' });
      // Never shares an order of ours could still sell: pending, resting, cancelling or unresolved SELLs all lock them.
      const lock = this.sellLocks(m!);
      const n = Math.floor(Math.min(x.own.yes - lock.yes, x.own.no - lock.no, j.shares) + 1e-9);
      if (n < c!.minShares) return; // not free yet: the reserve timeout ends the wait
      const a: Extract<MmAction, { type: 'merge' }> = { type: 'merge', cid: '', market: j.marketId, shares: n, why: 'idle_pairs' };
      const blocked = this.mergeGate(a, t);
      if (blocked) return this.mergeEnd(j, t, 'merge_abandoned', { why: blocked });
      a.cid = this.cid();
      const whole = this.st.position(j.marketId)!;
      Object.assign(j, { shares: n, phase: 'sent', cid: a.cid, sentT: t, pre: { yes: whole.yes, no: whole.no } });
      this.lastMergeSentT = t;
      this.st.note('info', 'merge_sent', { market: m!.slug, cid: a.cid, shares: n, pairCost: Number((x.own.costYes / x.own.yes + x.own.costNo / x.own.no).toFixed(4)) });
      this.out.push(a);
      this.actTimes.push(t);
      return;
    }
    // No settlement seen in time: merging stops for the run, and the pairs stay set aside (quoted as BUYs, the safe side)
    // until the outcome is known: a settlement (frame, batch status), a definite failure, or an account read showing it.
    // A late settlement can never burn shares under a SELL.
    const settleMs = c?.settleMs ?? MERGE_DEFAULTS.settleMs;
    if ((j.phase === 'sent' || j.phase === 'accepted') && t - j.sentT! > settleMs) {
      j.phase = 'unknown';
      this.mergeOff ??= 'merge_unsettled';
      this.st.note('error', 'merge_unsettled', { market: this.st.identity(j.marketId)?.slug, cid: j.cid, shares: j.shares });
    }
  }

  /** The merge's result on ctl (src/mm/exec.ts). Results for a merge no longer under way are ignored. */
  private mergeResult(cid: string, status: 'accepted' | 'settled' | 'failed' | 'uncertain', reason: string | undefined, batch: string | undefined, t: number): void {
    const j = this.mergeJob;
    if (!j || j.cid !== cid) return;
    const slug = this.st.identity(j.marketId)?.slug;
    if (status === 'accepted') {
      if (batch) j.batch = batch;
      if (j.phase !== 'sent') return;
      j.phase = 'accepted';
      this.st.note('info', 'merge_accepted', { market: slug, cid, batch: batch ?? null });
    } else if (status === 'settled') this.mergeSettled(j, t, 'batch');
    else if (status === 'failed') {
      if (j.phase === 'settled') return; // a settlement already seen wins
      if (reason && /forbidden|scope|403/i.test(reason)) this.mergeOff ??= 'merge_forbidden'; // the token cannot merge
      this.lastMergeSentT = null; // certainly no batch holds the P&L checkpoint: no grace
      this.mergeEnd(j, t, 'merge_failed', { reason: reason ?? null }, 'warn');
    } else if (j.phase === 'sent' || j.phase === 'accepted') { // uncertain: the account reads settle it
      j.phase = 'unknown';
      this.mergeOff ??= 'merge_uncertain';
      this.st.note('warn', 'merge_uncertain', { market: slug, cid, reason: reason ?? null });
    }
  }

  /**
   * `tokens_merged` on the account stream. It settles our merge only when it is recognisably ours: same market, same
   * size, and the same batch when both sides name one. Anything else (a merge made by hand on the account) settles
   * nothing: the reservation stays until the batch status, a matching frame or an account read decides.
   */
  private mergeFrame(conditionId: string, shares: number, batch: string | null, t: number): void {
    const j = this.mergeJob;
    if (!j || typeof conditionId !== 'string' || j.marketId.toLowerCase() !== conditionId.toLowerCase()) return;
    if (j.phase === 'reserve') return this.mergeEnd(j, t, 'merge_abandoned', { why: 'foreign_merge' }); // not ours: the position moved under the reservation
    if (Math.abs(shares - j.shares) > 1e-6 || (batch && j.batch && batch.toLowerCase() !== j.batch.toLowerCase())) {
      this.st.note('warn', 'merge_frame_not_ours', { cid: j.cid, sent: j.shares, merged: shares, batch, ours: j.batch ?? null });
      return;
    }
    this.mergeSettled(j, t, 'stream');
  }

  /**
   * The merge settled (stream frame or batch status): the pairs come off the position now (unless the account read already
   * shows them gone) and state.ts keeps that view against REST reads requested within the REST lag after it, exactly as
   * for a fill; the reservation ends. Cash is left to the account read.
   */
  private mergeSettled(j: MergeJob, t: number, via: string): void {
    if (j.phase !== 'sent' && j.phase !== 'accepted' && j.phase !== 'unknown') return;
    const shown = this.reflected(j);
    this.st.settleMerge(j.marketId, shown ? 0 : j.shares, t);
    Object.assign(j, { phase: 'settled', doneT: t });
    this.st.note('info', 'merge_settled', { market: this.st.identity(j.marketId)?.slug, cid: j.cid, shares: j.shares, via, shown });
    this.mergeRelease(j, via);
  }

  /**
   * An account read was applied. Only an UNKNOWN merge (no settlement seen in time) is settled here, by a read that shows
   * it (the pairs gone on both sides, no fill since it left); settleMerge then guards that view for the REST lag against
   * lagging reads. A read that does not show it settles nothing (the batch may still execute): the pairs stay set aside.
   */
  private mergeAccount(t: number): void {
    const j = this.mergeJob!;
    if (j.phase === 'unknown' && this.reflected(j)) this.mergeSettled(j, t, 'account_read');
  }

  private mergeRelease(j: MergeJob, via: string): void {
    this.mergeJob = null;
    if (this.st.mkts.has(j.marketId)) this.due.add(j.marketId);
    this.st.note('info', 'merge_done', { market: this.st.identity(j.marketId)?.slug, cid: j.cid, shares: j.shares, phase: j.phase, via });
  }

  /** The merge is over without one (abandoned or failed): the market is not tried again for `retryMs`. */
  private mergeEnd(j: MergeJob, t: number, event: string, fields: Record<string, unknown>, level: Note['level'] = 'info'): void {
    this.mergeJob = null;
    this.mergeCool.set(j.marketId, t + (this.st.cfg?.merge?.retryMs ?? MERGE_DEFAULTS.retryMs));
    if (this.st.mkts.has(j.marketId)) this.due.add(j.marketId);
    this.st.note(level, event, { market: this.st.identity(j.marketId)?.slug, cid: j.cid ?? null, shares: j.shares, ...fields });
  }

  /** The gate's word on a merge: rate, quoting allowed, a current market of ours, whole shares. */
  private mergeGate(a: Extract<MmAction, { type: 'merge' }>, t: number): string | null {
    const block = (why: string) => (this.blocked.set(why, (this.blocked.get(why) ?? 0) + 1), why);
    while (this.actTimes.length && this.actTimes[0]! <= t - 1000) this.actTimes.shift();
    if (this.actTimes.length >= (this.st.cfg?.maxActionsPerSec ?? DEFAULT_MAX_ACTIONS_PER_SEC)) return block('action_rate');
    if (this.shadow || !this.running || this.isHalted()) return block('halted');
    const m = this.st.market(a.market);
    if (!m || !this.profile.quoters.some((q) => q.owns(m, this.st))) return block('unmanaged');
    if (!(Number.isInteger(a.shares) && a.shares > 0)) return block('bad_size');
    return null;
  }

  // ---- actions, through the gate ----
  private place(m: MmMarket, orders: NewOrder[], tag: string, t: number): void {
    // GTD at the market's cutoff (the venue adapter's rule): quotes expire by themselves even if this process is dead.
    for (const o of orders) {
      const a = this.placeAction(m, o, tag, t);
      if (this.gate(a, t)) continue;
      a.cid = this.cid();
      this.st.addPending({ cid: a.cid, marketId: m.id, token: o.token, outcome: o.outcome, side: o.side, price: o.price, size: o.size, remaining: o.size, state: 'pending', sentT: t, placedAt: t, tag, ...(a.expiresAt !== undefined ? { expiresAt: a.expiresAt } : {}) });
      this.emit(a, t);
    }
  }

  private placeAction(m: MmMarket, o: NewOrder, tag: string, t: number): Extract<Action, { type: 'place' }> {
    const gtd = m.closeAt !== null && Math.floor(m.closeAt / 1000) >= Math.floor(t / 1000) + 60;
    return { type: 'place', cid: '', market: m.id, token: o.token, side: o.side, price: o.price, size: o.size, tif: gtd ? 'GTD' : 'GTC', postOnly: true, ...(gtd ? { expiresAt: m.closeAt! } : {}), tag };
  }

  private cancelOrder(o: MmOrder, t: number): void {
    if (o.state !== 'live' || this.shadow) return;
    // An uncertain placement has no venue id to cancel. It is NOT dropped (the engine drops it): it may still rest, so
    // its exposure stays counted until a reply, the stream or mature account reads settle it.
    if (!o.oid) return;
    const a: Action = { type: 'cancel', cid: o.cid };
    if (this.gate(a, t)) return;
    this.st.markCancelling(o, t);
    this.emit(a, t);
  }

  private cancelAll(why: string): string {
    const cid = this.cid();
    if (this.shadow) this.st.note('info', 'shadow_cancel_all', { why });
    else this.out.push({ type: 'cancel_all', cid, why });
    return cid;
  }

  private emit(a: Action, t: number): void {
    this.out.push(a);
    this.actTimes.push(t);
  }

  /** The last word on every place and cancel. Null when it may go, else the reason. */
  gate(a: Action, t: number): string | null {
    const block = (why: string) => (this.blocked.set(why, (this.blocked.get(why) ?? 0) + 1), why);
    while (this.actTimes.length && this.actTimes[0]! <= t - 1000) this.actTimes.shift();
    if (this.actTimes.length >= (this.st.cfg?.maxActionsPerSec ?? DEFAULT_MAX_ACTIONS_PER_SEC)) return block('action_rate');
    if (a.type === 'cancel') return this.st.own.get(a.cid)?.oid ? null : block('not_ours');
    if (!this.running || this.isHalted()) return block('halted');
    const m = this.st.market(a.market);
    if (!m || !this.profile.quoters.some((q) => q.owns(m, this.st))) return block('unmanaged');
    if (a.token !== m.yesToken && a.token !== m.noToken) return block('bad_token');
    if (a.postOnly !== true || (a.tif !== 'GTC' && a.tif !== 'GTD')) return block('not_resting');
    if (!Number.isInteger(a.price) || a.price < m.minTick || a.price > m.maxTick) return block('bad_price');
    const steps = a.size / m.sizeStep;
    if (!(a.size > 0) || Math.abs(steps - Math.round(steps)) > 1e-9) return block('bad_size');
    if ((a.size * a.price) / m.priceScale < m.minNotional - 1e-9) return block('min_notional');
    return null;
  }
}
