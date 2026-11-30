// free signals: https://194-242-56-10.sslip.io/m/gh
// Regression tests for pending deadlines, deferred tails under a changed policy, REST books across stream gaps,
// exempt held markets, deadline settlement, stale account snapshots, token remaps and bootless replays.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Event } from '../../src/core/events.ts';
import { MakerReplay } from '../../src/core/machines/maker.ts';
import { replay } from '../../src/core/replay.ts';
import type { Book, Position } from '../../src/engine/types.ts';
import { MakerMachine } from '../../src/mm/machine.ts';
import { MakerState } from '../../src/mm/state.ts';
import type { CtlIn, MakerProfile, MmAction, MmMarket } from '../../src/mm/types.ts';
import { bookFrame, Edge, fairsDoc, fillFrame, makerDoc, mkt, QUOTE, T0 } from './helpers.ts';

type Place = Extract<MmAction, { type: 'place' }>;
type Row = { oid: string; token: string; side: 'BUY' | 'SELL'; price: number; remaining: number };
const M = mkt('focused');
// A side cap ($30 + the $10 ladder cap) below old + new bid ($24 + $27), so a replacement goes make-before-break in pieces.
const HQ = { ...QUOTE, marketCap: 30 };

// The harness: one bid at the 'target' document's price (or its levels); 60 shares in normal mode, capped by
// maxShares, 10 otherwise. REST lag 35 s.
const profile: MakerProfile = {
  name: 'focused', fairs: { fair: () => null },
  quoters: [{ name: 'fixed', owns: () => true, quote: (i) => {
    const d = i.view.doc('target') as { price?: number; levels?: [number, number][] } | undefined;
    const c = i.view.doc('maker') as ReturnType<typeof makerDoc>;
    const size = i.mode === 'normal' ? Math.min(60, c.quote.maxShares) : 10;
    return { levels: (d?.levels ?? [[d?.price ?? 40, size]]).map(([price, size]) => ({ side: 'bid' as const, price, size })), need: { min: 0, growth: 0 }, worst: 0, info: {} };
  } }],
};

class H {
  t = T0; n = 0; m = new MakerMachine(profile, { cidPrefix: 'focused.' });
  send(e: Record<string, unknown>): MmAction[] { const a = this.m.update({ ...e, n: ++this.n, t: this.t } as Event); this.m.drainNotes(); return a; }
  ctl(d: CtlIn | Record<string, unknown>) { return this.send({ k: 'in', c: 'ctl', d: JSON.stringify(d) }); }
  account(orders: Row[] = [], reqT = this.t) { return this.ctl({ op: 'account', reqT, orders, positions: [], cash: 1000 }); }
  boot(over: Record<string, unknown> = {}): Place[] {
    const b = this.send({ k: 'boot', v: 1, cfg: {} }).find((a) => a.type === 'cancel_all')!;
    this.ctl({ op: 'doc', name: 'maker', body: makerDoc({ blindMs: 1e12, restLagMs: 35_000, quote: HQ, ...over }) });
    this.ctl({ op: 'cancel_all_done', cid: b.cid, ok: true });
    this.ctl({ op: 'markets', reqT: this.t, markets: [M] });
    this.send({ k: 'in', c: 'agara-mkt-0', d: bookFrame(M.yesToken, [], []) });
    return this.account().filter((a): a is Place => a.type === 'place');
  }
  ack(a: Place, oid = 'oid:' + a.cid) { return this.ctl({ op: 'placed', results: [{ cid: a.cid, ok: true, oid }] }); }
  replacement() {
    const old = this.boot()[0]!; this.ack(old, 'old');
    const first = this.ctl({ op: 'doc', name: 'target', body: { price: 45 } }).find((a): a is Place => a.type === 'place')!;
    assert.equal(first.size, 10);
    const cancel = this.ack(first, 'first').find((a) => a.type === 'cancel')!;
    return { old, first, cancel };
  }
}

