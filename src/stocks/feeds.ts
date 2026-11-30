// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
// Fast prices for the venue's STOCK Up/Down cycles. The cycles settle on the venue's Pyth relay, which prints once
// per second. These sockets carry crypto-venue perpetuals on the same stocks, public and unauthenticated, each on its own logged connection:
//   stk-binance  Binance USD-M TradFi perps, bookTicker (every best bid/ask change, exchange time T)
//   stk-bybit    Bybit linear stock perps, orderbook.1 (best bid/ask, matching-engine time cts)
//   stk-hl       Hyperliquid HIP-3 "xyz" equity perps, bbo (best bid/ask per block, block time)
// Prices are in USD(T) per share (one share per contract), NOT in the relay's currency: a consumer converts with a
// running ratio to the relay (HKD is pegged; JPY, CNY, KRW move) and uses the perp for CHANGES, not levels.
// Frames are logged verbatim by LoggedSocket; decodeStockFeed is the pure decoder a state machine or replay uses.
import type { Conn } from '../core/events.ts';
import { LoggedSocket, type Emit, type WsCtor } from '../core/net/ws.ts';

export type StockVenue = 'binance' | 'bybit' | 'hl';
export const STOCK_CONN: Record<StockVenue, Conn> = { binance: 'stk-binance', bybit: 'stk-bybit', hl: 'stk-hl' };

/**
 * Venue Pyth symbol -> instrument per source. `proxy` marks an instrument on a different listing (an ADR traded in
 * New York for a Taipei share): correlated, not the same price. Missing = the source had no instrument when the
 * table was built (checked against Binance /fapi/v1/exchangeInfo, Bybit /v5/market/instruments-info, Hyperliquid meta
 * dex=xyz); re-check before relying on it.
 */
export const STOCK_INSTRUMENTS: Record<string, { binance?: string; bybit?: string; hl?: string; proxy?: boolean }> = {
  'Equity.HK.2513/HKD': { binance: 'ZHIPUUSDT', bybit: 'ZHIPUUSDT', hl: 'xyz:ZHIPU' }, // Z.ai (Knowledge Atlas)
  'Equity.HK.0100/HKD': { binance: 'MINIMAXUSDT', bybit: 'MINIMAXUSDT', hl: 'xyz:MINIMAX' },
  'Equity.HK.9992/HKD': { binance: 'POPMARTUSDT', bybit: 'POPMARTUSDT' },
  'Equity.CN.688836/CNY': { binance: 'UNITREEUSDT', bybit: 'UNITREEUSDT', hl: 'xyz:UNITREE' },
  'Equity.KR.005930/KRW': { binance: 'SAMSUNGUSDT', bybit: 'SAMSUNGUSDT', hl: 'xyz:SMSN' },
  'Equity.JP.9984/JPY': { hl: 'xyz:SOFTBANK' },
  'Equity.TW.2330/TWD': { binance: 'TSMUSDT', bybit: 'TSMUSDT', hl: 'xyz:TSM', proxy: true }, // TSM ADR = 5 shares of 2330
  'Equity.US.NVDA/USD': { binance: 'NVDAUSDT', bybit: 'NVDAUSDT', hl: 'xyz:NVDA' },
  'Equity.US.SKHY/USD': { binance: 'SKHYUSDT', bybit: 'SKHYUSDT', hl: 'xyz:SKHY' },
  'Equity.US.AAPL/USD': { binance: 'AAPLUSDT', bybit: 'AAPLUSDT', hl: 'xyz:AAPL' },
  // No perp anywhere we checked: Equity.HK.9888/HKD (Baidu), Equity.JP.7974/JPY (Nintendo), Equity.TW.2317/TWD (Foxconn),
  // Equity.TW.2454/TWD (MediaTek), Equity.US.GRAB/USD (Grab).
};

const BY_INST = new Map<string, string>(); // `${venue}:${instrument}` -> Pyth symbol
for (const [sym, m] of Object.entries(STOCK_INSTRUMENTS)) for (const v of ['binance', 'bybit', 'hl'] as const) if (m[v]) BY_INST.set(`${v}:${m[v]}`, sym);

export interface StockQuote {
  sym: string; // the venue's Pyth symbol when mapped, else the source instrument
  inst: string; // source instrument, e.g. "ZHIPUUSDT", "xyz:ZHIPU"
  bid?: number;
  ask?: number;
  last?: number;
  ts?: number; // the source's own timestamp, ms since epoch
}

const venueOf = (c: Conn): StockVenue | undefined => (Object.entries(STOCK_CONN).find(([, v]) => v === c)?.[0] as StockVenue | undefined);
const num = (x: unknown): number | undefined => { const n = Number(x); return x !== undefined && x !== null && x !== '' && Number.isFinite(n) && n > 0 ? n : undefined; };
const quote = (v: StockVenue, inst: string, q: Omit<StockQuote, 'sym' | 'inst'>): StockQuote => {
  const out: StockQuote = { sym: BY_INST.get(`${v}:${inst}`) ?? inst, inst };
  for (const k of ['bid', 'ask', 'last', 'ts'] as const) if (q[k] !== undefined) out[k] = q[k];
  return out;
};

