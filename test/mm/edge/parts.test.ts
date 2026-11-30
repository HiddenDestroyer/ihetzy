// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
// The pieces of the maker's edge one by one: request classification and the write guard, the logged fetch, resync
// coalescing, the market-stream subscription sets, the config document watcher, the live executor (switches, result
// mapping, the confirmed shutdown sequence) and the paper venue's fill model.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Event } from '../../../src/core/events.ts';
import type { EventInput } from '../../../src/core/log.ts';
import { DocWatcher } from '../../../src/mm/edge/docs.ts';
import { classify, loggedFetch, writePolicy } from '../../../src/mm/edge/fetch.ts';
import { MarketBooks } from '../../../src/mm/edge/market.ts';
import { RestReads, type AccountSnap } from '../../../src/mm/edge/reads.ts';
import { LiveMmExecutor, PaperMmExecutor, ShadowExecutor, type VenueWrites } from '../../../src/mm/exec.ts';
import type { CtlIn, MmAction, MmMarket } from '../../../src/mm/types.ts';
import type { LiveOrder, NewOrder, PlaceResult } from '../../../src/engine/types.ts';
import { COND, FakeWs, NO, YES, until } from './helpers.ts';

const B = 'https://app.agara.xyz';

/** A log that numbers events and keeps them. */
function sink() {
  const events: Event[] = [];
  let n = 0;
  const emit = (e: EventInput): void => { events.push({ n: ++n, t: n, ...e } as Event); };
  const ctl = () => events.filter((e): e is Extract<Event, { k: 'in' }> => e.k === 'in' && e.c === 'ctl').map((e) => JSON.parse(e.d) as CtlIn);
  return { events, emit, ctl };
}

const MARKET: MmMarket = { id: COND, slug: 'will-it', title: 'Will it?', family: 'economics_binary', eventSlug: 'ev', yesToken: YES, noToken: NO, priceScale: 100, minTick: 1, maxTick: 99, sizeStep: 1, minNotional: 0.1, closeAt: null, lp: null };
const marketsEvent = (n = 1): Event => ({ n, t: n, k: 'in', c: 'ctl', d: JSON.stringify({ op: 'markets', reqT: 0, markets: [MARKET] }) });
const place = (cid: string, o: Partial<Extract<MmAction, { type: 'place' }>> = {}): MmAction => ({ type: 'place', cid, market: COND, token: YES, side: 'BUY', price: 40, size: 10, tif: 'GTC', postOnly: true, tag: 't', ...o });

test('classify: reads, cancels, placements and other writes', () => {
  const t: [string, string, string][] = [
    ['GET', `${B}/trade/v1/portfolio/summary?exchanges=AGARA`, 'read'],
    ['POST', `${B}/trade/v1/portfolio/open-orders/list`, 'read'],
    ['POST', `${B}/trade/v1/portfolio/positions/list`, 'read'],
    ['POST', `${B}/order/v1/orders/cancel-all`, 'cancel'],
    ['POST', `${B}/trade/v1/orders/cancel-all`, 'cancel'],
    ['DELETE', `${B}/order/v1/orders/0b8f`, 'cancel'],
    ['DELETE', `${B}/order/v1/orders/by-hash/0xab`, 'cancel'],
    ['POST', `${B}/order/v1/orders/signed/batch`, 'place'],
    ['POST', `${B}/trade/v1/orders/signed`, 'place'],
    ['POST', `${B}/trade/v1/portfolio/positions/merge`, 'merge'],
    ['POST', `${B}/trade/v1/portfolio/positions/split`, 'write'],
    ['PUT', `${B}/anything`, 'write'],
  ];
  for (const [m, u, k] of t) assert.equal(classify(m, u), k, `${m} ${u}`);
  const shadow = writePolicy('none'), paper = writePolicy('paper');
  for (const k of ['cancel', 'place', 'write'] as const) { assert.ok(shadow(k)); assert.ok(paper(k)); }
  assert.equal(shadow('read'), null);
  let block: string | null = null;
  const live = writePolicy('live', () => block);
  assert.equal(live('place'), null);
  assert.equal(live('cancel'), null);
  assert.ok(live('write'));
  block = 'kill_file';
  assert.equal(live('place'), 'kill_file');
  assert.equal(live('cancel'), null, 'cancels always leave');
});

