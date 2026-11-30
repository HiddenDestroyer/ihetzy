// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
// Engine-side domain model. Prices are integer ticks in the token's own price space
// (0..priceScale, priceScale ticks = $1). Sizes are shares (multiples of sizeStep).

export type Side = "BUY" | "SELL";
export type Outcome = "YES" | "NO";

export interface LpTerms {
  minShares: number; // minimum resting size per side to score
  maxSpreadTicks: number; // max distance from the scoring midpoint, in ticks
  poolPerDay: number; // USD/day
}

export interface Market {
  id: string; // condition id
  slug: string;
  title: string;
  family: string; // "stock_interval" | "stock_daily" | "index" | "economics" | "geopolitics" | ...
  eventSlug: string;
  yesToken: string;
  noToken: string;
  priceScale: number; // ticks per $1 (e.g. 100)
  minTick: number; // lowest quotable price tick (e.g. 1)
  maxTick: number; // highest quotable price tick (e.g. 99)
  sizeStep: number; // share increment
  minNotional: number; // USD minimum per order
  groupId?: string; // markets of one event share a loss budget
  closeAt: number | null; // ms epoch after which quoting must stop
  lp: LpTerms | null;
}

/** One level in YES-price space. bid = willing to get longer YES, ask = willing to get shorter YES. */
export interface Level {
  side: "bid" | "ask";
  price: number; // YES ticks
  size: number; // shares
}

export interface NewOrder {
  marketId: string;
  token: string;
  outcome: Outcome;
  side: Side;
  price: number; // ticks in that token's space
  size: number;
  expiresAt?: number; // ms epoch (GTD); undefined = GTC
}

export interface LiveOrder extends NewOrder {
  id: string;
  remaining: number;
  placedAt: number;
}

export interface Position {
  marketId: string;
  yes: number;
  no: number;
  costYes: number; // USD cost basis of held YES
  costNo: number;
  unknownCost?: boolean; // venue gave no average price: cost is a worst-case guess, excluded from mark-to-fair
}

export interface BookLevel { price: number; size: number }
/** Venue book in YES space, own orders included. */
export interface Book { bids: BookLevel[]; asks: BookLevel[]; ts: number }

export type AccountEvent =
  | { type: "fill"; marketId: string; token: string; outcome: Outcome; side: Side; price: number; size: number; orderId: string; ts: number }
  | { type: "order"; order: LiveOrder; status: "open" | "closed" }
  | { type: "venue_cancel"; marketId: string; orderId: string; reason: string } // the venue cancelled our order (e.g. INSUFFICIENT_COLLATERAL)
  | { type: "gap" }; // stream gap: caller must resync from REST

export interface PlaceResult { ok: boolean; id?: string; reason?: string; uncertain?: boolean }

export interface Venue {
  start(onEvent: (e: AccountEvent) => void): Promise<void>;
  stop(): Promise<void>;
  listMarkets(): Promise<Market[]>;
  getBook(marketId: string): Promise<Book>;
  listOpenOrders(): Promise<LiveOrder[]>;
  listPositions(): Promise<Position[]>;
  getCash(): Promise<number>;
  place(orders: NewOrder[]): Promise<PlaceResult[]>;
  /** Returns the ids confirmed gone (cancelled, filled or unknown to the venue). Others are still unresolved. */
  cancel(ids: string[]): Promise<string[]>;
  cancelAll(): Promise<void>;
}

/** Fair value for the YES outcome. */
export interface Fair {
  p: number; // probability 0..1
  halfBand: number; // model uncertainty, probability units (drives edge)
  expiresAt: number | null; // ms epoch; after this the fair is stale
  source: string;
}

export interface FairSource {
  /** Return null when no fair is known; engine then falls back to book-mid quoting. */
  fair(market: Market, now: number): Fair | null;
}
