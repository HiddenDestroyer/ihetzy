// 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
// Adapter: the engine's Venue interface on top of the AGARA exchange client (src/exchange).
import { readFileSync } from "node:fs";
import { AgaraError, AgaraRestClient, AgaraStream, OrderSigner, channels, eventEnds, parseLpTerms, parseMarket } from "../exchange/index.ts";
import type { ExchangeEnv, Frame, MarketInfo, PlacementResult, SignedOrderEntry } from "../exchange/index.ts";
import { log } from "../log.ts";
import type { AccountEvent, Book, LiveOrder, Market, NewOrder, Outcome, PlaceResult, Position, Venue } from "../engine/types.ts";

const MICRO = 1_000_000;

/**
 * Spaces request starts: a token bucket of `burst` starts that refills one per `intervalMs` (burst 1, the default:
 * starts at least `intervalMs` apart). Starts are released one at a time, in the order they were asked for, and the
 * clock is read again at each release, so a stalled process never lets a backlog of overdue starts out together: over
 * any stretch of T ms at most burst + T / intervalMs requests start. After a 429 nothing starts for the venue's
 * Retry-After, and for the penalty time there is no burst and the gap is doubled. Time is the process's monotonic
 * clock (`performance.now()`), which a wall-clock correction does not move.
 */
export class Pacer {
  private tokens = 0; // starts in hand (a fraction while refilling)
  private stamp: number | null = null; // when `tokens` was last brought up to date (null: never, the bucket is full)
  private holdUntil = 0;
  private penaltyUntil = 0;
  private waiters: (() => void)[] = []; // callers not yet released, oldest first
  private timer: ReturnType<typeof setTimeout> | null = null;
  private intervalMs: number;
  private burst: number;
  constructor(intervalMs: number, burst = 1) {
    this.intervalMs = intervalMs;
    this.burst = Math.max(1, Math.floor(burst));
  }
  /** At time `now` (ms): 0 when a request may start now (and takes its token), else how long to wait before asking again. */
  take(now: number): number {
    if (now < this.holdUntil) return this.holdUntil - now;
    const penalized = now < this.penaltyUntil;
    const gap = penalized ? this.intervalMs * 2 : this.intervalMs;
    const cap = penalized ? 1 : this.burst;
    this.tokens = this.stamp === null ? cap : Math.min(cap, this.tokens + Math.max(0, now - this.stamp) / gap);
    this.stamp = now;
    if (this.tokens < 1 - 1e-9) return Math.max(1, Math.ceil((1 - this.tokens) * gap - 1e-6));
    this.tokens = Math.max(0, this.tokens - 1);
    return 0;
  }
  /** Resolves when this request may start. The token is taken and the caller released in the same step. */
  wait(): Promise<void> {
    return new Promise<void>((release) => {
      this.waiters.push(release);
      this.pump();
    });
  }
  private pump(): void {
    if (this.timer !== null) return; // a wake-up is booked: it serves the queue, in order
    while (this.waiters.length > 0) {
      const ms = this.take(performance.now());
      if (ms > 0) {
        this.timer = setTimeout(() => {
          this.timer = null;
          this.pump();
        }, ms);
        return;
      }
      this.waiters.shift()!();
    }
  }
  /** After a 429: no start for `holdMs` (the venue's Retry-After, at most a minute), then no burst and twice the gap for `ms`. */
  penalize(ms = 10_000, holdMs = 0, now = performance.now()): void {
    const hold = Math.min(60_000, Math.max(0, holdMs));
    this.holdUntil = Math.max(this.holdUntil, now + hold);
    this.penaltyUntil = Math.max(this.penaltyUntil, now + hold + ms);
    this.tokens = 0;
    this.stamp = now + hold;
  }
}

/** The venue's Retry-After on a 429, in ms (0 when it gave none). */
const retryAfterMs = (e: AgaraError | null): number => Math.max(0, (e?.retryAfterSeconds ?? 0) * 1000);

interface SeedRow {
  condition_id: string;
  slug: string;
  event_slug: string;
  family: string;
  quote_until?: string;
  group_id?: string;
}

interface PlaceJob {
  order: NewOrder;
  resolve: (r: PlaceResult) => void;
}

const TERMINAL = /CANCEL|FILLED|EXPIRED|REJECT|FAILED/i;