test('loggedFetch: req before the request with redacted body, res after; signature handed to the scrubber; refused requests never leave', async () => {
  const s = sink();
  const order: string[] = [];
  const secrets: string[] = [];
  const inner = (async () => { order.push('network'); return new Response('{"ok":true}', { status: 200 }); }) as unknown as typeof fetch;
  let id = 0;
  const f = loggedFetch({ emit: (e) => { order.push(`log ${e.k}`); s.emit(e); }, nextReqId: () => ++id, inner, guard: (k) => (k === 'write' ? 'nope' : null), onSecret: (x) => secrets.push(x) });
  const r = await f(`${B}/order/v1/orders/signed/batch`, { method: 'POST', body: JSON.stringify({ orders: [{ signature: '0xdeadbeefcafebabe', token_id: '1' }] }), headers: { Authorization: 'Bearer agt_x' } });
  assert.equal(await r.text(), '{"ok":true}');
  assert.deepEqual(order, ['log req', 'network', 'log res']);
  const req = s.events[0] as Extract<Event, { k: 'req' }>;
  assert.deepEqual(JSON.parse(req.d!), { orders: [{ signature: '[REDACTED]', token_id: '1' }] });
  assert.ok(!JSON.stringify(s.events).includes('Bearer'));
  assert.deepEqual(secrets, ['0xdeadbeefcafebabe']);
  await assert.rejects(f(`${B}/trade/v1/portfolio/positions/split`, { method: 'POST', body: '{}' }), (e: any) => e.code === 'ECONNREFUSED' && /nope/.test(e.message));
  assert.equal(order.filter((x) => x === 'network').length, 1);
  assert.deepEqual(s.events.slice(-1).map((e) => [e.k, (e as any).s]), [['res', 0]]);
  const r204 = await loggedFetch({ emit: s.emit, nextReqId: () => ++id, inner: (async () => new Response(null, { status: 204 })) as unknown as typeof fetch, guard: () => null })(`${B}/x`);
  assert.equal(r204.status, 204);
});

test('resync: one read at a time, requests while one runs coalesce into ONE follow-up; reqT is the start time; failures become account_failed', async () => {
  const s = sink();
  let reads = 0, now = 1000, fail = false;
  const gates: (() => void)[] = [];
  const snap: AccountSnap = { orders: [], positions: [], cash: 7 };
  const r = new RestReads({
    src: { listMarkets: async () => [MARKET], readAccount: () => { reads++; return new Promise((res, rej) => gates.push(() => (fail ? rej(new Error('boom')) : res(snap)))); } },
    ctl: (c) => s.emit({ k: 'in', c: 'ctl', d: JSON.stringify(c) }), now: () => now,
  });
  void r.resync();
  await until(() => gates.length === 1);
  now = 2000;
  void r.resync(); void r.resync(); void r.resync();
  assert.equal(reads, 1);
  gates[0]!();
  await until(() => gates.length === 2);
  assert.equal(reads, 2, 'three requests during the first read -> one more read');
  fail = true;
  gates[1]!();
  await until(() => s.ctl().filter((c) => c.op === 'account' || c.op === 'account_failed').length === 2);
  const out = s.ctl();
  assert.equal(out[0]!.op, 'markets', 'discovery before the first account read');
  assert.deepEqual(out[1], { op: 'account', reqT: 1000, gen: 1, orders: [], positions: [], cash: 7 }); // gen: the read's request generation
  assert.equal(out[2]!.op, 'account_failed');
  assert.equal((out[2] as any).reqT, 2000);
  await new Promise((res) => setTimeout(res, 20));
  assert.equal(reads, 2);
});

