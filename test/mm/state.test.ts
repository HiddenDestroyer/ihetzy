// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
// Decoder and state transitions of the maker state (src/mm/state.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Event } from '../../src/core/events.ts';
import { acceptFairs, acceptMaker } from '../../src/mm/docs.ts';
import { MakerState } from '../../src/mm/state.ts';
import type { MmOrder } from '../../src/mm/types.ts';
import { acceptFrame, bookFrame, cancelFrame, fairsDoc, fillFrame, makerDoc, mkt, SUBSCRIBED, T0 } from './helpers.ts';

let n = 0;
const ev = (t: number, e: Record<string, unknown>) => ({ n: ++n, t, ...e }) as Event;
const ctl = (t: number, body: unknown) => ev(t, { k: 'in', c: 'ctl', d: JSON.stringify(body) });
const M = mkt(1);

function fresh(): MakerState {
  const st = new MakerState();
  st.decode(ctl(T0, { op: 'doc', name: 'maker', body: makerDoc({ restLagMs: 35_000 }) }));
  st.decode(ctl(T0, { op: 'markets', reqT: T0, markets: [M] }));
  return st;
}
const pending = (cid: string, over: Partial<MmOrder> = {}): MmOrder => ({ cid, marketId: M.id, token: M.yesToken, outcome: 'YES', side: 'BUY', price: 40, size: 20, remaining: 20, state: 'pending', sentT: T0, placedAt: T0, tag: 't', ...over });
const acct = (t: number, rows: { oid: string; price?: number; remaining: number }[], extra: Record<string, unknown> = {}) =>
  ctl(t, { op: 'account', reqT: t, orders: rows.map((r) => ({ oid: r.oid, token: M.yesToken, side: 'BUY', price: r.price ?? 40, remaining: r.remaining })), positions: [], cash: 500, ...extra });

test('a fill that arrives before the placement reply is remembered by venue id', () => {
  const st = fresh();
  st.addPending(pending('k1'));
  const sig = st.decode(ev(T0 + 1, { k: 'in', c: 'agara-acct', d: fillFrame('o1', M.yesToken, 'BUY', 40, 5) }));
  assert.deepEqual(sig, [{ s: 'due', id: M.id }]);
  assert.equal(st.position(M.id)!.yes, 5);
  assert.equal(st.cash, -2); // 5 x 0.40 from the zero start
  st.decode(ctl(T0 + 2, { op: 'placed', results: [{ cid: 'k1', ok: true, oid: 'o1' }] }));
  const o = st.own.get('k1')!;
  assert.equal(o.state, 'live');
  assert.equal(o.remaining, 15);
  // fully filled before the reply: no phantom order
  st.addPending(pending('k2', { price: 41 }));
  st.decode(ev(T0 + 3, { k: 'in', c: 'agara-acct', d: fillFrame('o2', M.yesToken, 'BUY', 41, 20) }));
  st.decode(ctl(T0 + 4, { op: 'placed', results: [{ cid: 'k2', ok: true, oid: 'o2' }] }));
  assert.equal(st.own.has('k2'), false);
});

test('the accept can report a pre-fill size: remaining is never raised', () => {
  const st = fresh();
  st.addPending(pending('k1'));
  st.decode(ctl(T0, { op: 'placed', results: [{ cid: 'k1', ok: true, oid: 'o1' }] }));
  st.decode(ev(T0 + 1, { k: 'in', c: 'agara-acct', d: fillFrame('o1', M.yesToken, 'BUY', 40, 8) }));
  st.decode(ev(T0 + 2, { k: 'in', c: 'agara-acct', d: acceptFrame('o1', M.yesToken, 'BUY', 40, 20) }));
  assert.equal(st.own.get('k1')!.remaining, 12);
});

test('a stale REST snapshot never resurrects an order the stream closed', () => {
  const st = fresh();
  st.addPending(pending('k1'));
  st.decode(ctl(T0, { op: 'placed', results: [{ cid: 'k1', ok: true, oid: 'o1' }] }));
  st.decode(ev(T0 + 1, { k: 'in', c: 'agara-acct', d: cancelFrame('o1', M.yesToken, 'BUY', 40, 'USER_CANCELLED') }));
  assert.equal(st.own.size, 0);
  st.decode(acct(T0 + 2, [{ oid: 'o1', remaining: 20 }]));
  assert.equal(st.own.size, 0);
});