export interface AgaraVenueOptions {
  env: ExchangeEnv;
  marketsFile: string; // config/markets.json: which conditions to quote + cutoffs
  /** The market rows to discover instead of reading `marketsFile` (src/mm/run.ts: the maker's last ACCEPTED markets
   * document; null = none accepted yet: nothing is discovered). */
  seedRows?: () => SeedRow[] | null;
  readOnly?: boolean; // dry run: reads are real, writes throw
  bookMaxAgeMs?: number;
  batchIntervalMs?: number; // PlaceBatch refill is 1/s on prod
  cancelIntervalMs?: number; // one cancel token back per this many ms (default 125)
  /** Cancels that may start at once before the interval applies (default 1). The venue's Cancel bucket is 200 burst,
   * refill 25/s, and every request also spends one Read token (100 burst, refill 50/s): docs "Rate limits". */
  cancelBurst?: number;
}

export class AgaraVenue implements Venue {
  readonly rest: AgaraRestClient;
  private signer: OrderSigner | null;
  private stream: AgaraStream | null = null;
  private opt: AgaraVenueOptions;
  private emit: (e: AccountEvent) => void = () => {};
  private byToken = new Map<string, { market: Market; outcome: Outcome }>();
  private byCondition = new Map<string, Market>();
  private eventEnd = new Map<string, number>(); // event id / slug -> end time, from the latest successful events read
  private books = new Map<string, { at: number; book: Book; pending?: Promise<Book> }>();
  private batchPacer: Pacer;
  private cancelPacer: Pacer;
  private readPacer = new Pacer(60); // ~16 reads/s, under 20/s
  private queue: PlaceJob[] = [];
  private flushing = false;
  private warnedTokens = new Set<string>();

  constructor(opt: AgaraVenueOptions) {
    this.opt = opt;
    const { env } = opt;
    this.batchPacer = new Pacer(opt.batchIntervalMs ?? 1000);
    this.cancelPacer = new Pacer(opt.cancelIntervalMs ?? 125, opt.cancelBurst ?? 1);
    this.rest = new AgaraRestClient({ baseUrl: env.venue.baseUrl, apiUrl: env.venue.apiUrl, token: env.pat, orderRoute: env.orderRoute });
    this.signer = opt.readOnly ? null : new OrderSigner({ privateKey: env.privateKey, depositWallet: env.depositWallet, domain: env.venue.domain });
  }

  async start(onEvent: (e: AccountEvent) => void): Promise<void> {
    this.emit = onEvent;
    if (this.opt.readOnly) return;
    this.stream = new AgaraStream({
      baseUrl: this.opt.env.venue.baseUrl,
      token: this.opt.env.pat,
      onFrame: (f) => this.onFrame(f),
      // A reconnect or gap only means "re-read state". It never cancels quotes.
      onConnect: (c) => {
        if (c.isReconnect) (log.warn("stream_reconnected", { endpoint: c.endpoint, attempt: c.attempt }), this.emit({ type: "gap" }));
      },
      onGap: (g) => (log.warn("stream_gap", { reason: g.reason, endpoint: g.endpoint }), this.emit({ type: "gap" })),
    });
    this.stream.subscribe([channels.accountEvents()]);
    this.stream.start();
  }

  async stop(): Promise<void> {
    this.stream?.stop();
  }

  private toTicks(m: Market, priceMicro: bigint): number {
    return Number((priceMicro * BigInt(m.priceScale)) / BigInt(MICRO));
  }

  private onFrame(f: Frame): void {
    if (f.type === "fill" || f.type === "order_accepted" || f.type === "order_cancelled") {
      const t = this.byToken.get(f.tokenId);
      if (!t || (f.side !== "BUY" && f.side !== "SELL")) {
        // Not one of our markets (or not known yet): nothing to track. Log once per token.
        if (!this.warnedTokens.has(f.tokenId)) (this.warnedTokens.add(f.tokenId), log.warn("frame_for_unmanaged_token", { type: f.type }));
        return;
      }
      const price = Math.round((f.price * t.market.priceScale) / f.priceScale);
      if (f.type === "fill") {
        this.books.delete(t.market.id);
        this.emit({ type: "fill", marketId: t.market.id, token: f.tokenId, outcome: t.outcome, side: f.side, price, size: f.size / f.sizeScale, orderId: f.orderId, ts: Date.now() });
        return;
      }
      const remaining = f.remainingSize / f.sizeScale;
      const order: LiveOrder = { id: f.orderId, marketId: t.market.id, token: f.tokenId, outcome: t.outcome, side: f.side, price, size: remaining, remaining, placedAt: Date.now() };
      if (f.type === "order_accepted") this.emit({ type: "order", order, status: "open" });
      else if (f.reason && !/USER|REQUEST|CANCEL_ALL|EXPIR|FILL/i.test(f.reason)) this.emit({ type: "venue_cancel", marketId: t.market.id, orderId: f.orderId, reason: f.reason });
      else this.emit({ type: "order", order, status: "closed" });
      return;
    }
    if (f.type === "order_rejected") {
      const t = f.tokenId ? this.byToken.get(f.tokenId) : undefined;
      if (t) this.emit({ type: "venue_cancel", marketId: t.market.id, orderId: f.orderId, reason: f.failure.code });
      return;
    }
    // Mints, merges, redemptions, deposits and withdrawals change cash/positions: re-read them.
    if (f.type === "tokens_minted" || f.type === "tokens_merged" || f.type === "tokens_redeemed" || f.type === "collateral_deposited" || f.type === "collateral_withdrawn") {
      log.info("account_event", { type: f.type });
      this.emit({ type: "gap" });
    }
  }

