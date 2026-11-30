// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
import { log } from "../log.ts";
import { levelsToOrders, plan, yesView } from "./orders.ts";
import type { QuoteParams } from "./quote.ts";
import { buildLevels } from "./quote.ts";
import type { Limits, Mode } from "./risk.ts";
import { heldExposure, markToFair, sampleMode } from "./risk.ts";
import type { AccountEvent, Book, FairSource, LiveOrder, Market, NewOrder, Position, Venue } from "./types.ts";

export interface EngineConfig {
  refreshMs: number; // periodic requote per market
  resyncMs: number; // REST reconciliation of orders/positions/cash
  discoveryMs: number;
  heartbeatMs: number;
  quoteCutoffMs: number; // stop quoting this long before market close
  portfolioBuyMultiple: number; // total resting buy notional allowed, as a multiple of cash
  fillCooldown: { marketUsd: number; allUsd: number; windowMs: number; marketMs: number; allMs: number };
  quote: QuoteParams;
  limits: Limits;
  restLagMs?: number; // REST open-orders can lag the matching engine by this much (default 35 s)
  blindMs?: number; // cancel everything when the account has not been readable for this long (default 60 s)
  stopConfirmGapMs?: number; // gap between the two empty snapshots that confirm a shutdown (default 5 s)
  rejectCooldownMs?: number; // do not resend a rejected (token, side, price) for this long (default 30 s)
  modeConfirmations?: number; // consecutive samples needed to enter or leave minimum-only (default 3)
  include?: (m: Market) => boolean; // market filter
}

/** Realized P&L since the baseline from the authoritative (server FIFO) source; undefined = not known yet. */
export type RealizedSource = () => number | undefined;

/** External guard (e.g. the P&L checkpoint is unreadable): ok, minimum size only, or cancel and hold. */
export type Guard = "ok" | "minimum_only" | "hold";

const TTL_MS = 120_000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const okey = (o: Pick<NewOrder, "token" | "side" | "price">) => `${o.token}|${o.side}|${o.price}`;

export class Engine {
  readonly markets = new Map<string, Market>();
  readonly positions = new Map<string, Position>();
  readonly live = new Map<string, LiveOrder>();
  readonly lastInfo = new Map<string, Record<string, unknown>>();
  cash = 0;
  mode: Mode = "normal";
  growthScale = 0; // no growth until every market has reported what it needs
  ladderScale = 0; // ladder rungs: what min + growth leave of the budget, plus their own ladderBuyMultiple budget
  localRealized = 0; // fill-based estimate, used until the server figure is available
  blind = false; // account unreadable for too long: everything cancelled, nothing placed
  onStopped: (() => void) | null = null; // called once when the realized-loss stop trips

  private guard: Guard = "ok";
  private busy = new Map<string, Promise<void>>();
  private dirty = new Set<string>();
  private timers: ReturnType<typeof setInterval>[] = [];
  private running = false;
  private need = new Map<string, { min: number; growth: number; ladder?: number }>();
  private worst = new Map<string, number>();
  private worstCore = new Map<string, number>(); // pair only: sibling group room, so the ladder never shrinks a pair
  private recentFills: { ts: number; marketId: string; usd: number }[] = [];
  private coolMarket = new Map<string, number>();
  private coolAll = 0;
  private closed = new Map<string, number>(); // order ids the stream or a cancel reported gone -> when
  private filled = new Map<string, { shares: number; at: number }>(); // fills seen per order id
  private missing = new Map<string, number>(); // consecutive mature snapshots an order was absent from
  private rejected = new Map<string, number>(); // (token|side|price) -> do not resend before
  private lastFillAt = new Map<string, number>();
  private lastPlaceAt = 0;
  private lastAccountOk = 0;
  private bookFailSince = new Map<string, number>();
  private resyncing: Promise<void> | null = null;
  private resyncAgain = false;
  private modeVotes = 0;
  private pendingSeq = 0;
  private venue: Venue;
  private fairs: FairSource;
  private cfg: EngineConfig;
  private realized: RealizedSource;
  private now: () => number;

  constructor(venue: Venue, fairs: FairSource, cfg: EngineConfig, realized: RealizedSource = () => undefined, now: () => number = Date.now) {
    this.venue = venue;
    this.fairs = fairs;
    this.cfg = cfg;
    this.realized = realized;
    this.now = now;
  }

