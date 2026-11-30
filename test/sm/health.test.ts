// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
// Public market feed health with several market sockets, and the
// crypto frame history (feed liveness) that the btc-lead strategy reads.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Event } from '../../src/core/events.ts';
import { Decoder, State, FRAME_KEEP_MS, type Update } from '../../src/sm/state.ts';
import { TradingMachine } from '../../src/sm/machine.ts';
import type { Strategy } from '../../src/sm/strategy/types.ts';

let n = 0;
const ev = (t: number, e: any): Event => ({ n: ++n, t, ...e });
const open = (t: number, c: string) => ev(t, { k: 'open', c, url: 'wss://x' });
const close = (t: number, c: string) => ev(t, { k: 'close', c });
const sub = (t: number, c: string, op: 'subscribe' | 'unsubscribe', ...tokens: string[]) => ev(t, { k: 'out', c, d: JSON.stringify({ op, channels: tokens.flatMap((token_id) => [{ name: 'orderbook', token_id }, { name: 'trades', condition_id: 'c' + token_id }]) }) });
const book = (t: number, c: string, token: string, kind = 'snapshot') => ev(t, { k: 'in', c, d: JSON.stringify({ op: 'update', channel: 'orderbook', token_id: token, sequence: String(t), data: { kind, bids: [['450', '1000']], asks: [['460', '1000']], tick_size: 10, price_scale: 1000, size_scale: 1000 } }) });
const errFrame = (t: number, c: string) => ev(t, { k: 'in', c, d: JSON.stringify({ op: 'error', code: 'slow_consumer', action: 'reconnect', failure: { code: 'slow_consumer', title: 'x', recovery: { strategy: 'none' } } }) });

/** Decoder + State with two cycles (Up tokens a1, b1). */
function rig() {
  const d = new Decoder(), s = new State({ graceMs: 0 });
  for (const [cond, up, down] of [['A', 'a1', 'a2'], ['B', 'b1', 'b2']]) s.apply({ t: 0, u: 'cycle', cond, up, down, series: 'x', sym: 'Crypto.ETH/USD', refAt: 0, obsAt: 1e9 });
  const feed = (e: Event): Update[] => { const us = d.decode(e); for (const u of us) s.apply(u); return us; };
  return { d, s, feed };
}

test('health: one of two market sockets closing loses only its own books; the last one closing is the feed going down', () => {
  const { s, feed } = rig();
  assert.deepEqual(feed(open(1, 'agara-mkt-0')), [{ t: 1, u: 'conn', src: 'agara', up: true }]);
  assert.deepEqual(feed(open(2, 'agara-mkt-1')), []); // a second socket is not news about the feed
  feed(sub(3, 'agara-mkt-0', 'subscribe', 'a1')); feed(sub(3, 'agara-mkt-1', 'subscribe', 'b1'));
  feed(book(4, 'agara-mkt-0', 'a1')); feed(book(5, 'agara-mkt-1', 'b1'));
  assert.ok(s.books.get('A')!.known && s.books.get('B')!.known);
  assert.deepEqual(feed(close(6, 'agara-mkt-0')), [{ t: 6, u: 'gap', src: 'agara', token: 'a1' }]);
  assert.equal(s.blind('agara', 6), false);
  assert.equal(s.books.get('A')!.known, false);
  assert.equal(s.books.get('B')!.known, true);
  assert.deepEqual(s.bestBid('B'), [45, 1]);
  feed(book(7, 'agara-mkt-1', 'b1', 'delta')); // the healthy socket keeps updating its book
  assert.equal(s.books.get('B')!.known, true);
  assert.deepEqual(feed(close(8, 'agara-mkt-1')), [{ t: 8, u: 'conn', src: 'agara', up: false }]);
  assert.equal(s.blind('agara', 8), true);
  assert.equal(s.books.get('B')!.known, false);
  assert.deepEqual(feed(open(9, 'agara-mkt-1')), [{ t: 9, u: 'conn', src: 'agara', up: true }]); // and back up on the next open
  assert.equal(s.blind('agara', 9), false);
});

