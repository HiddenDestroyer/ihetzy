// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
// Maker simulator (src/mm/sim.ts, src/mm/simlib/): the fill model on its own, the reward score against a
// hand-computed number, and whole runs of the machine on synthetic recorded logs (determinism, what is stripped).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { EventInput } from '../../../src/core/log.ts';
import type { Book } from '../../../src/engine/types.ts';
import { MakerSim, report } from '../../../src/mm/sim.ts';
import { SimVenue } from '../../../src/mm/simlib/venue.ts';
import { rewardShare, yesSet } from '../../../src/mm/simlib/yes.ts';
import type { MmAction } from '../../../src/mm/types.ts';
import { mkt } from '../helpers.ts';
import { LogBuilder, M1, tradeFrame } from './synth.ts';

const M = mkt(1);

/** A venue over a hand-set foreign book; `out` collects what the machine would receive. */
function venue(foreign: Book) {
  const w = { foreign };
  const out: { t: number; e: EventInput }[] = [];
  const v = new SimVenue({ latencyMs: 10, jitterMs: 0, seed: 1 }, {
    market: (id) => (id === M.id ? M : undefined),
    byToken: (t) => (t === M.yesToken ? { m: M, outcome: 'YES' } : t === M.noToken ? { m: M, outcome: 'NO' } : undefined),
    foreign: () => w.foreign,
    bookEvent: () => null,
    fair: () => 0.5,
  }, (t, e) => out.push({ t, e }));
  v.setAccount([], 100);
  const ctlOps = () => out.filter((x) => x.e.k === 'in' && x.e.c === 'ctl').map((x) => JSON.parse((x.e as { d: string }).d));
  const frames = (kind: string) => out.filter((x) => x.e.k === 'in' && x.e.c === 'paper-acct' && (x.e as { d: string }).d.includes(`"kind":"${kind}"`));
  return { v, w, out, ctlOps, frames };
}
const place = (cid: string, price: number, side: 'BUY' | 'SELL' = 'BUY', token = M.yesToken, size = 10): MmAction =>
  ({ type: 'place', cid, market: M.id, token, side, price, size, tif: 'GTC', postOnly: true, tag: 't' });
const BOOK: Book = { bids: [{ price: 47, size: 20 }], asks: [{ price: 53, size: 20 }], ts: 0 };

test('fill model: an order behind a queue does not fill until the queue is consumed', () => {
  const { v, frames } = venue(BOOK);
  v.act(place('a', 47), 0);
  v.drain(100);
  const o = v.orders.get('a')!;
  assert.equal(o.state, 'resting');
  assert.equal(o.ahead, 20); // behind the 20 displayed at 47 on arrival
  v.trade(M.id, 'bid', 47, 15, 100);
  assert.equal(o.filled, 0);
  assert.equal(o.ahead, 5);
  v.trade(M.id, 'bid', 47, 8, 200); // 5 to the queue, 3 to us
  assert.equal(o.filled, 3);
  v.trade(M.id, 'bid', 47, 20, 300); // the rest
  assert.equal(o.filled, 10);
  assert.equal(o.state, 'done');
  v.drain(1000);
  assert.equal(frames('fill').length, 2); // 3 + 7 shares
  assert.deepEqual(v.positions.get(M.id), { marketId: M.id, yes: 10, no: 0, costYes: 4.7, costNo: 0 });
  assert.ok(Math.abs(v.cash - 95.3) < 1e-9);
});

test('fill model: the queue ahead never exceeds what is displayed; size that joins later stands behind', () => {
  const { v, w } = venue(BOOK);
  v.act(place('a', 47), 0);
  v.drain(100);
  const o = v.orders.get('a')!;
  w.foreign = { bids: [{ price: 47, size: 6 }], asks: BOOK.asks, ts: 0 }; // cancels ahead of us
  v.bookChanged(M.id, 100);
  assert.equal(o.ahead, 6);
  w.foreign = { bids: [{ price: 47, size: 50 }], asks: BOOK.asks, ts: 0 }; // joins behind us
  v.bookChanged(M.id, 200);
  assert.equal(o.ahead, 6);
  v.trade(M.id, 'bid', 47, 10, 300);
  assert.equal(o.filled, 4);
});