test('REST lag: an order is forgotten only when old enough and absent from two snapshots', () => {
  const st = fresh();
  st.addPending(pending('k1'));
  st.decode(ctl(T0, { op: 'placed', results: [{ cid: 'k1', ok: true, oid: 'o1' }] }));
  st.decode(acct(T0 + 10_000, []));
  st.decode(acct(T0 + 20_000, []));
  assert.ok(st.own.has('k1'), 'too young for REST to show it');
  st.decode(acct(T0 + 40_000, []));
  assert.ok(st.own.has('k1'), 'one mature miss is not enough');
  st.decode(acct(T0 + 50_000, []));
  assert.equal(st.own.has('k1'), false);
  // a seen order resets the count
  st.addPending(pending('k2'));
  st.decode(ctl(T0 + 50_000, { op: 'placed', results: [{ cid: 'k2', ok: true, oid: 'o2' }] }));
  st.decode(acct(T0 + 90_000, []));
  st.decode(acct(T0 + 91_000, [{ oid: 'o2', remaining: 20 }]));
  st.decode(acct(T0 + 92_000, []));
  assert.ok(st.own.has('k2'));
});

test('REST lag: positions and cash of a market that just filled are kept, others refreshed', () => {
  const st = fresh();
  st.decode(ev(T0, { k: 'in', c: 'agara-acct', d: fillFrame('x', M.yesToken, 'BUY', 40, 10) }));
  st.decode(acct(T0 + 1000, [], { positions: [{ marketId: M.id, yes: 0, no: 0, costYes: 0, costNo: 0 }], cash: 999 }));
  assert.equal(st.position(M.id)!.yes, 10);
  assert.equal(st.cash, -4);
  st.decode(acct(T0 + 40_000, [], { positions: [{ marketId: M.id, yes: 10, no: 0, costYes: 4, costNo: 0 }], cash: 996 }));
  assert.equal(st.cash, 996);
});

test('adopted orders: from the stream and from REST; a placement reply merges with its early accept', () => {
  const st = fresh();
  st.decode(ev(T0, { k: 'in', c: 'agara-acct', d: acceptFrame('ox', M.yesToken, 'BUY', 30, 10) }));
  st.decode(acct(T0 + 1, [{ oid: 'oy', price: 31, remaining: 7 }]));
  const ad = [...st.own.values()].filter((o) => o.adopted).map((o) => [o.cid, o.price, o.remaining]);
  assert.deepEqual(ad, [['adopt:ox', 30, 10], ['adopt:oy', 31, 7]]);
  // our order's accept beats its reply
  st.addPending(pending('k1'));
  st.decode(ev(T0 + 2, { k: 'in', c: 'agara-acct', d: acceptFrame('o1', M.yesToken, 'BUY', 40, 20) }));
  assert.ok(st.own.has('adopt:o1'));
  st.decode(ctl(T0 + 3, { op: 'placed', results: [{ cid: 'k1', ok: true, oid: 'o1' }] }));
  assert.equal(st.own.has('adopt:o1'), false);
  assert.equal(st.own.get('k1')!.oid, 'o1');
  assert.equal(st.byOid.get('o1'), 'k1');
  // an order REST then shows at an uncertain placement's price is adopted as its own order (a placement's
  // venue id comes only from its own reply); the placement counts as present while that row was unheld
  st.addPending(pending('k2', { price: 42 }));
  st.decode(ctl(T0 + 4, { op: 'placed', results: [{ cid: 'k2', ok: false, uncertain: true }] }));
  assert.equal(st.own.get('k2')!.uncertain, true);
  st.decode(acct(T0 + 5, [{ oid: 'ox', price: 30, remaining: 10 }, { oid: 'oy', price: 31, remaining: 7 }, { oid: 'o1', remaining: 20 }, { oid: 'o9', price: 42, remaining: 20 }]));
  assert.equal(st.own.get('k2')!.oid, undefined);
  assert.equal(st.byOid.get('o9'), 'adopt:o9');
  assert.equal([...st.own.values()].length, 5);
});

