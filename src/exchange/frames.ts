// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
// WebSocket frame decoder for /trade/v1/market-stream and /trade/v1/account-stream.
// Ported from agara_sdk/streaming.py decode_frame, plus tokens_redeemed / collateral_* (which the SDK
// leaves as unknown frames). Unknown shapes become {type:'unknown'}.
// Prices/sizes are engine-native integers; scales travel with each frame.

import { INTERNAL_FAILURE, parsePublicFailure } from './errors.ts';
import type { PublicFailure } from './errors.ts';

type Obj = Record<string, any>;
export type WireSide = 'BUY' | 'SELL' | 'UNSPECIFIED';
export type SettlementMode = 'NORMAL' | 'MINT' | 'MERGE' | 'UNSPECIFIED';
export interface Level {
  price: number;
  size: number;
}

export type MarketFrame =
  | { type: 'orderbook_snapshot'; tokenId: string; sequence: bigint; bids: Level[]; asks: Level[]; tickSize: number; priceScale: number; sizeScale: number }
  | { type: 'orderbook_delta'; tokenId: string; sequence: bigint; bids: Level[]; asks: Level[]; priceScale: number; sizeScale: number } // size 0 removes the level
  | { type: 'best_quote'; tokenId: string; sequence: bigint; bid: Level | null; ask: Level | null; priceScale: number; sizeScale: number }
  | { type: 'market_created'; conditionId: string; sequence: bigint; numOutcomes: number; tickSize: number; priceScale: number; sizeScale: number; minPrice: number; maxPrice: number; crossMatchEnabled: boolean }
  | { type: 'market_halted' | 'market_resumed' | 'fee_policy_updated'; conditionId: string; sequence: bigint }
  | { type: 'outcome_proposed'; conditionId: string; sequence: bigint; proposedTokenId: string }
  | { type: 'market_resolved'; conditionId: string; sequence: bigint; winningTokenId: string }
  | { type: 'cross_match_toggled'; conditionId: string; sequence: bigint; enabled: boolean }
  | { type: 'trade'; conditionId: string; sequence: bigint; fillId: string; takerTokenId: string; makerTokenId: string; side: WireSide; price: number; size: number; priceScale: number; sizeScale: number; settlementMode: SettlementMode };

export type AccountEvent =
  | { type: 'fill'; sequence: bigint; role: 'TAKER' | 'MAKER'; fillId: string; orderId: string; orderHash: string; tokenId: string; side: WireSide; price: number; size: number; priceScale: number; sizeScale: number; settlementMode: SettlementMode; feeMicro: number }
  | { type: 'order_accepted'; sequence: bigint; orderId: string; orderHash: string; tokenId: string; side: WireSide; price: number; remainingSize: number; priceScale: number; sizeScale: number; tif: string }
  | { type: 'order_cancelled'; sequence: bigint; orderId: string; orderHash: string; tokenId: string; side: WireSide; price: number; remainingSize: number; priceScale: number; sizeScale: number; reason: string }
  // Router-originated: sequence is 0 (out of band) — dedupe by orderId.
  | { type: 'order_rejected'; sequence: bigint; orderId: string; orderHash: string | null; tokenId: string | null; failure: PublicFailure }
  | { type: 'tokens_minted' | 'tokens_merged'; sequence: bigint; conditionId: string; size: number; sizeScale: number; batchHash: string | null; batchIndex: number | null }
  | { type: 'tokens_redeemed'; sequence: bigint; conditionId: string; winningTokenId: string; losingTokenId: string; winningSharesRedeemed: bigint; losingSharesZeroed: bigint; payoutMicro: bigint; sizeScale: number; raw: Obj }
  | { type: 'collateral_deposited' | 'collateral_withdrawn'; sequence: bigint; raw: Obj };

export type ControlFrame =
  | { type: 'subscribed' | 'unsubscribed'; channel: string; tokenId: string | null; conditionId: string | null }
  // "lagged" or "stream_reset": discard local state for the subject; rebuild from the next update.
  | { type: 'sequence_reset'; channel: string; reason: string | null; tokenId: string | null; conditionId: string | null }
  | { type: 'heartbeat' | 'pong'; serverTime: string }
  | { type: 'error'; code: string; message: string; failure: PublicFailure | null; action: string; channel: string | null; tokenId: string | null; conditionId: string | null }
  | { type: 'subscription_list'; channels: Obj[] }
  | { type: 'unknown'; raw: Obj };

export type Frame = MarketFrame | AccountEvent | ControlFrame;