  async listMarkets(): Promise<Market[]> {
    const seed = this.opt.seedRows ? { markets: this.opt.seedRows() ?? [] } : (JSON.parse(readFileSync(this.opt.marketsFile, "utf8")) as { markets: SeedRow[] });
    const wanted = new Map(seed.markets.map((r) => [r.condition_id.toLowerCase(), r]));
    await this.readPacer.wait();
    const rows = await this.rest.listAllMarkets({ state: "ACTIVE", source: "agara" });
    let lp: ReturnType<typeof parseLpTerms> | null = null;
    try {
      await this.readPacer.wait();
      lp = parseLpTerms(await this.rest.getLpIncentives());
    } catch (err) {
      log.warn("lp_terms_unavailable", { err });
    }
    // A proposition market's end is on its EVENT (the market's own end_time is null, the listing's embedded event has
    // none): one events listing per discovery. Each successful read replaces the table (the venue's current values,
    // never a remembered minimum); a failed read keeps the latest one rather than dropping every event end.
    try {
      await this.readPacer.wait();
      this.eventEnd = eventEnds(await this.rest.listAllEvents());
    } catch (err) {
      log.warn("event_ends_unavailable", { err, kept: this.eventEnd.size });
    }
    const out: Market[] = [];
    for (const raw of rows) {
      let info: MarketInfo | null = null;
      try {
        info = parseMarket(raw);
      } catch {
        continue;
      }
      if (!info || !info.acceptingOrders) continue;
      const row = wanted.get(info.conditionId.toLowerCase());
      if (!row) continue;
      const e = info.engine;
      if (e.tickSize !== 1) {
        log.warn("market_skipped_tick_size", { slug: row.slug, tickSize: e.tickSize }); // the quote logic steps one price unit at a time
        continue;
      }
      const terms = info.marketId ? lp?.markets.get(info.marketId) : undefined;
      const prev = this.byCondition.get(info.conditionId);
      // Earliest of the venue's current market end, its event's end, the observe time and quote_until.
      const ev = info.event;
      const eventEnd = (ev?.id ? this.eventEnd.get(ev.id) : undefined) ?? (ev?.slug ? this.eventEnd.get(ev.slug) : undefined) ?? this.eventEnd.get(row.event_slug);
      const cut = [row.quote_until ? Date.parse(row.quote_until) : NaN, info.endsAtMs ?? NaN, eventEnd ?? NaN, info.observeAtMs ?? NaN].filter(Number.isFinite);
      const m: Market = {
        id: info.conditionId,
        slug: row.slug,
        title: info.question ?? row.slug,
        family: row.family,
        eventSlug: row.event_slug,
        groupId: row.group_id ?? row.event_slug,
        yesToken: info.yesTokenId,
        noToken: info.noTokenId,
        priceScale: e.priceScale,
        minTick: e.minPrice,
        maxTick: e.maxPrice,
        sizeStep: 1, // whole shares: simpler books, and the LP minimum is counted in shares
        minNotional: 0.1,
        closeAt: cut.length ? Math.min(...cut) : null,
        // If the terms call failed, keep the last known terms rather than dropping to "no rewards".
        lp: terms && terms.poolMicro > 0n ? { minShares: Number(terms.minSharesMicro) / MICRO, maxSpreadTicks: (terms.maxSpreadMicro * e.priceScale) / MICRO, poolPerDay: Number(terms.poolMicro) / MICRO } : lp ? null : (prev?.lp ?? null),
      };
      out.push(m);
      this.byCondition.set(m.id, m);
      this.byToken.set(m.yesToken, { market: m, outcome: "YES" });
      this.byToken.set(m.noToken, { market: m, outcome: "NO" });
    }
    return out;
  }

