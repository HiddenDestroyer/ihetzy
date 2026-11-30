// 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
// Order-state boundaries: unresolved placements against the side cap, unanswered placements held until a reply,
// same-price rows and replies kept as separate orders, and account-read request watermarks (duplicate, forward-clock
// and non-finite request times).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MakerState } from '../../src/mm/state.ts';
import { MakerMachine } from '../../src/mm/machine.ts';
import { planMarket, machineSideCap } from '../../src/mm/plan.ts';
import { yesView } from '../../src/engine/orders.ts';
import { parseMarketList } from '../../src/mm/docs.ts';
import { ownPosition } from '../../src/mm/quoters/v2.ts';
import { RestReads } from '../../src/mm/edge/reads.ts';
import { Edge, bookFrame, fairsDoc, fillFrame, makerDoc, mkt, QUOTE, T0 } from './helpers.ts';
import type { Event } from '../../src/core/events.ts';
import type { CtlIn, MakerProfile, MmAction, MmOrder } from '../../src/mm/types.ts';

const M = mkt('third-state');
type Place = Extract<MmAction, { type: 'place' }>;
const usd = (os: { price: number; remaining: number; outcome: 'YES' | 'NO'; side: 'BUY' | 'SELL' }[]) => {
  const sum = { bid: 0, ask: 0 };
  for (const o of os) sum[yesView(o, 100).side] += o.remaining * o.price / 100;
  return sum;
};
const fixed: MakerProfile = { name: 'third-fixed', fairs: { fair: () => null }, quoters: [{ name: 'fixed', owns: () => true,
  quote(i) { const target = i.view.doc('target') as { price?: number } | undefined; return { levels: [{ side: 'bid', price: target?.price ?? 40, size: 60 }], need: { min: 0, growth: 0 }, worst: 0, info: {} }; },
}] };
class H {
  t = T0; n = 0; m = new MakerMachine(fixed, { cidPrefix: 'third.' }); notes: unknown[] = [];
  send(e: Record<string, unknown>) { const actions = this.m.update({ ...e, n: ++this.n, t: this.t } as Event); this.notes.push(...this.m.drainNotes()); return actions; }
  ctl(d: CtlIn | Record<string, unknown>) { return this.send({ k: 'in', c: 'ctl', d: JSON.stringify(d) }); }
  account(reqT = this.t) { return this.ctl({ op: 'account', reqT, orders: [], positions: [], cash: 1000 }); }
  boot(over: Record<string, unknown> = {}) {
    const boot = this.send({ k: 'boot', v: 1, cfg: {} }).find((a) => a.type === 'cancel_all')!;
    this.ctl({ op: 'doc', name: 'maker', body: makerDoc({ blindMs: 1e12, restLagMs: 35_000, ...over }) });
    this.ctl({ op: 'cancel_all_done', cid: boot.cid, ok: true }); this.ctl({ op: 'markets', markets: [M], reqT: this.t });
    this.send({ k: 'in', c: 'agara-mkt-0', d: bookFrame(M.yesToken, [], []) });
    return this.account().filter((a): a is Place => a.type === 'place');
  }
  ack(a: Place, oid: string) { return this.ctl({ op: 'placed', results: [{ cid: a.cid, ok: true, oid }] }); }
}
class S {
  st = new MakerState(); n = 0;
  ctl(t: number, d: Record<string, unknown>) { return this.st.decode({ k: 'in', c: 'ctl', d: JSON.stringify(d), n: ++this.n, t } as Event); }
  acct(t: number, d: string) { return this.st.decode({ k: 'in', c: 'agara-acct', d, n: ++this.n, t } as Event); }
  init() { this.ctl(T0, { op: 'doc', name: 'maker', body: makerDoc() }); this.ctl(T0, { op: 'markets', markets: [M] }); this.account(T0); }
  pending(cid = 'p') { this.st.addPending({ cid, marketId: M.id, token: M.yesToken, outcome: 'YES', side: 'BUY', price: 40, size: 10, remaining: 10, state: 'pending', sentT: T0, placedAt: T0, tag: 'third' }); }
  account(t: number, reqT = t) { return this.ctl(t, { op: 'account', reqT, orders: [], positions: [], cash: 100 }); }
}
const order = (cid: string, price: number, remaining: number, over: Partial<MmOrder> = {}): MmOrder => ({ cid, oid: cid, marketId: M.id, token: M.yesToken, outcome: 'YES', side: 'BUY', price, size: remaining, remaining, state: 'live', sentT: T0, placedAt: T0, tag: 'third', ...over });
const desired = (price: number, size: number) => ({ marketId: M.id, token: M.yesToken, outcome: 'YES' as const, side: 'BUY' as const, price, size });

