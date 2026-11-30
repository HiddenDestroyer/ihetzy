// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Event } from '../../src/core/events.ts';
import { Decoder, State, STOCK_LEADS, type Update } from '../../src/sm/state.ts';
import { LegacyAdapter } from '../../src/sm/legacy.ts';
import { Phi, invPhi } from '../../src/sm/math.ts';

let n = 0;
const ev = (t: number, e: any): Event => ({ n: ++n, t, ...e });

test('decode: real Agara market and account frames, Pyth payload, Bybit top of book', () => {
  const d = new Decoder();
  // frame samples from test/exchange/stream.test.ts
  const snap = d.decode(ev(1, { k: 'in', c: 'agara-mkt-0', d: JSON.stringify({ op: 'update', channel: 'orderbook', token_id: '7', sequence: '12', data: { kind: 'snapshot', bids: [['450', '1000']], asks: [[460, 5]], tick_size: 10, price_scale: 1000, size_scale: 1000 } }) }));
  assert.deepEqual(snap, [{ t: 1, u: 'book', token: '7', snap: true, bids: [[45, 1]], asks: [[46, 0.005]] }]);
  const fillFrame = (hash: string, id: string) => JSON.stringify({ op: 'update', channel: 'account_events', sequence: 100, data: { kind: 'fill', role: 'MAKER', fill_id: id, order_id: 'o', order_hash: hash, token_id: '7', side: 'BUY', price: 450, size: 1000, price_scale: 1000, size_scale: 1000, settlement_mode: 'MINT', fee_micro: 0 } });
  // shared account: a fill of an order we did not send (another process's) is not ours and becomes nothing
  assert.deepEqual(d.decode(ev(2, { k: 'in', c: 'agara-acct', d: fillFrame('0xMAKER', 'f0') })), []);
  // our order: its hash is learned from our own logged placement body, so the fill is ours even before the ack
  assert.deepEqual(d.decode(ev(2, { k: 'req', id: 9, m: 'POST', u: 'https://x/order/v1/orders/signed', cid: 'k1', d: JSON.stringify({ order_hash: '0xABC', signature: '[REDACTED]' }) })), [{ t: 2, u: 'hash', cid: 'k1', hash: '0xabc' }]);
  const fill = d.decode(ev(2, { k: 'in', c: 'agara-acct', d: fillFrame('0xabc', 'f') }));
  assert.deepEqual(fill, [{ t: 2, u: 'fill', cid: 'k1', oid: 'o', fillId: 'f', token: '7', side: 'BUY', price: 45, size: 1, fee: 0 }]);
  const rej = d.decode(ev(3, { k: 'in', c: 'agara-acct', d: JSON.stringify({ op: 'update', channel: 'account_events', sequence: 0, data: { kind: 'order_rejected', order_id: 'o', failure: { code: 'post_only_would_cross', title: 'x', recovery: { strategy: 'none' } } } }) }));
  assert.deepEqual(rej, [{ t: 3, u: 'rejected', cid: 'k1', oid: 'o', reason: 'post_only_would_cross' }]); // by venue id, learned from the fill
  assert.deepEqual(d.decode(ev(3, { k: 'in', c: 'agara-acct', d: JSON.stringify({ op: 'update', channel: 'account_events', sequence: 0, data: { kind: 'order_rejected', order_id: 'other', failure: { code: 'x', title: 'x', recovery: { strategy: 'none' } } } }) })), []);
  const reset = d.decode(ev(4, { k: 'in', c: 'agara-mkt-0', d: JSON.stringify({ op: 'sequence_reset', channel: 'orderbook', reason: 'lagged', token_id: '7' }) }));
  assert.deepEqual(reset, [{ t: 4, u: 'gap', src: 'agara', token: '7' }]);
  // Pyth sample from test/exchange/parsing.test.ts
  const px = d.decode(ev(5, { k: 'in', c: 'pyth', d: JSON.stringify({ parsed: [{ id: 'Crypto.BTC/USD', price: { price: '10123456789', expo: -8, publish_time_ms: 1000 } }] }) }));
  assert.equal(px.length, 1);
  assert.deepEqual({ ...px[0], p: Math.round((px[0] as any).p * 1e8) }, { t: 5, u: 'px', sym: 'Crypto.BTC/USD', p: 10123456789, pt: 1000 });
  const by = d.decode(ev(6, { k: 'in', c: 'bybit', d: JSON.stringify({ topic: 'orderbook.1.BTCUSDT', type: 'snapshot', ts: 6, data: { s: 'BTCUSDT', b: [['100.5', '2']], a: [['100.6', '1']] } }) }));
  assert.deepEqual(by, [{ t: 6, u: 'bybit', sym: 'BTCUSDT', b: 100.5, a: 100.6 }]);
  assert.deepEqual(d.decode(ev(7, { k: 'in', c: 'bybit', d: JSON.stringify({ topic: 'orderbook.1.BTCUSDT', type: 'delta', data: { s: 'BTCUSDT', b: [['100.5', '3']], a: [] } }) })), [{ t: 7, u: 'tick', sym: 'BTCUSDT' }]); // top unchanged: liveness only
  assert.deepEqual(d.decode(ev(8, { k: 'in', c: 'bybit', d: 'not json' })), [{ t: 8, u: 'gap', src: 'bybit' }]);
  assert.deepEqual(d.decode(ev(9, { k: 'close', c: 'agara-mkt-0' })), [{ t: 9, u: 'conn', src: 'agara', up: false }]);
});

