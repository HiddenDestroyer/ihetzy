// free signals: https://194-242-56-10.sslip.io/m/gh
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decodeFrame, parseJsonLossless } from '../../src/exchange/frames.ts';
import { AgaraStream, channels, wsUrl } from '../../src/exchange/stream.ts';
import type { StreamGap } from '../../src/exchange/stream.ts';
import type { Frame } from '../../src/exchange/frames.ts';

test('decodes market frames', () => {
  const snap = decodeFrame({ op: 'update', channel: 'orderbook', token_id: '7', sequence: '12', data: { kind: 'snapshot', bids: [['450', '1000']], asks: [[460, 5]], tick_size: 10, price_scale: 1000, size_scale: 1000 } });
  assert.deepEqual(snap, { type: 'orderbook_snapshot', tokenId: '7', sequence: 12n, bids: [{ price: 450, size: 1000 }], asks: [{ price: 460, size: 5 }], tickSize: 10, priceScale: 1000, sizeScale: 1000 });
  const bq = decodeFrame({ op: 'update', channel: 'best_quote', token_id: '7', sequence: 3, data: { bid: { price: 450, size: 2 }, ask: null, price_scale: 1000, size_scale: 1000 } });
  assert.equal(bq.type, 'best_quote');
  assert.equal((bq as any).ask, null);
  const res = decodeFrame({ op: 'update', channel: 'market_status', condition_id: '0xc', sequence: 9, data: { kind: 'market_resolved', winning_token_id: '7' } });
  assert.deepEqual(res, { type: 'market_resolved', conditionId: '0xc', sequence: 9n, winningTokenId: '7' });
  assert.equal(decodeFrame({ op: 'update', channel: 'market_status', condition_id: 'x', sequence: 1, data: { kind: 'new_thing' } }).type, 'unknown');
  assert.equal(decodeFrame({ op: 'brand_new_op' }).type, 'unknown');
});

test('decodes account events incl. redeem and rejected failure', () => {
  const fill = decodeFrame({ op: 'update', channel: 'account_events', sequence: 100, data: { kind: 'fill', role: 'MAKER', fill_id: 'f', order_id: 'o', order_hash: '0xh', token_id: '7', side: 'BUY', price: 450, size: 1000, price_scale: 1000, size_scale: 1000, settlement_mode: 'MINT', fee_micro: 0 } });
  assert.equal(fill.type, 'fill');
  assert.equal((fill as any).settlementMode, 'MINT');
  const rej = decodeFrame({ op: 'update', channel: 'account_events', sequence: 0, data: { kind: 'order_rejected', order_id: 'o', failure: { code: 'post_only_would_cross', title: 'x', recovery: { strategy: 'none' } } } });
  assert.equal((rej as any).failure.code, 'post_only_would_cross');
  assert.equal((rej as any).orderHash, null);
  const red = decodeFrame({ op: 'update', channel: 'account_events', sequence: 5, data: { kind: 'tokens_redeemed', condition_id: '0xc', winning_token_id: 'a', losing_token_id: 'b', winning_shares_redeemed: '3000', losing_shares_zeroed: '0', payout_micro: '3000000', size_scale: 1000 } });
  assert.equal(red.type, 'tokens_redeemed');
  assert.equal((red as any).payoutMicro, 3_000_000n);
  assert.throws(() => decodeFrame({ op: 'update', channel: 'account_events', sequence: 5, data: { kind: 'tokens_redeemed', condition_id: '0xc', winning_token_id: 'a', losing_token_id: 'b', winning_shares_redeemed: '3000', losing_shares_zeroed: '0', payout_micro: '1', size_scale: 1000 } }), /payout/);
  const minted = decodeFrame({ op: 'update', channel: 'account_events', sequence: 6, data: { kind: 'tokens_minted', condition_id: '0xc', size: 5, size_scale: 1000, batch_hash: `0x${'AB'.repeat(32)}`, batch_index: 0 } });
  assert.equal((minted as any).batchHash, `0x${'ab'.repeat(32)}`);
  const err = decodeFrame({ op: 'error', action: 'reconnect', failure: { code: 'slow_consumer', title: 'Slow', recovery: { strategy: 'none' } } });
  assert.deepEqual([err.type, (err as any).code, (err as any).action], ['error', 'slow_consumer', 'reconnect']);
});