  /** YES-space book. The venue's YES book already mirrors NO orders (observed on every market checked). */
  async getBook(marketId: string): Promise<Book> {
    const m = this.byCondition.get(marketId);
    if (!m) throw new Error(`unknown market ${marketId}`);
    const c = this.books.get(marketId);
    const maxAge = this.opt.bookMaxAgeMs ?? 4000;
    if (c && Date.now() - c.at < maxAge) return c.book;
    if (c?.pending) return c.pending;
    const pending = (async () => {
      await this.readPacer.wait();
      const ob = await this.rest.getOrderbook(m.yesToken);
      const lv = (ls: typeof ob.bids) => ls.map((l) => ({ price: this.toTicks(m, l.priceMicro), size: Number(l.sizeMicro) / MICRO }));
      const book: Book = { bids: lv(ob.bids).sort((a, b) => b.price - a.price), asks: lv(ob.asks).sort((a, b) => a.price - b.price), ts: Date.now() };
      this.books.set(marketId, { at: Date.now(), book });
      return book;
    })();
    this.books.set(marketId, { at: c?.at ?? 0, book: c?.book ?? { bids: [], asks: [], ts: 0 }, pending });
    try {
      return await pending;
    } catch (err) {
      this.books.delete(marketId);
      throw err;
    }
  }

  async listOpenOrders(): Promise<LiveOrder[]> {
    await this.readPacer.wait();
    const rows = await this.rest.listOpenOrders();
    const out: LiveOrder[] = [];
    for (const r of rows) {
      const t = this.byToken.get(r.tokenId);
      // Orders on markets we do not manage still count as "open" for the shutdown check.
      const market = t?.market;
      const remaining = Number(r.remainingSizeMicro) / MICRO;
      out.push({
        id: r.orderId, marketId: market?.id ?? `unmanaged:${r.tokenId}`, token: r.tokenId, outcome: t?.outcome ?? "YES", side: r.side,
        price: market ? this.toTicks(market, r.priceMicro) : Number(r.priceMicro) / 10_000, size: remaining, remaining, placedAt: 0,
      });
    }
    return out;
  }

  async listPositions(): Promise<Position[]> {
    await this.readPacer.wait();
    const rows = await this.rest.listPositions();
    const out = new Map<string, Position>();
    for (const r of rows) {
      const t = this.byToken.get(r.tokenId);
      if (!t) continue;
      const p = out.get(t.market.id) ?? { marketId: t.market.id, yes: 0, no: 0, costYes: 0, costNo: 0 };
      const shares = Number(r.sharesMicro) / MICRO;
      // Unknown average price: assume the worst (paid $1), so exposure is never understated.
      const cost = shares * (r.avgPriceMicro !== null ? Number(r.avgPriceMicro) / MICRO : 1);
      if (r.avgPriceMicro === null && shares > 0) p.unknownCost = true;
      if (t.outcome === "YES") (p.yes += shares), (p.costYes += cost);
      else (p.no += shares), (p.costNo += cost);
      out.set(t.market.id, p);
    }
    return [...out.values()];
  }

  async getCash(): Promise<number> {
    await this.readPacer.wait();
    return Number((await this.rest.getCash()).cashBalanceMicro) / MICRO;
  }

  /**
   * Placements from all markets share one queue: every pacer slot (1/s on prod) sends up to 32 orders,
   * whichever markets they belong to, so one busy market cannot starve the others.
   */
  place(orders: NewOrder[]): Promise<PlaceResult[]> {
    if (!this.signer) return Promise.reject(new Error("read-only venue: place() is disabled"));
    const out = orders.map((order) => new Promise<PlaceResult>((resolve) => this.queue.push({ order, resolve })));
    void this.flush();
    return Promise.all(out);
  }

  private async flush(): Promise<void> {
    if (this.flushing) return;
    this.flushing = true;
    try {
      while (this.queue.length) {
        await this.batchPacer.wait();
        const jobs = this.queue.splice(0, 32);
        const results = await this.sendBatch(jobs.map((j) => j.order)).catch((err): PlaceResult[] => {
          log.error("place_batch_crashed", { err });
          return jobs.map(() => ({ ok: false, uncertain: true, reason: "client_error" }));
        });
        jobs.forEach((j, i) => j.resolve(results[i] ?? { ok: false, uncertain: true, reason: "missing_result" }));
      }
    } finally {
      this.flushing = false;
    }
  }

