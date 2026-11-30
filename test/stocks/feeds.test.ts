// 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decodeStockFeed, STOCK_CONN, STOCK_INSTRUMENTS, stockSockets } from '../../src/stocks/feeds.ts';

// Synthetic frames in each exchange's public wire shape.
const BINANCE = '{"stream":"nvdausdt@bookTicker","data":{"e":"bookTicker","u":1000000001,"s":"NVDAUSDT","ps":"NVDAUSDT","b":"150.10000","B":"200.00","a":"150.20000","A":"50.00","T":1700000001000,"E":1700000001000,"st":1}}';
const BYBIT = '{"topic":"orderbook.1.ZHIPUUSDT","ts":1700000002010,"type":"snapshot","data":{"s":"ZHIPUUSDT","b":[["40.10","40.00"]],"a":[["40.20","90.00"]],"u":1001,"seq":2002},"cts":1700000002000}';
const HL = '{"channel":"bbo","data":{"coin":"xyz:SKHY","time":1700000003000,"bbo":[{"px":"120.10","sz":"100.00","n":5},{"px":"120.2","sz":"90.00","n":3}]}}';

test('Binance bookTicker -> best bid/ask in exchange time, mapped to the venue symbol', () => {
  assert.deepEqual(decodeStockFeed(STOCK_CONN.binance, BINANCE), [{ sym: 'Equity.US.NVDA/USD', inst: 'NVDAUSDT', bid: 150.1, ask: 150.2, ts: 1700000001000 }]);
});

test('Bybit orderbook.1 -> best bid/ask in matching-engine time', () => {
  assert.deepEqual(decodeStockFeed(STOCK_CONN.bybit, BYBIT), [{ sym: 'Equity.HK.2513/HKD', inst: 'ZHIPUUSDT', bid: 40.1, ask: 40.2, ts: 1700000002000 }]);
  // a delta that empties one side carries only the other side
  const delta = '{"topic":"orderbook.1.ZHIPUUSDT","ts":2,"type":"delta","data":{"s":"ZHIPUUSDT","b":[["44.50","0"]],"a":[["44.57","3"]],"u":2,"seq":3},"cts":1}';
  assert.deepEqual(decodeStockFeed(STOCK_CONN.bybit, delta), [{ sym: 'Equity.HK.2513/HKD', inst: 'ZHIPUUSDT', ask: 44.57, ts: 1 }]);
});

test('Hyperliquid bbo and trades', () => {
  assert.deepEqual(decodeStockFeed(STOCK_CONN.hl, HL), [{ sym: 'Equity.US.SKHY/USD', inst: 'xyz:SKHY', bid: 120.1, ask: 120.2, ts: 1700000003000 }]);
  const one = '{"channel":"bbo","data":{"coin":"xyz:MINIMAX","time":5,"bbo":[null,{"px":"15.794","sz":"73.09","n":2}]}}';
  assert.deepEqual(decodeStockFeed(STOCK_CONN.hl, one), [{ sym: 'Equity.HK.0100/HKD', inst: 'xyz:MINIMAX', ask: 15.794, ts: 5 }]);
  const trades = '{"channel":"trades","data":[{"coin":"xyz:ZHIPU","side":"B","px":"44.55","sz":"1.2","time":7,"hash":"0x0","tid":1}]}';
  assert.deepEqual(decodeStockFeed(STOCK_CONN.hl, trades), [{ sym: 'Equity.HK.2513/HKD', inst: 'xyz:ZHIPU', last: 44.55, ts: 7 }]);
});

test('control frames, unknown connections and garbage decode to nothing', () => {
  for (const [c, d] of [
    [STOCK_CONN.bybit, '{"success":true,"ret_msg":"pong","conn_id":"x","req_id":"","op":"ping"}'],
    [STOCK_CONN.hl, '{"channel":"pong"}'],
    [STOCK_CONN.hl, '{"channel":"subscriptionResponse","data":{"method":"subscribe","subscription":{"type":"bbo","coin":"xyz:NVDA"}}}'],
    [STOCK_CONN.binance, '{"result":["nvdausdt@bookTicker"],"id":1}'],
    ['bybit', BYBIT], ['pyth', BINANCE], [STOCK_CONN.binance, 'not json'], [STOCK_CONN.hl, 'null'],
  ]) assert.deepEqual(decodeStockFeed(c, d), [], `${c} ${d}`);
});

test('an unmapped instrument keeps its own name as sym', () => {
  const d = BINANCE.replaceAll('NVDAUSDT', 'TSLAUSDT');
  assert.equal(decodeStockFeed(STOCK_CONN.binance, d)[0].sym, 'TSLAUSDT');
});

test('sockets: one connection per source, subscriptions logged on open', async () => {
  const sent: string[] = [], urls: string[] = [], events: any[] = [];
  class FakeWs {
    readyState = 0;
    #l: Record<string, ((ev: any) => void)[]> = {};
    constructor(url: string) { urls.push(url); setTimeout(() => { this.readyState = 1; for (const f of this.#l.open ?? []) f({}); }, 1); }
    addEventListener(t: string, f: (ev: any) => void) { (this.#l[t] ??= []).push(f); }
    send(d: string) { sent.push(d); }
    close() { this.readyState = 3; }
  }
  const socks = stockSockets({ emit: (e) => events.push(e), WebSocket: FakeWs as any, syms: ['Equity.HK.2513/HKD', 'Equity.JP.9984/JPY'] });
  assert.deepEqual(socks.map((s) => s.o.c), ['stk-binance', 'stk-bybit', 'stk-hl']);
  for (const s of socks) s.start();
  await new Promise((r) => setTimeout(r, 20));
  for (const s of socks) s.stop();
  assert.equal(urls[0], 'wss://fstream.binance.com/stream?streams=zhipuusdt@bookTicker');
  assert.deepEqual(sent, [
    '{"op":"subscribe","args":["orderbook.1.ZHIPUUSDT"]}',
    '{"method":"subscribe","subscription":{"type":"bbo","coin":"xyz:ZHIPU"}}',
    '{"method":"subscribe","subscription":{"type":"bbo","coin":"xyz:SOFTBANK"}}',
  ]);
  assert.deepEqual(events.filter((e) => e.k === 'out').map((e) => e.d), sent); // logged before sending
  assert.ok(Object.values(STOCK_INSTRUMENTS).every((m) => m.binance || m.bybit || m.hl));
});