  async start(): Promise<void> {
    await this.venue.start((e) => this.onEvent(e));
    // Clean slate: anything resting from a previous process is unknown state.
    await this.venue.cancelAll();
    // Markets first (the venue adapter needs them to map positions and orders), then the account.
    // Either failing aborts the start: never quote without seeing inventory.
    await this.discover();
    await this.resync();
    this.running = true;
    this.timers.push(
      setInterval(() => this.requestResync(), this.cfg.resyncMs),
      setInterval(() => void this.guarded("discover", () => this.discover()), this.cfg.discoveryMs),
      setInterval(() => this.requoteAll(), this.cfg.refreshMs),
      setInterval(() => this.heartbeat(), this.cfg.heartbeatMs),
    );
    this.requoteAll();
    log.info("engine_started", { markets: this.markets.size, cash: this.cash, positions: this.positions.size });
  }

  /**
   * Graceful stop: no new quotes, wait for in-flight placements, cancel everything, and only report
   * success once the book has been seen empty twice AFTER the venue's REST lag has passed since our
   * last placement. A final cancel-all catches anything that landed late.
   */
  async stop(): Promise<boolean> {
    this.running = false;
    for (const t of this.timers) clearInterval(t);
    await Promise.allSettled([...this.busy.values()]);
    let confirmed = false;
    for (let attempt = 1; attempt <= 6 && !confirmed; attempt++) {
      try {
        await this.venue.cancelAll();
        const lag = this.lastPlaceAt ? Math.max(0, this.lastPlaceAt + (this.cfg.restLagMs ?? 35_000) - this.now()) : 0;
        if (lag > 0) log.info("shutdown_waiting_for_rest_lag", { ms: lag });
        await sleep(lag);
        const first = await this.venue.listOpenOrders();
        await sleep(this.lastPlaceAt ? (this.cfg.stopConfirmGapMs ?? 5000) : 0);
        const second = await this.venue.listOpenOrders();
        if (first.length === 0 && second.length === 0) confirmed = true;
        else log.warn("cancel_all_incomplete", { attempt, open: Math.max(first.length, second.length) });
      } catch (err) {
        log.error("cancel_all_failed", { attempt, err });
        await sleep(1000 * attempt);
      }
    }
    try {
      await this.venue.cancelAll();
    } catch (err) {
      log.warn("final_cancel_all_failed", { err });
    }
    log.info(confirmed ? "cancel_all_confirmed" : "cancel_all_unconfirmed", {});
    await this.venue.stop();
    return confirmed;
  }

  /** External guard from the P&L book: unreadable checkpoints reduce size, then cancel and hold. */
  setGuard(g: Guard): void {
    if (g === this.guard) return;
    log.warn("guard_changed", { from: this.guard, to: g });
    this.guard = g;
    if (g === "hold") void this.guarded("hold_cancel", () => this.venue.cancelAll());
    this.requoteAll();
  }

  private async guarded(name: string, fn: () => Promise<void>): Promise<void> {
    try {
      await fn();
    } catch (err) {
      log.error(`${name}_failed`, { err });
    }
  }

  private gone(id: string): void {
    this.live.delete(id);
    this.missing.delete(id);
    this.closed.set(id, this.now());
  }

  private onEvent(e: AccountEvent): void {
    if (e.type === "gap") return this.requestResync();
    if (e.type === "venue_cancel") {
      // The venue pulled our order (typically INSUFFICIENT_COLLATERAL): our cash view is wrong.
      log.warn("venue_cancelled_order", { market: this.markets.get(e.marketId)?.slug ?? e.marketId, reason: e.reason });
      this.gone(e.orderId);
      this.coolMarket.set(e.marketId, this.now() + this.cfg.fillCooldown.marketMs);
      return this.requestResync();
    }
    if (e.type === "order") {
      if (e.status === "closed") return this.gone(e.order.id);
      if (this.closed.has(e.order.id)) return;
      const prev = this.live.get(e.order.id);
      // The accept can report the pre-fill size: never raise a remaining we already reduced.
      const remaining = Math.min(e.order.remaining, prev?.remaining ?? Infinity, e.order.size - (this.filled.get(e.order.id)?.shares ?? 0));
      if (remaining > 1e-9) this.live.set(e.order.id, { ...e.order, remaining, placedAt: prev?.placedAt ?? e.order.placedAt });
      return;
    }
    this.applyFill(e);
    const scale = this.markets.get(e.marketId)?.priceScale ?? 100;
    this.noteFill(e.marketId, (e.size * e.price) / scale);
    log.info("fill", { market: this.markets.get(e.marketId)?.slug ?? e.marketId, outcome: e.outcome, side: e.side, price: e.price, size: e.size });
    this.requote(e.marketId); // react to fills immediately, not on the next timer
  }