test('ws url derivation', () => {
  assert.equal(wsUrl('https://app.agara.xyz', '/trade/v1/account-stream'), 'wss://app.agara.xyz/trade/v1/account-stream');
  assert.equal(wsUrl('http://localhost:8100/', '/trade/v1/market-stream'), 'ws://localhost:8100/trade/v1/market-stream');
});

// ── fake socket ──────────────────────────────────────────────────────────────────────────

class FakeWS {
  static all: FakeWS[] = [];
  readonly url: string;
  readyState = 0;
  sent: any[] = [];
  #l: Record<string, ((ev: any) => void)[]> = {};
  constructor(url: string) {
    this.url = url;
    FakeWS.all.push(this);
  }
  addEventListener(t: string, fn: (ev: any) => void) {
    (this.#l[t] ??= []).push(fn);
  }
  send(d: string) {
    this.sent.push(JSON.parse(d));
  }
  close() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit('close', {});
  }
  emit(t: string, ev: any) {
    for (const fn of this.#l[t] ?? []) fn(ev);
  }
  serverOpen() {
    this.readyState = 1;
    this.emit('open', {});
  }
  serverSend(obj: unknown) {
    this.emit('message', { data: JSON.stringify(obj) });
  }
  serverDrop() {
    this.readyState = 3;
    this.emit('close', { code: 1006 });
  }
}

const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));

test('account stream: subscribe with token, reconnect, resubscribe and gap signalling', async () => {
  FakeWS.all = [];
  const frames: Frame[] = [];
  const gaps: StreamGap[] = [];
  const connects: any[] = [];
  const s = new AgaraStream({
    baseUrl: 'https://trade.test',
    token: 'agt_test',
    WebSocket: FakeWS as any,
    reconnect: { initialDelayMs: 1, maxDelayMs: 2, jitter: 0 },
    onFrame: (f) => frames.push(f),
    onGap: (g) => gaps.push(g),
    onConnect: (c) => connects.push(c),
  });
  s.subscribe([channels.accountEvents(), channels.bestQuote('7'), channels.marketStatus('0xc')]);
  s.start();
  assert.equal(FakeWS.all.length, 2);
  const market = FakeWS.all.find((w) => w.url.endsWith('/market-stream'))!;
  const account = FakeWS.all.find((w) => w.url.endsWith('/account-stream'))!;
  account.serverOpen();
  market.serverOpen();
  assert.deepEqual(account.sent[0], { op: 'subscribe', channels: [{ name: 'account_events', token: 'agt_test' }] });
  assert.deepEqual(market.sent[0], { op: 'subscribe', channels: [{ name: 'best_quote', token_id: '7' }, { name: 'market_status', condition_id: '0xc' }] });
  assert.deepEqual(connects.map((c) => [c.endpoint, c.isReconnect]), [['account', false], ['market', false]]);

  account.serverSend({ op: 'update', channel: 'account_events', sequence: 1, data: { kind: 'order_accepted', order_id: 'o', order_hash: '0xh', token_id: '7', side: 'BUY', price: 450, remaining_size: 10, price_scale: 1000, size_scale: 1000, tif: 'GTC' } });
  assert.equal(frames.at(-1)!.type, 'order_accepted');

  // sequence_reset → gap
  account.serverSend({ op: 'sequence_reset', channel: 'account_events', reason: 'lagged' });
  assert.deepEqual(gaps.at(-1), { endpoint: 'account', reason: 'sequence_reset', channel: 'account_events', tokenId: null, conditionId: null, detail: 'lagged' });

  // drop → gap + reconnect + replay
  account.serverDrop();
  assert.equal(gaps.at(-1)!.reason, 'disconnected');
  await tick();
  const account2 = FakeWS.all.filter((w) => w.url.endsWith('/account-stream'))[1]!;
  assert.ok(account2, 'reconnected');
  account2.serverOpen();
  assert.deepEqual(account2.sent[0], { op: 'subscribe', channels: [{ name: 'account_events', token: 'agt_test' }] });
  assert.deepEqual(connects.at(-1), { endpoint: 'account', isReconnect: true, attempt: 2 });

  // known error action → reconnect; unknown combination is inert
  const before = FakeWS.all.length;
  market.serverSend({ op: 'error', action: 'reconnect', failure: { code: 'internal_error', title: 'x', recovery: { strategy: 'retry' } } });
  assert.equal(market.readyState, 1, 'mismatched (code, action, strategy) ignored');
  market.serverSend({ op: 'error', action: 'resubscribe', failure: { code: 'stream_subject_unavailable', title: 'x', recovery: { strategy: 'none' } }, channel: 'best_quote', token_id: '7' });
  assert.equal(market.sent.at(-1).op, 'subscribe');
  assert.equal(gaps.at(-1)!.reason, 'stream_error');
  market.serverSend({ op: 'error', action: 'reconnect', failure: { code: 'slow_consumer', title: 'x', recovery: { strategy: 'none' } } });
  await tick();
  assert.equal(FakeWS.all.length, before + 1);

  // live subscribe / unsubscribe on an open socket
  s.subscribe([channels.orderbook('8')]);
  const market2 = FakeWS.all.at(-1)!;
  market2.serverOpen();
  assert.deepEqual(market2.sent[0].channels.map((c: any) => c.name), ['best_quote', 'market_status', 'orderbook']);
  s.unsubscribe([channels.orderbook('8')]);
  assert.deepEqual(market2.sent.at(-1), { op: 'unsubscribe', channels: [{ name: 'orderbook', token_id: '8' }] });

  s.stop();
  const n = FakeWS.all.length;
  await tick();
  assert.equal(FakeWS.all.length, n, 'no reconnect after stop');
});