test('health: a single socket behaves exactly as before (close = feed down and every book cleared)', () => {
  const { s, feed } = rig();
  feed(open(1, 'agara-mkt-0')); feed(book(2, 'agara-mkt-0', 'a1')); feed(book(3, 'agara-mkt-0', 'b1'));
  assert.deepEqual(feed(close(4, 'agara-mkt-0')), [{ t: 4, u: 'conn', src: 'agara', up: false }]);
  assert.equal(s.blind('agara', 4), true);
  assert.ok(!s.books.get('A')!.known && !s.books.get('B')!.known);
  // an unscoped loss of data on the only socket still clears every book
  feed(open(5, 'agara-mkt-0')); feed(book(6, 'agara-mkt-0', 'a1')); feed(book(6, 'agara-mkt-0', 'b1'));
  assert.deepEqual(feed(errFrame(7, 'agara-mkt-0')), [{ t: 7, u: 'gap', src: 'agara' }]);
  assert.ok(!s.books.get('A')!.known && !s.books.get('B')!.known);
  assert.deepEqual(feed(ev(8, { k: 'in', c: 'agara-mkt-0', d: 'not json' })), [{ t: 8, u: 'gap', src: 'agara' }]);
});

test('health: book frames route a token even without a subscribe frame; the latest socket wins; unsubscribe retires a route', () => {
  const { s, feed } = rig();
  feed(open(1, 'agara-mkt-0')); feed(open(1, 'agara-mkt-1')); feed(open(1, 'agara-mkt-2'));
  feed(book(2, 'agara-mkt-0', 'a1')); // routed by its book frame
  feed(sub(3, 'agara-mkt-0', 'subscribe', 'b1'));
  feed(sub(4, 'agara-mkt-0', 'unsubscribe', 'b1')); feed(sub(4, 'agara-mkt-1', 'subscribe', 'b1')); // moved to socket 1
  feed(book(5, 'agara-mkt-1', 'b1'));
  assert.deepEqual(feed(close(6, 'agara-mkt-0')), [{ t: 6, u: 'gap', src: 'agara', token: 'a1' }]); // b1 left socket 0
  assert.equal(s.books.get('B')!.known, true);
  // a token re-subscribed elsewhere without an unsubscribe: the newest route wins, the old socket no longer owns it
  feed(sub(7, 'agara-mkt-2', 'subscribe', 'b1'));
  assert.deepEqual(feed(close(8, 'agara-mkt-1')), []);
  assert.equal(s.books.get('B')!.known, true);
  assert.deepEqual(feed(close(9, 'agara-mkt-2')), [{ t: 9, u: 'conn', src: 'agara', up: false }]);
});

test('health: an unscoped error on one of several sockets gaps that socket\'s tokens only; with no known route it stays global', () => {
  const { s, feed } = rig();
  feed(open(1, 'agara-mkt-0')); feed(open(1, 'agara-mkt-1'));
  feed(book(2, 'agara-mkt-0', 'a1')); feed(book(2, 'agara-mkt-1', 'b1'));
  assert.deepEqual(feed(errFrame(3, 'agara-mkt-0')), [{ t: 3, u: 'gap', src: 'agara', token: 'a1' }]);
  assert.equal(s.books.get('A')!.known, false); assert.equal(s.books.get('B')!.known, true);
  assert.deepEqual(feed(ev(4, { k: 'in', c: 'agara-mkt-1', d: '{bad' })), [{ t: 4, u: 'gap', src: 'agara', token: 'b1' }]);
  feed(open(5, 'agara-mkt-2'));
  feed(book(6, 'agara-mkt-1', 'b1'));
  assert.deepEqual(feed(errFrame(7, 'agara-mkt-2')), [{ t: 7, u: 'gap', src: 'agara' }]); // nothing known about socket 2: all books
  assert.equal(s.books.get('B')!.known, false);
});

test('health: a socket seen without its open (log read from the middle) counts as open; after a full close a frame brings the feed back', () => {
  const { s, feed } = rig();
  assert.equal(feed(book(1, 'agara-mkt-0', 'a1')).length, 1); // no conn update: the feed was never reported down
  feed(book(2, 'agara-mkt-1', 'b1'));
  assert.deepEqual(feed(close(3, 'agara-mkt-1')), [{ t: 3, u: 'gap', src: 'agara', token: 'b1' }]);
  assert.equal(s.books.get('A')!.known, true);
  feed(close(4, 'agara-mkt-0'));
  assert.equal(s.blind('agara', 4), true);
  const us = feed(book(5, 'agara-mkt-0', 'a1'));
  assert.deepEqual(us[0], { t: 5, u: 'conn', src: 'agara', up: true });
  assert.equal(s.blind('agara', 5), false);
  assert.equal(s.books.get('A')!.known, true);
});