  /** Fill reaction: a burst of fills drops that market (or everything) to minimum size for a while. Never cancels. */
  private noteFill(marketId: string, usd: number): void {
    const now = this.now();
    const c = this.cfg.fillCooldown;
    this.lastFillAt.set(marketId, now);
    this.recentFills = this.recentFills.filter((f) => now - f.ts <= c.windowMs);
    this.recentFills.push({ ts: now, marketId, usd });
    const here = this.recentFills.filter((f) => f.marketId === marketId).reduce((s, f) => s + f.usd, 0);
    const all = this.recentFills.reduce((s, f) => s + f.usd, 0);
    if (here >= c.marketUsd) this.coolMarket.set(marketId, now + c.marketMs);
    if (all >= c.allUsd) this.coolAll = now + c.allMs;
  }

  private applyFill(e: Extract<AccountEvent, { type: "fill" }>): void {
    const scale = this.markets.get(e.marketId)?.priceScale ?? 100;
    const p = this.positions.get(e.marketId) ?? { marketId: e.marketId, yes: 0, no: 0, costYes: 0, costNo: 0 };
    const usd = (e.size * e.price) / scale;
    const sh = e.outcome === "YES" ? "yes" : "no";
    const cost = e.outcome === "YES" ? "costYes" : "costNo";
    if (e.side === "BUY") {
      p[sh] += e.size;
      p[cost] += usd;
      this.cash -= usd;
    } else {
      const avg = p[sh] > 0 ? p[cost] / p[sh] : 0;
      const sold = Math.min(p[sh], e.size);
      p[sh] -= sold;
      p[cost] -= avg * sold;
      this.localRealized += usd - avg * sold;
      this.cash += usd;
    }
    this.positions.set(e.marketId, p);
    // Remember the fill by order id: the place reply may arrive after it.
    const f = this.filled.get(e.orderId) ?? { shares: 0, at: 0 };
    this.filled.set(e.orderId, { shares: f.shares + e.size, at: this.now() });
    const o = this.live.get(e.orderId);
    if (o) {
      o.remaining -= e.size;
      if (o.remaining <= 1e-9) this.gone(e.orderId);
    }
  }

  /** One resync at a time; requests made while one runs are coalesced into a single follow-up. */
  requestResync(): void {
    if (this.resyncing) {
      this.resyncAgain = true;
      return;
    }
    this.resyncing = this.guarded("resync", () => this.resync()).finally(() => {
      this.resyncing = null;
      if (this.resyncAgain && this.running) {
        this.resyncAgain = false;
        this.requestResync();
      }
    });
  }

  async resync(): Promise<void> {
    const started = this.now();
    const [orders, positions, cash] = await Promise.all([this.venue.listOpenOrders(), this.venue.listPositions(), this.venue.getCash()]);
    const lag = this.cfg.restLagMs ?? 35_000;
    const seen = new Set(orders.map((o) => o.id));
    // REST lags the matching engine. An order is only forgotten when it is old enough for REST to
    // show it AND absent from two snapshots in a row; the stream and cancel replies are the fast path.
    for (const [id, o] of this.live) {
      if (seen.has(id)) {
        this.missing.delete(id);
        continue;
      }
      if (started - o.placedAt < lag) continue;
      const n = (this.missing.get(id) ?? 0) + 1;
      if (n >= 2) {
        this.live.delete(id);
        this.missing.delete(id);
      } else this.missing.set(id, n);
    }
    for (const o of orders) {
      if (this.closed.has(o.id)) continue; // a stale snapshot must not resurrect an order the stream closed
      const prev = this.live.get(o.id);
      if (!prev) this.live.set(o.id, o);
      else prev.remaining = Math.min(prev.remaining, o.remaining);
    }
    // Positions and cash from REST can be older than fills already applied from the stream:
    // keep the local view of a market (and of cash) that filled within the lag window.
    const fresh = (id: string) => started - (this.lastFillAt.get(id) ?? -Infinity) < lag;
    const next = new Map<string, Position>();
    for (const p of positions) next.set(p.marketId, p);
    for (const [id, p] of this.positions) if (fresh(id)) next.set(id, p);
    for (const id of [...next.keys()]) if (!this.positions.has(id) && fresh(id)) next.delete(id);
    this.positions.clear();
    for (const [id, p] of next) this.positions.set(id, p);
    const anyFresh = [...this.lastFillAt.values()].some((t) => started - t < lag);
    if (!anyFresh) this.cash = cash;
    this.lastAccountOk = this.now();
    if (this.blind) {
      log.warn("account_visible_again", {});
      this.blind = false;
    }
    for (const m of [this.closed, this.rejected]) for (const [k, t] of m) if (started - t > TTL_MS) m.delete(k);
    for (const [k, f] of this.filled) if (started - f.at > TTL_MS) this.filled.delete(k);
    this.updateAccount();
  }

