// free signals: https://194-242-56-10.sslip.io/m/gh
// Regression tests for maker safety rules: fair dates need an offset, trades frames never touch books, removed
// markets keep their accounting identity, one order identity through a race, operation deadlines, deferred tails
// re-checked when they go, the aggregate side cap in the plan, and bounded tables over a long run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Event } from '../../src/core/events.ts';
import { levelsToOrders } from '../../src/engine/orders.ts';
import type { NewOrder } from '../../src/engine/types.ts';
import { acceptFairs } from '../../src/mm/docs.ts';
import { MakerMachine } from '../../src/mm/machine.ts';
import { machineSideCap, planMarket } from '../../src/mm/plan.ts';
import { V2_PROFILE } from '../../src/mm/quoters/v2.ts';
import { MakerState } from '../../src/mm/state.ts';
import type { CtlIn, MakerProfile, MmAction, MmOrder } from '../../src/mm/types.ts';
import { acceptFrame, bookFrame, Edge, fillFrame, makerDoc, mkt, QUOTE, T0 } from './helpers.ts';

type Place = Extract<MmAction, { type: 'place' }>;
const iso = (ms: number) => new Date(ms).toISOString();

// ---------------------------------------------------------------------------------------------------------------
// A fair date without an offset is refused, identically in every timezone.

/** Child mode: run the timezone fixture and print what the machine made of it. */
function tzChild(): void {
  const t = Date.UTC(2026, 10, 17, 10);
  const m = mkt('tz');
  const machine = new MakerMachine(V2_PROFILE, { cidPrefix: 'tz', shadow: true });
  const maker = makerDoc();
  maker.quote.ladderLevels = 0;
  const out: Record<string, unknown> = {};
  for (const [name, asOf, deadline] of [['ambiguous', '2026-11-16T12:00:00', '2026-11-17T12:00:00'], ['explicit', '2026-11-16T16:00:00+04:00', '2026-11-17T12:00:00Z']] as const) {
    const mm = name === 'ambiguous' ? machine : new MakerMachine(V2_PROFILE, { cidPrefix: 'tz', shadow: true });
    const inputs = [
      { k: 'boot', v: 1, cfg: {} },
      { k: 'in', c: 'ctl', d: JSON.stringify({ op: 'doc', name: 'maker', body: maker }) },
      { k: 'in', c: 'ctl', d: JSON.stringify({ op: 'doc', name: 'fairs', body: { fairs: { [m.id]: { probability: 0.5, asOf, effective_deadline: deadline } } } }) },
      { k: 'in', c: 'ctl', d: JSON.stringify({ op: 'doc', name: 'markets', body: { markets: [{ condition_id: m.id }] } }) }, // required: no market is eligible without a markets document
      { k: 'in', c: 'ctl', d: JSON.stringify({ op: 'markets', reqT: t, markets: [m] }) },
      { k: 'in', c: 'agara-mkt-0', d: bookFrame(m.yesToken, [[48, 60]], [[52, 60]]) },
      { k: 'in', c: 'ctl', d: JSON.stringify({ op: 'account', reqT: t, orders: [], positions: [], cash: 1000 }) },
      { k: 'timer' },
    ];
    const notes: string[] = [];
    inputs.forEach((e, i) => { mm.update({ ...e, n: i + 1, t: t + (i === inputs.length - 1 ? 2500 : 0) } as Event); notes.push(...mm.drainNotes().map((n) => n.event)); });
    out[name] = { refused: notes.includes('fairs_reload_failed'), wanted: mm.wanted.get(m.id) };
  }
  writeSync(1, JSON.stringify(out));
  process.exit(0); // child mode registers no tests
}