class S {
  st = new MakerState(); n = 0;
  ctl(t: number, d: Record<string, unknown>) { return this.st.decode({ k: 'in', c: 'ctl', d: JSON.stringify(d), n: ++this.n, t } as Event); }
  acct(t: number, d: string) { return this.st.decode({ k: 'in', c: 'agara-acct', d, n: ++this.n, t } as Event); }
  init(over: Record<string, unknown> = {}) {
    this.ctl(T0, { op: 'doc', name: 'maker', body: makerDoc(over) });
    this.ctl(T0, { op: 'markets', markets: [M] });
  }
  pending(cid = 'p', size = 10) {
    this.st.addPending({ cid, marketId: M.id, token: M.yesToken, outcome: 'YES', side: 'BUY', price: 40, size, remaining: size, state: 'pending', sentT: T0, placedAt: T0, tag: 'focused' });
  }
  account(t: number, orders: unknown[] = [], reqT = t) { return this.ctl(t, { op: 'account', reqT, orders, positions: [], cash: 100 }); }
}

// ---------------------------------------------------------------------------------------------------------------
// The pending deadline starts recovery; it does not prove absence.

test('two REST-lag-compatible empty reads keep a healthy unresolved placement and emit no duplicate', () => {
  const h = new H(); const initial = h.boot()[0]!;
  // The venue accepts at +34 s, its REST view lags 35 s, the placement reply is delayed.
  const acceptedAt = T0 + 34_000; const lag = 35_000;
  const rowsAt = (reqT: number): Row[] => (reqT - lag >= acceptedAt ? [{ oid: 'healthy', token: M.yesToken, side: 'BUY', price: 40, remaining: 60 }] : []);
  h.t = T0 + 35_000; const a1 = h.account(rowsAt(h.t));
  h.t = T0 + 36_000; const a2 = h.account(rowsAt(h.t));
  assert.ok(h.m.st.own.has(initial.cid), 'retained');
  assert.equal([...a1, ...a2].filter((a) => a.type === 'place').length, 0, 'no duplicate');
  // Later reads show the row: adopted as an order of its own while the placement awaits its reply ...
  h.t = acceptedAt + lag + 1; h.account(rowsAt(h.t));
  assert.equal(h.m.st.orders(M.id).length, 2);
  // ... and its reply binds it: one order.
  h.ctl({ op: 'placed', results: [{ cid: initial.cid, ok: true, oid: 'healthy' }] });
  assert.deepEqual(h.m.st.orders(M.id).map((o) => [o.cid, o.oid, o.remaining, o.uncertain]), [[initial.cid, 'healthy', 60, false]]);
});

test('a removed market keeps its identity through the deadline, so a late fill is accounted', () => {
  const h = new H(); h.boot();
  h.t = T0 + 1; h.ctl({ op: 'markets', reqT: h.t, markets: [] });
  h.t = T0 + 35_000; h.account(); h.t = T0 + 36_000; h.account();
  h.t++; h.send({ k: 'in', c: 'agara-acct', d: fillFrame('healthy', M.yesToken, 'BUY', 40, 4) });
  assert.equal(h.m.st.cash, 998.4);
  assert.equal(h.m.st.position(M.id)?.yes, 4);
});

