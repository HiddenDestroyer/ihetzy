// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { TradingMachine } from '../../src/sm/machine.ts';
import type { State, Update } from '../../src/sm/state.ts';
import type { Strategy, Wanted } from '../../src/sm/strategy/types.ts';
import { Simulator, type SimConfig } from '../../src/sim/sim.ts';
import { simulate } from '../../src/sim/run.ts';

/** Buys Up at a fixed limit on the first update at or after each listed time. */
class Buyer implements Strategy {
  readonly name = 'buyer';
  at: { t: number; price: number; size: number; tif?: Wanted['tif'] }[];
  seen: { t: number; ask: [number, number] | null }[] = [];
  rest: Wanted | null = null;
  constructor(at: Buyer['at']) { this.at = [...at]; }
  desired(st: State, now: number, u: Update): Wanted[] {
    if (u.u === 'book') this.seen.push({ t: now, ask: st.bestAsk('C') });
    if (!this.at.length || now < this.at[0].t) {
      if (!this.rest) return [];
      const left = this.rest.size - st.fills.reduce((a, f) => a + f.size, 0); // still want what has not filled
      return left > 1e-9 ? [{ ...this.rest, size: left }] : [];
    }
    const o = this.at.shift()!;
    const w: Wanted = { cond: 'C', token: 'U', side: 'BUY', price: o.price, size: o.size, tif: o.tif ?? 'FAK', tag: 'buyer:test' };
    if (w.tif === 'GTC') this.rest = w; // a resting order stays wanted (reconcile cancels unwanted ones)
    return [w];
  }
}
const base: Update[] = [{ t: 0, u: 'cycle', cond: 'C', up: 'U', down: 'D', series: 's', sym: 'X', refAt: 0, obsAt: 100_000 }];
const book = (t: number, asks: [number, number][]): Update => ({ t, u: 'book', token: 'U', snap: true, bids: [[30, 10]], asks });
const cfg = (o: Partial<SimConfig> = {}): SimConfig => ({ latencyMs: 10, jitterMs: 0, seed: 1, consume: 'change', fee: () => 0, ...o });
function run(at: Buyer['at'], ups: Update[], o: Partial<SimConfig> = {}) {
  const b = new Buyer(at);
  const sim = new Simulator(new TradingMachine([b], { risk: { maxCycleUsd: 1e9 } }), cfg(o));
  sim.run([...base, ...ups, { t: 200_000, u: 'result', cond: 'C', outcome: 'Up' }]);
  return { sim, b };
}

test('fills use the recorded book at arrival time, displayed size only, never worse than the limit', () => {
  // decided at 1000, arrives 1010: the 1005 row (ask 41) is what it meets; the 1010 row (ask 45) counts too ("at or before")
  let r = run([{ t: 1000, price: 42, size: 50 }], [book(1000, [[40, 5]]), book(1005, [[41, 7], [42, 3], [43, 9]]), book(1020, [[40, 100]])]);
  assert.deepEqual(r.sim.fills.map((f) => [f.price, f.size, f.tArr]), [[41, 7, 1010], [42, 3, 1010]]);
  assert.deepEqual(r.sim.orders[0].bookDec, { bid: 30, bidSz: 10, ask: 40, askSz: 5 });
  assert.equal(r.sim.orders[0].end, 'partial');
  r = run([{ t: 1000, price: 42, size: 50 }], [book(1000, [[40, 5]]), book(1010, [[45, 7]])]);
  assert.deepEqual(r.sim.fills, []);
  assert.equal(r.sim.orders[0].end, 'unfilled');
  r = run([{ t: 1000, price: 42, size: 6, tif: 'FOK' }], [book(1000, [[40, 5]])]);
  assert.equal(r.sim.orders[0].end, 'fok_unfilled');
  // settlement and P&L: Up wins, bought 7 @ 41 and 3 @ 42
  r = run([{ t: 1000, price: 42, size: 50 }], [book(1000, [[41, 7], [42, 3]])]);
  assert.deepEqual(r.sim.fills.map((f) => [f.settle, Math.round(f.pnl! * 100) / 100]), [[1, 4.13], [1, 1.74]]);
});

test('consumed liquidity stays gone until the venue changes the level (change) or the level disappears (episode)', () => {
  const ups = [book(1000, [[40, 10]]), book(2000, [[40, 10]]), book(3000, [[40, 12]]), book(4000, [[41, 5]]), book(5000, [[40, 10]])];
  const at = [{ t: 1000, price: 40, size: 6 }, { t: 2000, price: 40, size: 6 }, { t: 3000, price: 40, size: 20 }, { t: 5000, price: 40, size: 20 }];
  const sizes = (o: Partial<SimConfig>) => run(at, ups, o).sim.orders.map((x) => x.filled);
  // change: 6 of 10; 4 left at the unchanged level; size changed to 12 -> all 12 available; level re-appears -> 10
  assert.deepEqual(sizes({ consume: 'change' }), [6, 4, 12, 10]);
  // episode: the 12 only adds 12 - 10 taken = 2; after the level disappeared, a new episode -> 10
  assert.deepEqual(sizes({ consume: 'episode' }), [6, 4, 2, 10]);
  // the machine sees the book minus what we took (delivered one more delay after arrival)
  const { b } = run([{ t: 1000, price: 40, size: 6 }], [book(1000, [[40, 10]]), book(1500, [[40, 10]])]);
  assert.deepEqual(b.seen.map((s) => [s.t, s.ask]), [[1000, [40, 10]], [1020, [40, 4]], [1500, [40, 4]]]);
});

