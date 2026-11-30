// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
// The maker's venue contract (`VenueAdapter.maker`): what the market maker in src/mm needs from a venue so that the
// maker machine (src/mm/state.ts, machine.ts), the maker simulator (src/mm/sim.ts, simlib/) and the paper executor
// (src/mm/exec.ts) run on it without venue code of their own.
//
// The boundary is a DECODE boundary. The event log keeps the venue's frames verbatim; the venue turns one raw frame into
// one normalized message below, and src/mm reads only those messages. Everything the edge already reports in normalized
// form on connection `ctl` (placement and cancel results, account reads, discovery, REST books: CtlIn in
// src/mm/types.ts) is venue-neutral already and is not part of this contract.
//
// Units in the messages are the WIRE's integers with their scales, as the venue sent them: a price is
// `price / priceScale` dollars per share, a size is `size / sizeScale` shares. src/mm does its own (unchanged)
// arithmetic on them, so a replay of an old log gives the same numbers bit for bit.
//
// The machine stays pure: every decode / encode function here is a pure function of its arguments (only the optional
// `edge` part, for the live process, does I/O).
//
// Pick the section with makerVenue(name); the default everywhere is 'agara' (logs and configs without a venue field).

import type { EventInput } from '../core/log.ts';
import type { ReadSources } from '../mm/edge/reads.ts';
import type { VenueWrites } from '../mm/exec.ts';
import { getVenue } from './registry.ts';

// ── decoded inputs ───────────────────────────────────────────────────────────────────────────

/** One price level in wire units. */
export interface WireLevel { price: number; size: number }

/**
 * One market-stream frame, decoded. `bookChannel` is false when the frame names a channel other than the order book
 * (e.g. public trades): the machine's book ignores such frames entirely, even broken ones; the simulator still reads
 * trades from them.
 */
export type MakerMarketMsg =
  | { k: 'broken'; bookChannel: boolean } // unreadable: a gap for the books this connection carries
  // the venue says a book can no longer be trusted (sequence reset, or an error asking to reconnect). Scoped to one
  // token or condition when it names one, else every book of the connection.
  | { k: 'reset'; bookChannel: boolean; cause: 'sequence_reset' | 'reconnect'; token: string | null; condition: string | null }
  | { k: 'book'; bookChannel: boolean; snapshot: boolean; token: string; seq: bigint; bids: WireLevel[]; asks: WireLevel[]; priceScale: number; sizeScale: number } // size 0 removes a level (deltas)
  // a public trade. `price` is in the TAKER token's space, `takerSide` the taker's side. NORMAL: both sides trade the same
  // token; MINT (both buy) / MERGE (both sell): the maker's order is on the other token at scale - price.
  | { k: 'trade'; bookChannel: boolean; seq: bigint; fillId: string; takerToken: string; makerToken: string; takerSide: string; settlement: string; price: number; priceScale: number; size: number; sizeScale: number }
  | { k: 'other'; bookChannel: boolean };

/** One account-stream frame (our own orders and balances), decoded. `side` is 'BUY' | 'SELL' for a usable frame. */
export type MakerAccountMsg =
  | { k: 'broken' } // unreadable: the account view may have missed something (resync)
  | { k: 'subscribed'; account: boolean } // a subscription confirmed; `account`: it is the account-events subscription
  | { k: 'gap'; reason: string | null } // the venue says frames were lost (sequence reset, error asking to reconnect)
  | { k: 'fill'; seq: bigint; orderId: string; fillId: string; token: string; side: string; price: number; priceScale: number; size: number; sizeScale: number }
  | { k: 'order_accepted'; seq: bigint; orderId: string; token: string; side: string; price: number; priceScale: number; remaining: number; sizeScale: number }
  | { k: 'order_cancelled'; seq: bigint; orderId: string; token: string; side: string; price: number; priceScale: number; remaining: number; sizeScale: number; reason: string }
  | { k: 'order_rejected'; seq: bigint; orderId: string; token: string | null; code: string }
  // cash or positions changed outside our orders (mint, merge, redeem, deposit, withdraw): re-read the account.
  // `what` names the change (it appears in operator notes); `merged` is set when it is a merge settling.
  | { k: 'balance'; what: string; merged: { conditionId: string; size: number; sizeScale: number; batch: string | null } | null }
  | { k: 'other' };

// ── synthetic traffic (paper executor, simulator): normalized messages the venue writes in its own wire format ──

/** The order a synthetic account frame is about. `ref` is an attribution label (Agara: the order hash field). */
export interface SynthOrder { oid: string; ref: string; token: string; side: string; price: number; priceScale: number }

/** Sizes are wire integers in `sizeScale` (the producer rounds). */
export type SynthAccountMsg =
  | { k: 'order_accepted'; o: SynthOrder; remaining: number; sizeScale: number; tif: string }
  | { k: 'order_cancelled'; o: SynthOrder; remaining: number; sizeScale: number; reason: 'USER_CANCEL' | 'CANCEL_ALL' | 'EXPIRED' }
  | { k: 'fill'; o: SynthOrder; fillId: string; size: number; sizeScale: number }
  | { k: 'tokens_merged'; conditionId: string; size: number; sizeScale: number };

/** A full book snapshot of one token, levels as [price, size] wire integers, ascending by price. */
export interface SynthBook { token: string; seq: number; bids: [number, number][]; asks: [number, number][]; priceScale: number; sizeScale: number }