test('an unresolved placement is held until its reply; the late reply resolves it', () => {
  const s = new S(); s.init({ restLagMs: 35_000 }); s.account(T0); s.pending();
  s.account(T0 + 40_000); // deadline: unresolved
  const o = s.st.own.get('p')!;
  assert.deepEqual([o.state, o.uncertain], ['live', true]);
  // Without a reply no read proves it absent, however late.
  for (const dt of [41_000, 100_000, 150_000, 155_000, 160_000]) s.account(T0 + dt);
  assert.ok(s.st.own.has('p'), 'held until its reply');
  // The reply arrives, after a 3-share fill on the stream: accounted, its own order with what is left.
  s.acct(T0 + 160_500, fillFrame('late', M.yesToken, 'BUY', 40, 3));
  assert.equal(s.st.position(M.id)?.yes, 3);
  const sig = s.ctl(T0 + 161_000, { op: 'placed', results: [{ cid: 'p', ok: true, oid: 'late' }] });
  assert.deepEqual(s.st.orders(M.id).map((x) => [x.cid, x.oid, x.remaining]), [['p', 'late', 7]]);
  assert.ok(sig.some((x) => x.s === 'due'), 'its market is re-planned (the adopted order kept or cancelled)');
});

test('at the deadline a same-price order adopted from the stream stays its own order; the placement waits for its reply', () => {
  const s = new S(); s.init({ restLagMs: 35_000 }); s.account(T0); s.pending();
  s.acct(T0 + 1, JSON.stringify({ op: 'update', channel: 'account_events', sequence: 1, data: { kind: 'order_accepted', order_id: 'race', order_hash: '0x0', token_id: M.yesToken, side: 'BUY', price: 40, remaining_size: 10_000, price_scale: 100, size_scale: 1000, tif: 'GTC' } }));
  s.account(T0 + 40_000); // empty: its view predates the accept
  assert.deepEqual([...s.st.own.values()].map((o) => [o.cid, o.oid ?? null, o.state, o.uncertain ?? false]), [['p', null, 'live', true], ['adopt:race', 'race', 'live', false]]);
  s.ctl(T0 + 41_000, { op: 'placed', results: [{ cid: 'p', ok: true, oid: 'race' }] });
  assert.deepEqual([...s.st.own.values()].map((o) => [o.cid, o.oid]), [['p', 'race']]);
});

test('a definite result forgets an unresolved placement at once (rejection; a confirmed reply resolves it)', () => {
  const s = new S(); s.init({ restLagMs: 35_000 }); s.account(T0); s.pending('a'); s.pending('b');
  s.account(T0 + 40_000);
  s.ctl(T0 + 41_000, { op: 'placed', results: [{ cid: 'a', ok: false, reason: 'post_only_would_cross' }, { cid: 'b', ok: true, oid: 'ob' }] });
  assert.equal(s.st.own.has('a'), false);
  assert.deepEqual([s.st.own.get('b')?.oid, s.st.own.get('b')?.uncertain], ['ob', false]);
});

test('an uncertain placement is never dropped by a cancel, and its key is not placed twice while unresolved', () => {
  const h = new H(); const a = h.boot()[0]!;
  h.ctl({ op: 'placed', results: [{ cid: a.cid, ok: false, uncertain: true, reason: 'timeout' }] });
  const acts = h.ctl({ op: 'doc', name: 'target', body: { price: 45 } });
  assert.ok(h.m.st.own.has(a.cid), 'kept (the engine drops it)');
  assert.equal(acts.filter((x) => x.type === 'cancel').length, 0, 'nothing to cancel without a venue id');
  assert.deepEqual(acts.filter((x): x is Place => x.type === 'place').map((x) => x.price), [45]);
  // back to 40 while it is unresolved: no second order at its key
  for (const x of acts.filter((x): x is Place => x.type === 'place')) h.ack(x);
  const back = h.ctl({ op: 'doc', name: 'target', body: { price: 40 } });
  assert.equal(back.filter((x): x is Place => x.type === 'place' && x.price === 40).length, 0);
  // the stream shows an order resting at its key: adopted as its own order, handled like any order; the
  // placement stays unresolved until absence after its reply is proven
  h.send({ k: 'in', c: 'agara-acct', d: JSON.stringify({ op: 'update', channel: 'account_events', sequence: 1, data: { kind: 'order_accepted', order_id: 'u', order_hash: '0x0', token_id: M.yesToken, side: 'BUY', price: 40, remaining_size: 60_000, price_scale: 100, size_scale: 1000, tif: 'GTC' } }) });
  assert.deepEqual([h.m.st.own.get(a.cid)?.oid, h.m.st.own.get(a.cid)?.uncertain], [undefined, true]);
  assert.equal(h.m.st.byOid.get('u'), 'adopt:u');
});