/**
 * Pure decoder for one logged frame of a stock-feed connection. Unknown connections, control frames (subscription
 * acks, pongs) and malformed frames give []. Bybit deltas carry only the side that changed (a size-0 level = that side
 * is empty): the consumer keeps the last bid and ask per instrument.
 */
export function decodeStockFeed(conn: Conn, raw: string): StockQuote[] {
  const v = venueOf(conn);
  if (!v) return [];
  let m: any;
  try { m = JSON.parse(raw); } catch { return []; }
  if (!m || typeof m !== 'object') return [];
  if (v === 'binance') {
    const d = m.data ?? m; // combined stream {stream, data} or raw stream
    if (d?.e !== 'bookTicker' || typeof d.s !== 'string') return [];
    return [quote(v, d.s, { bid: num(d.b), ask: num(d.a), ts: num(d.T) ?? num(d.E) })];
  }
  if (v === 'bybit') {
    const topic = String(m.topic ?? '');
    if (!topic.startsWith('orderbook.') || !m.data || typeof m.data.s !== 'string') return [];
    const side = (l: unknown) => { const x = Array.isArray(l) ? l[0] : undefined; return Array.isArray(x) && num(x[1]) ? num(x[0]) : undefined; };
    return [quote(v, m.data.s, { bid: side(m.data.b), ask: side(m.data.a), ts: num(m.cts) ?? num(m.ts) })];
  }
  // hl
  if (m.channel === 'bbo' && m.data && typeof m.data.coin === 'string' && Array.isArray(m.data.bbo)) {
    const [b, a] = m.data.bbo;
    return [quote(v, m.data.coin, { bid: num(b?.px), ask: num(a?.px), ts: num(m.data.time) })];
  }
  if (m.channel === 'trades' && Array.isArray(m.data)) {
    return m.data.filter((x: any) => typeof x?.coin === 'string').map((x: any) => quote(v, x.coin, { last: num(x.px), ts: num(x.time) }));
  }
  return [];
}

export interface StockFeedOptions {
  emit: Emit;
  WebSocket?: WsCtor;
  syms?: string[]; // venue Pyth symbols to follow (default: every mapped symbol)
  venues?: StockVenue[]; // default: all three
}

/** The logged sockets (not started) for the requested symbols; one connection per source. */
export function stockSockets(o: StockFeedOptions): LoggedSocket[] {
  const syms = o.syms ?? Object.keys(STOCK_INSTRUMENTS);
  const insts = (v: StockVenue) => [...new Set(syms.map((s) => STOCK_INSTRUMENTS[s]?.[v]).filter((x): x is string => !!x))];
  const out: LoggedSocket[] = [];
  for (const v of o.venues ?? ['binance', 'bybit', 'hl'] as StockVenue[]) {
    const list = insts(v);
    if (!list.length) continue;
    if (v === 'binance') {
      out.push(new LoggedSocket({
        c: STOCK_CONN.binance, emit: o.emit, WebSocket: o.WebSocket,
        url: `wss://fstream.binance.com/stream?streams=${list.map((s) => `${s.toLowerCase()}@bookTicker`).join('/')}`,
        ping: '{"method":"LIST_SUBSCRIPTIONS","id":1}', pingMs: 60_000, silenceMs: 90_000, // quiet perps off-hours
      }));
    } else if (v === 'bybit') {
      const sock: LoggedSocket = new LoggedSocket({
        c: STOCK_CONN.bybit, url: 'wss://stream.bybit.com/v5/public/linear', emit: o.emit, WebSocket: o.WebSocket,
        ping: '{"op":"ping"}', pingMs: 20_000, silenceMs: 30_000,
        onOpen: () => { for (let i = 0; i < list.length; i += 10) sock.send(JSON.stringify({ op: 'subscribe', args: list.slice(i, i + 10).map((s) => `orderbook.1.${s}`) })); },
      });
      out.push(sock);
    } else {
      const sock: LoggedSocket = new LoggedSocket({
        c: STOCK_CONN.hl, url: 'wss://api.hyperliquid.xyz/ws', emit: o.emit, WebSocket: o.WebSocket,
        ping: '{"method":"ping"}', pingMs: 30_000, silenceMs: 70_000, // the server drops a socket silent for 60 s
        onOpen: () => { for (const coin of list) sock.send(JSON.stringify({ method: 'subscribe', subscription: { type: 'bbo', coin } })); },
      });
      out.push(sock);
    }
  }
  return out;
}