test('fill model: a trade through our price, or the book moving through it, fills it', () => {
  const a = venue(BOOK);
  a.v.act(place('a', 47), 0);
  a.v.drain(100);
  a.v.trade(M.id, 'bid', 46, 4, 100); // the taker sold down to 46: our 47 was hit first, whatever queued at 47
  assert.equal(a.v.orders.get('a')!.filled, 4);
  assert.equal(a.v.fills[0]!.via, 'trade');

  const b = venue(BOOK);
  b.v.act(place('b', 47), 0);
  b.v.drain(100);
  b.w.foreign = { bids: [{ price: 45, size: 20 }], asks: [{ price: 47, size: 5 }], ts: 0 }; // bids at 47 gone, asks down to 47
  b.v.bookChanged(M.id, 100);
  assert.equal(b.v.orders.get('b')!.filled, 10);
  assert.equal(b.v.fills[0]!.via, 'through');
  // NO orders are YES asks: BUY NO at 47 = YES ask at 53; the book moving up through 53 fills it
  const c = venue(BOOK);
  c.v.act(place('c', 47, 'BUY', M.noToken), 0);
  c.v.drain(100);
  assert.equal(c.v.orders.get('c')!.yesSide, 'ask');
  c.w.foreign = { bids: [{ price: 54, size: 5 }], asks: [{ price: 56, size: 5 }], ts: 0 };
  c.v.bookChanged(M.id, 100);
  assert.equal(c.v.orders.get('c')!.filled, 10);
  assert.equal(c.v.positions.get(M.id)!.no, 10);
});

test('fill model: consumed trade volume is not used twice', () => {
  const { v } = venue({ bids: [], asks: BOOK.asks, ts: 0 });
  v.act(place('a', 48), 0);
  v.act(place('b', 47), 1);
  v.drain(100);
  v.trade(M.id, 'bid', 47, 12, 100); // 48 first (10), the 2 left go to 47
  assert.equal(v.orders.get('a')!.filled, 10);
  assert.equal(v.orders.get('b')!.filled, 2);
});

test('fill model: a cancel that arrives after the fill does not un-fill', () => {
  const { v, w, ctlOps } = venue(BOOK);
  v.act(place('a', 47), 0);
  v.drain(100);
  v.act({ type: 'cancel', cid: 'a' }, 100); // reaches the venue at 110
  w.foreign = { bids: [{ price: 45, size: 20 }], asks: [{ price: 46, size: 5 }], ts: 0 };
  v.bookChanged(M.id, 105); // filled at 105
  v.drain(1000);
  const o = v.orders.get('a')!;
  assert.equal(o.end, 'filled');
  assert.equal(o.filled, 10);
  assert.equal(v.fills.length, 1);
  assert.equal(v.positions.get(M.id)!.yes, 10);
  assert.deepEqual(ctlOps().filter((c) => c.op === 'cancelled'), [{ op: 'cancelled', results: [{ cid: 'a', gone: true }] }]);
  // and a cancel that arrives first does stop later fills
  const x = venue(BOOK);
  x.v.act(place('a', 47), 0);
  x.v.drain(100);
  x.v.act({ type: 'cancel', cid: 'a' }, 100);
  x.v.drain(200);
  x.v.trade(M.id, 'bid', 46, 50, 200);
  assert.equal(x.v.fills.length, 0);
});

test('fill model: a crossing post-only is rejected (own orders count too)', () => {
  const { v, ctlOps, frames } = venue(BOOK);
  v.act(place('a', 53), 0); // YES bid at the ask
  v.act(place('b', 54, 'BUY', M.noToken), 0); // BUY NO 54 = YES ask 46 under the bid 47
  v.act(place('c', 52), 0); // rests
  v.drain(100);
  v.act(place('d', 48, 'BUY', M.noToken), 100); // YES ask 52 crosses our own bid at 52
  v.drain(1000);
  assert.deepEqual(ctlOps().filter((c) => c.op === 'placed').map((c) => c.results[0]), [
    { cid: 'a', ok: false, reason: 'post_only_would_cross' },
    { cid: 'b', ok: false, reason: 'post_only_would_cross' },
    { cid: 'c', ok: true, oid: 'sim-o3' },
    { cid: 'd', ok: false, reason: 'post_only_would_cross' },
  ]);
  assert.equal(frames('order_accepted').length, 1);
  assert.equal(v.counts.get(M.id)!['rejected:post_only_would_cross'], 3);
});