// ---------------------------------------------------------------------------------------------------------------
// A deferred tail is re-planned under today's policy, and still converges.

for (const change of ['minimum_only', 'maxShares'] as const) test(`no obsolete tail after ${change}`, () => {
  const h = new H(); const { cancel } = h.replacement();
  if (change === 'minimum_only') {
    h.ctl({ op: 'pnl', status: 'invalid' }); h.t += 120_001; h.ctl({ op: 'pnl', status: 'invalid' });
    assert.equal(h.m.guard, 'minimum_only');
  } else h.ctl({ op: 'doc', name: 'maker', body: makerDoc({ blindMs: 1e12, restLagMs: 35_000, quote: { ...HQ, maxShares: 10 } }) });
  const placed = h.ctl({ op: 'cancelled', results: [{ cid: cancel.cid, gone: true }] }).filter((a): a is Place => a.type === 'place');
  assert.equal(placed.reduce((n, a) => n + a.size, 0), 0); // the acknowledged first piece already is the new 10-share target
});

test('unchanged policy still completes the replacement (top-up of the first piece)', () => {
  const h = new H(); const { cancel } = h.replacement();
  assert.deepEqual(h.ctl({ op: 'cancelled', results: [{ cid: cancel.cid, gone: true }] }).filter((a): a is Place => a.type === 'place').map((a) => [a.price, a.size]), [[45, 50]]);
});

test('V2: the reviewed-fair quoter sends nothing above a freshly reduced maxShares', () => {
  const q = { ...QUOTE, ladderLevels: 0 };
  const e = new Edge({ markets: [M], fairs: { [M.id]: 0.5 }, maker: { quote: q, blindMs: 1e12 }, foreign: new Map([[M.id, { bids: [{ price: 48, size: 60 }], asks: [{ price: 52, size: 60 }], ts: T0 }]]) });
  e.boot(); e.timer(2500); e.manual = true;
  assert.ok([...e.orders.values()].some((o) => o.remaining > 10));
  e.foreign.set(M.id, { bids: [{ price: 38, size: 60 }], asks: [{ price: 42, size: 60 }], ts: e.t });
  e.snapshot(M.id);
  e.ctl({ op: 'doc', name: 'fairs', body: fairsDoc({ [M.id]: 0.4 }, e.t) });
  assert.ok(e.waiting > 0);
  e.step(); // the first pieces are acknowledged; the cancels are queued, unresolved
  const i = e.acts.length;
  e.ctl({ op: 'doc', name: 'maker', body: makerDoc({ quote: { ...q, maxShares: 10 }, blindMs: 1e12 }) });
  e.step(); // the cancels are confirmed under the new maxShares
  assert.equal(e.placesSince(i).filter((a) => a.size > 10).length, 0, JSON.stringify(e.placesSince(i)));
});