  private async discover(): Promise<void> {
    const found = await this.venue.listMarkets();
    const keep = new Set<string>();
    for (const m of found) {
      if (this.cfg.include && !this.cfg.include(m)) continue;
      keep.add(m.id);
      if (!this.markets.has(m.id)) {
        log.info("market_added", { slug: m.slug, family: m.family, lp: m.lp });
        this.markets.set(m.id, m);
        this.requote(m.id); // quote a new listing immediately
      } else this.markets.set(m.id, m);
    }
    for (const id of [...this.markets.keys()]) {
      if (keep.has(id)) continue;
      log.info("market_removed", { slug: this.markets.get(id)?.slug });
      this.markets.delete(id);
      this.need.delete(id);
      this.worst.delete(id);
      this.worstCore.delete(id);
      const stale = [...this.live.values()].filter((o) => o.marketId === id);
      if (stale.length) for (const gone of await this.cancelOrders(stale)) this.gone(gone);
    }
  }

  /** Account-level mode (debounced) and the portfolio growth scale. */
  private updateAccount(): void {
    const now = this.now();
    let mark = 0;
    let held = 0;
    for (const [id, p] of this.positions) {
      held += heldExposure(p);
      const m = this.markets.get(id);
      const f = m && this.fairs.fair(m, now);
      if (f) mark += markToFair(p, f.p);
    }
    const realized = this.realized() ?? this.localRealized;
    const sample = sampleMode(realized, mark, held, this.cfg.limits);
    if (sample === "stopped" && this.mode !== "stopped") {
      // The realized-loss stop is immediate and final for this process.
      log.error("realized_loss_stop", { realized, limit: this.cfg.limits.realizedStop });
      this.mode = "stopped";
      void this.guarded("stop_cancel", () => this.venue.cancelAll());
      this.onStopped?.();
    } else if (this.mode !== "stopped" && sample !== this.mode) {
      // normal <-> minimum-only needs several consecutive samples, in both directions.
      if (++this.modeVotes >= (this.cfg.modeConfirmations ?? 3)) {
        log.warn("mode_changed", { from: this.mode, to: sample, realized, mark, held });
        this.mode = sample;
        this.modeVotes = 0;
      }
    } else this.modeVotes = 0;

    // Portfolio throttle: minimum pairs are always funded; growth shares what is left of k x cash.
    // Until every market has reported its need there is no growth at all.
    const known = this.markets.size > 0 && [...this.markets.keys()].every((id) => this.need.has(id));
    const budget = Math.max(0, this.cash * this.cfg.portfolioBuyMultiple);
    let minNeed = 0;
    let growthNeed = 0;
    let ladderNeed = 0;
    for (const id of this.markets.keys()) {
      const n = this.need.get(id);
      if (n) (minNeed += n.min), (growthNeed += n.growth), (ladderNeed += n.ladder ?? 0);
    }
    this.growthScale = !known ? 0 : growthNeed > 0 ? Math.min(1, Math.max(0, (budget - minNeed) / growthNeed)) : 1;
    // Ladder rungs are the lowest priority: they get what the pairs and their growth leave, plus their own budget.
    const ladderBudget = Math.max(0, budget - minNeed - growthNeed * this.growthScale) + Math.max(0, this.cash * (this.cfg.quote.ladderBuyMultiple ?? 0));
    this.ladderScale = !known ? 0 : ladderNeed > 0 ? Math.min(1, ladderBudget / ladderNeed) : 1;

    // Blind for too long: pull everything rather than rest quotes on a stale view of the account.
    if (this.running && !this.blind && this.lastAccountOk && now - this.lastAccountOk > (this.cfg.blindMs ?? 60_000)) {
      log.error("account_blind", { forMs: now - this.lastAccountOk });
      this.blind = true;
      void this.guarded("blind_cancel", () => this.venue.cancelAll());
    }
  }

