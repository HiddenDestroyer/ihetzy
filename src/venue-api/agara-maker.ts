// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
// Agara's maker section (VenueAdapter.maker, contract in ./maker.ts). The decoding rules are the ones src/mm used to
// apply itself (MOVED here, not changed): src/mm/state.ts mkt() / acct(), src/mm/simlib/books.ts onMkt() / onAcct(),
// src/mm/exec.ts PaperMmExecutor.observe(), src/mm/sim.ts seqKind(), src/core/machines/mid-printer.ts. The synthetic
// frames are the exact strings src/mm/simlib/venue.ts, src/mm/sim.ts and PaperMmExecutor wrote before, so paper and
// simulator logs keep their bytes.
//
// Frames: src/exchange/frames.ts decodeFrame over parseJsonLossless (integers beyond 2^53 kept exact).
// Connections: agara-mkt-<n> (market sockets, src/mm/edge/market.ts), agara-acct (account stream), paper-acct (the paper
// executor's and the simulator's synthetic account stream).

import { decodeFrame, parseJsonLossless } from '../exchange/frames.ts';
import type { Frame } from '../exchange/frames.ts';
import type { MakerAccountMsg, MakerMarketMsg, MakerVenue, SynthAccountMsg, SynthBook } from './maker.ts';

const ACCT = 'agara-acct';
const PAPER = 'paper-acct';
const SEQ_RE = /"sequence":(\d+)/;

function decodeMarket(d: string): MakerMarketMsg {
  let raw: any;
  try { raw = parseJsonLossless(d); } catch { return { k: 'broken', bookChannel: true }; }
  // The same sockets carry the public trades channel: only order-book frames (or frames naming no channel) say
  // anything about a book (a trade frame must never be read as a book change).
  const channel = typeof raw?.channel === 'string' ? raw.channel : null;
  const bookChannel = channel === null || channel === 'orderbook';
  let f: Frame;
  try { f = decodeFrame(raw); } catch { return { k: 'broken', bookChannel }; }
  if (f.type === 'sequence_reset') return { k: 'reset', bookChannel, cause: 'sequence_reset', token: f.tokenId, condition: f.conditionId };
  if (f.type === 'error' && f.action === 'reconnect') return { k: 'reset', bookChannel, cause: 'reconnect', token: f.tokenId, condition: f.conditionId };
  if (f.type === 'orderbook_snapshot' || f.type === 'orderbook_delta') {
    return { k: 'book', bookChannel, snapshot: f.type === 'orderbook_snapshot', token: f.tokenId, seq: f.sequence, bids: f.bids, asks: f.asks, priceScale: f.priceScale, sizeScale: f.sizeScale };
  }
  if (f.type === 'trade') {
    return { k: 'trade', bookChannel, seq: f.sequence, fillId: f.fillId, takerToken: f.takerTokenId, makerToken: f.makerTokenId, takerSide: f.side, settlement: f.settlementMode, price: f.price, priceScale: f.priceScale, size: f.size, sizeScale: f.sizeScale };
  }
  return { k: 'other', bookChannel };
}

function decodeAccount(d: string): MakerAccountMsg {
  let f: Frame;
  try { f = decodeFrame(parseJsonLossless(d)); } catch { return { k: 'broken' }; }
  switch (f.type) {
    case 'subscribed': return { k: 'subscribed', account: f.channel === 'account_events' };
    case 'sequence_reset': return { k: 'gap', reason: f.reason };
    case 'error': return f.action === 'reconnect' ? { k: 'gap', reason: f.code } : { k: 'other' };
    case 'fill': return { k: 'fill', seq: f.sequence, orderId: f.orderId, fillId: f.fillId, token: f.tokenId, side: f.side, price: f.price, priceScale: f.priceScale, size: f.size, sizeScale: f.sizeScale };
    case 'order_accepted': return { k: 'order_accepted', seq: f.sequence, orderId: f.orderId, token: f.tokenId, side: f.side, price: f.price, priceScale: f.priceScale, remaining: f.remainingSize, sizeScale: f.sizeScale };
    case 'order_cancelled': return { k: 'order_cancelled', seq: f.sequence, orderId: f.orderId, token: f.tokenId, side: f.side, price: f.price, priceScale: f.priceScale, remaining: f.remainingSize, sizeScale: f.sizeScale, reason: f.reason };
    case 'order_rejected': return { k: 'order_rejected', seq: f.sequence, orderId: f.orderId, token: f.tokenId, code: f.failure.code };
    case 'tokens_minted': case 'tokens_merged':
      return { k: 'balance', what: f.type, merged: f.type === 'tokens_merged' ? { conditionId: f.conditionId, size: f.size, sizeScale: f.sizeScale, batch: f.batchHash } : null };
    case 'tokens_redeemed': case 'collateral_deposited': case 'collateral_withdrawn':
      return { k: 'balance', what: f.type, merged: null };
    default:
      return { k: 'other' };
  }
}

