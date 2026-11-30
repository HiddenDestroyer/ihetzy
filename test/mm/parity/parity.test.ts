// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
// Shadow parity report (src/mm/parity.ts) on synthetic shadow logs: the "live bot" rests exactly what the machine
// wants (same), one tick off (close), one side only (differs), or briefly something else (transient).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compareSets, parity, parityReport } from '../../../src/mm/parity.ts';
import { yesSet } from '../../../src/mm/simlib/yes.ts';
import { best, shadowLog, wanted, yesBid } from './synth.ts';

test('parity: identical books are all "same"', () => {
  const w = wanted();
  const r = parity(shadowLog(w), { everySec: 10 });
  assert.equal(r.markets.length, 1);
  const p = r.markets[0]!;
  assert.ok(p.samples >= 5);
  // A start-up difference (the machine's first tick before every market has reported its need) would be reported as
  // transient; with a refresh at every 1 s timer the first sample already matches.
  assert.equal(p.identical + p.transient, p.samples);
  assert.ok(p.identical >= p.samples - 1);
  assert.equal(p.verdict, 'same');
  assert.ok(r.drops.every((d) => d.changed <= 1 && d.wouldPlace === 0 && Object.keys(d.emitted).length === 0), 'after the first tick a perfect match wants to change nothing');
  assert.ok(r.drops.some((d) => d.ticks > 10), 'the machine ticked');
  assert.match(parityReport(r), /m1: same/);
});

test('parity: a one-tick difference on the bid is "close", with the difference measured', () => {
  const w = wanted();
  const b = best(w, true);
  const live = w.map((o) => (o === b ? { ...o, price: o.outcome === 'YES' ? o.price - 1 : o.price + 1 } : o));
  const r = parity(shadowLog(live, 120), { everySec: 2 });
  const p = r.markets[0]!;
  assert.ok(p.identical === 0 && p.close >= p.samples - 1); // a start-up tick (pair only) may differ more
  assert.equal(p.side.bid.worst, 1); // the machine bids one tick higher
  assert.equal(p.side.bid.meanAbs, 1);
  assert.equal(p.side.ask.meanAbs, 0);
  assert.equal(p.verdict, 'close');
  assert.ok(r.drops.some((d) => d.wouldPlace > 0 && d.wouldCancel > 0), 'the machine would replace the bid');
});

test('parity: a missing side "differs" and says which', () => {
  const w = wanted();
  const live = w.filter((o) => yesBid(o));
  const r = parity(shadowLog(live), { everySec: 10 });
  const p = r.markets[0]!;
  assert.equal(p.missing['live:ask'], p.samples);
  assert.equal(p.seconds.liveOneSided, p.seconds.checked);
  assert.equal(p.seconds.machineOneSided, 0);
  assert.match(p.verdict, /^differs: live rests no ask in 100\.0%/);
  assert.equal(p.worst.length, 5);
  assert.deepEqual(p.worst[0]!.missing, ['live:ask']);
});

test('parity: a difference that lasts under 5 s is transient and still "same"', () => {
  const w = wanted();
  const b = best(w, true);
  const moved = w.map((o) => (o === b ? { ...o, oid: 'Lx', price: o.outcome === 'YES' ? o.price - 2 : o.price + 2 } : o));
  const back = w.map((o) => (o === b ? { ...o, oid: 'Ly' } : o));
  const r = parity(shadowLog(w, 60, { 20: moved, 23: back }), { everySec: 1 });
  const p = r.markets[0]!;
  assert.ok(p.transient >= 2, `transient samples ${p.transient}`);
  assert.equal(p.identical + p.transient, p.samples);
  assert.equal(p.episodes.count, 1); // the replacement (a refresh at every timer leaves no start-up difference)
  assert.equal(p.episodes.transient, 1);
  assert.equal(p.verdict, 'same');
  // the same difference held for 20 s is not transient
  const r2 = parity(shadowLog(w, 60, { 20: moved, 40: back }), { everySec: 1 });
  const q = r2.markets[0]!;
  assert.equal(q.transient, 0); // nothing transient: the 20 s difference is the only one
  assert.ok(q.samples - q.identical >= 19);
  assert.notEqual(q.verdict, 'same');
});

test('compareSets: YES space, NO orders mirrored', () => {
  const W = yesSet([{ outcome: 'YES', side: 'BUY', price: 47, size: 10 }, { outcome: 'NO', side: 'BUY', price: 47, size: 10 }], 100); // bid 47, ask 53
  const L = yesSet([{ outcome: 'NO', side: 'SELL', price: 54, size: 10 }, { outcome: 'YES', side: 'SELL', price: 53, size: 12 }], 100); // bid 46, ask 53
  const c = compareSets(W, L);
  assert.deepEqual(c.d, { bid: 1, ask: 0 });
  assert.equal(c.close, true);
  assert.equal(c.identical, false);
  assert.ok(Math.abs(c.rel.ask! - (10 - 12) / 12) < 1e-12);
});