test('an unresolved full side constrains pure additions at a different key', () => {
  const old = order('u', 50, 200, { oid: undefined, uncertain: true });
  const p = planMarket(M, [desired(49, 200)], [old], { sideCap: 100, minShares: 10 }, () => 0, T0);
  const overlap = 100 + p.placeFirst.reduce((s, d) => s + d.price * d.size / 100, 0);
  assert.equal(p.cancel.length, 0);
  assert.ok(overlap <= 100 + 1e-9, `overlap ${overlap}`);
  assert.deepEqual(p.placeAfter, [], 'nothing can be cancelled: the growth waits for the resolution, not for a flight');
});

test('room left beside an unresolved order is still used, best price first', () => {
  const old = order('u', 50, 100, { oid: undefined, uncertain: true }); // $50 of a $100 cap
  const p = planMarket(M, [desired(49, 200)], [old], { sideCap: 100, minShares: 10 }, () => 0, T0);
  assert.deepEqual(p.placeFirst.map((d) => [d.price, d.size]), [[49, 102]]);
});

test('exact-key suppression and the unresolved-SELL lock are kept', () => {
  const u = order('u', 50, 10, { oid: undefined, uncertain: true });
  const s = order('s', 60, 10, { oid: undefined, uncertain: true, side: 'SELL' });
  const p = planMarket(M, [desired(50, 10), { ...desired(61, 5), side: 'SELL' as const }], [u, s], { sideCap: 1000, minShares: 10 }, () => 0, T0);
  assert.deepEqual(p.placeFirst, []);
});

test('V2: repeated uncertain reprices stay within the market-plus-ladder cap', () => {
  const q = { ...QUOTE, marketCap: 120, heldCap: 50, cashBuffer: 40, ladderLevels: 2, ladderCap: 20, ladderBuyMultiple: 4 }; // illustrative
  const foreign = new Map([[M.id, { bids: [{ price: 48, size: 60 }], asks: [{ price: 52, size: 60 }], ts: T0 }]]);
  const e = new Edge({ markets: [M], fairs: { [M.id]: 0.5 }, maker: { quote: q, limits: { totalHeldCap: 300, realizedStop: 150, markSoft: 50, groupCap: 300 } }, cash: 2600, foreign });
  e.placeResult = () => ({ ok: false, uncertain: true, reason: 'modeled_lost_reply' });
  e.boot(); e.timer(2500);
  const first = usd(e.m.st.orders(M.id));
  assert.ok(first.bid > 0 && first.ask > 0, 'quoted two-sided at the start');
  for (const fair of [0.45, 0.40]) {
    e.t += 2500;
    e.foreign.set(M.id, { bids: [{ price: Math.round(fair * 100) - 2, size: 60 }], asks: [{ price: Math.round(fair * 100) + 2, size: 60 }], ts: e.t });
    e.snapshot(M.id); e.ctl({ op: 'doc', name: 'fairs', body: fairsDoc({ [M.id]: fair }, e.t) });
    const x = usd(e.m.st.orders(M.id));
    assert.ok(Math.max(x.bid, x.ask) <= machineSideCap(q) + 1e-9, `fair ${fair}: ${JSON.stringify(x)}`);
  }
});

// Not changed on purpose: the top-up budget does not count kept survivors, since changing it would change a logged
// action of an existing healthy run (replay would no longer match).

test('reads after decision + 120 s do not forget queued work nor permit a same-price duplicate', () => {
  const h = new H(); const original = h.boot()[0]!;
  h.t = T0 + 35_000; h.account();
  h.t = T0 + 155_000; h.account();
  h.t = T0 + 160_000; const duplicates = h.account().filter((a): a is Place => a.type === 'place');
  h.t = T0 + 161_000; h.ack(original, 'late-original');
  assert.equal(duplicates.length, 0);
  assert.deepEqual([...h.m.st.byOid.keys()], ['late-original']);
});

test('a placement reply long after its decision still resolves its own order', () => {
  const s = new S(); s.init(); s.pending();
  for (const dt of [35_000, 155_000, 160_000, 281_000]) s.account(T0 + dt);
  s.ctl(T0 + 282_000, { op: 'placed', results: [{ cid: 'p', ok: true, oid: 'after-ttl' }] });
  assert.equal(s.st.byOid.get('after-ttl'), 'p');
});

