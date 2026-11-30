// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TradingMachine } from '../../src/sm/machine.ts';
import type { State, Update } from '../../src/sm/state.ts';
import type { Strategy, Wanted } from '../../src/sm/strategy/types.ts';
import { Simulator, rng, type SimConfig } from '../../src/sim/sim.ts';
import { simulate } from '../../src/sim/run.ts';

// The normal machine/reconciler produces every action. The strategy only uses its current book and own fills.
class Buyer implements Strategy {
  readonly name = 'transport-buyer';
  readonly seen: Update[] = [];
  readonly tif: Wanted['tif'];
  readonly cancelAt: number;
  placed = false;
  constructor(tif: Wanted['tif'] = 'FAK', cancelAt = Infinity) { this.tif = tif; this.cancelAt = cancelAt; }
  after(_st: State, u: Update): void { this.seen.push(structuredClone(u)); }
  desired(st: State, now: number, u: Update): Wanted[] {
    const wanted: Wanted = { cond: 'C', token: 'U', side: 'BUY', price: 40, size: 1, tif: this.tif, tag: 'transport-buyer:test' };
    if (this.tif === 'GTC' && this.placed && now < this.cancelAt && !st.fills.length) return [wanted];
    if (this.placed || u.u !== 'book' || now < 1000 || !st.bestAsk('C')) return [];
    this.placed = true;
    return [wanted];
  }
}

const cycle: Update = { t: 0, u: 'cycle', cond: 'C', up: 'U', down: 'D', series: 's', sym: 'Equity.TEST/USD', refAt: 0, obsAt: 100_000 };
const book = (t: number, ask = 40): Update => ({ t, u: 'book', token: 'U', snap: true, bids: [[30, 10]], asks: [[ask, 10]] });
const timer = (t: number): Update => ({ t, u: 'timer' });
const config = (more: Partial<SimConfig> = {}): SimConfig => ({ latencyMs: 10, jitterMs: 0, seed: 1, consume: 'change', fee: () => 0, ...more });
const setup = (more: Partial<SimConfig> = {}, buyer = new Buyer()) => ({ buyer, sim: new Simulator(new TradingMachine([buyer]), config(more)) });
const run = (more: Partial<SimConfig> = {}, ups: Update[] = [book(1000), timer(1100)], buyer = new Buyer()) => {
  const r = setup(more, buyer);
  r.sim.run([cycle, ...ups]);
  return r;
};

test('fixed outbound override changes the arrival book; zero and fractional delays work', () => {
  const updates = [book(1000), book(1005, 60), timer(1100)];
  const late = run({}, updates).sim;
  assert.equal(late.orders[0].tArr, 1010);
  assert.equal(late.fills.length, 0);
  for (const arrivalDelayMs of [0, 2.5]) {
    const early = run({ arrivalDelayMs }, updates).sim;
    assert.equal(early.orders[0].tArr, 1000 + arrivalDelayMs);
    assert.deepEqual(early.fills.map((f) => [f.price, f.size]), [[40, 1]]);
  }
});

test('override applies to cancels and the cancel/fill race', () => {
  const updates = [book(1000, 50), timer(1040), book(1048, 40), timer(1100)];
  // Place arrives and rests at 1005. Cancellation sent at 1040 arrives at 1045, before the crossing book.
  const fixed = run({ arrivalDelayMs: 5 }, updates, new Buyer('GTC', 1040));
  assert.equal(fixed.sim.orders[0].tArr, 1005);
  assert.equal(fixed.sim.orders[0].end, 'cancelled');
  assert.equal(fixed.sim.fills.length, 0);
  assert.deepEqual(fixed.buyer.seen.filter((u) => u.u === 'cancelled').map((u) => u.t), [1055]);
  // Default cancellation arrives at 1050, after the same resting order fills at 1048.
  const defaulted = run({}, updates, new Buyer('GTC', 1040));
  assert.equal(defaulted.sim.orders[0].end, 'filled');
  assert.equal(defaulted.sim.fills[0].tArr, 1048);
});