test('silence timeout drops a wedged socket; pings are sent', async () => {
  FakeWS.all = [];
  const gaps: StreamGap[] = [];
  const s = new AgaraStream({ baseUrl: 'https://t', WebSocket: FakeWS as any, pingIntervalMs: 10, silenceTimeoutMs: 25, reconnect: { initialDelayMs: 1000, jitter: 0 }, onFrame: () => {}, onGap: (g) => gaps.push(g) });
  s.subscribe([channels.bestQuote('1')]);
  s.start();
  FakeWS.all[0]!.serverOpen();
  await tick(15);
  assert.ok(FakeWS.all[0]!.sent.some((m) => m.op === 'ping'));
  await tick(40);
  assert.equal(gaps.at(-1)!.reason, 'silence');
  s.stop();
});

test('limits and auth checks', () => {
  const s = new AgaraStream({ baseUrl: 'https://t', WebSocket: FakeWS as any, onFrame: () => {} });
  assert.throws(() => s.subscribe([channels.accountEvents()]), /PAT/);
  assert.throws(() => s.subscribe(Array.from({ length: 65 }, (_, i) => channels.bestQuote(String(i)))), /exceed 64/);
});

test('gives up after maxAttempts consecutive failures', async () => {
  FakeWS.all = [];
  let gaveUp = '';
  const s = new AgaraStream({ baseUrl: 'https://t', WebSocket: FakeWS as any, reconnect: { initialDelayMs: 1, maxDelayMs: 1, jitter: 0, maxAttempts: 2 }, onFrame: () => {}, onGiveUp: (e) => (gaveUp = e) });
  s.subscribe([channels.bestQuote('1')]);
  s.start();
  FakeWS.all[0]!.emit('error', {});
  await tick();
  FakeWS.all[1]!.emit('error', {});
  await tick();
  assert.equal(gaveUp, 'market');
  assert.equal(FakeWS.all.length, 2);
  s.stop();
});

