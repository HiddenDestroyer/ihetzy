// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
// examples/simulate.ts must run the stock simulator builder (src/sim/run.ts), reject what it does not support, and
// refuse invalid options instead of turning them into "no limit". Also pins the registration import in the docs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { simulate } from '../../src/sim/run.ts';
import { makeExampleStrategy } from '../../examples/hello-machine.ts';
import { simulateLog } from '../../examples/simulate.ts';
import { generateSession, loadConfig } from '../../examples/synthetic-session.ts';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const tmp = mkdtempSync(join(tmpdir(), 'examples-sim-'));
test.after(() => rmSync(tmp, { recursive: true, force: true }));
const log = join(tmp, 'hello');
test.before(async () => { await generateSession({ out: log, cycles: 8, seed: 1 }); });
const cli = (...args: string[]) => spawnSync(process.execPath, [join(ROOT, 'examples/simulate.ts'), ...args], { encoding: 'utf8' });

test('a charged sim.feeCentsPerShare changes fees and P&L in the example simulator', () => {
  const cfg = loadConfig();
  const base = simulateLog(log, { config: cfg });
  const charged = simulateLog(log, { config: { ...cfg, sim: { ...cfg.sim, feeCentsPerShare: 1 } } });
  assert.ok(base.fills.length > 0);
  assert.ok(base.fills.every((f) => f.fee === 0));
  assert.ok(charged.fills.some((f) => f.fee > 0));
  const pnl = (s: typeof base) => s.fills.reduce((a, f) => a + (f.pnl ?? 0), 0);
  assert.ok(pnl(charged) < pnl(base));
});

test('the example simulator equals src/sim/run.ts for a registered strategy with fee, arrival delay, hold and pull', () => {
  const sim = { latencyMs: 30, jitterMs: 10, seed: 3, consume: 'episode' as const, feeCentsPerShare: 0.5, arrivalDelayMs: 45, takerDelayMs: 120, takerDelayCrypto: true, pullMs: 60_000, pullAfterMs: 70 };
  const strategy = { name: 'close-fav', cfg: { minPx: 85, maxPx: 98, maxLeftS: 30, maxShares: 5 } };
  const risk = { maxCycleUsd: 10, maxSymbolUsd: 1000, maxTotalUsd: 1000, maxSharesPerOrder: 10, minNotionalUsd: 0.1 };
  const ex = simulateLog(log, { config: { strategy, risk, sim } });
  const stock = simulate(log, { strategy: 'close-fav', latencyMs: 30, jitterMs: 10, seed: 3, consume: 'episode', config: { strategy: strategy.cfg, risk: { ...risk, requireSync: false, armAfterMs: 0 }, sim } });
  assert.ok(stock.orders.length > 0);
  assert.deepEqual(ex.orders, stock.orders);
  assert.deepEqual(ex.fills, stock.fills);
  assert.equal(ex.cfg.arrivalDelayMs, 45);
  // and the delay matters: without it the orders arrive at other times
  const noDelay = simulateLog(log, { config: { strategy, risk, sim: { ...sim, arrivalDelayMs: undefined } } });
  assert.notDeepEqual(noDelay.orders.map((o) => o.tArr), ex.orders.map((o) => o.tArr));
});

test('a missing reversal q90File is an ENOENT error in the example simulator, and a valid one is loaded', () => {
  assert.throws(() => simulateLog(log, { config: { strategy: { name: 'reversal', cfg: { q90File: join(tmp, 'does-not-exist.json') } } } }), /ENOENT/);
  const file = join(ROOT, 'config/reversal-q90.example.json');
  const s = simulateLog(log, { config: { strategy: { name: 'reversal', cfg: { q90File: file } } } });
  assert.deepEqual((s.machine.strategies[0] as any).cfg.q90, JSON.parse(readFileSync(file, 'utf8')));
});

test('unsupported config keys are rejected by the example simulator, not ignored', () => {
  const cfg = loadConfig();
  assert.throws(() => simulateLog(log, { config: { ...cfg, sim: { ...cfg.sim, latencyMS: 1000 } } }), /sim\.latencyMS/);
  assert.throws(() => simulateLog(log, { config: { ...cfg, venue: 'agara' } }), /venue/);
  assert.throws(() => simulateLog(log, { config: { ...cfg, sim: { ...cfg.sim, takerFeeRate: 0.5 } } }), /sim\.takerFeeRate/);
});

test('invalid --to / --from / numbers exit 2 naming the option and print no score', () => {
  for (const [args, opt] of [[['--to', 'not-a-date'], '--to'], [['--from', '2026-13-45'], '--from'], [['--latency', 'abc'], '--latency'], [['--hold=-5'], '--hold'], [['--fee-cents', ''], '--fee-cents']] as const) {
    const r = cli(log, ...args);
    assert.equal(r.status, 2, `${args.join(' ')}: ${r.stdout}`);
    assert.ok(r.stderr.includes(opt), r.stderr);
    assert.equal(r.stdout, '');
  }
  const r = cli(log, '--from', '2026-12-01T01:00:00Z', '--to', '2026-12-01T00:00:00Z');
  assert.equal(r.status, 2);
  assert.match(r.stderr, /--from is after --to/);
  assert.throws(() => simulateLog(log, { to: Date.parse('not-a-date') }), /--to/);
});

test('a valid --to still cuts the data', () => {
  const all = simulateLog(log), part = simulateLog(log, { to: Date.UTC(2026, 11, 1, 0, 20) });
  assert.ok(part.fills.length < all.fills.length || part.orders.length < all.orders.length);
});

test('an unregistered strategy name tells you to add it to makeExampleStrategy', () => {
  assert.throws(() => makeExampleStrategy('my-rule', {}), /unknown strategy my-rule.*examples\/hello-machine\.ts/);
  assert.throws(() => simulateLog(log, { config: { strategy: { name: 'my-rule', cfg: {} } } }), /makeExampleStrategy/);
});

test('the registration import in docs/NEW-STRATEGY.md resolves from src/sm/strategy/index.ts', () => {
  const doc = readFileSync(join(ROOT, 'docs/NEW-STRATEGY.md'), 'utf8');
  const m = doc.match(/import \{ HelloTaker \} from '([^']+)'/);
  assert.ok(m, 'snippet present');
  assert.ok(existsSync(resolve(ROOT, 'src/sm/strategy', m[1])), m[1]);
});