test('outbound override preserves seeded account-path draw positions, including cancels', () => {
  const latencyMs = 10, jitterMs = 20, seed = 7, rand = rng(seed);
  const expectedDefaultArrival = 1000 + latencyMs + jitterMs * rand();
  const expectedReturn = latencyMs + jitterMs * rand();
  const base = run({ latencyMs, jitterMs, seed });
  const fixed = run({ latencyMs, jitterMs, seed, arrivalDelayMs: 3 });
  assert.equal(base.sim.fills[0].tArr, expectedDefaultArrival);
  assert.equal(fixed.sim.fills[0].tArr, 1003);
  const deliveredFill = (b: Buyer) => b.seen.find((u) => u.u === 'fill')!.t;
  assert.equal(deliveredFill(base.buyer), expectedDefaultArrival + expectedReturn);
  assert.equal(deliveredFill(fixed.buyer), 1003 + expectedReturn);
  const cancelRand = rng(seed);
  cancelRand(); // place outbound
  const acceptedReturn = latencyMs + jitterMs * cancelRand();
  cancelRand(); // cancel outbound, consumed even with the fixed override
  const cancelledReturn = latencyMs + jitterMs * cancelRand();
  const cancelled = run({ latencyMs, jitterMs, seed, arrivalDelayMs: 3 }, [book(1000, 50), timer(1080), timer(1200)], new Buyer('GTC', 1080));
  assert.equal(cancelled.buyer.seen.find((u) => u.u === 'accepted')!.t, 1003 + acceptedReturn);
  assert.equal(cancelled.buyer.seen.find((u) => u.u === 'cancelled')!.t, 1083 + cancelledReturn);
});

test('fixed transport preserves the stock hold and return delay separately', () => {
  const r = run({ arrivalDelayMs: 3, takerDelayMs: 120 }, [book(1000), timer(1200)]);
  assert.equal(r.sim.fills[0].tArr, 1123);
  assert.equal(r.buyer.seen.find((u) => u.u === 'fill')!.t, 1133);
});

test('omitted and undefined overrides preserve seeded defaults and determinism', () => {
  const updates = [book(1000), timer(1100), book(2000, 45), timer(7000)];
  const a = run({ jitterMs: 20, seed: 7 }, updates);
  const b = run({ jitterMs: 20, seed: 7, arrivalDelayMs: undefined }, updates);
  assert.deepEqual([a.sim.orders, a.sim.fills, a.buyer.seen], [b.sim.orders, b.sim.fills, b.buyer.seen]);
  const c = run({ jitterMs: 20, seed: 8 }, updates);
  assert.notEqual(a.sim.orders[0].tArr, c.sim.orders[0].tArr);
  const fixed1 = run({ arrivalDelayMs: 5, jitterMs: 20, seed: 7 }, updates);
  const fixed2 = run({ arrivalDelayMs: 5, jitterMs: 20, seed: 7 }, updates);
  assert.deepEqual([fixed1.sim.orders, fixed1.sim.fills, fixed1.buyer.seen], [fixed2.sim.orders, fixed2.sim.fills, fixed2.buyer.seen]);
});

test('transport is snapshotted before the stream starts and cannot be replaced by cfg mutation', () => {
  const buyer = new Buyer(), cfg = config({ arrivalDelayMs: 2.5 });
  const sim = new Simulator(new TradingMachine([buyer]), cfg);
  let called = false;
  cfg.arrivalDelayMs = (() => { called = true; return 100; }) as unknown as number;
  sim.run([cycle, book(1000), timer(1100)]);
  assert.equal(sim.fills[0].tArr, 1002.5);
  assert.equal(called, false);
  const defaultCfg = config(), defaultSim = new Simulator(new TradingMachine([new Buyer()]), defaultCfg);
  defaultCfg.arrivalDelayMs = 0;
  defaultSim.run([cycle, book(1000), timer(1100)]);
  assert.equal(defaultSim.fills[0].tArr, 1010);
});

test('invalid transport values and future-reading callbacks are rejected before any input is read', () => {
  let called = false;
  const futureReading = () => { called = true; throw new Error('would read future replies'); };
  for (const bad of [-1, NaN, Infinity, -Infinity, null, '5', true, new Number(5), futureReading]) {
    assert.throws(() => setup({ arrivalDelayMs: bad as number }), { name: 'RangeError', message: 'arrivalDelayMs must be a finite nonnegative number' });
    // No file access: invalid configuration must be detected before even a nonexistent path is opened.
    assert.throws(() => simulate('/nonexistent-sim-transport-input', { strategy: 'stale-quote', latencyMs: 10, config: { sim: { arrivalDelayMs: bad } } }), /arrivalDelayMs must be/);
  }
  assert.equal(called, false);
});