test('a large replacement split by the side cap converges in two rounds, also repeated 100 times', () => {
  const h = new H(); const acts = h.boot({ quote: { ...QUOTE, ladderLevels: 0 } }); // side cap $40
  const venue = new Map<string, Place>(); let seq = 0;
  const settle = (initial: MmAction[]) => {
    const queue = [...initial]; let places = 0, rounds = 0;
    while (queue.length) {
      assert.ok(++rounds < 50, 'a replacement must settle in a bounded number of actions');
      const a = queue.shift()!;
      if (a.type === 'place') { places++; const oid = 'v' + ++seq; venue.set(oid, a); queue.push(...h.ack(a, oid)); }
      if (a.type === 'cancel') { const oid = h.m.st.own.get(h.m.st.resolve(a.cid))?.oid; if (oid) venue.delete(oid); queue.push(...h.ctl({ op: 'cancelled', results: [{ cid: a.cid, gone: true }] })); }
    }
    return places;
  };
  settle(acts);
  for (let i = 0; i < 100; i++) {
    h.t += 2500;
    const price = i % 2 ? 40 : 45;
    const size = i % 2 ? 90 : 80; // $36 / $36: the old order's dollars plus the new one never fit $40 together
    const places = settle(h.ctl({ op: 'doc', name: 'target', body: { levels: [[price, size]] } }));
    settle(h.send({ k: 'timer' }));
    assert.equal(places, 2, `reprice ${i}: one minimum piece first, then one top-up`);
    const os = [...h.m.st.own.values()];
    assert.ok(os.every((o) => o.state === 'live' && o.price === price), `reprice ${i}`);
    assert.equal(os.reduce((n, o) => n + o.remaining, 0), size);
    assert.equal(venue.size, os.length);
  }
});

// ---------------------------------------------------------------------------------------------------------------
// A REST book requested before the latest gap never heals it.

const bookSetup = () => {
  const st = new MakerState(), m = mkt('rest-boundary');
  let n = 0;
  const feed = (dt: number, c: string, body: unknown) => st.decode({ n: ++n, t: T0 + dt, k: 'in', c, d: typeof body === 'string' ? body : JSON.stringify(body) } as Event);
  const reset = (dt: number) => feed(dt, 'agara-mkt-0', { op: 'sequence_reset', channel: 'orderbook', token_id: m.yesToken, reason: 'lagged' });
  const rest = (dt: number, requested: number, bid = 30) => feed(dt, 'ctl', { op: 'book', marketId: m.id, reqT: T0 + requested, bids: [{ price: bid, size: 10 }], asks: [{ price: 70, size: 10 }] });
  feed(0, 'ctl', { op: 'markets', markets: [m], reqT: T0 });
  feed(1, 'agara-mkt-0', bookFrame(m.yesToken, [[48, 60]], [[52, 60]]));
  return { st, m, feed, reset, rest };
};

test('a reset before the first book snapshot rejects a REST read started before that reset', () => {
  const st = new MakerState(), m = mkt('first-gap'); let n = 0;
  const feed = (dt: number, c: string, body: unknown) => st.decode({ n: ++n, t: T0 + dt, k: 'in', c, d: JSON.stringify(body) } as Event);
  feed(0, 'ctl', { op: 'markets', markets: [m], reqT: T0 });
  feed(30, 'agara-mkt-0', { op: 'sequence_reset', channel: 'orderbook', token_id: m.yesToken, reason: 'lagged' });
  feed(40, 'ctl', { op: 'book', marketId: m.id, reqT: T0 + 20, bids: [{ price: 30, size: 10 }], asks: [{ price: 70, size: 10 }] });
  assert.equal(st.book(m.id), null);
  assert.deepEqual(st.bookWanted(T0 + 40, 30), [m.id]);
  feed(50, 'ctl', { op: 'book', marketId: m.id, reqT: T0 + 31, bids: [{ price: 30, size: 10 }], asks: [{ price: 70, size: 10 }] });
  assert.equal(st.book(m.id)!.bids[0]!.price, 30);
});

for (const secondGap of ['reset', 'malformed', 'close'] as const) test(`a REST read requested before a second ${secondGap} cannot heal the latest gap`, () => {
  const { st, m, feed, reset, rest } = bookSetup();
  reset(10);
  if (secondGap === 'reset') reset(30);
  if (secondGap === 'malformed') feed(30, 'agara-mkt-0', '{bad json');
  if (secondGap === 'close') st.decode({ n: 100, t: T0 + 30, k: 'close', c: 'agara-mkt-0', code: 1006, why: 'gap' });
  rest(40, 20);
  assert.equal(st.book(m.id), null);
  assert.equal(st.bookUnknownSince(m.id, T0 + 40), T0 + 10, 'blindness is measured from the first gap');
  rest(50, 31);
  assert.equal(st.book(m.id)!.bids[0]!.price, 30, 'a read requested after the latest gap recovers');
});