test('reward share of a known book equals the hand-computed number', () => {
  // maxSpread 4, min 10. Ours: bid 49 x30, ask 52 x30; foreign: bid 48 x20, ask 53 x20, bid 50 x5 (under the min).
  // mid = (max(50,49) + min(53,52)) / 2 = 51. Ours: bid d=2 -> ((4-2)/4)^2 = 0.25 x30 = 7.5; ask d=1 -> 0.5625 x30 = 16.875;
  // lpCombine (mid inside 10..90): max(min, max/3) = max(7.5, 5.625) = 7.5. Foreign: bid 48 d=3 -> 0.0625 x20 = 1.25
  // (the 5 at 50 scores 0); ask 53 d=2 -> 0.25 x20 = 5; max(1.25, 5/3) = 5/3. Share = 7.5 / (7.5 + 5/3) = 45/55.
  const ours = yesSet([{ outcome: 'YES', side: 'BUY', price: 49, size: 30 }, { outcome: 'NO', side: 'BUY', price: 48, size: 30 }], 100);
  const r = rewardShare(M, { bids: [{ price: 50, size: 5 }, { price: 48, size: 20 }], asks: [{ price: 53, size: 20 }], ts: 0 }, ours);
  assert.equal(r.mid, 51);
  assert.equal(r.own, 7.5);
  assert.ok(Math.abs(r.rival - 5 / 3) < 1e-12);
  assert.ok(Math.abs(r.share - 45 / 55) < 1e-12);
  assert.equal(r.inBand, true);
  assert.equal(rewardShare(M, { bids: [], asks: [], ts: 0 }, yesSet([{ outcome: 'YES', side: 'BUY', price: 49, size: 30 }], 100)).share, 0); // one-sided: no mid
});

/** A recorded live session: the recorded process's own actions and results are in it, and must not matter. */
function recorded(): LogBuilder {
  const b = new LogBuilder().boot({ recorded: [{ oid: 'R1', token: M1.yesToken, side: 'BUY', price: 46, remaining: 30 }] });
  b.book(M1, [[46, 30], [45, 50]], [[55, 50]]); // the recorded bot's 30 at 46 is in the book
  b.timers(120, (x, i) => {
    if (i % 7 === 0) x.push({ k: 'act', a: { type: 'place', cid: `rec.${i}`, market: M1.id, token: M1.yesToken, side: 'BUY', price: 46, size: 30, tif: 'GTC', postOnly: true, tag: 'v2' } }).ctl({ op: 'placed', results: [{ cid: `rec.${i}`, ok: true, oid: `R${i + 10}` }] });
    if (i % 30 === 29) x.ctl({ op: 'account', reqT: x.t, orders: [{ oid: 'R1', token: M1.yesToken, side: 'BUY', price: 46, remaining: 30 }], positions: [{ marketId: M1.id, yes: 500, no: 0, costYes: 250, costNo: 0 }], cash: 1 });
    if (i % 10 === 5) x.ctl({ op: 'pnl', lineageUsd: -1e6, status: 'tripped' });
    if (i === 40) x.push({ k: 'in', c: 'agara-mkt-0', d: tradeFrame(M1, M1.yesToken, 'SELL', 47, 25, 1001) });
    if (i === 80) x.book(M1, [[44, 50]], [[46, 30]]);
  });
  return b;
}