test('same prefix gives identical decisions and delivered account events with omitted and fixed delay', () => {
  const prefix = [cycle, book(1000), book(1040), timer(1100)];
  const hostileSuffix: Update[] = [book(2000, 90), { t: 2200, u: 'ack', cid: 'm1', oid: 'future', terminal: true }, { t: 2250, u: 'fill', cid: 'm1', token: 'U', side: 'BUY', price: 99, size: 9, fee: 0 }, { t: 2300, u: 'result', cond: 'C', outcome: 'Down' }, timer(7000)];
  const benignSuffix: Update[] = [book(2000, 45), { t: 2300, u: 'result', cond: 'C', outcome: 'Up' }, timer(7000)];
  for (const arrivalDelayMs of [undefined, 5]) for (const batchSameMs of [false, true]) {
    const options = { arrivalDelayMs, jitterMs: 20, batchSameMs };
    const cut = setup(options), hostile = setup(options), benign = setup(options);
    cut.sim.run(prefix); hostile.sim.run([...prefix, ...hostileSuffix]); benign.sim.run([...prefix, ...benignSuffix]);
    const past = (b: Buyer) => b.seen.filter((u) => u.t <= 1100);
    assert.ok(past(cut.buyer).some((u) => u.u === 'sent'));
    assert.ok(past(cut.buyer).some((u) => u.u === 'fill'));
    assert.deepEqual(past(hostile.buyer), past(cut.buyer));
    assert.deepEqual(past(benign.buyer), past(cut.buyer));
    assert.notEqual(hostile.sim.fills[0].pnl, benign.sim.fills[0].pnl); // only later scoring is allowed to change
  }
});

const strategy = { anchor: false, useBybit: false, x: 1, maxShares: 1, maxCycleUsd: 0.4 };
function fixture(dir: string): string {
  const path = join(dir, 'input.jsonl');
  const rows = [
    { t: 0, k: 'mkt', i: 1, cond: 'C', up: 'U', series: 's', sym: 'Equity.TEST/USD', refAt: 10_000, obsAt: 100_000 },
    { t: 1000, k: 'book', i: 1, b: [[38, 10]], a: [[40, 10]] },
    { t: 1005, k: 'book', i: 1, b: [[38, 10]], a: [[60, 10]] },
    { t: 2000, k: 'book', i: 1, b: [[38, 10]], a: [[60, 10]] },
  ];
  writeFileSync(path, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  return path;
}

test('simulate forwards config and RunOpts transport overrides, with RunOpts precedence', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sim-transport-'));
  try {
    const path = fixture(dir), opts = { strategy: 'stale-quote', latencyMs: 10, config: { strategy, sim: { arrivalDelayMs: 0 } } };
    assert.equal(simulate(path, opts).fills[0].tArr, 1000);
    const late = simulate(path, { ...opts, arrivalDelayMs: 10 });
    assert.equal(late.orders[0].tArr, 1010);
    assert.equal(late.fills.length, 0);
    assert.throws(() => simulate(path, { ...opts, arrivalDelayMs: null as unknown as number }), /arrivalDelayMs must be/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the simulator CLI retains transport settings in trader configs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sim-transport-cli-'));
  try {
    const path = fixture(dir), configPath = join(dir, 'trader.json'), output = join(dir, 'fills.jsonl');
    writeFileSync(configPath, JSON.stringify({ strategy: { name: 'stale-quote', cfg: strategy }, sim: { arrivalDelayMs: 0 } }));
    const runner = fileURLToPath(new URL('../../src/sim/run.ts', import.meta.url));
    execFileSync(process.execPath, [runner, path, '--config', configPath, '--latency', '10', '--out', output, '--quiet'], { encoding: 'utf8' });
    assert.equal(JSON.parse(readFileSync(output, 'utf8').trim()).tArr, 1000);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