test('controls: newer stream frames win, out-of-order REST keeps the newest, trade-channel resets are ignored', () => {
  const a = bookSetup();
  a.feed(20, 'agara-mkt-0', bookFrame(a.m.yesToken, [[49, 60]], [[51, 60]], 2, 'delta'));
  a.rest(30, 19); a.rest(31, 20);
  assert.equal(a.st.book(a.m.id)!.bids[0]!.price, 49);
  const b = bookSetup();
  b.rest(25, 20, 31); b.rest(30, 15, 29); b.rest(31, 20, 28);
  assert.equal(b.st.book(b.m.id)!.bids[0]!.price, 31);
  const c = bookSetup();
  c.reset(20); c.rest(30, 19); assert.equal(c.st.book(c.m.id), null); c.rest(40, 21); assert.equal(c.st.book(c.m.id)!.bids[0]!.price, 30);
  const d = bookSetup();
  d.feed(20, 'agara-mkt-0', { op: 'sequence_reset', channel: 'trades', condition_id: d.m.id });
  assert.ok(d.st.book(d.m.id));
});

// ---------------------------------------------------------------------------------------------------------------
// An exempt held market keeps its exemption when it is no longer quoted.

const FOREIGN_BOOK: Book = { bids: [{ price: 48, size: 100 }], asks: [{ price: 52, size: 100 }], ts: 0 };
const pos = (m: MmMarket, yes = 300, costYes = 150): Position => ({ marketId: m.id, yes, no: 0, costYes, costNo: 0 });
const markDoc = (ms: MmMarket[], ids: string[]) => ({ markets: ms.map((m) => ({ condition_id: m.id, held_exempt: ids.includes(m.id) })) });

test('an exempt held market removed from discovery still does not count against the total-held cap', () => {
  const a = mkt(1), b = mkt(2);
  const e = new Edge({ markets: [a, b], positions: [pos(a)], cash: 2000, fairs: { [a.id]: 0.5, [b.id]: 0.5 }, foreign: new Map([[a.id, FOREIGN_BOOK], [b.id, FOREIGN_BOOK]]) });
  e.boot();
  e.ctl({ op: 'doc', name: 'markets', body: markDoc([a, b], [a.id]) });
  for (let i = 0; i < 20; i++) e.timer(2000);
  assert.equal(e.m.st.mode, 'normal');
  e.markets = [b]; e.ctl({ op: 'markets', reqT: e.t, markets: [b] });
  for (let i = 0; i < 20; i++) e.timer(2000);
  assert.equal(e.m.st.market(a.id), undefined);
  assert.equal(e.m.st.position(a.id)!.yes, 300);
  assert.equal(e.m.st.mode, 'normal');
  assert.ok(e.m.wanted.get(b.id)!.some((o) => o.size > 10), 'the unrelated market is not shrunk to minimum size');
  // control: without the mark the retired position counts again (released explicitly)
  e.ctl({ op: 'doc', name: 'markets', body: { markets: markDoc([a, b], []).markets.map((r) => ({ ...r, manual_position_release: true })) } });
  for (let i = 0; i < 20; i++) e.timer(2000);
  assert.equal(e.m.st.mode, 'minimum_only');
});

// ---------------------------------------------------------------------------------------------------------------
// Deadline settlement, stale snapshots, token remaps.