test('decode: market discovery response and order placement response', () => {
  const d = new Decoder();
  const market = { condition_id: '0xc', state: 'RESOLVED', resolution_outcome: 'Up', resolution: { reference_value: '68943.5' }, outcomes: [{ index: 0, token_id: 'Y' }, { index: 1, token_id: 'N' }], display: { reference_at: '2026-11-13T15:00:00Z', observe_at: '2026-11-13T15:05:00Z', pyth_pro_symbol: 'Crypto.BTC/USD' } };
  assert.deepEqual(d.decode(ev(1, { k: 'req', id: 1, m: 'GET', u: 'https://app.agara.xyz/api/v1/events/btc-5m' })), []);
  const ups = d.decode(ev(2, { k: 'res', id: 1, s: 200, ms: 20, d: JSON.stringify({ markets: [market] }) }));
  assert.deepEqual(ups.map((u) => u.u), ['cycle', 'ref', 'result']);
  assert.deepEqual(ups[0], { t: 2, u: 'cycle', cond: '0xc', up: 'Y', down: 'N', series: 'btc-5m', sym: 'Crypto.BTC/USD', refAt: Date.parse('2026-11-13T15:00:00Z'), obsAt: Date.parse('2026-11-13T15:05:00Z') });
  d.decode(ev(3, { k: 'act', a: { type: 'place', cid: 'm1', market: '0xc', token: 'Y', side: 'BUY', price: 40, size: 5, tif: 'FAK', tag: 't' } }));
  d.decode(ev(4, { k: 'req', id: 2, m: 'POST', u: 'https://app.agara.xyz/order/v1/orders', d: '{}' }));
  assert.deepEqual(d.decode(ev(5, { k: 'res', id: 2, s: 202, ms: 14, d: JSON.stringify({ order_id: 'uuid-1' }) })), [{ t: 5, u: 'ack', cid: 'm1', oid: 'uuid-1', status: 'OPEN', terminal: false }]);
});

const cyc = (t = 0): Update => ({ t, u: 'cycle', cond: 'C', up: 'U', down: 'D', series: 's', sym: 'Crypto.BTC/USD', refAt: 10_000, obsAt: 310_000 });

test('book maintenance: snapshot, delta removal, Down-token levels in Up space, gap', () => {
  const st = new State();
  st.apply(cyc());
  st.apply({ t: 1, u: 'book', token: 'U', snap: true, bids: [[40, 10], [39, 5]], asks: [[42, 3]] });
  assert.deepEqual([st.bestBid('C'), st.bestAsk('C'), st.mid('C')], [[40, 10], [42, 3], 41]);
  st.apply({ t: 2, u: 'book', token: 'U', snap: false, bids: [[40, 0]], asks: [[41, 2]] });
  assert.deepEqual([st.bestBid('C'), st.bestAsk('C')], [[39, 5], [41, 2]]);
  st.apply({ t: 3, u: 'book', token: 'D', snap: false, bids: [[58, 7]], asks: [[62, 1]] }); // Down bid 58 = Up ask 42, Down ask 62 = Up bid 38
  assert.deepEqual(st.levels('C', 'asks'), [[41, 2], [42, 7]]);
  assert.deepEqual(st.levels('C', 'bids'), [[39, 5], [38, 1]]);
  assert.equal(st.cycles.get('C')!.firstBookT, 1);
  st.apply({ t: 4, u: 'gap', src: 'agara', token: 'U' });
  assert.equal(st.books.get('C')!.known, false);
  assert.equal(st.bestBid('C'), null);
  st.apply({ t: 5, u: 'gap', src: 'bybit' });
  assert.equal(st.blind('bybit', 5), true);
  st.apply({ t: 6, u: 'conn', src: 'bybit', up: true });
  assert.equal(st.blind('bybit', 400), true); // grace after reconnect
  assert.equal(st.blind('bybit', 506), false);
});