  private async sendBatch(chunk: NewOrder[]): Promise<PlaceResult[]> {
    const now = Math.floor(Date.now() / 1000);
    const entries: SignedOrderEntry[] = [];
    for (const o of chunk) {
      const m = this.byCondition.get(o.marketId)!;
      // GTD at the market's cutoff: quotes expire by themselves even if this process is dead.
      const exp = m.closeAt !== null ? Math.floor(m.closeAt / 1000) : null;
      const gtd = exp !== null && exp >= now + 60;
      entries.push(
        await this.signer!.signEntry({
          tokenId: o.token, side: o.side, priceMicro: BigInt(Math.round((o.price * MICRO) / m.priceScale)), sharesMicro: BigInt(Math.round(o.size * MICRO)),
          timeInForce: gtd ? "GTD" : "GTC", postOnly: true, expirationUnixSeconds: gtd ? exp : null, route: this.opt.env.orderRoute, nowSeconds: now, gtdRule: "now",
        }),
      );
    }
    let res: PlacementResult[] | null = null;
    let notSent = false;
    try {
      res = (await this.rest.placeOrders(entries)).results;
    } catch (err) {
      const e = err instanceof AgaraError ? err : null;
      // A refusal of the whole request (4xx, 429) or a connection that never opened: nothing was submitted.
      notSent = !!e && (e.notSent || (e.status >= 400 && e.status < 500 && e.status !== 408));
      if (e?.status === 429) this.batchPacer.penalize(10_000, retryAfterMs(e));
      log.warn("place_batch_failed", { status: e?.status ?? null, code: e?.code ?? null, notSent, n: entries.length, err: e ? undefined : err });
      if (notSent) return chunk.map(() => ({ ok: false, reason: e?.code ?? `http_${e?.status}` }));
    }
    const out: PlaceResult[] = [];
    for (let i = 0; i < chunk.length; i++) {
      let r = res?.[i] ?? null;
      // Unknown outcome: ask the venue by order hash once before calling it uncertain.
      if (!r || r.outcome === "unknown") {
        try {
          await this.readPacer.wait();
          r = (await this.rest.lookupPlacement(entries[i]!.signed.orderHash, i)) ?? r;
        } catch {
          /* stays uncertain */
        }
      }
      if (r?.outcome === "accepted" && r.orderId && !(r.status && TERMINAL.test(r.status))) out.push({ ok: true, id: r.orderId });
      else if (r?.outcome === "accepted") out.push({ ok: false, reason: `already_${(r.status ?? "closed").toLowerCase()}` });
      else if (r?.outcome === "rejected") out.push({ ok: false, reason: r.failure?.code ?? r.code ?? "rejected" });
      else out.push({ ok: false, uncertain: true, reason: "outcome_unknown" });
    }
    for (const o of chunk) this.books.delete(o.marketId);
    return out;
  }

  /** Returns the ids that are certainly no longer resting. One failing cancel never blocks the others. */
  async cancel(ids: string[]): Promise<string[]> {
    if (!this.signer) throw new Error("read-only venue: cancel() is disabled");
    const done = await Promise.all(
      ids.map(async (id): Promise<string | null> => {
        for (let attempt = 0; attempt < 3; attempt++) {
          await this.cancelPacer.wait();
          try {
            const r = await this.rest.cancelOrder(id);
            if (!r.outcomeUnknown) return id;
          } catch (err) {
            const e = err instanceof AgaraError ? err : null;
            if (e?.status === 404) return id; // the venue does not know it: gone
            if (e?.status === 409 && !/PLACE_|PENDING|UNKNOWN/i.test(e.code ?? "")) return id; // already filled/cancelled
            if (e?.status === 429) this.cancelPacer.penalize(10_000, retryAfterMs(e));
            if (e?.status === 409) return null; // placement still settling: retry on a later tick
            if (attempt === 2) log.warn("cancel_unresolved", { status: e?.status ?? null, code: e?.code ?? null });
          }
        }
        return null;
      }),
    );
    return done.filter((x): x is string => x !== null);
  }

  async cancelAll(): Promise<void> {
    if (!this.signer) return; // read-only: nothing of ours can be resting
    const requestId = crypto.randomUUID();
    for (let attempt = 0; attempt < 5; attempt++) {
      const r = await this.rest.cancelAll({ requestId });
      if (!r.outcomeUnknown) return;
      await new Promise((res) => setTimeout(res, 500 * (attempt + 1)));
    }
    // Still unknown after every attempt: NOT a success. The caller treats it as a failed cancel-all (the
    // machine's boot cancel-all is retried and quoting waits for it; a shutdown is not confirmed).
    throw new Error("cancel-all outcome still unknown after 5 attempts");
  }
}