test('order books: snapshot, delta, gap by sequence reset and by socket close', () => {
  const st = fresh();
  assert.equal(st.book(M.id), null);
  st.decode(ev(T0, { k: 'in', c: 'agara-mkt-0', d: bookFrame(M.yesToken, [[40, 10], [39, 5]], [[45, 3]]) }));
  assert.deepEqual(st.book(M.id), { bids: [{ price: 40, size: 10 }, { price: 39, size: 5 }], asks: [{ price: 45, size: 3 }], ts: T0 });
  st.decode(ev(T0 + 1, { k: 'in', c: 'agara-mkt-0', d: bookFrame(M.yesToken, [[40, 0], [41, 2]], [], 2, 'delta') }));
  assert.deepEqual(st.book(M.id)!.bids, [{ price: 41, size: 2 }, { price: 39, size: 5 }]);
  // a 1000-scale frame is converted to the market's own ticks
  st.decode(ev(T0 + 2, { k: 'in', c: 'agara-mkt-0', d: JSON.stringify({ op: 'update', channel: 'orderbook', token_id: M.yesToken, sequence: 3, data: { kind: 'snapshot', bids: [[450, 1000]], asks: [], tick_size: 10, price_scale: 1000, size_scale: 1000 } }) }));
  assert.deepEqual(st.book(M.id)!.bids, [{ price: 45, size: 1 }]);
  st.decode(ev(T0 + 3, { k: 'in', c: 'agara-mkt-0', d: JSON.stringify({ op: 'sequence_reset', channel: 'orderbook', reason: 'lagged', token_id: M.yesToken }) }));
  assert.equal(st.book(M.id), null);
  assert.equal(st.bookUnknownSince(M.id, T0 + 99), T0 + 3);
  st.decode(ev(T0 + 4, { k: 'in', c: 'agara-mkt-0', d: bookFrame(M.yesToken, [[40, 0], [41, 2]], [], 4, 'delta') }));
  assert.equal(st.book(M.id), null, 'a delta without a snapshot means nothing');
  st.decode(ev(T0 + 5, { k: 'in', c: 'agara-mkt-0', d: bookFrame(M.yesToken, [[40, 1]], []) }));
  assert.ok(st.book(M.id));
  st.decode(ev(T0 + 6, { k: 'close', c: 'agara-mkt-0' }));
  assert.equal(st.book(M.id), null);
  // the NO token's book and unmanaged tokens are ignored
  st.decode(ev(T0 + 7, { k: 'in', c: 'agara-mkt-0', d: bookFrame(M.noToken, [[40, 1]], []) }));
  assert.equal(st.book(M.id), null);
});

test('account stream: up only after subscribed; a re-subscription or gap asks for a resync; venue cancels cool the market', () => {
  const st = fresh();
  assert.equal(st.acctUp, false);
  assert.deepEqual(st.decode(ev(T0, { k: 'in', c: 'agara-acct', d: SUBSCRIBED })), []);
  assert.equal(st.acctUp, true);
  st.decode(ev(T0 + 1, { k: 'close', c: 'agara-acct' }));
  assert.equal(st.acctUp, false);
  assert.deepEqual(st.decode(ev(T0 + 2, { k: 'in', c: 'agara-acct', d: SUBSCRIBED })), [{ s: 'resync', why: 'stream_reconnected' }]);
  assert.deepEqual(st.decode(ev(T0 + 3, { k: 'in', c: 'agara-acct', d: 'nonsense' })), [{ s: 'resync', why: 'stream_gap' }]);
  st.addPending(pending('k1'));
  st.decode(ctl(T0, { op: 'placed', results: [{ cid: 'k1', ok: true, oid: 'o1' }] }));
  const sig = st.decode(ev(T0 + 4, { k: 'in', c: 'agara-acct', d: cancelFrame('o1', M.yesToken, 'BUY', 40, 'INSUFFICIENT_COLLATERAL') }));
  assert.deepEqual(sig, [{ s: 'resync', why: 'venue_cancel' }, { s: 'due', id: M.id }]);
  assert.equal(st.coolMarket.get(M.id), T0 + 4 + 30_000);
  assert.equal(st.own.size, 0);
  assert.deepEqual(st.notes.find((x) => x.event === 'venue_cancelled_order')?.fields, { market: M.slug, reason: 'INSUFFICIENT_COLLATERAL' });
  // frames of tokens we do not manage are ignored (one note per token)
  st.decode(ev(T0 + 5, { k: 'in', c: 'agara-acct', d: fillFrame('z', 'other', 'BUY', 40, 5) }));
  st.decode(ev(T0 + 6, { k: 'in', c: 'agara-acct', d: fillFrame('z', 'other', 'BUY', 40, 5) }));
  assert.equal(st.notes.filter((x) => x.event === 'frame_for_unmanaged_token').length, 1);
  assert.equal(st.position(M.id), undefined);
});

test('placement results: rejection sets a price cooldown; cancel results', () => {
  const st = fresh();
  st.addPending(pending('k1'));
  assert.deepEqual(st.decode(ctl(T0, { op: 'placed', results: [{ cid: 'k1', ok: false, reason: 'post_only_would_cross' }] })), [{ s: 'due', id: M.id }]);
  assert.equal(st.rejected.get(`${M.yesToken}|BUY|40`), T0 + 30_000);
  st.addPending(pending('k2'));
  st.decode(ctl(T0, { op: 'placed', results: [{ cid: 'k2', ok: true, oid: 'o2' }] }));
  st.own.get('k2')!.state = 'cancelling';
  st.decode(ctl(T0, { op: 'cancelled', results: [{ cid: 'k2', gone: false }] }));
  assert.equal(st.own.get('k2')!.state, 'live');
  st.decode(ctl(T0, { op: 'cancelled', results: [{ cid: 'k2', gone: true }] }));
  assert.equal(st.own.size, 0);
});