  requoteAll(): void {
    this.updateAccount();
    for (const id of this.markets.keys()) this.requote(id);
  }

  requote(id: string): void {
    if (!this.running) return;
    if (this.busy.has(id)) {
      this.dirty.add(id);
      return;
    }
    const run = (async () => {
      try {
        do {
          this.dirty.delete(id);
          await this.tick(id);
        } while (this.dirty.has(id) && this.running);
      } catch (err) {
        log.error("tick_failed", { market: this.markets.get(id)?.slug ?? id, err });
      } finally {
        this.busy.delete(id);
      }
    })();
    this.busy.set(id, run);
  }

  private foreignBook(m: Market, book: Book): Book {
    const own = new Map<string, number>();
    for (const o of this.live.values()) {
      if (o.marketId !== m.id) continue;
      const v = yesView(o, m.priceScale);
      const k = `${v.side}|${v.price}`;
      own.set(k, (own.get(k) ?? 0) + o.remaining);
    }
    const strip = (side: "bid" | "ask", ls: Book["bids"]) =>
      ls.map((l) => ({ price: l.price, size: l.size - (own.get(`${side}|${l.price}`) ?? 0) })).filter((l) => l.size > 1e-9);
    return { bids: strip("bid", book.bids), asks: strip("ask", book.asks), ts: book.ts };
  }

  /** Worst-case loss the other markets of this market's event already carry. */
  private groupRoom(m: Market): number {
    if (!m.groupId) return Infinity;
    let others = 0;
    for (const [id, x] of this.markets) if (id !== m.id && x.groupId === m.groupId) others += this.worstCore.get(id) ?? this.worst.get(id) ?? 0;
    return this.cfg.limits.groupCap - others;
  }

  private async tick(id: string): Promise<void> {
    const m = this.markets.get(id);
    if (!m) return;
    const now = this.now();
    const mine = () => [...this.live.values()].filter((o) => o.marketId === id);
    let desired: NewOrder[] = [];
    let minShares = m.lp?.minShares ?? this.cfg.quote.fallbackShares;
    const closed = m.closeAt !== null && now >= m.closeAt - this.cfg.quoteCutoffMs;
    const halted = this.mode === "stopped" || this.blind || this.guard === "hold";
    if (!closed && !halted) {
      let book: Book;
      try {
        book = await this.venue.getBook(id);
        this.bookFailSince.delete(id);
      } catch (err) {
        const since = this.bookFailSince.get(id) ?? now;
        this.bookFailSince.set(id, since);
        if (now - since <= (this.cfg.blindMs ?? 60_000)) throw err; // keep resting quotes for a short outage
        log.error("book_blind_cancel_market", { slug: m.slug, forMs: now - since });
        const goneIds = await this.cancelOrders(mine());
        for (const g of goneIds) this.gone(g);
        return;
      }
      const fair = this.fairs.fair(m, now);
      // A fair past its deadline keeps quoting (no growth through fair, smaller cap): it never darkens a book.
      const staleDays = fair && fair.expiresAt !== null && now > fair.expiresAt ? (now - fair.expiresAt) / 86_400_000 : 0;
      const cooling = now < this.coolAll || now < (this.coolMarket.get(id) ?? 0);
      const mode: Mode = this.mode === "normal" && (cooling || this.guard === "minimum_only") ? "minimum_only" : this.mode;
      const pos = this.positions.get(id);
      const r = buildLevels(m, fair, this.foreignBook(m, book), pos, { mode, growthScale: this.growthScale, ladderScale: this.ladderScale, cash: this.cash, staleDays, groupRoom: this.groupRoom(m) }, this.cfg.quote);
      this.need.set(id, r.need);
      this.worst.set(id, r.worst);
      this.worstCore.set(id, r.worstCore ?? r.worst);
      this.lastInfo.set(id, r.info);
      desired = levelsToOrders(m, r.levels, pos).filter((o) => now >= (this.rejected.get(okey(o)) ?? 0));
      minShares = Math.max(10, minShares);
    }
    if (closed || halted) {
      this.need.set(id, { min: 0, growth: 0 });
      this.worst.set(id, 0);
      this.worstCore.set(id, 0);
    }
    const p = plan(m, desired, mine(), { sideCap: this.cfg.quote.marketCap, minShares });
    if (!p.placeFirst.length && !p.cancel.length && !p.placeAfter.length) return;
    await this.send(m, p.placeFirst);
    let allGone = true;
    if (p.cancel.length) {
      const goneIds = new Set(await this.cancelOrders(p.cancel));
      for (const g of goneIds) this.gone(g);
      allGone = p.cancel.every((o) => goneIds.has(o.id));
    }
    // Orders that waited for a cancel only go out when every cancel is confirmed; otherwise the
    // next tick re-plans against what is really still resting.
    if (allGone) await this.send(m, p.placeAfter);
    else this.dirty.add(id);
  }