test('market streams: at most 64 books per socket, out frames logged, resubscribe on change', async () => {
  FakeWs.all = [];
  const s = sink();
  const books = new MarketBooks({ base: B, emit: s.emit, WebSocket: FakeWs as never });
  const tokens = Array.from({ length: 70 }, (_, i) => `t${String(i).padStart(3, '0')}`);
  books.set(tokens);
  assert.deepEqual(books.slots.map((x) => x.length), [64, 6]);
  await until(() => FakeWs.all.length === 2 && FakeWs.all.every((w) => w.sent.length >= 1));
  const subs = FakeWs.all.map((w) => JSON.parse(w.sent[0]!).channels.length);
  assert.deepEqual(subs, [64, 6]);
  assert.ok(FakeWs.all.every((w) => w.url === 'wss://app.agara.xyz/trade/v1/market-stream'));
  const outs = s.events.filter((e) => e.k === 'out');
  assert.equal(outs.length, 2, 'each frame logged once, before it was sent');
  books.set(tokens.slice(0, 60));
  assert.deepEqual(books.slots.map((x) => x.length), [60, 0]);
  assert.deepEqual(JSON.parse(FakeWs.all[0]!.sent.at(-1)!), { op: 'unsubscribe', channels: tokens.slice(60, 64).map((t) => ({ name: 'orderbook', token_id: t })) });
  assert.ok(s.events.some((e) => e.k === 'close' && e.c === 'agara-mkt-1'), 'an empty socket is closed');
  books.set(tokens.slice(0, 60)); // no change: nothing sent
  assert.equal(FakeWs.all[0]!.sent.length, 2);
  books.stop();
});

test('documents: pushed at start; pushed again only when the content changes and parses', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mm-docs-'));
  for (const f of ['maker', 'fairs', 'markets', 'extra']) writeFileSync(join(dir, `${f}.json`), JSON.stringify({ v: 1 }));
  const got: CtlIn[] = [];
  const w = new DocWatcher({ dir, extra: ['extra'], ctl: (c) => got.push(c) });
  assert.deepEqual(w.check(), []);
  assert.deepEqual(got.map((c) => (c as any).name), ['maker', 'fairs', 'markets', 'extra']);
  assert.deepEqual(w.check(), []);
  assert.equal(got.length, 4, 'unchanged files are not pushed again');
  writeFileSync(join(dir, 'fairs.json'), '{"v": ');
  assert.deepEqual(w.check(), ['fairs']);
  assert.equal(got.length, 4);
  writeFileSync(join(dir, 'fairs.json'), JSON.stringify({ v: 2 }));
  w.check();
  assert.deepEqual(got.at(-1), { op: 'doc', name: 'fairs', body: { v: 2 } });
});

class FakeVenueWrites implements VenueWrites {
  log: string[] = [];
  open: LiveOrder[] = [];
  results: PlaceResult[] = [];
  async place(orders: NewOrder[]): Promise<PlaceResult[]> { this.log.push(`place ${orders.map((o) => `${o.outcome}:${o.side}:${o.price}`).join(',')}`); return orders.map((_, i) => this.results.shift() ?? { ok: true, id: `v${this.log.length}-${i}` }); }
  async cancel(ids: string[]): Promise<string[]> { this.log.push(`cancel ${ids.join(',')}`); return ids.filter((x) => x !== 'stuck'); }
  async cancelAll(): Promise<void> { this.log.push('cancelAll'); }
  async listOpenOrders(): Promise<LiveOrder[]> { this.log.push('list'); return this.open; }
}