function encodeAccount(m: SynthAccountMsg, seq: number, synthetic: boolean): string {
  let data: Record<string, unknown>;
  if (m.k === 'tokens_merged') data = { kind: 'tokens_merged', condition_id: m.conditionId, size: m.size, size_scale: m.sizeScale };
  else {
    const o = m.o;
    const extra = m.k === 'order_accepted' ? { remaining_size: m.remaining, tif: m.tif }
      : m.k === 'order_cancelled' ? { remaining_size: m.remaining, reason: m.reason }
      : { role: 'MAKER', fill_id: m.fillId, size: m.size, settlement_mode: 'NORMAL', fee_micro: 0 };
    data = { kind: m.k, order_id: o.oid, order_hash: o.ref, token_id: o.token, side: o.side, price: o.price, price_scale: o.priceScale, size_scale: m.sizeScale, ...extra };
  }
  return JSON.stringify({ op: 'update', channel: 'account_events', sequence: seq, data, ...(synthetic ? { synthetic: true } : {}) });
}

function encodeBook(b: SynthBook): string {
  const data = { kind: 'snapshot', bids: b.bids, asks: b.asks, tick_size: 1, price_scale: b.priceScale, size_scale: b.sizeScale };
  return JSON.stringify({ op: 'update', channel: 'orderbook', token_id: b.token, sequence: b.seq, data });
}

export const AGARA_MAKER: MakerVenue = {
  conns: { market: (c) => c.startsWith('agara-mkt'), account: ACCT, paperAccount: PAPER, paperAccountUrl: 'paper://account-stream', defaultMarket: 'agara-mkt-0' },
  decodeMarket,
  decodeAccount,
  decodeSubscription(d) {
    const f = JSON.parse(d);
    const tokens: string[] = [];
    for (const ch of f.channels ?? []) if (ch.name === 'orderbook') tokens.push(ch.token_id);
    return f.op === 'subscribe' || f.op === 'unsubscribe' ? { op: f.op, tokens } : null;
  },
  encodeSubscribed: () => JSON.stringify({ op: 'subscribed', channel: 'account_events', synthetic: true }),
  encodeAccount,
  encodeBook,
  // Book, trade and account frames of one engine event share one `sequence` (src/mm/sim.ts header).
  sequenceOf(c, d) {
    const acct = c === ACCT || c === PAPER;
    if (!acct && !c.startsWith('agara-mkt')) return { kind: null, seq: null };
    const kind = acct ? (d.includes('"channel":"account_events"') ? 'acct' : null) : d.includes('"channel":"orderbook"') ? 'book' : d.includes('"channel":"trades"') ? 'trade' : null;
    if (!kind) return { kind: null, seq: null };
    const seq = SEQ_RE.exec(d)?.[1] ?? null;
    return { kind, seq: seq && seq !== '0' ? seq : null };
  },
  edge: {
    entry: 'src/mm/run.ts (builds src/venue/agara.ts AgaraVenue, src/mm/edge/market.ts MarketBooks and src/core/net/account.ts AccountStream itself)',
    envVars: ['AGARA_VENUE', 'AGARA_ORDER_ROUTE', 'AGARA_PAT', 'AGARA_PRIVATE_KEY', 'AGARA_DEPOSIT_WALLET'],
  },
};