// Strict field readers: a known frame missing a required field throws, which the stream turns into
// a `decode_error` gap instead of fabricating zeros / "undefined" (SDK raises KeyError likewise).
function int(v: unknown): number {
  if (typeof v === 'number' && Number.isSafeInteger(v)) return v;
  if (typeof v === 'string' && /^-?\d+$/.test(v) && Number.isSafeInteger(Number(v))) return Number(v);
  throw new TypeError(`expected a safe integer, got ${typeof v === 'bigint' ? `${v} (beyond 2^53)` : JSON.stringify(v)}`);
}
function seq_(v: unknown): bigint {
  if (typeof v === 'bigint') return v;
  if (typeof v === 'number' && Number.isSafeInteger(v)) return BigInt(v);
  if (typeof v === 'string' && /^\d+$/.test(v)) return BigInt(v);
  throw new TypeError(`invalid sequence ${JSON.stringify(v)}`);
}
function s(v: unknown): string {
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'bigint') return String(v);
  throw new TypeError(`expected a string, got ${JSON.stringify(v)}`);
}
function e<T extends string>(v: unknown): T {
  if (typeof v !== 'string' || !v) throw new TypeError(`expected an enum string, got ${JSON.stringify(v)}`);
  return v as T;
}
const optS = (v: unknown): string | null => (v === null || v === undefined ? null : s(v));
const level = (x: unknown[]): Level => ({ price: int(x[0]), size: int(x[1]) });
const optLevel = (x: Obj | null | undefined): Level | null => (x ? { price: int(x.price), size: int(x.size) } : null);

/** JSON.parse that keeps integers beyond 2^53 exact (as bigint) so u64 sequences never collide. */
export function parseJsonLossless(text: string): any {
  return (JSON.parse as any)(text, (_k: string, v: unknown, ctx?: { source?: string }) =>
    typeof v === 'number' && !Number.isSafeInteger(v) && ctx?.source && /^-?\d+$/.test(ctx.source) ? BigInt(ctx.source) : v,
  );
}

function uintString(v: unknown, name: string): bigint {
  if (typeof v === 'bigint' && v >= 0n) return v;
  if (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0) return BigInt(v);
  if (typeof v === 'string' && /^(0|[1-9]\d*)$/.test(v)) return BigInt(v);
  throw new TypeError(`invalid ${name}`);
}

function batchProvenance(d: Obj): { batchHash: string | null; batchIndex: number | null } {
  const h = d.batch_hash;
  const i = d.batch_index;
  if ((h === undefined || h === null) && (i === undefined || i === null)) return { batchHash: null, batchIndex: null };
  if (typeof h !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(h) || !Number.isInteger(i) || i < 0 || i > 2 ** 32 - 1) throw new TypeError('invalid token event batch provenance');
  return { batchHash: h.toLowerCase(), batchIndex: i };
}

function decodeAccount(seq: bigint, d: Obj): AccountEvent | null {
  switch (d.kind) {
    case 'fill':
      return { type: 'fill', sequence: seq, role: e(d.role), fillId: s(d.fill_id), orderId: s(d.order_id), orderHash: s(d.order_hash), tokenId: s(d.token_id), side: e(d.side), price: int(d.price), size: int(d.size), priceScale: int(d.price_scale), sizeScale: int(d.size_scale), settlementMode: e(d.settlement_mode), feeMicro: int(d.fee_micro) };
    case 'order_accepted':
      return { type: 'order_accepted', sequence: seq, orderId: s(d.order_id), orderHash: s(d.order_hash), tokenId: s(d.token_id), side: e(d.side), price: int(d.price), remainingSize: int(d.remaining_size), priceScale: int(d.price_scale), sizeScale: int(d.size_scale), tif: e(d.tif) };
    case 'order_cancelled':
      return { type: 'order_cancelled', sequence: seq, orderId: s(d.order_id), orderHash: s(d.order_hash), tokenId: s(d.token_id), side: e(d.side), price: int(d.price), remainingSize: int(d.remaining_size), priceScale: int(d.price_scale), sizeScale: int(d.size_scale), reason: e(d.reason) };
    case 'order_rejected':
      return { type: 'order_rejected', sequence: seq, orderId: s(d.order_id), orderHash: optS(d.order_hash), tokenId: optS(d.token_id), failure: 'failure' in d ? parsePublicFailure(d.failure) : INTERNAL_FAILURE };
    case 'tokens_minted':
    case 'tokens_merged':
      return { type: d.kind, sequence: seq, conditionId: s(d.condition_id), size: int(d.size), sizeScale: int(d.size_scale), ...batchProvenance(d) };
    case 'tokens_redeemed': {
      const scale = d.size_scale;
      const winning = uintString(d.winning_shares_redeemed, 'winning_shares_redeemed');
      const losing = uintString(d.losing_shares_zeroed, 'losing_shares_zeroed');
      const payout = uintString(d.payout_micro, 'payout_micro');
      if (!Number.isInteger(scale) || scale <= 0 || typeof d.condition_id !== 'string' || d.winning_token_id === d.losing_token_id) throw new TypeError('invalid tokens_redeemed');
      // invariant: payout * size_scale == winning * 1e6
      if (payout * BigInt(scale) !== winning * 1_000_000n) throw new TypeError('tokens_redeemed payout does not match winning shares');
      return { type: 'tokens_redeemed', sequence: seq, conditionId: d.condition_id, winningTokenId: s(d.winning_token_id), losingTokenId: s(d.losing_token_id), winningSharesRedeemed: winning, losingSharesZeroed: losing, payoutMicro: payout, sizeScale: scale, raw: d };
    }
    case 'collateral_deposited':
    case 'collateral_withdrawn':
      return { type: d.kind, sequence: seq, raw: d };
    default:
      return null;
  }
}