test('an unanswered placement keeps its dollars until a reply, a refusal or its GTD expiry', () => {
  const s = new S(); s.init(); s.pending();
  s.st.own.get('p')!.expiresAt = T0 + 600_000;
  for (let dt = 35_000; dt <= 600_000; dt += 60_000) s.account(T0 + dt);
  assert.equal(s.st.own.get('p')?.uncertain, true, 'held while no reply came, before its expiry');
  s.account(T0 + 640_000); s.account(T0 + 645_000);
  assert.equal(s.st.own.has('p'), false, 'gone once expired plus the REST lag');
  const r = new S(); r.init(); r.pending(); r.account(T0 + 35_000);
  r.ctl(T0 + 36_000, { op: 'refused', cid: 'p', why: 'stale:31000ms' });
  assert.equal(r.st.own.has('p'), false, 'a refusal (certainly never sent) settles an unresolved placement');
  const c = new S(); c.init(); c.pending(); c.account(T0 + 35_000);
  c.ctl(T0 + 36_000, { op: 'refused', cid: 'p', why: 'no_venue_id' });
  assert.equal(c.st.own.has('p'), true, 'a cancel refusal says nothing about the placement');
});

test('a late original (reducer driven directly, since the machine emits no same-price replacement) and an uncertain replacement at the same key keep both venue ids', () => {
  const s = new S(); s.init(); s.pending('orig');
  s.ctl(T0 + 1_000, { op: 'placed', results: [{ cid: 'orig', ok: false, uncertain: true, reason: 'outcome_unknown' }] });
  s.account(T0 + 40_000); s.account(T0 + 45_000);
  assert.equal(s.st.own.has('orig'), false, 'forgotten after an uncertain reply and two mature absences');
  s.st.addPending({ cid: 'repl', marketId: M.id, token: M.yesToken, outcome: 'YES', side: 'BUY', price: 40, size: 10, remaining: 10, state: 'pending', sentT: T0 + 46_000, placedAt: T0 + 46_000, tag: 'third' });
  s.ctl(T0 + 47_000, { op: 'placed', results: [{ cid: 'repl', ok: false, uncertain: true, reason: 'missing_result' }] });
  s.ctl(T0 + 48_000, { op: 'placed', results: [{ cid: 'orig', ok: true, oid: 'late-original' }] });
  s.ctl(T0 + 49_000, { op: 'placed', results: [{ cid: 'repl', ok: true, oid: 'actual-replacement' }] });
  assert.deepEqual([...s.st.byOid.keys()].sort(), ['actual-replacement', 'late-original']);
  assert.equal(s.st.byOid.get('late-original'), 'orig');
});

test('no binding by key: a same-price row and the placement\'s own reply are two orders', () => {
  const s = new S(); s.init(); s.pending('p');
  s.account(T0 + 35_000); // unresolved
  s.ctl(T0 + 36_000, { op: 'account', reqT: T0 + 36_000, orders: [{ oid: 'someone', token: M.yesToken, side: 'BUY', price: 40, remaining: 10 }], positions: [], cash: 100 });
  assert.equal(s.st.own.get('p')?.oid, undefined, 'never bound by key');
  assert.equal(s.st.byOid.get('someone'), 'adopt:someone');
  s.ctl(T0 + 37_000, { op: 'placed', results: [{ cid: 'p', ok: true, oid: 'mine' }] });
  assert.deepEqual([...s.st.byOid.keys()].sort(), ['mine', 'someone']);
});

test('a still-uncertain reply keeps the removed-token fill identity', () => {
  const s = new S(); s.init(); s.pending(); s.ctl(T0 + 1, { op: 'markets', markets: [] });
  for (const dt of [35_000, 155_000, 160_000]) s.account(T0 + dt);
  assert.equal(s.st.own.get('p')?.uncertain, true);
  s.ctl(T0 + 161_000, { op: 'placed', results: [{ cid: 'p', ok: false, uncertain: true, reason: 'lookup_not_resolved' }] });
  s.account(T0 + 162_000); s.acct(T0 + 163_000, fillFrame('unresolved-late', M.yesToken, 'BUY', 40, 4));
  assert.deepEqual({ cash: s.st.cash, yes: s.st.position(M.id)?.yes ?? 0 }, { cash: 98.4, yes: 4 });
});

test('a late uncertain reply to a forgotten placement brings it back as unresolved (lost record not dropped)', () => {
  const s = new S(); s.init(); s.pending();
  s.ctl(T0 + 1_000, { op: 'placed', results: [{ cid: 'p', ok: false, uncertain: true }] });
  s.account(T0 + 40_000); s.account(T0 + 45_000);
  assert.equal(s.st.own.has('p'), false);
  s.ctl(T0 + 46_000, { op: 'placed', results: [{ cid: 'p', ok: false, uncertain: true }] });
  const o = s.st.own.get('p');
  assert.equal(o?.uncertain, true); assert.equal(o?.placedAt, T0 + 46_000);
});

