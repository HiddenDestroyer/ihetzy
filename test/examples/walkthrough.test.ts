// The offline walkthrough (docs/QUICKSTART.md) must keep working: generate a synthetic session, replay it with zero
// mismatches, simulate and score it, and get identical output from identical inputs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { listLogFiles, gzLines, readEvents } from '../../src/core/log.ts';
import { replay } from '../../src/core/replay.ts';
import { TraderMachine } from '../../src/core/machines/trader.ts';
import { MidPrinter } from '../../src/core/machines/mid-printer.ts';
import { summarize, updatesOf } from '../../src/sim/run.ts';
import { ExampleTraderMachine } from '../../examples/hello-machine.ts';
import { simulateLog } from '../../examples/simulate.ts';
import { generateSession, loadConfig } from '../../examples/synthetic-session.ts';
import { HelloTaker } from '../../examples/strategies/hello-taker.ts';

const CYCLES = 8;
const tmp = mkdtempSync(join(tmpdir(), 'examples-'));
test.after(() => rmSync(tmp, { recursive: true, force: true }));
const lines = (dir: string) => listLogFiles(dir).flatMap((f) => [...gzLines(f.path)]);

test('the generator writes a valid, decodable log of Up/Down cycles', async () => {
  const r = await generateSession({ out: join(tmp, 'a'), cycles: CYCLES, seed: 1 });
  assert.equal(r.cycles.length, CYCLES);
  const evs = [...readEvents(r.dir)];
  assert.equal(evs.length, r.events);
  assert.equal(evs[0].k, 'boot');
  assert.deepEqual(evs.map((e) => e.n), evs.map((_, i) => i + 1)); // one process: n = 1, 2, 3, ...
  for (let i = 1; i < evs.length; i++) assert.ok(evs[i].t >= evs[i - 1].t, 'events in time order');
  // the harness's own decoder understands it: every cycle announced, books known, results seen
  const ups = [...updatesOf(r.dir)];
  assert.equal(ups.filter((u) => u.u === 'cycle').length, CYCLES);
  assert.equal(ups.filter((u) => u.u === 'result').length, CYCLES);
  assert.ok(ups.filter((u) => u.u === 'book').length >= CYCLES * 300);
  assert.ok(r.acts > 0, 'hello-taker made at least one shadow decision');
});

test('replaying the log with the machine that wrote it gives zero mismatches', async () => {
  const dir = join(tmp, 'a');
  const out: string[] = [];
  const res = replay(readEvents(dir), new ExampleTraderMachine((l) => out.push(l)));
  assert.equal(res.mismatches, 0);
  assert.ok(res.acts > 0);
  assert.equal(out.length, res.acts); // one printed line per action
  // the reference machine (no actions) disagrees with every logged action: mismatches are detected, not hidden
  assert.equal(replay(readEvents(dir), new MidPrinter(() => {})).mismatches, res.acts);
});

test('a strategy change shows up as replay mismatches', () => {
  const dir = join(tmp, 'a');
  const m = new ExampleTraderMachine();
  const events = (function* () {
    for (const e of readEvents(dir)) {
      if (e.k === 'boot') { const cfg = structuredClone(e.cfg) as any; cfg.trader.strategy.cfg.minPx = 60; yield { ...e, cfg }; } // a different rule than the one logged
      else yield e;
    }
  })();
  assert.ok(replay(events, m).mismatches > 0);
});

test('simulate + score: hello-taker fills against the recorded books and P&L counts settled cycles', () => {
  const sim = simulateLog(join(tmp, 'a'), { latencyMs: 30, jitterMs: 10, seed: 1 });
  const s = summarize(sim);
  assert.equal(s.cycles, CYCLES);
  assert.equal(s.clusters, CYCLES); // independent outcomes = cycles, not fills
  assert.ok(sim.orders.length > 0);
  assert.ok(sim.orders.every((o) => o.tag.startsWith('hello-taker:') && o.tif === 'FAK' && o.price >= 85 && o.price <= 95));
  for (const f of sim.fills) {
    assert.ok(f.settle === 0 || f.settle === 1);
    assert.equal(Math.round(f.pnl! * 1e6), Math.round(((100 * f.settle! - f.price) * f.size) / 100 * 1e6)); // no fee configured
  }
  assert.equal(sim.machine.halted, null);
});

test('determinism: same options give byte-identical logs and identical simulations; another seed differs', async () => {
  const b = await generateSession({ out: join(tmp, 'b'), cycles: CYCLES, seed: 1 });
  const c = await generateSession({ out: join(tmp, 'c'), cycles: CYCLES, seed: 2 });
  assert.deepEqual(lines(join(tmp, 'a')), lines(b.dir));
  assert.notDeepEqual(lines(b.dir), lines(c.dir));
  const run = (dir: string) => { const s = simulateLog(dir, { latencyMs: 30, jitterMs: 10, seed: 7 }); return JSON.stringify([s.orders, s.fills, summarize(s)]); };
  assert.equal(run(join(tmp, 'a')), run(b.dir));
});

test('a registered strategy goes through the stock tools: trader machine replay is exact', async () => {
  const cfg = loadConfig(fileURLToPath(new URL('../../examples/config/close-fav-shadow.json', import.meta.url)));
  const r = await generateSession({ out: join(tmp, 'cf'), cycles: CYCLES, seed: 1, config: cfg });
  const res = replay(readEvents(r.dir), new TraderMachine());
  assert.equal(res.mismatches, 0);
  assert.equal(res.acts, r.acts);
});

test('score reconciliation of the registered shadow log: every logged decision matched, none on one side only', () => {
  const dir = join(tmp, 'cf'); // written by the test above
  const acts = replay(readEvents(dir), new TraderMachine()).acts;
  assert.ok(acts > 0);
  const r = spawnSync(process.execPath, [fileURLToPath(new URL('../../src/sim/score.ts', import.meta.url)), dir, '--latency', '30', '--quiet'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const m = r.stdout.match(/^decisions in both: (\d+); only in the log: (\d+); only in the simulator: (\d+)$/m);
  assert.ok(m, r.stdout);
  assert.deepEqual([Number(m[1]), Number(m[2]), Number(m[3])], [acts, 0, 0]);
});

test('the generator refuses a non-empty directory (logs are append-only)', async () => {
  await assert.rejects(generateSession({ out: join(tmp, 'a'), cycles: 1 }), /not empty/);
});

test('hello-taker rejects unknown or impossible config', () => {
  assert.throws(() => new HelloTaker({ minpx: 80 } as any), /unknown config key minpx/);
  assert.throws(() => new HelloTaker({ minPx: 96, maxPx: 90 }), /minPx/);
  assert.throws(() => new HelloTaker({ maxAttempts: 1.5 }), /maxAttempts/);
});