test('resting orders fill when the recorded book crosses them; no look-ahead in decisions', () => {
  const r = run([{ t: 1000, price: 38, size: 5, tif: 'GTC' }], [book(1000, [[40, 10]]), book(3000, [[37, 3]]), book(4000, [[38, 9]])]);
  assert.deepEqual(r.sim.fills.map((f) => [f.price, f.size, f.tArr]), [[37, 3], [38, 2]].map(([p, s], i) => [p, s, i ? 4000 : 3000]));
  // decisions up to T are identical whether or not data after T exists
  const ups = Array.from({ length: 50 }, (_, i) => book(1000 + i * 700, [[40 + (i % 3), 5 + (i % 4)]]));
  const at = Array.from({ length: 20 }, (_, i) => ({ t: 1000 + i * 1500, price: 41, size: 4 }));
  const full = run(at, ups).sim.orders, cut = run(at, ups.slice(0, 25)).sim.orders;
  const T = ups[24].t;
  const key = (o: any) => `${o.tDec}|${o.price}|${o.size}`;
  assert.deepEqual(full.filter((o) => o.tDec <= T).map(key), cut.filter((o) => o.tDec <= T).map(key));
});

test('determinism: same seed, data and config give the same result; another seed changes arrival times', () => {
  const ups = Array.from({ length: 200 }, (_, i) => book(1000 + i * 37, [[40 + (i % 5), 3 + (i % 7)]]));
  const at = Array.from({ length: 60 }, (_, i) => ({ t: 1000 + i * 120, price: 42, size: 5 }));
  const go = (seed: number) => JSON.stringify([run(at, ups, { seed, jitterMs: 40 }).sim.fills, run(at, ups, { seed, jitterMs: 40 }).sim.orders.map((o) => o.tArr)]);
  assert.equal(go(1), go(1));
  assert.notEqual(go(1), go(2));
});

// Optional real data: point SIM_TEST_RECORDING at one recorded hour (old recorder rows or a capture .jsonl.gz file)
// and SIM_TEST_CAPTURE at a capture directory. Without them these two tests skip.
const REC = process.env.SIM_TEST_RECORDING ?? '';
test('determinism on a real recording hour (stale-quote, 30 ms + 20 ms jitter)', { skip: !(REC && existsSync(REC)) && 'no recording' }, () => {
  const once = () => { const s = simulate(REC, { strategy: 'stale-quote', latencyMs: 30, jitterMs: 20, seed: 7 }); return JSON.stringify([s.orders, s.fills]); };
  const a = once();
  assert.ok(a.length > 1000);
  assert.equal(a, once());
});

const CAP = process.env.SIM_TEST_CAPTURE ?? '';
test('raw capture events through machine.update: decodes and replays to the same actions', { skip: !(CAP && existsSync(CAP)) && 'no capture sample' }, async () => {
  const { listFiles, readFile } = await import('../../src/sim/read.ts');
  const { makeStrategy } = await import('../../src/sm/strategy/index.ts');
  const once = () => {
    const m = new TradingMachine([makeStrategy('stale-quote')]);
    const acts: unknown[] = [];
    for (const f of listFiles(CAP)) for (const e of readFile(f)) acts.push(...m.update(e).map((a) => [e.n, a]));
    return { m, acts: JSON.stringify(acts) };
  };
  const a = once(), b = once();
  assert.ok(a.m.st.cycles.size > 0 && [...a.m.st.cycles.values()].some((c) => c.firstBookT !== null) && a.m.st.px.size > 0 && a.m.st.bybit.size > 0);
  assert.equal(a.acts, b.acts);
});

test('stock taker hold: a crossing order is matched only after the hold, against the book as it is then', () => {
  const ups = [book(900, [[45, 10]])];
  // no hold: filled on arrival
  assert.equal(run([{ t: 1000, price: 45, size: 5 }], [...ups, book(1000, [[45, 10]]), book(1100, [[50, 10]])]).sim.fills.length, 1);
  // 120 ms hold, the ask moved away during it: nothing
  const moved = run([{ t: 1000, price: 45, size: 5 }], [...ups, book(1000, [[45, 10]]), book(1100, [[50, 10]]), book(1500, [[50, 10]])], { takerDelayMs: 120 });
  assert.equal(moved.sim.fills.length, 0);
  assert.equal(moved.sim.orders[0].end, 'unfilled');
  // 120 ms hold, the quote is still there: filled 120 ms after arrival
  const kept = run([{ t: 1000, price: 45, size: 5 }], [...ups, book(1000, [[45, 10]]), book(1500, [[45, 10]])], { takerDelayMs: 120 });
  assert.equal(kept.sim.fills.length, 1);
  assert.equal(kept.sim.fills[0].tArr, 1130);
  // not crossable on arrival: refused at once, no hold
  const late = run([{ t: 1000, price: 45, size: 5 }], [...ups, book(1000, [[45, 10]]), book(1005, [[50, 10]]), book(1500, [[45, 10]])], { takerDelayMs: 120 });
  assert.equal(late.sim.fills.length, 0);
  assert.equal(late.sim.orders[0].tArr, 1010);
});

test('stock taker hold: an order arriving while that side is pulled is refused at once', () => {
  const ups = [book(900, [[45, 10]]), book(1000, [[45, 10]]), book(1300, [[45, 10]]), book(2000, [[45, 10]])];
  const r = run([{ t: 1000, price: 45, size: 2 }, { t: 1300, price: 45, size: 2 }], ups, { takerDelayMs: 120, pullMs: 200, pullAfterMs: 70 });
  // first fill at 1130 pulls the side for [1200, 1400); the second order arrives at 1310 and must not wait the pull out
  assert.equal(r.sim.fills.length, 1);
  assert.equal(r.sim.orders[1].end, 'unfilled');
  assert.equal(r.sim.orders[1].tArr, 1310);
});
