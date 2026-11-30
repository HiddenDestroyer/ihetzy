// 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
import type { AccountEvent, Book, LiveOrder, Market, NewOrder, PlaceResult, Position, Venue } from "./types.ts";
import { yesView } from "./orders.ts";

/**
 * In-memory venue for dry runs and tests. Markets and foreign books come from injected readers
 * (public, unauthenticated data in a dry run); orders rest locally and never reach the exchange.
 * Post-only is enforced against the foreign book like the real venue does.
 */
export class PaperVenue implements Venue {
  orders = new Map<string, LiveOrder>();
  positions = new Map<string, Position>();
  cash: number;
  placed = 0;
  cancelled = 0;
  private seq = 0;
  private emit: (e: AccountEvent) => void = () => {};
  private readMarkets: () => Promise<Market[]>;
  private readBook: (marketId: string) => Promise<Book>;
  private markets = new Map<string, Market>();

  constructor(readMarkets: () => Promise<Market[]>, readBook: (marketId: string) => Promise<Book>, cash = 1000) {
    this.readMarkets = readMarkets;
    this.readBook = readBook;
    this.cash = cash;
  }
  async start(onEvent: (e: AccountEvent) => void): Promise<void> {
    this.emit = onEvent;
  }
  async stop(): Promise<void> {}
  async listMarkets(): Promise<Market[]> {
    const ms = await this.readMarkets();
    for (const m of ms) this.markets.set(m.id, m);
    return ms;
  }
  /** Foreign book plus our own resting paper orders, like the real venue would show. */
  async getBook(marketId: string): Promise<Book> {
    const b = await this.readBook(marketId);
    const m = this.markets.get(marketId);
    const bids = new Map(b.bids.map((l) => [l.price, l.size]));
    const asks = new Map(b.asks.map((l) => [l.price, l.size]));
    if (m)
      for (const o of this.orders.values()) {
        if (o.marketId !== marketId) continue;
        const v = yesView(o, m.priceScale);
        const side = v.side === "bid" ? bids : asks;
        side.set(v.price, (side.get(v.price) ?? 0) + o.remaining);
      }
    const arr = (x: Map<number, number>, dir: number) => [...x].map(([price, size]) => ({ price, size })).sort((p, q) => dir * (p.price - q.price));
    return { bids: arr(bids, -1), asks: arr(asks, 1), ts: b.ts };
  }
  async listOpenOrders(): Promise<LiveOrder[]> {
    return [...this.orders.values()].map((o) => ({ ...o }));
  }
  async listPositions(): Promise<Position[]> {
    return [...this.positions.values()].map((p) => ({ ...p }));
  }
  async getCash(): Promise<number> {
    return this.cash;
  }
  async place(orders: NewOrder[]): Promise<PlaceResult[]> {
    const out: PlaceResult[] = [];
    for (const o of orders) {
      const m = this.markets.get(o.marketId);
      const b = await this.readBook(o.marketId);
      const v = yesView(o, m?.priceScale ?? 100);
      const crosses = v.side === "bid" ? b.asks.some((l) => l.price <= v.price) : b.bids.some((l) => l.price >= v.price);
      if (crosses) {
        out.push({ ok: false, reason: "post_only_would_cross" });
        continue;
      }
      const id = `paper-${++this.seq}`;
      this.orders.set(id, { ...o, id, remaining: o.size, placedAt: Date.now() });
      this.placed++;
      out.push({ ok: true, id });
    }
    return out;
  }
  async cancel(ids: string[]): Promise<string[]> {
    for (const id of ids) if (this.orders.delete(id)) this.cancelled++;
    return ids;
  }
  async cancelAll(): Promise<void> {
    this.cancelled += this.orders.size;
    this.orders.clear();
  }
  /** Test helper: fill one of our resting orders. */
  fill(id: string, size?: number): void {
    const o = this.orders.get(id);
    if (!o) throw new Error(`no order ${id}`);
    const sz = Math.min(size ?? o.remaining, o.remaining);
    o.remaining -= sz;
    if (o.remaining <= 1e-9) this.orders.delete(id);
    const m = this.markets.get(o.marketId);
    const scale = m?.priceScale ?? 100;
    const p = this.positions.get(o.marketId) ?? { marketId: o.marketId, yes: 0, no: 0, costYes: 0, costNo: 0 };
    const usd = (sz * o.price) / scale;
    const sh = o.outcome === "YES" ? "yes" : "no";
    const cost = o.outcome === "YES" ? "costYes" : "costNo";
    if (o.side === "BUY") (p[sh] += sz), (p[cost] += usd), (this.cash -= usd);
    else {
      const avg = p[sh] > 0 ? p[cost] / p[sh] : 0;
      (p[sh] -= sz), (p[cost] -= avg * sz), (this.cash += usd);
    }
    this.positions.set(o.marketId, p);
    this.emit({ type: "fill", marketId: o.marketId, token: o.token, outcome: o.outcome, side: o.side, price: o.price, size: sz, orderId: id, ts: Date.now() });
  }
}