test('strict decoding: malformed known frames throw; u64 sequences stay exact', () => {
  assert.throws(() => decodeFrame({ op: 'update', channel: 'account_events', sequence: 1, data: { kind: 'fill', role: 'MAKER', fill_id: 'f', order_id: 'o', order_hash: '0xh', token_id: '7', side: 'BUY', price: 450, price_scale: 1000, size_scale: 1000, settlement_mode: 'NORMAL', fee_micro: 0 } }), /safe integer/);
  assert.throws(() => decodeFrame({ op: 'update', channel: 'account_events', data: { kind: 'order_cancelled' } }), /sequence/);
  const a = decodeFrame(parseJsonLossless('{"op":"update","channel":"account_events","sequence":9007199254740992,"data":{"kind":"tokens_merged","condition_id":"c","size":1,"size_scale":1}}'));
  const b = decodeFrame(parseJsonLossless('{"op":"update","channel":"account_events","sequence":9007199254740993,"data":{"kind":"tokens_merged","condition_id":"c","size":1,"size_scale":1}}'));
  assert.equal((a as any).sequence, 9007199254740992n);
  assert.equal((b as any).sequence, 9007199254740993n);
  assert.throws(() => decodeFrame(parseJsonLossless('{"op":"update","channel":"account_events","sequence":1,"data":{"kind":"tokens_merged","condition_id":"c","size":9007199254740993,"size_scale":1}}')), /beyond 2\^53/);
});

test('decode errors become gaps; throwing callbacks do not suppress recovery', async () => {
  FakeWS.all = [];
  const gaps: StreamGap[] = [];
  const s = new AgaraStream({ baseUrl: 'https://t', WebSocket: FakeWS as any, reconnect: { initialDelayMs: 1, jitter: 0 }, onFrame: () => { throw new Error('consumer bug'); }, onGap: (g) => gaps.push(g) });
  s.subscribe([channels.bestQuote('1')]);
  s.start();
  const ws = FakeWS.all[0]!;
  ws.serverOpen();
  ws.serverSend({ op: 'update', channel: 'best_quote', token_id: '1', data: {} });
  assert.equal(gaps.at(-1)!.reason, 'decode_error');
  ws.serverSend({ op: 'error', action: 'reconnect', failure: { code: 'server_restarting', title: 'x', recovery: { strategy: 'retry' } } });
  assert.equal(gaps.at(-1)!.reason, 'stream_error');
  await tick();
  assert.equal(FakeWS.all.length, 2, 'reconnected despite the throwing onFrame');
  s.stop();
});

test('duplicate unsubscribe only removes that channel', () => {
  FakeWS.all = [];
  const s = new AgaraStream({ baseUrl: 'https://t', WebSocket: FakeWS as any, onFrame: () => {} });
  const [a, b, c] = [channels.bestQuote('a'), channels.bestQuote('b'), channels.bestQuote('c')];
  s.subscribe([a, b, c]);
  s.unsubscribe([a, a]);
  assert.deepEqual(s.subscriptions().map((x) => x.tokenId), ['b', 'c']);
});

test('stalled handshake is dropped and retried; failed initial subscribe leaks no timer', async () => {
  FakeWS.all = [];
  const gaps: StreamGap[] = [];
  let connects = 0;
  const s = new AgaraStream({ baseUrl: 'https://t', WebSocket: FakeWS as any, connectTimeoutMs: 10, reconnect: { initialDelayMs: 1, jitter: 0 }, onFrame: () => {}, onGap: (g) => gaps.push(g), onConnect: () => connects++ });
  s.subscribe([channels.bestQuote('1')]);
  s.start();
  await tick(30);
  assert.equal(gaps[0]?.detail, 'handshake timeout');
  assert.ok(FakeWS.all.length >= 2);
  const ws = FakeWS.all.at(-1)!;
  ws.send = () => { throw new Error('boom'); };
  ws.serverOpen();
  assert.equal(connects, 0, 'onConnect not reported when the replay failed');
  s.stop();
});