  /** Cancel at the venue; locally-tracked uncertain placements have no venue id and are just dropped. */
  private async cancelOrders(orders: LiveOrder[]): Promise<string[]> {
    const local = orders.filter((o) => o.id.startsWith("pending:")).map((o) => o.id);
    const real = orders.filter((o) => !o.id.startsWith("pending:")).map((o) => o.id);
    if (!real.length) return local;
    try {
      return [...local, ...(await this.venue.cancel(real))];
    } catch (err) {
      log.warn("cancel_failed", { err, n: real.length });
      return local;
    }
  }

  private async send(m: Market, orders: NewOrder[]): Promise<void> {
    if (!orders.length || !this.running || this.mode === "stopped" || this.blind || this.guard === "hold") return;
    const placedAt = this.now();
    this.lastPlaceAt = placedAt;
    const res = await this.venue.place(orders);
    this.lastPlaceAt = this.now();
    res.forEach((r, i) => {
      const o = orders[i]!;
      if (r.ok && r.id) {
        // A fill or a close may have arrived on the stream before this reply.
        const remaining = o.size - (this.filled.get(r.id)?.shares ?? 0);
        const known = this.live.get(r.id);
        if (!this.closed.has(r.id) && remaining > 1e-9 && !known) this.live.set(r.id, { ...o, id: r.id, remaining, placedAt });
        else if (known) known.placedAt = placedAt;
      } else if (r.uncertain) {
        // Outcome unknown: assume it is resting (counts for planning and risk) until REST settles it.
        const id = `pending:${++this.pendingSeq}`;
        this.live.set(id, { ...o, id, remaining: o.size, placedAt });
        log.warn("place_uncertain", { slug: m.slug, outcome: o.outcome, side: o.side, price: o.price, size: o.size });
        this.requestResync();
      } else {
        this.rejected.set(okey(o), this.now() + (this.cfg.rejectCooldownMs ?? 30_000));
        log.warn("place_rejected", { slug: m.slug, outcome: o.outcome, side: o.side, price: o.price, size: o.size, reason: r.reason });
      }
    });
  }

  /** Coverage snapshot used by the heartbeat and the health check. */
  coverage(): { markets: number; twoSided: number; oneSided: string[]; dark: string[]; orders: number } {
    const oneSided: string[] = [];
    const dark: string[] = [];
    let twoSided = 0;
    for (const m of this.markets.values()) {
      let bid = false;
      let ask = false;
      for (const o of this.live.values()) {
        if (o.marketId !== m.id) continue;
        if (yesView(o, m.priceScale).side === "bid") bid = true;
        else ask = true;
      }
      if (bid && ask) twoSided++;
      else if (bid || ask) oneSided.push(m.slug);
      else dark.push(m.slug);
    }
    return { markets: this.markets.size, twoSided, oneSided, dark, orders: this.live.size };
  }

  private heartbeat(): void {
    const c = this.coverage();
    // Modelled reward: our share of each market's in-band score times its daily pool.
    let rewardPerDay = 0;
    for (const [id, info] of this.lastInfo) rewardPerDay += (Number(info.share) || 0) * (this.markets.get(id)?.lp?.poolPerDay ?? 0);
    log.info("heartbeat", { rewardPerDay: Number(rewardPerDay.toFixed(2)), mode: this.mode, guard: this.guard, blind: this.blind, cash: this.cash, growthScale: this.growthScale, ladderScale: this.ladderScale, realized: this.realized() ?? this.localRealized, ...c });
  }
}