test('prices: realised vol window, basis EMA, reference from the relay print, settlement and cash', () => {
  const st = new State({ volN: 5, volH: 1, volMin: 2, basisAlpha: 0.5 });
  st.apply(cyc());
  st.apply({ t: 0, u: 'bybit', sym: 'BTCUSDT', b: 99, a: 101 });
  for (let i = 0; i < 12; i++) st.apply({ t: 9000 + i * 1000 + 20, u: 'px', sym: 'Crypto.BTC/USD', p: 100 * (i % 2 ? 1.01 : 1), pt: 9000 + i * 1000 });
  const last = st.pxLast('Crypto.BTC/USD')!;
  assert.ok(Math.abs(last.sig - Math.abs(Math.log(1.01))) < 1e-12); // every 1-print return is +-ln(1.01) over 1 s
  assert.equal(st.cycles.get('C')!.ref, 101); // print with publish time == reference_at (10_000) is the 2nd
  assert.equal(st.cycles.get('C')!.refT, 10_020);
  st.apply({ t: 30_000, u: 'px', sym: 'Crypto.BTC/USD', p: 1, pt: 15_000 }); // older publish time: ignored
  assert.equal(st.pxLast('Crypto.BTC/USD')!.pt, 20_000);
  st.apply({ t: 20, u: 'sent', a: { type: 'place', cid: 'a', market: 'C', token: 'D', side: 'BUY', price: 30, size: 10, tif: 'FAK', tag: 'x' } });
  assert.equal(st.busy('C'), true);
  st.apply({ t: 30, u: 'fill', cid: 'a', token: 'D', side: 'BUY', price: 30, size: 10, fee: 0 });
  assert.equal(st.busy('C'), false);
  assert.equal(st.cost.get('C'), 3);
  st.apply({ t: 400_000, u: 'result', cond: 'C', outcome: 'Down' });
  assert.equal(st.realized.get('C'), 7);
  assert.equal(st.cash, 7);
});

test('legacy rows map to the same updates; ids restart with the recorder', () => {
  const a = new LegacyAdapter();
  const mkt = { t: 1, k: 'mkt', i: 1, slug: 'x', series: 'btc', cond: '0xc', up: 'U', sym: 'Crypto.BTC/USD', refAt: 10, obsAt: 20, state: 'ACTIVE' };
  assert.equal(a.decode(mkt)[0].u, 'cycle');
  assert.deepEqual(a.decode({ t: 2, k: 'book', i: 1, q: '1', s: 0, b: [[40, 30]], a: [] }), [{ t: 2, u: 'book', token: 'U', snap: true, bids: [[40, 30]], asks: [] }]);
  assert.deepEqual(a.decode({ t: 3, k: 'res', i: 1, outcome: 'Up' }), [{ t: 3, u: 'result', cond: '0xc', outcome: 'Up' }]);
  assert.deepEqual(a.decode({ t: 4, k: 'conn', what: 'pyth', up: false }), [{ t: 4, u: 'conn', src: 'pyth', up: false }]);
  assert.deepEqual(a.decode({ t: 5, k: 'boot' }).map((u) => (u as any).src), ['agara', 'pyth', 'bybit']);
  assert.deepEqual(a.decode({ t: 6, k: 'book', i: 1, b: [], a: [] }), []); // id 1 is unknown after the restart
});

test('Phi / invPhi agree with scipy to ~1e-15 absolute', () => {
  assert.ok(Math.abs(Phi(-3) - 0.001349898031630093) < 1e-15);
  assert.ok(Math.abs(Phi(1.7) - 0.955434537241457) < 1e-15);
  assert.ok(Math.abs(Phi(-8) - 6.22096057427174e-16) < 1e-28);
  assert.ok(Math.abs(Phi(invPhi(0.3)) - 0.3) < 1e-15);
});

test('account events that arrive before the placement ack are matched once the ack maps the order id', () => {
  const st = new State();
  st.apply(cyc());
  st.apply({ t: 1, u: 'sent', a: { type: 'place', cid: 'm1', market: 'C', token: 'U', side: 'BUY', price: 40, size: 5, tif: 'FAK', tag: 'x' } });
  st.apply({ t: 2, u: 'fill', oid: 'o1', token: 'U', side: 'BUY', price: 40, size: 5, fee: 0 });
  assert.equal(st.positions.get('U'), 5); // the position counts at once
  assert.equal(st.busy('C'), true); // but the order is unresolved until we know it is ours
  st.apply({ t: 3, u: 'ack', cid: 'm1', oid: 'o1' });
  assert.equal(st.busy('C'), false);
  assert.equal(st.orders.size, 0);
});

