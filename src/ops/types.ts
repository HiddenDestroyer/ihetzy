// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
// The small read-only surface the ops layer needs from the exchange (and strategy) layers.
// Shapes are structurally compatible with src/engine/types.ts (Market, LiveOrder, Position,
// Book), so engine objects can be passed straight in. Nothing here can place, cancel, split,
// merge or redeem: ops code is read-only against the venue.

/** LP scoring terms of one market, in the market's own tick space. */
export interface OpsLpTerms {
  minShares: number; // minimum resting shares per side to score
  maxSpreadTicks: number; // an order scores when |economic price - midpoint| < maxSpreadTicks
}

/** A market the maker is EXPECTED to quote right now (strategy-eligible, in its quote window). */
export interface OpsMarket {
  id: string; // condition id
  title: string;
  family: string; // "index" | "economics" | "geopolitics" | "stocks" | "stock_interval" | ...
  yesToken: string;
  noToken: string;
  priceScale: number; // ticks per $1
  closeAt: number | null; // ms epoch after which nothing may rest
  lp: OpsLpTerms | null;
}

/** One resting order in its token's own tick space. */
export interface OpsOrder {
  id?: string;
  marketId: string;
  outcome: "YES" | "NO";
  side: "BUY" | "SELL";
  price: number; // ticks
  remaining: number; // shares still resting
}

/** Held shares and their USD cost basis (same as engine Position). */
export interface OpsPosition {
  marketId: string;
  yes: number;
  no: number;
  costYes: number;
  costNo: number;
}

export interface OpsBookLevel { price: number; size: number }
/** Public book in YES tick space (own orders included, as the venue's LP midpoint sees it). */
export interface OpsBook { bids: OpsBookLevel[]; asks: OpsBookLevel[]; ts: number }

/** Fair value of YES for one market (same as engine Fair, plus the market id). */
export interface OpsFair {
  marketId: string;
  p: number; // 0..1
  expiresAt: number | null; // ms epoch
  source: string;
  reviewed?: boolean; // a hand-reviewed fair (these must be refreshed before they expire)
}

/** One account fill, for volume/fill statistics. */
export interface OpsTrade {
  ts: number; // ms epoch executed
  notionalUsd: number; // shares x price in USD
  role: "maker" | "taker" | "unknown";
}

export type RealizedGranularity = "hour" | "day" | "week";
export type RealizedWindow = "1d" | "7d" | "30d" | "all";

/**
 * What the ops layer needs from the venue. All methods are read-only GETs (or the venue's
 * non-mutating list POSTs). Implementations should throw on transport or schema errors; ops
 * code treats a throw as "evidence unavailable", never as "healthy".
 */
export interface OpsSource {
  /** The deposit wallet the credentials belong to (lower case), when the source knows it. */
  account?: string;
  /**
   * Every market of the maker's market list the venue still lists (also those past their quote window), for the
   * "orders resting past a market's end" check. Absent: only listMarkets() is checked.
   */
  listAllMarkets?(): Promise<OpsMarket[]>;
  /**
   * The raw JSON body of GET /trade/v1/portfolio/pnl/realized?granularity=&window=, unmodified.
   * ops/pnl.ts validates it (currency, 12-decimal amounts, components sum, throughEvent, ...).
   */
  fetchRealized(granularity: RealizedGranularity, window: RealizedWindow): Promise<unknown>;
  /** Markets the maker is expected to quote now (exchange catalog filtered by strategy eligibility). */
  listMarkets(): Promise<OpsMarket[]>;
  listOpenOrders(): Promise<OpsOrder[]>;
  listPositions(): Promise<OpsPosition[]>;
  /** Public book for one market in YES ticks. */
  getBook(marketId: string): Promise<OpsBook>;
  /** Current fair values (strategy layer). Markets without a fair are simply absent. */
  listFairs(): Promise<OpsFair[]>;
  /** Account fills since `sinceMs` (ms epoch); used for volume and fills-per-hour. */
  listTrades(sinceMs: number): Promise<OpsTrade[]>;
  /** Account value in USD (cash + positions as the venue values them), or null if unknown. */
  getAccountValue(): Promise<number | null>;
}

/** Engine mode, same names as src/engine/risk.ts Mode. */
export type GuardMode = "normal" | "minimum_only" | "stopped";

/**
 * Written by the maker every ~15 s to state/heartbeat.json (see ops/heartbeat.ts). Monitoring
 * tools read it instead of grepping logs.
 */
export interface Heartbeat {
  version: 1;
  at: number; // ms epoch
  runId: string;
  pid: number;
  startedAt: number; // ms epoch the run started
  activeMarkets: number; // markets the engine is currently quoting
  openOrders: number; // engine's own view
  guard: { mode: GuardMode; reason: string | null; complete: boolean };
  /** The most recent placement pause (exchange link / accounting failing); until=null means ongoing. */
  pause: { since: number; until: number | null; reason: string } | null;
}

export type Clock = () => number; // ms epoch
export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;