test('maker document: a reload changes only the reloadable keys and never the realized-loss stop; a bad edit is ignored', () => {
  const st = new MakerState();
  st.decode(ctl(T0, { op: 'doc', name: 'maker', body: makerDoc() }));
  st.decode(ctl(T0, { op: 'doc', name: 'maker', body: makerDoc({ refreshMs: 9, portfolioBuyMultiple: 3, limits: { totalHeldCap: 1, realizedStop: 1, markSoft: 1, groupCap: 1 } }) }));
  assert.equal(st.cfg!.refreshMs, 1000);
  assert.equal(st.cfg!.portfolioBuyMultiple, 3);
  assert.equal(st.cfg!.limits.realizedStop, 150);
  st.decode(ctl(T0, { op: 'doc', name: 'maker', body: makerDoc({ portfolioBuyMultiple: -1 }) }));
  assert.equal(st.cfg!.portfolioBuyMultiple, 3);
  assert.deepEqual(st.notes.map((x) => x.event), ['config_reloaded', 'config_reload_failed']);
  assert.throws(() => acceptMaker({ quote: {}, limits: {}, fillCooldown: {}, portfolioBuyMultiple: 1 }, null), /refreshMs/);
});

test('fairs document: whole-file validation; a refused document keeps the previous copy', () => {
  const st = new MakerState();
  const day = 86_400_000;
  const good = fairsDoc({ a: 0.4, b: 0.6 });
  st.decode(ctl(T0, { op: 'doc', name: 'fairs', body: good }));
  assert.deepEqual(st.doc('fairs'), good);
  const kept = st.doc('fairs');
  const bad = (body: unknown) => {
    const before = st.notes.length;
    st.decode(ctl(T0, { op: 'doc', name: 'fairs', body }));
    assert.equal(st.doc('fairs'), kept, 'previous good copy kept');
    assert.equal(st.notes.at(-1)!.event, 'fairs_reload_failed');
    assert.equal(st.notes.length, before + 1);
  };
  bad(fairsDoc({ a: 0.4, b: 1.2 })); // not a probability
  bad(fairsDoc({ a: 0.4 })); // a row removed
  bad(fairsDoc({ a: 0.4, b: 0.6 }, T0 + 3_600_000)); // asOf after the event time
  bad(fairsDoc({ a: 0.4, b: [0.6, T0 + 9 * day] }, T0 - day)); // valid for 10 days
  bad(fairsDoc({ a: 0.4, b: 0.6 }, T0 - 2 * 3_600_000)); // asOf goes backwards
  bad({ fairs: { a: { probability: 0.4, effective_deadline: '2026-11-20T00:00:00Z' }, b: { probability: 0.5, asOf: '2026-11-17T00:00:00Z', effective_deadline: '2026-11-20T00:00:00Z' } } }); // no asOf
  // a newer review with an added row is accepted
  st.decode(ctl(T0, { op: 'doc', name: 'fairs', body: fairsDoc({ a: 0.45, b: 0.6, c: 0.1 }, T0 - 60_000) }));
  assert.notEqual(st.doc('fairs'), kept);
  assert.equal(st.notes.at(-1)!.event, 'fairs_loaded');
  assert.deepEqual(st.notes.at(-1)!.fields, { count: 3 });
  assert.throws(() => acceptFairs(fairsDoc({ a: 0.4 }), null, T0, day), /more than 1 days/);
});

test('the paper executor\'s account stream (paper-acct) is read exactly like the venue\'s', () => {
  const st = fresh();
  const paper = (t: number, d: string) => st.decode(ev(t, { k: 'in', c: 'paper-acct', d }));
  paper(T0, SUBSCRIBED);
  assert.equal(st.acctUp, true);
  st.addPending(pending('k1'));
  paper(T0 + 1, acceptFrame('p1', M.yesToken, 'BUY', 40, 20));
  st.decode(ctl(T0 + 2, { op: 'placed', results: [{ cid: 'k1', ok: true, oid: 'p1' }] }));
  assert.deepEqual(paper(T0 + 3, fillFrame('p1', M.yesToken, 'BUY', 40, 5)), [{ s: 'due', id: M.id }]);
  assert.equal(st.own.get('k1')!.remaining, 15);
  assert.equal(st.position(M.id)!.yes, 5);
  paper(T0 + 4, cancelFrame('p1', M.yesToken, 'BUY', 40, 'USER_CANCELLED'));
  assert.equal(st.own.size, 0);
  st.decode(ev(T0 + 5, { k: 'close', c: 'paper-acct' }));
  assert.equal(st.acctUp, false);
  assert.deepEqual(paper(T0 + 6, SUBSCRIBED), [{ s: 'resync', why: 'stream_reconnected' }]);
});
