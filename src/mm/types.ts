// free signals: https://194-242-56-10.sslip.io/m/gh
// The market-making layer's contract. Shared by every maker that runs on the core: one state, one reconcile, one live
// process, one replay, one simulator; a maker differs only in its profile (quoters, fair model, extra feeds). Overview:
// src/mm/README.md.
//
// Rules for everything behind these interfaces (machine side): pure, synchronous, deterministic. Time comes from
// event times only; no clock, no network, no files, no randomness. What a quoter needs from outside (config, fair
// values, market lists) reaches it through the log as `ctl` documents (see CtlIn below).
import type { Action } from '../core/events.ts';
import type { Mode } from '../engine/risk.ts';
import type { Book, Fair, Level, Market, Position, Side, Outcome } from '../engine/types.ts';

export type { Book, Fair, Level, Market, Mode, Outcome, Position, Side };

/** A market the maker manages. A rolling Up/Down cycle is a market too: yesToken = Up, noToken = Down, closeAt = observe time. */
export interface MmMarket extends Market {
  cycle?: { sym: string; series: string; refAt: number; obsAt: number; ref: number | null }; // set for Up/Down cycles only
}

/** One order of ours as the machine sees it. `cid` is ours (deterministic); `oid` is the venue's, once known. */
export interface MmOrder {
  cid: string;
  oid?: string;
  marketId: string;
  token: string;
  outcome: Outcome;
  side: Side;
  price: number; // ticks in that token's own price space
  size: number;
  remaining: number;
  state: 'pending' | 'live' | 'cancelling'; // pending: sent, venue reply not seen; cancelling: cancel sent, not confirmed
  uncertain?: boolean; // the venue's reply was lost: assumed resting until a resync settles it
  adopted?: boolean; // not placed by this process (shadow mode, or left by an earlier process)
  sentT: number; // event time of the decision
  placedAt: number; // event time the venue reply (or the stream) first showed it resting; = sentT until then (Infinity: unresolved, awaiting its reply)
  sizeUnknown?: boolean; // adopted from a REST row: its original size is not known (fills do not reduce it)
  restRem?: number; // remaining in the latest REST row that showed it
  expiresAt?: number; // a GTD placement's expiry (ms epoch, the market's close): an unanswered one cannot rest after it
  tag: string;
}

/** Read-only view of the maker state for quoters and fair models. */
export interface MakerView {
  readonly now: number; // time of the event being processed
  readonly cash: number;
  readonly mode: Mode;
  readonly growthScale: number;
  readonly ladderScale: number; // 0..1 portfolio throttle for the ladder levels
  markets(): Iterable<MmMarket>;
  market(id: string): MmMarket | undefined;
  /** Venue book in YES space with our own orders in it; null while unknown (no snapshot since the last gap). */
  book(marketId: string): Book | null;
  position(marketId: string): Position | undefined;
  orders(marketId: string): MmOrder[];
  /** Latest valid copy of a config document pushed on `ctl` (e.g. 'maker', 'fairs', 'markets', or a profile's own). */
  doc(name: string): unknown;
  /** What the document's validator made of that copy (src/mm/docs.ts VALIDATORS; 'markets': MarketsDoc), or undefined. */
  acceptedDoc?(name: string): unknown;
  /** Last relay (Pyth) print of a price symbol: arrival time, publish time, price, realized volatility per sqrt-second. Undefined without the feed. */
  px(sym: string): { t: number; pt: number; p: number; sig: number } | undefined;
  /** Last best bid/ask of an exchange instrument ('bybit:BTCUSDT', 'stk-bybit:SKHYUSDT', ...). Undefined without the feed. */
  quote(key: string): { t: number; b: number; a: number } | undefined;
}

/** Fair value for the YES (or Up) outcome of a market, or null when none is known (the quoter decides what to do then). */
export interface FairModel {
  fair(m: MmMarket, now: number, view: MakerView): Fair | null;
}

export interface QuoteInput {
  market: MmMarket;
  now: number;
  fair: Fair | null;
  book: Book; // YES space, own orders included
  foreign: Book; // the same book without our own resting orders: never chase our own quotes
  position: Position | undefined;
  mode: Mode; // account mode after fill cooldowns and guards ('stopped' never reaches a quoter)
  growthScale: number; // 0..1 portfolio throttle for size above the minimum
  ladderScale: number; // 0..1 portfolio throttle for the ladder levels
  cash: number;
  staleDays: number; // 0 while the fair is inside its deadline
  groupRoom: number; // USD of worst-case loss this market may still add within its event group
  view: MakerView;
}

export interface QuoteOutput {
  /** YES-space levels wanted now: bid = get longer YES, ask = get shorter YES. Empty = quote nothing in this market. */
  levels: Level[];
  /** Resting buy notional this market needs (minimum pair, and unscaled growth on top): feeds the portfolio throttle. */
  need: { min: number; growth: number; ladder?: number };
  /** Worst-case settlement loss if everything quoted here fills, held position included, USD: feeds the group cap. */
  worst: number;
  /** The same for the minimum pair alone: what sibling markets of the event group are charged. Defaults to `worst`. */
  worstCore?: number;
  /** Numbers worth keeping per market (share of the reward score, fair, mid, ...): heartbeat and reports read them. */
  info: Record<string, unknown>;
}

/** A pricing rule for some markets. The first quoter of the profile that owns a market prices it. */
export interface Quoter {
  readonly name: string;
  owns(m: MmMarket, view: MakerView): boolean;
  quote(i: QuoteInput): QuoteOutput;
}

