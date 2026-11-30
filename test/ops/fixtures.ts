// free signals: https://194-242-56-10.sslip.io/m/gh
// Shared fakes for ops tests: venue payloads, a fake OpsSource and a fake fetch.
import type { OpsBook, OpsFair, OpsMarket, OpsOrder, OpsPosition, OpsSource, OpsTrade } from "../../src/ops/types.ts";

export const T0 = Date.UTC(2026, 10, 12, 10, 0, 0); // a fixed test time
export const H = 3_600_000;

const amt = (usd: number) => {
  const neg = usd < 0;
  const micro = BigInt(Math.round(Math.abs(usd) * 1e6));
  return `${neg ? "-" : ""}${micro / 1_000_000n}.${(micro % 1_000_000n).toString().padStart(6, "0")}000000`;
};

export function realized(o: { total?: number; seq?: number; pending?: number; asOf?: number; coverage?: string; buckets?: { timestamp: string; total: string }[] } = {}) {
  const total = o.total ?? 10;
  const sales = total - 1, redemptions = 1;
  return {
    currency: "USDC", amountScale: 12, timezone: "UTC",
    asOf: new Date(o.asOf ?? T0).toISOString(),
    coverageStartedAt: o.coverage ?? "2026-01-01T00:00:00Z",
    reportingStartedAt: "2026-01-01T00:00:00Z",
    throughEvent: { shardId: 0, eventSeq: String(o.seq ?? 100) },
    pendingOperations: o.pending ?? 0,
    totals: { allTime: { sales: amt(sales), directMerges: amt(0), redemptions: amt(redemptions), total: amt(total) } },
    buckets: o.buckets ?? [],
  };
}

export function market(id: string, o: Partial<OpsMarket> = {}): OpsMarket {
  return { id, title: `Market ${id}`, family: "economics", yesToken: `${id}-y`, noToken: `${id}-n`, priceScale: 100,
    closeAt: T0 + 48 * H, lp: { minShares: 50, maxSpreadTicks: 4 }, ...o };
}

/** Two-sided LP-eligible quotes around a 50 mid: YES bid 48 x 100, NO bid 48 x 100 (= YES ask 52). */
export function quotes(id: string, size = 100): OpsOrder[] {
  return [
    { marketId: id, outcome: "YES", side: "BUY", price: 48, remaining: size },
    { marketId: id, outcome: "NO", side: "BUY", price: 48, remaining: size },
  ];
}

export const book = (bid = 49, ask = 51): OpsBook => ({ bids: [{ price: bid, size: 100 }], asks: [{ price: ask, size: 100 }], ts: T0 });

export interface FakeData {
  realized?: (g: string, w: string) => unknown;
  markets?: OpsMarket[]; orders?: OpsOrder[] | (() => OpsOrder[]); positions?: OpsPosition[];
  books?: Record<string, OpsBook>; fairs?: OpsFair[]; trades?: OpsTrade[]; account?: number | null;
  fail?: string[];
}

export function fakeSource(d: FakeData): OpsSource {
  const guard = async <T>(name: string, v: () => T): Promise<T> => {
    if (d.fail?.includes(name)) throw new TypeError(`${name} down`);
    return v();
  };
  return {
    fetchRealized: (g, w) => guard("realized", () => (d.realized ? d.realized(g, w) : realized())),
    listMarkets: () => guard("markets", () => d.markets ?? []),
    listOpenOrders: () => guard("orders", () => (typeof d.orders === "function" ? d.orders() : d.orders ?? [])),
    listPositions: () => guard("positions", () => d.positions ?? []),
    getBook: (id) => guard("books", () => { const b = d.books?.[id]; if (!b) throw new Error("no book"); return b; }),
    listFairs: () => guard("fairs", () => d.fairs ?? []),
    listTrades: () => guard("trades", () => d.trades ?? []),
    getAccountValue: () => guard("account", () => d.account ?? null),
  };
}

export interface Call { url: string; init?: RequestInit }

/** A fetch that replays scripted responses ({status, body} or an Error to throw). */
export function fakeFetch(script: ({ status: number; body: unknown } | Error)[]) {
  const calls: Call[] = [];
  const fn = async (url: string, init?: RequestInit): Promise<Response> => {
    calls.push({ url, init });
    const next = script.shift() ?? { status: 200, body: { ok: true, result: { message_id: 1 } } };
    if (next instanceof Error) throw next;
    return new Response(JSON.stringify(next.body), { status: next.status, headers: { "content-type": "application/json" } });
  };
  return { fn, calls };
}