test('a stable unresolved key suppresses replacement; coverage reports it as possible, not confirmed', () => {
  const h = new H(); h.boot();
  for (const dt of [35_000, 60_000, 90_000, 120_000, 150_000, 155_000]) {
    h.t = T0 + dt; const actions = [...h.account(), ...h.send({ k: 'timer' })];
    assert.equal(actions.filter((a) => a.type === 'place').length, 0);
  }
  const c = h.m.coverage();
  // unresolved is possible, not confirmed coverage
  assert.equal(c.oneSided.length, 0); assert.equal(c.dark.length, 1); assert.deepEqual(c.possibleOnly, [M.slug]); assert.equal(h.m.st.orders(M.id)[0]?.uncertain, true);
});

test('a duplicate request timestamp does not count one absent snapshot twice', () => {
  const s = new S(); s.init(); s.pending(); s.ctl(T0 + 1, { op: 'placed', results: [{ cid: 'p', ok: true, oid: 'o' }] });
  s.account(T0 + 40_000, T0 + 40_000); s.account(T0 + 40_001, T0 + 40_000);
  assert.equal(s.st.own.size, 1);
});

test('a duplicate request generation is refused; a newer one is applied', () => {
  const s = new S(); s.init(); s.pending(); s.ctl(T0 + 1, { op: 'placed', results: [{ cid: 'p', ok: true, oid: 'o' }] });
  const read = (t: number, reqT: number, gen: number) => s.ctl(t, { op: 'account', reqT, gen, orders: [], positions: [], cash: 100 }).map((x) => x.s);
  assert.deepEqual(read(T0 + 40_000, T0 + 39_000, 7), ['account']);
  assert.deepEqual(read(T0 + 40_001, T0 + 39_500, 7), ['account_stale']);
  assert.equal(s.st.own.size, 1, 'one absence counted, not two');
  assert.deepEqual(read(T0 + 40_002, T0 + 39_500, 8), ['account']);
  assert.equal(s.st.own.size, 0, 'the second genuine read settles it');
});

test('a read requested under a forward clock does not make later current-clock reads stale', () => {
  const h = new H(); const initial = h.boot({ blindMs: 60_000 })[0]!; h.ack(initial, 'old');
  h.t = T0 + 1000; h.account(T0 + 3_600_000);
  h.t = T0 + 70_000; h.account(); h.send({ k: 'timer' });
  assert.equal(h.m.blind, false);
  assert.equal(h.m.st.lastAccountOk, T0 + 70_000);
});

test('a non-finite JSON number does not poison the request watermark', () => {
  const s = new S(); s.init();
  s.st.decode({ k: 'in', c: 'ctl', d: '{"op":"account","reqT":1e309,"orders":[],"positions":[],"cash":100}', n: ++s.n, t: T0 + 1 } as Event);
  assert.notEqual((s.st as any).acctHW, Infinity);
  const signals = s.account(T0 + 70_000);
  assert.ok(signals.some((x) => x.s === 'account'));
  assert.equal(s.st.lastAccountOk, T0 + 70_000);
});

test('real RestReads: a forward wall-clock request then restored requests do not blind the machine', async () => {
  const h = new H(); const initial = h.boot({ blindMs: 60_000 })[0]!; h.ack(initial, 'old');
  let wall = T0 + 365 * 86_400_000;
  const reads = new RestReads({ now: () => wall, src: { listMarkets: async () => [M], readAccount: async () => ({ orders: [], positions: [], cash: 1000 }) }, ctl(c) { h.ctl(c); } });
  h.t = T0 + 1000; await reads.resync();
  wall = T0 + 70_000; h.t = T0 + 70_000; await reads.resync();
  h.send({ k: 'timer' }); reads.stop();
  assert.equal(reads.resyncs, 2); assert.equal(h.m.blind, false);
});

test('production RestReads stamps reqT on the event-log clock and numbers its reads', async () => {
  const got: CtlIn[] = [];
  const reads = new RestReads({ src: { listMarkets: async () => [M], readAccount: async () => ({ orders: [], positions: [], cash: 1 }) }, ctl: (c) => got.push(c) });
  const before = performance.timeOrigin + performance.now();
  await reads.resync(); await reads.resync(); reads.stop();
  const acc = got.filter((c): c is Extract<CtlIn, { op: 'account' }> => c.op === 'account');
  assert.deepEqual(acc.map((c) => c.gen), [1, 2]);
  assert.ok(acc[0]!.reqT >= before && acc[1]!.reqT >= acc[0]!.reqT && acc[1]!.reqT <= performance.timeOrigin + performance.now());
});

test('an older in-flight snapshot is still refused', () => {
  const s = new S(); s.init(); s.pending(); s.ctl(T0 + 1, { op: 'placed', results: [{ cid: 'p', ok: true, oid: 'o' }] });
  s.account(T0 + 50_000, T0 + 49_000);
  assert.deepEqual(s.account(T0 + 50_001, T0 + 48_000).map((x) => x.s), ['account_stale']);
});