test('simulator: the recorded process is stripped; the machine quotes, fills and is scored', () => {
  const sim = new MakerSim({ latencyMs: 20, jitterMs: 20, seed: 1 }).run(recorded().events);
  const mm = sim.machine!;
  assert.equal(mm.running, true);
  assert.equal(mm.halted, null); // the recorded "tripped" checkpoints never reach it
  assert.equal(sim.executor, 'live');
  // the recorded bot's 30 at 46 is not in the machine's foreign book: it bids into an empty 46/47
  const r = sim.result();
  assert.ok(r.all.placed > 0 && r.all.fills >= 2, JSON.stringify(r.all));
  assert.ok(sim.venue.fills.some((f) => f.via === 'trade') && sim.venue.fills.some((f) => f.via === 'through'));
  // positions and cash come from the first recorded read only, then from simulated fills
  const pos = sim.venue.positions.get(M1.id)!;
  assert.equal(pos.yes - pos.no, sim.venue.fills.reduce((a, f) => a + (f.yesSide === 'bid' ? 1 : -1) * f.size, 0));
  assert.ok(sim.venue.cash > 900);
  assert.ok(r.all.twoSided > 0.9 && r.all.inBand > 0.5 && r.all.rewardPerDay > 0, JSON.stringify(r.all));
  assert.equal(mm.st.notes.length, 0);
  assert.equal(sim.notes.get('fill'), sim.venue.fills.length); // every simulated fill reached the machine as a fill frame
});

test('simulator: same log + config + seed -> byte-identical output; another seed changes timing only', () => {
  const run = (seed: number) => report(new MakerSim({ latencyMs: 20, jitterMs: 20, seed }).run(recorded().events));
  const a = run(1);
  assert.equal(a, run(1));
  assert.match(a, /^summary latency=20 jitter=20 seed=1 /m);
  const b = run(2);
  assert.notEqual(a, b);
});

test('simulator: --set and a replacement maker document reach the machine', () => {
  const base = new MakerSim({ latencyMs: 20, jitterMs: 0, seed: 1 }).run(recorded().events);
  const off = new MakerSim({ latencyMs: 20, jitterMs: 0, seed: 1, set: [['quote.ladderLevels', 0]] }).run(recorded().events);
  assert.equal((base.machine!.st.cfg!.quote as { ladderLevels?: number }).ladderLevels, 2);
  assert.equal((off.machine!.st.cfg!.quote as { ladderLevels?: number }).ladderLevels, 0);
  assert.ok(off.result().all.placed < base.result().all.placed);
});

test('simulator: --from starts the machine fresh at that time from the state recorded before it', () => {
  const b = recorded();
  const from = b.events.find((e) => e.k === 'timer')!.t + 60_000;
  const sim = new MakerSim({ latencyMs: 20, jitterMs: 0, seed: 1, from }).run(b.events);
  assert.equal(sim.firstT >= from, true);
  assert.equal(sim.machine!.running, true);
  assert.ok(sim.venue.fills.every((f) => f.t >= from));
  assert.ok(sim.result().all.placed > 0);
});

test('recorded books: the recorded account\'s orders are subtracted (shadow / live), not for a paper log', async () => {
  const { RecordedBooks } = await import('../../../src/mm/simlib/books.ts');
  const { acceptFrame, bookFrame, cancelFrame } = await import('../helpers.ts');
  for (const subtract of [true, false]) {
    const r = new RecordedBooks(subtract);
    r.setMarkets([M1]);
    r.onMkt('agara-mkt-0', bookFrame(M1.yesToken, [[46, 30], [45, 50]], [[55, 50]]));
    r.onAccount(0, [{ oid: 'R1', token: M1.yesToken, side: 'BUY', price: 46, remaining: 30 }]);
    r.onAcct(1, acceptFrame('R2', M1.noToken, 'BUY', 45, 10)); // BUY NO 45 = YES ask 55
    const f = r.foreign(M1.id)!;
    if (subtract) assert.deepEqual(f, { bids: [{ price: 45, size: 50 }], asks: [{ price: 55, size: 40 }], ts: 0 });
    else assert.deepEqual(f.bids, [{ price: 46, size: 30 }, { price: 45, size: 50 }]);
    r.onAcct(2, cancelFrame('R1', M1.yesToken, 'BUY', 46, 'USER_CANCEL'));
    r.onAccount(-5, [{ oid: 'R1', token: M1.yesToken, side: 'BUY', price: 46, remaining: 30 }]); // a stale read does not bring it back
    assert.equal(r.recordedOwn(M1.id).length, 1);
  }
});