test('live executor: maps cids to venue orders and results back; refuses unknown markets, after inhibit and with a kill file', async () => {
  const s = sink();
  const dir = mkdtempSync(join(tmpdir(), 'mm-live-'));
  const venue = new FakeVenueWrites();
  const x = new LiveMmExecutor({ emit: s.emit, venue, killFile: join(dir, 'KILL'), orderOf: (cid) => (cid === 'adopted' ? { cid, oid: 'venue-7' } as never : undefined) });
  x.execute(place('p0'));
  assert.deepEqual(s.ctl(), [{ op: 'refused', cid: 'p0', why: 'unknown_market' }], 'nothing before discovery');
  x.observe(marketsEvent());
  venue.results = [{ ok: true, id: 'A' }, { ok: false, reason: 'post_only' }, { ok: false, uncertain: true, reason: 'outcome_unknown' }];
  x.execute(place('p1'));
  x.execute(place('p2', { token: NO, side: 'SELL', price: 70 }));
  x.execute(place('p3'));
  assert.equal(x.inFlight(), 3);
  await until(() => s.ctl().some((c) => c.op === 'placed'));
  assert.deepEqual(s.ctl().filter((c) => c.op === 'placed'), [{ op: 'placed', results: [{ cid: 'p1', ok: true, oid: 'A' }, { cid: 'p2', ok: false, reason: 'post_only' }, { cid: 'p3', ok: false, reason: 'outcome_unknown', uncertain: true }] }], 'one event per batch');
  assert.ok(venue.log.includes('place NO:SELL:70'));
  assert.ok(x.lastPlaceAt() > 0);
  x.execute({ type: 'cancel', cid: 'p1' });
  x.execute({ type: 'cancel', cid: 'adopted' });
  x.execute({ type: 'cancel', cid: 'p2' }); // rejected: certainly not resting
  x.execute({ type: 'cancel', cid: 'p3' }); // uncertain, no venue id
  await until(() => s.ctl().filter((c) => c.op === 'cancelled').flatMap((c) => (c as any).results).length === 3);
  assert.ok(venue.log.includes('cancel A,venue-7'), 'cancels of one drain go together');
  const cancelled = s.ctl().filter((c) => c.op === 'cancelled').flatMap((c) => (c as any).results);
  assert.deepEqual(cancelled.sort((a: any, b: any) => (a.cid < b.cid ? -1 : 1)), [{ cid: 'adopted', gone: true, oid: 'venue-7' }, { cid: 'p1', gone: true, oid: 'A' }, { cid: 'p2', gone: true }]); // oid: the venue order each cancel acted on
  assert.ok(s.ctl().some((c) => c.op === 'refused' && c.cid === 'p3' && c.why === 'no_venue_id'));
  // a cancel of an order still being placed waits for the reply
  x.execute(place('p4'));
  x.execute({ type: 'cancel', cid: 'p4' });
  await until(() => venue.log.some((l) => l.startsWith('cancel v')));
  x.execute({ type: 'cancel_all', cid: 'ca', why: 'test' });
  await until(() => s.ctl().some((c) => c.op === 'cancel_all_done'));
  assert.deepEqual(s.ctl().find((c) => c.op === 'cancel_all_done'), { op: 'cancel_all_done', cid: 'ca', ok: true });
  writeFileSync(join(dir, 'KILL'), '');
  const before = venue.log.length;
  x.execute(place('p5'));
  assert.deepEqual(s.ctl().at(-1), { op: 'refused', cid: 'p5', why: 'kill_file' });
  x.execute(place('p6'));
  assert.deepEqual(s.ctl().at(-1), { op: 'refused', cid: 'p6', why: 'inhibited:kill_file' });
  x.execute({ type: 'cancel', cid: 'p4' });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(venue.log.slice(before).filter((l) => l.startsWith('place')).length, 0, 'nothing placed after the kill file');
});

test('confirmed shutdown (Engine.stop): cancel-all, REST lag, two empty reads a gap apart, final cancel-all; six attempts when orders stay', async () => {
  const venue = new FakeVenueWrites();
  const s = sink();
  const x = new LiveMmExecutor({ emit: s.emit, venue, killFile: '/nonexistent/KILL', orderOf: () => undefined, now: () => 10_000 });
  const slept: number[] = [];
  const sleep = async (ms: number) => { slept.push(ms); };
  assert.equal(await x.confirmFlat({ restLagMs: 35_000, confirmGapMs: 5_000, sleep }), true);
  assert.deepEqual(venue.log, ['cancelAll', 'list', 'list', 'cancelAll']);
  assert.deepEqual(slept, [0, 0], 'never placed: no lag, no gap');

  x.observe(marketsEvent());
  x.execute(place('p1'));
  await until(() => x.inFlight() === 0);
  venue.log = []; slept.length = 0;
  assert.equal(await x.confirmFlat({ restLagMs: 35_000, confirmGapMs: 5_000, sleep }), true);
  assert.deepEqual(venue.log, ['cancelAll', 'list', 'list', 'cancelAll']);
  assert.ok(slept[0]! > 0 && slept[0]! <= 35_000 && slept[1] === 5_000, `waits ${slept}`);

  venue.log = []; slept.length = 0;
  venue.open = [{ id: 'o', marketId: COND, token: YES, outcome: 'YES', side: 'BUY', price: 40, size: 1, remaining: 1, placedAt: 0 }];
  const notes: string[] = [];
  assert.equal(await x.confirmFlat({ restLagMs: 0, confirmGapMs: 0, sleep, note: (_l, e) => notes.push(e) }), false);
  assert.equal(venue.log.filter((l) => l === 'cancelAll').length, 7);
  assert.equal(notes.filter((n) => n === 'cancel_all_incomplete').length, 6);
  assert.equal(notes.at(-1), 'cancel_all_unconfirmed');
});