/** What makes one maker different from another. Everything else is shared. */
export interface MakerProfile {
  readonly name: string; // 'v2', ...: also the tag prefix of its orders
  readonly quoters: Quoter[];
  readonly fairs: FairModel;
  /** Extra connections the live process opens for this profile (the event log then carries them for replay). */
  readonly feeds?: { pyth?: boolean; bybit?: boolean; stocks?: boolean };
  /** Extra config documents (file names under config/) the live process pushes on `ctl` besides maker / fairs / markets. */
  readonly docs?: string[];
  /** Follow rolling Up/Down cycles of these event series as markets (besides the static list in the 'markets' document). */
  readonly cycleSeries?: (view: MakerView) => string[];
  /** The part of a market's position that is the MAKER'S OWN: what it sizes against, caps, marks and may sell.
   * A profile uses it to leave out shares the operator holds on purpose (e.g. one leg of a hedged trade): those are
   * never sold by the maker and never count against a cap. Default: the whole position. */
  readonly ownPosition?: (m: MmMarket, pos: Position | undefined, view: MakerView) => Position | undefined;
  /** Validation of this profile's own config documents when they are accepted (body, previous accepted result, event
   * time) -> the accepted result; throw to refuse the document whole (the previous copy is kept). */
  readonly validators?: Record<string, (body: unknown, prev: unknown, now: number) => unknown>;
  /** No market is eligible until a 'markets' document has been accepted: discovery is filtered by the last
   * accepted list, and before one exists nothing is quoted. */
  readonly marketsDocRequired?: boolean;
}

/** What a maker machine may ask the edge to do. `place` is always post-only and resting (GTC, or GTD at the market's cutoff). */
export type MmAction =
  | Action // place / cancel, as in src/core/events.ts
  | { type: 'cancel_all'; cid: string; why: string } // account-wide: boot (clean slate), loss stop, blind, hold, shutdown
  | { type: 'resync'; cid: string; why: string } // re-read open orders, positions and cash from REST now
  // Merge `shares` (whole shares) of the market's YES+NO pairs back into cash (POST /trade/v1/portfolio/positions/merge).
  // Only the maker's own pairs, never shares a resting or pending order of ours locks. Result: ctl `merged`.
  | { type: 'merge'; cid: string; market: string; shares: number; why: string };

/** A line for the operator log (logs/maker.jsonl: heartbeat, fill, mode_changed, ...). Deterministic like the actions. */
export interface Note { level: 'info' | 'warn' | 'error'; event: string; fields: Record<string, unknown> }

/** A maker machine: events in, actions and operator notes out. */
export interface MakerMachineLike {
  update(e: import('../core/events.ts').Event): MmAction[];
  /** Notes produced since the last call (the live process appends them to the operator log; replay prints them). */
  drainNotes(): Note[];
  /** YES token ids whose order books the machine needs right now (the live process subscribes to them). */
  subscriptions(): string[];
  coverage(): { markets: number; twoSided: number; oneSided: string[]; dark: string[]; orders: number };
  /** Sticky reason the machine will place nothing more (realized-loss stop, kill), or null. */
  readonly halted: string | null;
  openOrders(): MmOrder[];
}

// ---- What the live process writes on connection "ctl" (`in` events, JSON in `d`). The machine reads nothing else
// ---- from outside besides the raw market / account / price stream frames and the 1 s timer.
export type CtlIn =
  | { op: 'doc'; name: string; body: unknown } // a config document: at boot, and again whenever its file changes and parses
  | { op: 'markets'; reqT: number; markets: MmMarket[]; rev?: number } // discovery result (static list x venue listing x reward terms); rev: the accepted markets-document revision it started under
  | { op: 'account'; reqT: number; gen?: number; orders: { oid: string; token: string; side: Side; price: number; remaining: number }[]; positions: Position[]; cash: number } // one REST resync; price in the token's own ticks
  | { op: 'account_failed'; reqT: number; gen?: number; why: string }
  | { op: 'pnl'; lineageUsd: number | null; status: 'ok' | 'invalid' | 'tripped' } // venue-side realized P&L against the stored baseline
  | { op: 'placed'; results: { cid: string; ok: boolean; oid?: string; reason?: string; uncertain?: boolean }[] } // one placement batch
  | { op: 'cancelled'; results: { cid: string; gone: boolean; oid?: string }[] } // gone: certainly no longer resting
  | { op: 'cancel_all_done'; cid: string; ok: boolean }
  | { op: 'kill'; why: string } // operator / shutdown: cancel everything, place nothing
  | { op: 'refused'; cid: string; why: string } // the edge refused to carry out an action
  // A merge's progress: accepted (the venue took it, settlement follows), settled (its batch settled), failed (certainly
  // no merge: refused by the edge or the venue, or its batch failed and was unwound), uncertain (the reply was lost: the
  // machine settles it from account reads). The account stream's `tokens_merged` frame also counts as settled.
  | { op: 'merged'; cid: string; status: 'accepted' | 'settled' | 'failed' | 'uncertain'; reason?: string; batch?: string } // batch: the venue's batch hash (accepted)
  // An authoritative REST read of a market's book (YES space, the market's own ticks, shares, our own orders included),
  // requested at reqT: replaces the book when reqT is later than the last stream update applied to it, and makes it
  // known. The edge fetches the markets of machine.bookWanted(now).
  | { op: 'book'; marketId: string; reqT: number; bids: { price: number; size: number }[]; asks: { price: number; size: number }[] };