test('stock lead: perpetual frames decode to prefixed quotes with the exchange time; quotes die with their connection', () => {
  const dec = new Decoder();
  const by = dec.decode({ n: 1, t: 10, k: 'in', c: 'stk-bybit', d: JSON.stringify({ topic: 'orderbook.1.NVDAUSDT', type: 'snapshot', cts: 7, data: { s: 'NVDAUSDT', b: [['150.00', '3']], a: [['150.10', '2']] } }) });
  assert.deepEqual(by, [{ t: 10, u: 'bybit', sym: 'stk-bybit:NVDAUSDT', b: 150, a: 150.1, ts: 7 }]);
  const bn = dec.decode({ n: 2, t: 11, k: 'in', c: 'stk-binance', d: JSON.stringify({ stream: 'zhipuusdt@bookTicker', data: { e: 'bookTicker', s: 'ZHIPUUSDT', b: '45.1', a: '45.2', T: 9 } }) });
  assert.deepEqual(bn, [{ t: 11, u: 'bybit', sym: 'stk-binance:ZHIPUUSDT', b: 45.1, a: 45.2, ts: 9 }]);
  assert.deepEqual(dec.decode({ n: 3, t: 12, k: 'close', c: 'stk-bybit' }), [{ t: 12, u: 'conn', src: 'stk-bybit', up: false }]);

  const st = new State({ stockLead: STOCK_LEADS, graceMs: 0 });
  const ld = st.leadOf('Equity.US.NVDA/USD')!;
  assert.deepEqual(ld, { src: 'stk-bybit', key: 'stk-bybit:NVDAUSDT', stock: true });
  assert.deepEqual(st.leadOf('Crypto.BTC/USD'), { src: 'bybit', key: 'BTCUSDT', stock: false });
  assert.equal(st.leadOf('Equity.HK.9888/HKD'), undefined);
  assert.equal(new State().leadOf('Equity.US.NVDA/USD'), undefined); // no stock lead unless the config opts in
  st.apply({ t: 1000, u: 'bybit', sym: ld.key, b: 99.95, a: 100.05, ts: 995 });
  assert.equal(st.leadMid(ld, 1000), 100);
  assert.ok(Number.isNaN(st.leadMid(ld, 7000))); // not refreshed for more than stockLeadMaxAgeMs
  st.apply({ t: 2000, u: 'bybit', sym: ld.key, b: 99, a: 101, ts: 1995 });
  assert.ok(Number.isNaN(st.leadMid(ld, 2000))); // its own spread is 200 bp
  st.apply({ t: 3000, u: 'bybit', sym: ld.key, b: 99.95, a: 100.05, ts: 100 });
  assert.ok(Number.isNaN(st.leadMid(ld, 3000))); // delivered 2.9 s after the exchange stamped it
  st.apply({ t: 3100, u: 'bybit', sym: ld.key, b: 99.95, a: 100.05, ts: 3095 });
  assert.equal(st.leadMid(ld, 3100), 100);
  st.apply({ t: 3200, u: 'conn', src: 'stk-bybit', up: false });
  st.apply({ t: 3300, u: 'conn', src: 'stk-bybit', up: true }); // a connection attempt: the old quote must not come back
  assert.ok(Number.isNaN(st.leadMid(ld, 4000)));
});

test('stock lead: the relay/perp ratio uses changed prints only, the perp a moment earlier, and rebases on a jump', () => {
  const st = new State({ stockLead: STOCK_LEADS, graceMs: 0, stockBasisAlpha: 0.5, stockLeadLagMs: 250, stockRebaseBp: 20 });
  const sym = 'Equity.US.NVDA/USD', key = 'stk-bybit:NVDAUSDT';
  const q = (t: number, mid: number) => st.apply({ t, u: 'bybit', sym: key, b: mid - 0.01, a: mid + 0.01, ts: t - 5 });
  const px = (t: number, p: number) => st.apply({ t, u: 'px', sym, p, pt: t - 26 });
  q(500, 100); px(1026, 110); // first print: nothing to compare with, no ratio yet
  assert.ok(Number.isNaN(st.pxLast(sym)!.basis));
  q(1900, 100.2); px(2026, 110.11); // changed print, paired with the perp 250 ms earlier (100, not 100.2)
  assert.ok(Math.abs(st.pxLast(sym)!.basis - 1.1011) < 1e-12);
  assert.equal(st.pxLast(sym)!.bt, 2026);
  q(2900, 100.2); px(3026, 110.11); // the relay repeats its price: not a new observation
  assert.equal(st.pxLast(sym)!.bt, 2026);
  q(3500, 100.2); px(4026, 110.33); // 110.33 / 100.2 = 1.10110: inside 20 bp, averaged with weight 0.5
  assert.ok(Math.abs(st.pxLast(sym)!.basis - (1.1011 + 0.5 * (110.33 / 100.2 - 1.1011))) < 1e-12);
  q(4500, 105); px(5026, 110.4); // the ratio jumped by 4.5 %: replaced, not averaged
  assert.ok(Math.abs(st.pxLast(sym)!.basis - 110.4 / 105) < 1e-12);
});