test('shadow executor: nothing to send with, nothing reported, confirms at once', async () => {
  const x = new ShadowExecutor();
  for (const a of [place('a'), { type: 'cancel', cid: 'a' } as MmAction, { type: 'cancel_all', cid: 'b', why: 'x' } as MmAction]) x.execute(a);
  assert.equal(x.inFlight(), 0);
  assert.equal(await x.confirmFlat(), true);
  assert.deepEqual(Object.keys(x), ['kind', 'inhibited', 'sent'], 'holds no venue');
});

test('paper venue: post-only on arrival, fills at our price when the recorded book trades through, positions and cash follow', async () => {
  const s = sink();
  const later: (() => void)[] = [];
  let id = 0;
  const x = new PaperMmExecutor({ emit: s.emit, nextReqId: () => ++id, cash: 100, latencyMs: 1, later: (fn) => void later.push(fn) });
  const run = () => { while (later.length) later.shift()!(); };
  const ob = (n: number, kind: 'snapshot' | 'delta', bids: number[][], asks: number[][]): Event => ({ n, t: n, k: 'in', c: 'agara-mkt-0', d: JSON.stringify({ op: 'update', channel: 'orderbook', token_id: YES, sequence: n, data: { kind, bids, asks, tick_size: 1, price_scale: 100, size_scale: 100 } }) });
  x.start();
  x.observe(marketsEvent());
  x.observe(ob(2, 'snapshot', [[38, 5000]], [[45, 2000]])); // 50 shares bid at 38, 20 offered at 45
  x.execute(place('cross', { price: 45 }));
  x.execute(place('bid', { price: 40 }));
  x.execute(place('noask', { token: NO, side: 'BUY', price: 50 })); // NO bid 50 = YES ask 50
  run();
  await new Promise((r) => setImmediate(r));
  const placed = s.ctl().filter((c) => c.op === 'placed').flatMap((c) => (c as any).results);
  assert.deepEqual(placed, [{ cid: 'cross', ok: false, reason: 'post_only_would_cross' }, { cid: 'bid', ok: true, oid: 'paper-2' }, { cid: 'noask', ok: true, oid: 'paper-3' }]);
  x.observe(ob(3, 'delta', [], [[40, 600]])); // 6 shares offered at our bid: trades through it
  run();
  x.observe(ob(4, 'delta', [], [[40, 600]])); // the same liquidity again: not filled twice
  run();
  const fills = s.events.filter((e) => e.k === 'in' && e.c === 'paper-acct' && e.d.includes('"fill"')).map((e) => JSON.parse((e as any).d).data);
  assert.equal(fills.length, 1);
  assert.deepEqual([fills[0].side, fills[0].price, fills[0].size, fills[0].role, fills[0].token_id], ['BUY', 40, 600, 'MAKER', YES]);
  const acct = await x.account();
  assert.equal(acct.cash, 100 - 6 * 0.4);
  assert.deepEqual(acct.positions, [{ marketId: COND, yes: 6, no: 0, costYes: 2.4, costNo: 0 }]);
  assert.deepEqual(acct.orders.map((o) => [o.oid, o.remaining]), [['paper-2', 4], ['paper-3', 10]]);
  x.observe(ob(5, 'delta', [[52, 2000]], [])); // a YES bid at 52 crosses our YES ask at 50 (NO bid at 50)
  run();
  assert.deepEqual((await x.account()).positions[0], { marketId: COND, yes: 6, no: 10, costYes: 2.4, costNo: 5 });
  x.execute({ type: 'cancel_all', cid: 'ca', why: 'test' });
  run();
  assert.deepEqual(s.ctl().at(-1), { op: 'cancel_all_done', cid: 'ca', ok: true });
  assert.deepEqual((await x.account()).orders, []);
  assert.ok(s.events.every((e) => e.k !== 'req' || e.u.startsWith('paper:')), 'synthetic traffic only');
});