if (process.env.MM_TZ_CHILD === '1') tzChild();
else {
  test('fair dates must carry Z or a numeric offset; an ambiguous document is refused whole', () => {
    const now = Date.parse('2026-11-17T12:00:00Z');
    const good = { probability: 0.4, asOf: '2026-11-17T10:00:00Z', effective_deadline: '2026-11-18T10:00:00Z' };
    for (const bad of [{ asOf: '2026-11-17T10:00:00' }, { effective_deadline: '2026-11-18T10:00:00' }, { validUntil: '2026-11-18' }, { asOf: 1763373600000 }, { asOf: 'Tue, 17 Nov 2026 10:00:00 GMT' }]) {
      assert.throws(() => acceptFairs({ fairs: { '0xa': good, '0xb': { ...good, ...bad } } }, null, now), /RFC 3339/, JSON.stringify(bad));
    }
    const a = acceptFairs({ fairs: { '0xa': good, '0xb': { ...good, asOf: '2026-11-17T14:00:00+04:00', validUntil: '2026-11-18T10:00:00.000z' } } }, null, now);
    assert.equal(a.get('0xb')!.asOf, a.get('0xa')!.asOf);
  });

  test('the same logged inputs give the same result in UTC and Pacific/Auckland (ambiguous refused, explicit accepted)', () => {
    const self = fileURLToPath(import.meta.url);
    const run = (TZ: string) => JSON.parse(execFileSync(process.execPath, [self], { env: { ...process.env, TZ, MM_TZ_CHILD: '1' }, encoding: 'utf8' }));
    const utc = run('UTC');
    const other = run('Pacific/Auckland');
    assert.deepEqual(utc, other);
    assert.equal(utc.ambiguous.refused, true);
    assert.equal(utc.explicit.refused, false);
    assert.ok(utc.explicit.wanted.length > 0);
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Trades-channel frames and resets never touch books; REST books recover a market; bookWanted.

const decodeAll = (st: MakerState) => {
  let n = 0;
  return (t: number, c: string, d: unknown) => st.decode({ k: 'in', c, d: typeof d === 'string' ? d : JSON.stringify(d), n: ++n, t } as Event);
};

test('a trades-channel reset or error leaves the books alone; an orderbook reset naming a condition forgets that book only', () => {
  const st = new MakerState();
  const feed = decodeAll(st);
  const ms = [mkt('ta'), mkt('tb')];
  feed(T0, 'ctl', { op: 'markets', markets: ms });
  for (const m of ms) feed(T0, 'agara-mkt-0', bookFrame(m.yesToken, [[48, 60]], [[52, 60]]));
  const known = () => ms.map((m) => st.book(m.id) !== null);
  feed(T0, 'agara-mkt-0', { op: 'update', channel: 'trades', condition_id: ms[0]!.id, sequence: 1, data: { kind: 'trade', fill_id: 'f1', taker_token_id: ms[0]!.yesToken, maker_token_id: ms[0]!.yesToken, side: 'BUY', price: 50, size: 1000, price_scale: 100, size_scale: 1000, settlement_mode: 'NORMAL' } });
  feed(T0, 'agara-mkt-0', { op: 'update', channel: 'trades', condition_id: ms[0]!.id, sequence: 2, data: { kind: 'trade', price: 'garbage' } });
  feed(T0, 'agara-mkt-0', { op: 'sequence_reset', channel: 'trades', condition_id: ms[0]!.id, reason: 'lagged' });
  feed(T0, 'agara-mkt-0', { op: 'error', channel: 'trades', condition_id: ms[1]!.id, code: 'x', action: 'reconnect' });
  for (const m of ms) feed(T0, 'agara-mkt-0', bookFrame(m.yesToken, [[49, 60]], [[51, 60]], 2, 'delta'));
  assert.deepEqual(known(), [true, true]);
  assert.equal(st.book(ms[0]!.id)!.bids[0]!.price, 49);
  feed(T0, 'agara-mkt-0', { op: 'sequence_reset', channel: 'orderbook', condition_id: ms[1]!.id, reason: 'lagged' });
  assert.deepEqual(known(), [true, false]);
  feed(T0, 'agara-mkt-0', { op: 'sequence_reset', channel: 'orderbook', reason: 'lagged' }); // names nothing: the whole connection
  assert.deepEqual(known(), [false, false]);
});

test('a REST book replaces a book only when newer than the last stream update; bookWanted = unknown or not audited', () => {
  const st = new MakerState();
  const feed = decodeAll(st);
  const m = mkt('rb');
  feed(T0, 'ctl', { op: 'markets', markets: [m] });
  assert.deepEqual(st.bookWanted(T0, 30_000), [m.id]); // never seen
  const rest = (t: number, reqT: number, bid: number) => feed(t, 'ctl', { op: 'book', marketId: m.id, reqT, bids: [{ price: bid, size: 10 }], asks: [{ price: 60, size: 5 }, { price: 70, size: 0 }] } satisfies CtlIn);
  rest(T0 + 100, T0 + 50, 40);
  assert.deepEqual(st.book(m.id)!.bids, [{ price: 40, size: 10 }]);
  assert.deepEqual(st.book(m.id)!.asks, [{ price: 60, size: 5 }]);
  assert.deepEqual(st.bookWanted(T0 + 30_000, 30_000), []);
  feed(T0 + 1000, 'agara-mkt-0', bookFrame(m.yesToken, [[45, 10]], [[55, 10]]));
  rest(T0 + 1200, T0 + 900, 30); // requested before the stream snapshot was applied: ignored
  assert.equal(st.book(m.id)!.bids[0]!.price, 45);
  rest(T0 + 1300, T0 + 1100, 31); // requested after it: authoritative
  assert.equal(st.book(m.id)!.bids[0]!.price, 31);
  rest(T0 + 1400, T0 + 1050, 32); // older than the REST book already applied
  assert.equal(st.book(m.id)!.bids[0]!.price, 31);
  assert.deepEqual(st.bookWanted(T0 + 31_100, 30_000), []);
  assert.deepEqual(st.bookWanted(T0 + 31_101, 30_000), [m.id]); // a quiet stream is audited
  // a gap: a REST read requested before the gap does not make the book known again; one after it does
  feed(T0 + 40_000, 'agara-mkt-0', { op: 'sequence_reset', channel: 'orderbook', token_id: m.yesToken });
  rest(T0 + 40_100, T0 + 39_000, 33);
  assert.equal(st.book(m.id), null);
  rest(T0 + 40_200, T0 + 40_100, 34);
  assert.equal(st.book(m.id)!.bids[0]!.price, 34);
  feed(T0 + 40_300, 'ctl', { op: 'book', marketId: 'nope', reqT: T0 + 40_300, bids: [], asks: [] });
  feed(T0 + 40_300, 'ctl', { op: 'book', marketId: m.id, reqT: T0 + 40_300, bids: 'x', asks: [] });
  assert.equal(st.book(m.id)!.bids[0]!.price, 34);
});

test('a stream-only book outage does not darken a market fed by REST books; bookWanted on the machine', () => {
  const m = mkt(1);
  const edge = new Edge({ markets: [m], fairs: { [m.id]: 0.5 }, maker: { bookAuditMs: 20_000 } });
  edge.boot();
  assert.ok(edge.orders.size > 0);
  assert.deepEqual(edge.m.bookWanted(edge.t), []);
  edge.feed({ k: 'in', c: 'agara-mkt-0', d: JSON.stringify({ op: 'sequence_reset', channel: 'orderbook', reason: 'lagged', token_id: m.yesToken }) });
  assert.deepEqual(edge.m.bookWanted(edge.t), [m.id]);
  for (let s = 0; s < 62; s++) {
    edge.timer(1000);
    if (edge.m.bookWanted(edge.t).includes(m.id)) {
      edge.ctl({ op: 'book', marketId: m.id, reqT: edge.t, bids: [{ price: 40, size: 50 }], asks: [{ price: 60, size: 50 }] });
    }
    if (s % 20 === 0) edge.ctl(edge.account());
  }
  edge.ctl(edge.account());
  edge.timer(1000);
  assert.equal(edge.m.blind, false);
  assert.ok(edge.orders.size > 0, 'still quoting');
  assert.equal(edge.notesOf('book_blind_cancel_market').length, 0);
});

// ---------------------------------------------------------------------------------------------------------------
// A machine harness with a fixed quoter (money-safety scenarios).

const PROFILE: MakerProfile = {
  name: 'review', fairs: { fair: () => ({ p: 0.5, halfBand: 0, expiresAt: null, source: 't' }) },
  quoters: [{ name: 'fixed', owns: () => true, quote: (i) => ({ levels: [{ side: 'bid', price: (i.view.doc('target') as { price: number } | undefined)?.price ?? 40, size: 60 }], need: { min: 0, growth: 0 }, worst: 0, info: {} }) }],
};
const M = mkt('money');
// A side cap ($30 + the $10 ladder cap) below old + new bid ($24 + $27), so a replacement goes make-before-break in pieces.
const HQ = { ...QUOTE, marketCap: 30 };
class Harness {
  t = T0;
  n = 0;
  m = new MakerMachine(PROFILE, { cidPrefix: 'review.' });
  send(body: Record<string, unknown>): MmAction[] { const a = this.m.update({ ...body, n: ++this.n, t: this.t } as Event); this.m.drainNotes(); return a; }
  ctl(d: CtlIn): MmAction[] { return this.send({ k: 'in', c: 'ctl', d: JSON.stringify(d) }); }
  account(rows: { oid: string; token: string; side: 'BUY' | 'SELL'; price: number; remaining: number }[] = []) { return this.ctl({ op: 'account', reqT: this.t, cash: 1000, positions: [], orders: rows }); }
  boot(over: Record<string, unknown> = {}, market = M): Place[] {
    const b = this.send({ k: 'boot', v: 1, cfg: {} }).find((a) => a.type === 'cancel_all')!;
    this.ctl({ op: 'doc', name: 'maker', body: makerDoc({ blindMs: 1e12, restLagMs: 1, quote: HQ, ...over }) });
    this.ctl({ op: 'cancel_all_done', cid: b.cid, ok: true });
    this.ctl({ op: 'markets', reqT: this.t, markets: [market] });
    this.send({ k: 'in', c: 'agara-mkt-0', d: bookFrame(market.yesToken, [], []) });
    return this.account().filter((a): a is Place => a.type === 'place');
  }
  ack(a: Place, oid = `oid:${a.cid}`): MmAction[] { return this.ctl({ op: 'placed', results: [{ cid: a.cid, ok: true, oid }] }); }
  replacement(over: Record<string, unknown> = {}, market = M) {
    const old = this.boot(over, market)[0]!;
    this.ack(old, 'old');
    const first = this.ctl({ op: 'doc', name: 'target', body: { price: 45 } }).find((a): a is Place => a.type === 'place')!;
    assert.equal(first.size, 10, 'bounded replacement starts with a minimum piece');
    const cancel = this.ack(first, 'first').find((a) => a.type === 'cancel')!;
    assert.equal(cancel.cid, old.cid);
    return { old, first, cancel };
  }
}
const ROWS = [{ oid: 'old', token: M.yesToken, side: 'BUY' as const, price: 40, remaining: 60 }, { oid: 'first', token: M.yesToken, side: 'BUY' as const, price: 45, remaining: 10 }];

// ---------------------------------------------------------------------------------------------------------------
// A removed market keeps its accounting identity.

test('a fill of a removed market\'s pending order is still accounted; the late reply keeps remaining 6', () => {
  const m = mkt(1);
  const st = new MakerState();
  const feed = decodeAll(st);
  feed(T0, 'ctl', { op: 'doc', name: 'maker', body: makerDoc({ restLagMs: 35_000 }) });
  feed(T0, 'ctl', { op: 'markets', markets: [m] });
  feed(T0, 'ctl', { op: 'account', reqT: T0, orders: [], positions: [], cash: 100 });
  st.addPending({ cid: 'late', marketId: m.id, token: m.yesToken, outcome: 'YES', side: 'BUY', price: 40, size: 10, remaining: 10, state: 'pending', sentT: T0, placedAt: T0, tag: 'v2' });
  feed(T0, 'ctl', { op: 'markets', markets: [] });
  feed(T0 + 1, 'agara-acct', fillFrame('late-oid', m.yesToken, 'BUY', 40, 4, 'late-fill'));
  feed(T0 + 2, 'ctl', { op: 'placed', results: [{ cid: 'late', ok: true, oid: 'late-oid' }] });
  assert.ok(Math.abs(st.cash - 98.4) < 1e-9);
  assert.equal(st.position(m.id)?.yes, 4);
  assert.equal(st.own.get('late')?.remaining, 6);
  assert.equal(st.market(m.id), undefined, 'not quoted any more');
  // pruned at a resync once the order is gone, the lag has passed and no position is left
  st.gone('late', T0 + 3);
  feed(T0 + 10_000, 'ctl', { op: 'account', reqT: T0 + 10_000, orders: [], positions: [], cash: 98.4 });
  assert.equal((st as any).byToken.size, 2, 'kept within the REST lag');
  feed(T0 + 100_000, 'ctl', { op: 'account', reqT: T0 + 100_000, orders: [], positions: [{ marketId: m.id, yes: 4, no: 0, costYes: 1.6, costNo: 0 }], cash: 98.4 });
  assert.equal((st as any).byToken.size, 2, 'kept while a position is left');
  feed(T0 + 200_000, 'ctl', { op: 'account', reqT: T0 + 200_000, orders: [], positions: [], cash: 100 });
  assert.equal((st as any).byToken.size, 0);
  assert.equal((st as any).retired.size, 0);
  assert.equal(st.lastFillAt.size, 0);
});

test('the machine cancels a removed market\'s orders, never quotes there, and still counts their fills', () => {
  const ms = [mkt(1), mkt(2)];
  const edge = new Edge({ markets: ms, fairs: { [ms[0]!.id]: 0.5, [ms[1]!.id]: 0.5 } });
  edge.boot();
  const o = [...edge.orders.values()].find((x) => x.marketId === ms[1]!.id)!;
  edge.manual = true;
  edge.markets = [ms[0]!];
  const i = edge.acts.length;
  edge.ctl({ op: 'markets', reqT: edge.t, markets: [ms[0]!] });
  assert.ok(edge.acts.slice(i).some((x) => x.a.type === 'cancel'));
  const cash = edge.m.st.cash;
  edge.markets = ms; // the edge still knows the market (to deliver the fill)
  edge.fill(o.oid, 5); // fills while its cancel is on the way
  assert.ok(edge.m.st.cash < cash, 'fill accounted');
  edge.manual = false;
  edge.flush();
  edge.timer(5000);
  assert.ok(edge.placesSince(i).every((a) => a.market === ms[0]!.id), 'nothing placed in the removed market');
  assert.equal([...edge.orders.values()].filter((x) => x.marketId === ms[1]!.id).length, 0);
});

// ---------------------------------------------------------------------------------------------------------------
// One identity through pending -> accepted -> cancelling -> gone.

test('a confirmed cancel under the adopted cid reaches the order its placement reply merged it into', () => {
  const h = new Harness();
  const original = h.boot()[0]!;
  h.send({ k: 'in', c: 'agara-acct', d: acceptFrame('oid-race', M.yesToken, 'BUY', 40, 60) });
  const cancelledCid = h.ctl({ op: 'markets', reqT: h.t, markets: [] }).find((a) => a.type === 'cancel')!.cid;
  assert.equal(cancelledCid, 'adopt:oid-race');
  h.ctl({ op: 'placed', results: [{ cid: original.cid, ok: true, oid: 'oid-race' }] });
  assert.deepEqual(h.m.openOrders().map((o) => [o.cid, o.state]), [[original.cid, 'cancelling']]);
  h.ctl({ op: 'cancelled', results: [{ cid: cancelledCid, gone: true }] });
  assert.equal(h.m.openOrders().length, 0);
  assert.equal((h.m.st as any).alias.size, 0);
});

test('same race, cancel not done (gone:false) or refused: the merged order is live again', () => {
  for (const reply of ['not_gone', 'refused'] as const) {
    const h = new Harness();
    const original = h.boot()[0]!;
    h.send({ k: 'in', c: 'agara-acct', d: acceptFrame('oid-race', M.yesToken, 'BUY', 40, 60) });
    h.ctl({ op: 'doc', name: 'target', body: { price: 30 } }); // replan; the adopted twin is cancelled once the placement settles
    h.m.st.markCancelling(h.m.st.own.get('adopt:oid-race')!, h.t);
    h.ctl({ op: 'placed', results: [{ cid: original.cid, ok: true, oid: 'oid-race' }] });
    if (reply === 'not_gone') h.ctl({ op: 'cancelled', results: [{ cid: 'adopt:oid-race', gone: false }] });
    else h.ctl({ op: 'refused', cid: 'adopt:oid-race', why: 'test' });
    const o = h.m.st.own.get(original.cid)!;
    assert.ok(o.state === 'live' || o.state === 'cancelling', reply); // live, possibly cancelled again by the requote
    assert.equal(h.m.openOrders().filter((x) => x.oid === 'oid-race').length, 1, reply);
  }
});

// ---------------------------------------------------------------------------------------------------------------
// Operation deadlines.

test('a lost placement reply is unresolved past the deadline; only reads after its last acceptance moment settle it', () => {
  const h = new Harness();
  const initial = h.boot()[0]!;
  h.t += 10_000;
  h.account();
  assert.equal(h.m.st.own.get(initial.cid)?.state, 'pending', 'not before the deadline');
  h.t += 30_000; // 40 s after the send: the deadline starts recovery, it proves nothing
  assert.equal(h.account().filter((a) => a.type === 'place').length, 0, 'no duplicate');
  const o = h.m.st.own.get(initial.cid)!;
  assert.deepEqual([o.state, o.uncertain], ['live', true], 'unresolved: still counted');
  h.t += 5_000;
  assert.equal(h.account().filter((a) => a.type === 'place').length, 0, 'still no duplicate');
  assert.ok(h.m.st.own.has(initial.cid), 'two early empty reads do not prove absence');
  // No time without a reply proves it absent (the executor may still hand it over; a handed request may
  // answer minutes later): it is held, however many empty reads come.
  for (const dt of [120_001, 125_001, 400_000]) { h.t = T0 + dt; assert.equal(h.account().filter((a) => a.type === 'place').length, 0); }
  assert.ok(h.m.st.own.has(initial.cid), 'held until its reply');
  h.t += 1_000;
  h.ctl({ op: 'placed', results: [{ cid: initial.cid, ok: false, uncertain: true, reason: 'outcome_unknown' }] }); // the reply bounds acceptance
  h.t += 1;
  assert.equal(h.account().filter((a) => a.type === 'place').length, 0);
  assert.ok(h.m.st.own.has(initial.cid), 'absent once after the reply (+ lag 1 ms)');
  h.t += 5_000;
  const again = h.account().filter((a) => a.type === 'place');
  assert.equal(h.m.st.own.has(initial.cid), false, 'absent twice after its reply: gone');
  assert.equal(again.length, 1, 'the market is quoted again');
});

test('a pending placement whose acceptance the account shows becomes that one live order', () => {
  const h = new Harness();
  const initial = h.boot()[0]!;
  h.send({ k: 'in', c: 'agara-acct', d: acceptFrame('accepted-but-no-reply', M.yesToken, 'BUY', 40, 60) });
  assert.equal(h.m.st.orders(M.id).length, 2);
  h.t += 86_400_000;
  h.account([{ oid: 'accepted-but-no-reply', token: M.yesToken, side: 'BUY', price: 40, remaining: 60 }]);
  // The placement stays unresolved (full size) beside the adopted row until its own reply names its venue id.
  assert.deepEqual(h.m.st.orders(M.id).map((o) => [o.cid, o.state, o.oid ?? null, o.remaining]), [[initial.cid, 'live', null, 60], ['adopt:accepted-but-no-reply', 'live', 'accepted-but-no-reply', 60]]);
  // its reply binds it: one order
  h.ctl({ op: 'placed', results: [{ cid: initial.cid, ok: true, oid: 'accepted-but-no-reply' }] });
  assert.deepEqual(h.m.st.orders(M.id).map((o) => [o.cid, o.state, o.oid, o.remaining]), [[initial.cid, 'live', 'accepted-but-no-reply', 60]]);
  assert.equal(h.m.st.byOid.get('accepted-but-no-reply'), initial.cid);
});

test('a lost cancel result is retried once the account still shows the order past the deadline', () => {
  const h = new Harness();
  const { cancel } = h.replacement();
  h.t += 10_000;
  assert.equal(h.account(ROWS).filter((a) => a.type === 'cancel').length, 0, 'not before the deadline');
  h.t += 30_000;
  // past the deadline the order is live again and the market re-planned (make-before-break as ever): a first piece,
  // then, once it is acknowledged, the cancel of the old order goes out again
  let acts = h.account(ROWS);
  assert.equal(h.m.st.own.get(cancel.cid)?.state, 'live');
  let oid = 0;
  const cancels: string[] = [];
  for (let i = 0; i < 10 && acts.length; i++) {
    const next: MmAction[] = [];
    for (const a of acts) {
      if (a.type === 'place') next.push(...h.ack(a, `n${++oid}`));
      if (a.type === 'cancel') (cancels.push(a.cid), next.push(...h.ctl({ op: 'cancelled', results: [{ cid: a.cid, gone: true }] })));
    }
    acts = next;
  }
  assert.ok(cancels.includes(cancel.cid), 'the lost cancel is retried');
  assert.equal(h.m.st.own.has(cancel.cid), false);
  // the market converges on what the quoter wants: 60 @ 45, nothing cancelling
  assert.deepEqual(h.m.st.orders(M.id).map((o) => [o.price, o.state]).filter(([, s]) => s !== 'live'), []);
  assert.equal(h.m.st.orders(M.id).reduce((n, o) => n + (o.price === 45 ? o.remaining : 0), 0), 60);
});

// ---------------------------------------------------------------------------------------------------------------
// A deferred tail is re-checked at the moment it would go.

test('confirmed cancels after the quote cutoff send no deferred tail', () => {
  const h = new Harness();
  const { cancel } = h.replacement({}, { ...M, closeAt: T0 + 130_000 });
  h.t += 40_001;
  h.send({ k: 'timer' });
  assert.equal(h.ctl({ op: 'cancelled', results: [{ cid: cancel.cid, gone: true }] }).filter((a) => a.type === 'place').length, 0);
});

test('confirmed cancels while the book is unknown past blindMs send no deferred tail', () => {
  const h = new Harness();
  const { cancel } = h.replacement({ blindMs: 1_000 });
  h.send({ k: 'close', c: 'agara-mkt-0', code: 1006, why: 'gap' });
  h.t += 2_001;
  h.account(ROWS);
  h.send({ k: 'timer' });
  assert.equal(h.m.blind, false);
  assert.equal(h.ctl({ op: 'cancelled', results: [{ cid: cancel.cid, gone: true }] }).filter((a) => a.type === 'place').length, 0);
});

test('confirmed cancels while held, or with the tail price cooling down after a rejection, send no deferred tail', () => {
  const h = new Harness();
  const { cancel } = h.replacement();
  h.m.guard = 'hold';
  assert.equal(h.ctl({ op: 'cancelled', results: [{ cid: cancel.cid, gone: true }] }).filter((a) => a.type === 'place').length, 0);
  const k = new Harness();
  const r = k.replacement();
  k.m.st.rejected.set(`${M.yesToken}|BUY|45`, k.t + 30_000);
  assert.equal(k.ctl({ op: 'cancelled', results: [{ cid: r.cancel.cid, gone: true }] }).filter((a) => a.type === 'place').length, 0);
  // the ordinary case still sends it
  const ok = new Harness();
  const q = ok.replacement();
  assert.deepEqual(ok.ctl({ op: 'cancelled', results: [{ cid: q.cancel.cid, gone: true }] }).filter((a): a is Place => a.type === 'place').map((a) => [a.price, a.size]), [[45, 50]]);
});

// ---------------------------------------------------------------------------------------------------------------
// Aggregate side cap in the plan.

const PM = mkt('cap');
const PO = { sideCap: 40, minShares: 10 };
const ownBuy = (cid: string, price: number, size: number, state: MmOrder['state'] = 'live'): MmOrder =>
  ({ cid, oid: `o-${cid}`, marketId: PM.id, token: PM.yesToken, outcome: 'YES', side: 'BUY', price, size, remaining: size, state, sentT: T0, placedAt: T0, tag: 't' });
const bids = (...ls: [number, number][]): NewOrder[] => levelsToOrders(PM, ls.map(([price, size]) => ({ side: 'bid' as const, price, size })), undefined);
const usd = (os: { price: number; size: number }[]) => os.reduce((s, o) => s + (o.size * o.price) / 100, 0);
const pairs = (os: NewOrder[]) => os.map((o) => [o.size, o.price]);

test('one replacement that does not fit sends one minimum piece first (cap + one minimum piece)', () => {
  const p = planMarket(PM, bids([49, 80]), [ownBuy('a', 50, 80)], PO, () => 0, T0);
  assert.deepEqual(pairs(p.placeFirst), [[10, 49]]);
  assert.deepEqual(pairs(p.placeAfter), [[70, 49]]);
  assert.ok(40 + usd(p.placeFirst) <= PO.sideCap + 0.1 * 49 + 1e-9);
});

test('a ladder replacing one order shares ONE budget (the engine overlaps $58.80 against $40)', () => {
  const p = planMarket(PM, bids([47, 20], [49, 20], [48, 20]), [ownBuy('a', 50, 60)], PO, () => 0, T0);
  assert.deepEqual(pairs(p.placeFirst), [[20, 49], [10, 48]]); // best price first; then one minimum piece
  assert.deepEqual(pairs(p.placeAfter).sort(), [[10, 48], [20, 47]].sort());
  assert.ok(30 + usd(p.placeFirst) <= PO.sideCap + 0.1 * 48 + 1e-9);
  assert.equal([...p.placeFirst, ...p.placeAfter].reduce((s, o) => s + o.size, 0), 60);
});

test('kept, pending and already-cancelling orders count against the budget; pure additions all go first', () => {
  const p = planMarket(PM, bids([49, 40], [48, 40]), [ownBuy('k', 48, 40, 'pending'), ownBuy('a', 50, 40)], PO, () => 0, T0);
  assert.deepEqual(p.cancel.map((o) => o.cid), ['a']);
  assert.deepEqual(pairs(p.placeFirst), [[10, 49]]); // $19.20 kept + $20 dying: $19.60 does not fit
  assert.deepEqual(pairs(p.placeAfter), [[30, 49]]);
  const d = planMarket(PM, bids([49, 20]), [ownBuy('c', 50, 60, 'cancelling'), ownBuy('k', 48, 30)], PO, () => 0, T0);
  assert.deepEqual(pairs(d.placeFirst), [[10, 49]]); // $30 dying + $14.40 kept leaves no room: one minimum piece
  const add = planMarket(PM, bids([50, 80], [49, 20], [48, 20]), [ownBuy('k', 50, 80)], PO, () => 0, T0);
  assert.deepEqual([add.cancel.length, add.placeAfter.length], [0, 0]);
  assert.deepEqual(pairs(add.placeFirst), [[20, 49], [20, 48]]);
});

test('random replacements never rest more than the side cap plus one minimum piece per side before the cancels', () => {
  let seed = 7;
  const r = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
  const int = (lo: number, hi: number) => lo + Math.floor(r() * (hi - lo + 1));
  for (let i = 0; i < 2000; i++) {
    const own: MmOrder[] = Array.from({ length: int(0, 4) }, (_, k) => ownBuy(`o${k}`, int(30, 60), int(1, 8) * 10, r() < 0.2 ? 'cancelling' : 'live'));
    const want = bids(...Array.from({ length: int(1, 4) }, () => [int(30, 60), int(1, 8) * 10] as [number, number]));
    const p = planMarket(PM, want, own, PO, () => 0, T0);
    const dying = [...own.filter((o) => o.state === 'cancelling'), ...p.cancel];
    if (!dying.length) continue;
    const kept = own.filter((o) => o.state !== 'cancelling' && !p.cancel.includes(o));
    const before = usd(kept.map((o) => ({ price: o.price, size: o.remaining }))) + usd(dying.map((o) => ({ price: o.price, size: o.remaining }))) + usd(p.placeFirst);
    const startUsd = before - usd(p.placeFirst);
    const maxPiece = Math.max(0, ...p.placeFirst.map((o) => (PO.minShares * o.price) / 100));
    assert.ok(before <= Math.max(PO.sideCap, startUsd) + maxPiece + 1e-9, `case ${i}: ${before}`);
    const asked = want.reduce((s, o) => s + o.size, 0);
    const got = [...p.placeFirst, ...p.placeAfter].reduce((s, o) => s + o.size, 0);
    const keptWanted = want.filter((w) => kept.some((o) => o.price === w.price)).reduce((s, o) => s + o.size, 0);
    assert.equal(got + keptWanted, asked, `case ${i}: nothing lost`);
  }
});

test('the machine plans with marketCap + ladderCap when the ladder is on', () => {
  assert.equal(machineSideCap({ ...QUOTE, ladderLevels: 2, ladderCap: 20 }), 70);
  assert.equal(machineSideCap({ ...QUOTE, ladderLevels: 0, ladderCap: 20 }), 50);
});

// ---------------------------------------------------------------------------------------------------------------
// Bounded tables over a long synthetic run.

test('changing a condition\'s tokens is a replacement: old aliases retired then pruned, old-token orders cancelled', () => {
  const st = new MakerState();
  const feed = decodeAll(st);
  feed(T0, 'ctl', { op: 'doc', name: 'maker', body: makerDoc({ restLagMs: 1000 }) });
  for (let i = 0; i < 100; i++) feed(T0, 'ctl', { op: 'markets', markets: [mkt('stable', { yesToken: `yes-${i}`, noToken: `no-${i}` })] });
  feed(T0, 'ctl', { op: 'markets', markets: [] });
  feed(T0 + 5000, 'ctl', { op: 'account', reqT: T0 + 5000, orders: [], positions: [], cash: 1 });
  assert.equal((st as any).byToken.size, 0);
  assert.equal((st as any).retired.size, 0);

  const h = new Harness();
  const a = h.boot()[0]!;
  h.ack(a, 'on-old-token');
  const out = h.ctl({ op: 'markets', reqT: h.t, markets: [{ ...M, yesToken: 'new-yes', noToken: 'new-no' }] });
  assert.ok(out.some((x) => x.type === 'cancel' && x.cid === a.cid), 'the order on the old token is cancelled');
  assert.ok(!out.some((x) => x.type === 'place' && x.token === M.yesToken), 'nothing placed on the old token');
});

test('a long synthetic run keeps every table bounded (markets come and go, fills, adoptions, warnings, merges)', () => {
  const m = new MakerMachine(V2_PROFILE, { cidPrefix: 'l1.' });
  let n = 0;
  let t = T0;
  // Every placement gets a reply in the end, as from the live executor (an unanswered one is held).
  const unanswered = new Set<string>();
  const feed = (e: Record<string, unknown>) => {
    const a = m.update({ ...e, n: ++n, t } as Event); m.drainNotes();
    for (const x of a) if (x.type === 'place') unanswered.add(x.cid);
    if (e.k === 'in' && e.c === 'ctl') { const c = JSON.parse(e.d as string); if (c.op === 'placed') for (const r of c.results) unanswered.delete(r.cid); }
    return a;
  };
  const ctl = (d: unknown) => feed({ k: 'in', c: 'ctl', d: JSON.stringify(d) });
  const boot = feed({ k: 'boot', v: 1, cfg: {} }).find((a) => a.type === 'cancel_all')!;
  ctl({ op: 'doc', name: 'maker', body: makerDoc({ restLagMs: 35_000, blindMs: 1e12 }) });
  ctl({ op: 'cancel_all_done', cid: boot.cid, ok: true });
  const sizes = () => {
    const st = m.st as any;
    const mach = m as any;
    return {
      own: st.own.size, byOid: st.byOid.size, byToken: st.byToken.size, retired: st.retired.size, missing: st.missing.size, restFirst: st.restFirst.size,
      alias: st.alias.size, cancelAt: st.cancelAt.size, warned: st.warned.size, closed: st.closed.size, filled: st.filled.size, rejected: st.rejected.size,
      lastFillAt: st.lastFillAt.size, coolMarket: st.coolMarket.size, positions: st.positions.size, books: st.books.size,
      wanted: mach.wanted.size, lastPlan: mach.lastPlan.size, lastInfo: mach.lastInfo.size, need: mach.need.size, flights: mach.flights.size, diffs: mach.diffs.size,
    };
  };
  const peak: Record<string, number> = {};
  for (let round = 0; round < 300; round++) {
    const mk = mkt(`l1-${round}`);
    ctl({ op: 'doc', name: 'fairs', body: { fairs: { [mk.id]: { probability: 0.5, asOf: iso(t - 1000), effective_deadline: iso(t + 86_400_000) } } } });
    const placed = ctl({ op: 'markets', reqT: t, markets: [mk] });
    feed({ k: 'in', c: 'agara-mkt-0', d: bookFrame(mk.yesToken, [[45, 60]], [[55, 60]]) });
    const acts = [...placed, ...ctl({ op: 'account', reqT: t, orders: [], positions: [], cash: 1000 })];
    t += 2500;
    acts.push(...feed({ k: 'timer' }));
    const places = acts.filter((a): a is Place => a.type === 'place');
    // one placement: accepted on the stream first (adopted), then its reply; one lost; the rest acknowledged
    const [first, lost, ...rest] = places;
    if (first) {
      feed({ k: 'in', c: 'agara-acct', d: acceptFrame(`v-${round}-a`, first.token, first.side, first.price, first.size) });
      ctl({ op: 'placed', results: [{ cid: first.cid, ok: true, oid: `v-${round}-a` }] });
      feed({ k: 'in', c: 'agara-acct', d: fillFrame(`v-${round}-a`, first.token, first.side, first.price, 1) });
    }
    // the lost one's reply is uncertain (the live executor always answers; an unanswered placement is
    // held until it does), so absence after the reply settles it
    if (lost) ctl({ op: 'placed', results: [{ cid: lost.cid, ok: false, uncertain: true, reason: 'outcome_unknown' }] });
    ctl({ op: 'placed', results: rest.map((a, i) => ({ cid: a.cid, ok: i % 2 === 0, oid: `v-${round}-${i}`, reason: 'x' })) });
    feed({ k: 'in', c: 'agara-acct', d: fillFrame(`stranger-${round}`, `unmanaged-${round}`, 'BUY', 50, 1) });
    if (unanswered.size) ctl({ op: 'placed', results: [...unanswered].map((cid) => ({ cid, ok: false, uncertain: true, reason: 'outcome_unknown' })) });
    // the market goes away; its cancels are answered
    const cancels = ctl({ op: 'markets', reqT: t, markets: [] }).filter((a) => a.type === 'cancel');
    ctl({ op: 'cancelled', results: cancels.map((a) => ({ cid: a.cid, gone: true })) });
    t += 60_000;
    feed({ k: 'timer' });
    ctl({ op: 'account', reqT: t, orders: [], positions: [], cash: 1000 });
    for (const [k, v] of Object.entries(sizes())) peak[k] = Math.max(peak[k] ?? 0, v);
  }
  // quiet period: every memory expires at the following successful resyncs
  for (let i = 0; i < 4; i++) {
    t += 200_000;
    feed({ k: 'timer' });
    ctl({ op: 'account', reqT: t, orders: [], positions: [], cash: 1000 });
  }
  const end = sizes();
  for (const [k, v] of Object.entries(end)) assert.equal(v, 0, `${k} after the quiet period (peak ${peak[k]})`);
  for (const [k, v] of Object.entries(peak)) assert.ok(v <= 20, `${k} peaked at ${v} over 300 markets`);
});