// ── the contract ─────────────────────────────────────────────────────────────────────────────

export interface MakerVenue {
  /** Connection names (Event.c) the maker reads. */
  readonly conns: {
    /** Does this connection carry market data (order books, trades)? */
    market(c: string): boolean;
    /** The venue's own account stream (our fills and order states). */
    account: string;
    /** The paper executor's and the simulator's synthetic account stream (logged instead of the venue's). */
    paperAccount: string;
    /** URL logged with the paper account stream's `open` event. */
    paperAccountUrl: string;
    /** The market connection a synthetic book frame is written on when no recorded frame named one yet. */
    defaultMarket: string;
  };
  /** One market-stream frame (Event.d of an `in` event on a market connection). Never throws. */
  decodeMarket(d: string): MakerMarketMsg;
  /** One account-stream frame (on `account` or `paperAccount`). Never throws. */
  decodeAccount(d: string): MakerAccountMsg;
  /**
   * Our own outgoing subscribe / unsubscribe frame on a market connection (Event.d of an `out` event): the book tokens
   * it adds or removes, or null when it is no such frame. Used by the reference machine src/core/machines/mid-printer.ts.
   * May throw on an unreadable frame (the edge wrote it, so that is a bug).
   */
  decodeSubscription(d: string): { op: 'subscribe' | 'unsubscribe'; tokens: string[] } | null;
  /** The synthetic account stream's subscription confirmation (decodes to {k:'subscribed', account: true}). */
  encodeSubscribed(): string;
  /** One synthetic account frame; `synthetic` marks paper-executor traffic in the log. */
  encodeAccount(m: SynthAccountMsg, seq: number, synthetic: boolean): string;
  /** One synthetic order-book snapshot frame (the simulator's machine-facing book). */
  encodeBook(b: SynthBook): string;
  /**
   * Simulator only, optional: the engine sequence and kind of a frame, so frames of one engine event can be put in the
   * order account -> trade -> book (src/mm/sim.ts bySequence). Absent: log order is kept.
   */
  sequenceOf?(c: string, d: string): { kind: 'book' | 'trade' | 'acct' | null; seq: string | null };
  /**
   * The live maker process's venue side (src/mm/run.ts). NOT wired yet: run.ts still builds Agara's pieces itself
   * (src/venue/agara.ts AgaraVenue, src/mm/edge/market.ts sockets, src/core/net/account.ts AccountStream, AGARA_*
   * credentials, the P&L checkpoint). `createEdge` is the shape a venue will supply when it is; its parts are exactly
   * what run.ts already hands to venue-neutral code: `writes` to LiveMmExecutor (src/mm/exec.ts VenueWrites), `reads`
   * to RestReads (src/mm/edge/reads.ts ReadSources), `getBook` to the REST book fallback, `merges` to LiveMmExecutor.
   */
  readonly edge?: {
    /** Free text: where the venue's maker edge lives today. */
    entry: string;
    /** The env variable names the edge reads (never values). */
    envVars: readonly string[];
    createEdge?(o: MakerEdgeOptions): MakerEdge;
  };
}

/** What a live maker process gets from the venue (see MakerVenue.edge). Not called by src/mm/run.ts yet. */
export interface MakerEdge {
  /** Order entry: place (one result per order, never resent on an unknown outcome), cancel by venue id, cancel-all, open orders. */
  writes: VenueWrites;
  /** Discovery and the account read (open orders, positions, cash together). */
  reads: ReadSources;
  /** An authoritative REST book in YES space (fallback when the stream book is unknown or silent). */
  getBook(marketId: string): Promise<{ bids: { price: number; size: number }[]; asks: { price: number; size: number }[] }>;
  /** Merge YES+NO pairs and poll the merge batch; absent = merges always answered failed. */
  merges?: { merge(conditionId: string, sharesMicro: bigint): Promise<unknown>; batch?(batchHash: string): Promise<unknown> };
  /** Open the market-data connections for these YES tokens (they log every frame on `conns.market` names), and the account stream. */
  subscribe(tokens: string[]): void;
  startAccountStream?(): void;
  /** The venue's realized P&L figure for the loss-stop ledger (src/ops/pnl.ts); absent = none (paper-like). */
  realizedPnl?(): Promise<unknown>;
  stop(): Promise<void>;
}

export interface MakerEdgeOptions {
  /** Log one event (the edge logs every frame and request before anything reads it). */
  emit: (e: EventInput) => void;
  /** Read-only (shadow / paper): the edge must not be able to write. */
  readOnly: boolean;
  /** Environment (credentials are read from here only, never logged). */
  env: Record<string, string | undefined>;
  configDir: string;
}

/** The maker section of the venue called `name` (default 'agara'); throws when the venue has none. */
export function makerVenue(name = 'agara'): MakerVenue {
  const a = getVenue(name);
  if (!a.maker) throw new Error(`venue ${JSON.stringify(name)} has no maker section (VenueAdapter.maker)`);
  return a.maker;
}

/** The venue name a maker boot config asks for (`cfg.mm.venue`), or null when it names none (that means Agara). */
export function bootVenueName(cfg: unknown): string | null {
  const v = (cfg as { mm?: { venue?: unknown } } | null | undefined)?.mm?.venue;
  return typeof v === 'string' && v !== '' ? v : null;
}