test('health: boot forgets every socket and route and still reports every feed lost', () => {
  const { d, s, feed } = rig();
  feed(open(1, 'agara-mkt-0')); feed(open(1, 'agara-mkt-1')); feed(book(2, 'agara-mkt-0', 'a1')); feed(book(2, 'agara-mkt-1', 'b1'));
  const boot = feed(ev(3, { k: 'boot', v: 1, cfg: {} }));
  assert.deepEqual(boot.map((u) => (u as any).src), ['agara', 'acct', 'pyth', 'bybit', 'stk-bybit', 'stk-binance']);
  assert.ok(!s.books.get('A')!.known && !s.books.get('B')!.known);
  assert.deepEqual(d.decode(open(4, 'agara-mkt-0')), [{ t: 4, u: 'conn', src: 'agara', up: true }]); // first socket again
  assert.deepEqual(d.decode(close(5, 'agara-mkt-0')), [{ t: 5, u: 'conn', src: 'agara', up: false }]); // and the only one
});

const bybitFrame = (t: number, sym: string, b: string, a: string) => ev(t, { k: 'in', c: 'bybit', d: JSON.stringify({ topic: `orderbook.1.${sym}`, type: 'snapshot', ts: t, data: { s: sym, b: [[b, '1']], a: [[a, '1']] } }) });

test('frames: every crypto frame is remembered with its receive time; unchanged frames are liveness only', () => {
  const d = new Decoder(), s = new State();
  const feed = (e: Event) => { const us = d.decode(e); for (const u of us) s.apply(u); return us; };
  assert.equal(feed(bybitFrame(1000, 'ETHUSDT', '100', '100.5'))[0].u, 'bybit');
  assert.deepEqual(feed(bybitFrame(1300, 'ETHUSDT', '100', '100.5')), [{ t: 1300, u: 'tick', sym: 'ETHUSDT' }]);
  const q = s.bybit.get('ETHUSDT')!;
  assert.equal(q.t, 1000); // the quote's change time is untouched by a tick
  assert.deepEqual(q.mids, [[1000, 100.25]]);
  assert.deepEqual(q.frames, [[1000, 100.25], [1300, 100.25]]);
  feed(bybitFrame(1400, 'ETHUSDT', '100.5', '101'));
  assert.equal(s.frameMid('ETHUSDT', 1350, 500), 100.25); // the last frame at or before 1350 (1300)
  assert.equal(s.frameMid('ETHUSDT', 1400, 500), 100.75);
  assert.ok(Number.isNaN(s.frameMid('ETHUSDT', 999, 500))); // nothing that early
  assert.ok(Number.isNaN(s.frameMid('ETHUSDT', 1900, 400))); // last frame 1400 is 500 ms old: not alive then
  assert.ok(Number.isNaN(s.frameMid('SOLUSDT', 1400, 500)));
  feed(bybitFrame(1400 + FRAME_KEEP_MS + 600, 'ETHUSDT', '100.5', '101'));
  assert.equal(q.frames.length, 2); // older frames pruned, one kept from before the window
  feed(ev(5000, { k: 'close', c: 'bybit' }));
  assert.equal(q.frames.length, 0); // a new connection starts from nothing
  assert.equal(q.mids.length > 0, true); // the change history (used by momentum) is not touched
});

test('frames: a tick reaches the state but never a strategy, the gate or reconcile', () => {
  const seen: string[] = [];
  const spy: Strategy = { name: 'spy', before: () => seen.push('before'), after: (_s, u) => seen.push('after:' + u.u), desired: (_s, _n, u) => { seen.push('desired:' + u.u); return []; } };
  const m = new TradingMachine([spy]);
  m.update(bybitFrame(1000, 'BTCUSDT', '100', '101'));
  seen.length = 0;
  assert.deepEqual(m.update(bybitFrame(1010, 'BTCUSDT', '100', '101')), []);
  assert.deepEqual(seen, []);
  assert.deepEqual(m.st.bybit.get('BTCUSDT')!.frames.map(([t]) => t), [1000, 1010]);
});