test('deadline settlement applies fills seen before it (remaining 6, not 10)', () => {
  const s = new S(); s.init(); s.account(T0); s.pending();
  s.acct(T0 + 10_000, fillFrame('o', M.yesToken, 'BUY', 40, 4));
  s.account(T0 + 40_000, [{ oid: 'o', token: M.yesToken, side: 'BUY', price: 40, remaining: 10 }]); // row as of +5 s
  s.ctl(T0 + 40_001, { op: 'placed', results: [{ cid: 'p', ok: true, oid: 'o' }] });
  assert.equal(s.st.position(M.id)?.yes, 4); assert.equal(s.st.cash, 98.4);
  assert.equal(s.st.own.get('p')?.remaining, 6);
});

test('an account snapshot requested before one already applied changes nothing; new orders are still adopted', () => {
  const s = new S(); s.init(); s.pending();
  s.ctl(T0 + 1, { op: 'placed', results: [{ cid: 'p', ok: true, oid: 'o' }] });
  s.account(T0 + 40_000); s.account(T0 + 45_000);
  assert.equal(s.st.own.size, 0);
  const sig = s.account(T0 + 46_000, [{ oid: 'o', token: M.yesToken, side: 'BUY', price: 40, remaining: 10 }], T0 + 10_000);
  assert.equal(s.st.own.size, 0, 'no resurrection');
  assert.deepEqual(sig.map((x) => x.s), ['account_stale']);
  s.account(T0 + 50_000, [{ oid: 'o2', token: M.yesToken, side: 'BUY', price: 41, remaining: 5 }]);
  assert.deepEqual([...s.st.own.values()].map((o) => o.oid), ['o2']);
});

test('replacing only the NO token retires the old identity; 100 such remaps leave nothing after a mature read', () => {
  const s = new S(); s.init({ restLagMs: 1000 });
  for (let i = 0; i < 100; i++) s.ctl(T0 + i, { op: 'markets', markets: [{ ...M, noToken: 'no-' + i }] });
  s.ctl(T0 + 100, { op: 'markets', markets: [] }); s.account(T0 + 5000);
  assert.equal((s.st as any).byToken.size, 0); assert.equal((s.st as any).retired.size, 0);
  // control: both tokens changed
  const c = new S(); c.init({ restLagMs: 1000 });
  for (let i = 0; i < 100; i++) c.ctl(T0 + i, { op: 'markets', markets: [{ ...M, yesToken: 'y-' + i, noToken: 'n-' + i }] });
  c.ctl(T0 + 100, { op: 'markets', markets: [] }); c.account(T0 + 5000);
  assert.equal((c.st as any).byToken.size, 0); assert.equal((c.st as any).retired.size, 0);
});

test('while the market is quoted, the kept YES token stays mapped and the replaced NO token still accounts late fills', () => {
  const s = new S(); s.init({ restLagMs: 1000 });
  s.ctl(T0, { op: 'markets', markets: [{ ...M, noToken: 'no-new' }] });
  s.acct(T0 + 1, fillFrame('x', M.noToken, 'BUY', 60, 2)); // old NO token, within the lag
  assert.equal(s.st.position(M.id)?.no, 2);
  s.account(T0 + 5000);
  assert.equal((s.st as any).byToken.get(M.yesToken)?.m.noToken, 'no-new');
  assert.equal((s.st as any).byToken.has(M.noToken), false, 'old NO pruned after a mature read');
});

// ---------------------------------------------------------------------------------------------------------------
// A replay without its boot event fails.

test('a bootless slice throws instead of reporting zero mismatches', () => {
  const lines: string[] = [];
  assert.throws(() => replay([{ k: 'timer', n: 2, t: T0 }] as Event[], new MakerReplay((l) => lines.push(l))), /boot/i);
  assert.ok(lines.some((l) => l.includes('no_boot_event')));
  // with its boot event it runs
  const ok = replay([{ k: 'boot', v: 1, n: 1, t: T0, cfg: { mm: { profile: 'v2' } } }, { k: 'timer', n: 2, t: T0 + 1000 }] as Event[], new MakerReplay());
  assert.equal(ok.events, 2);
});