function decodeUpdate(raw: Obj): Frame {
  const channel = raw.channel;
  if (raw.sequence === undefined) throw new TypeError('update without sequence');
  const seq = seq_(raw.sequence);
  const d: Obj = raw.data ?? {};
  if (typeof d !== 'object' || d === null) throw new TypeError('update data is not an object');
  switch (channel) {
    case 'orderbook': {
      const bids = (d.bids ?? []).map(level);
      const asks = (d.asks ?? []).map(level);
      if (d.kind === 'snapshot') return { type: 'orderbook_snapshot', tokenId: s(raw.token_id), sequence: seq, bids, asks, tickSize: int(d.tick_size), priceScale: int(d.price_scale), sizeScale: int(d.size_scale) };
      if (d.kind === 'delta') return { type: 'orderbook_delta', tokenId: s(raw.token_id), sequence: seq, bids, asks, priceScale: int(d.price_scale), sizeScale: int(d.size_scale) };
      return { type: 'unknown', raw };
    }
    case 'best_quote':
      return { type: 'best_quote', tokenId: s(raw.token_id), sequence: seq, bid: optLevel(d.bid), ask: optLevel(d.ask), priceScale: int(d.price_scale), sizeScale: int(d.size_scale) };
    case 'market_status': {
      const cid = s(raw.condition_id);
      switch (d.kind) {
        case 'market_created':
          return { type: 'market_created', conditionId: cid, sequence: seq, numOutcomes: int(d.num_outcomes), tickSize: int(d.tick_size), priceScale: int(d.price_scale), sizeScale: int(d.size_scale), minPrice: int(d.min_price), maxPrice: int(d.max_price), crossMatchEnabled: d.cross_match_enabled === true };
        case 'market_halted':
        case 'market_resumed':
        case 'fee_policy_updated':
          return { type: d.kind, conditionId: cid, sequence: seq };
        case 'outcome_proposed':
          return { type: 'outcome_proposed', conditionId: cid, sequence: seq, proposedTokenId: s(d.proposed_token_id) };
        case 'market_resolved':
          return { type: 'market_resolved', conditionId: cid, sequence: seq, winningTokenId: s(d.winning_token_id) };
        case 'cross_match_toggled':
          return { type: 'cross_match_toggled', conditionId: cid, sequence: seq, enabled: d.enabled === true };
        default:
          return { type: 'unknown', raw };
      }
    }
    case 'trades':
      if (d.kind !== 'trade') return { type: 'unknown', raw };
      return { type: 'trade', conditionId: s(raw.condition_id), sequence: seq, fillId: s(d.fill_id), takerTokenId: s(d.taker_token_id), makerTokenId: s(d.maker_token_id), side: e(d.side), price: int(d.price), size: int(d.size), priceScale: int(d.price_scale), sizeScale: int(d.size_scale), settlementMode: e(d.settlement_mode) };
    case 'account_events':
      return decodeAccount(seq, d) ?? { type: 'unknown', raw };
    default:
      return { type: 'unknown', raw };
  }
}

/** Decode one parsed server frame. Throws only on a malformed known frame (caller treats as a gap). */
export function decodeFrame(raw: Obj): Frame {
  switch (raw.op) {
    case 'update':
      return decodeUpdate(raw);
    case 'subscribed':
    case 'unsubscribed':
      return { type: raw.op, channel: s(raw.channel), tokenId: optS(raw.token_id), conditionId: optS(raw.condition_id) };
    case 'sequence_reset':
      return { type: 'sequence_reset', channel: s(raw.channel), reason: optS(raw.reason), tokenId: optS(raw.token_id), conditionId: optS(raw.condition_id) };
    case 'heartbeat':
    case 'pong':
      return { type: raw.op, serverTime: s(raw.server_time) };
    case 'error': {
      const failure = raw.failure !== undefined && raw.failure !== null ? parsePublicFailure(raw.failure) : null;
      return {
        type: 'error',
        code: failure ? failure.code : String(raw.code ?? 'stream_error'),
        message: failure ? (failure.detail ?? failure.title) : String(raw.message ?? 'Stream error'),
        failure,
        action: String(raw.action ?? 'none'),
        channel: optS(raw.channel),
        tokenId: optS(raw.token_id),
        conditionId: optS(raw.condition_id),
      };
    }
    case 'subscription_list':
      return { type: 'subscription_list', channels: Array.isArray(raw.channels) ? raw.channels : [] };
    default:
      return { type: 'unknown', raw };
  }
}

export function isAccountEvent(f: Frame): f is AccountEvent {
  return ['fill', 'order_accepted', 'order_cancelled', 'order_rejected', 'tokens_minted', 'tokens_merged', 'tokens_redeemed', 'collateral_deposited', 'collateral_withdrawn'].includes(f.type);
}
