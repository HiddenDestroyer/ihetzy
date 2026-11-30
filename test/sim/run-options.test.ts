// free signals: https://194-242-56-10.sslip.io/m/gh
// src/sim/run.ts: invalid CLI options exit 2 naming the option (an invalid --to is never "no limit"), and the shared
// builder takes an injected strategy factory (used by examples/simulate.ts for unregistered strategies).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildSimulator, parseNumberOpt, parseTimeOpt } from '../../src/sim/run.ts';
import { HelloTaker } from '../../examples/strategies/hello-taker.ts';

const RUN = fileURLToPath(new URL('../../src/sim/run.ts', import.meta.url));

test('run.ts CLI: invalid --to, --latency or --seed exits 2 naming the option', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'sim-run-opts-'));
  try {
    for (const [args, opt] of [[['--to', 'not-a-date'], '--to'], [['--latency', 'x'], '--latency'], [['--seed=-1'], '--seed']] as const) {
      const r = spawnSync(process.execPath, [RUN, tmp, ...args, '--out', join(tmp, 'f.jsonl'), '--quiet'], { encoding: 'utf8' });
      assert.equal(r.status, 2, r.stdout + r.stderr);
      assert.ok(r.stderr.includes(opt), r.stderr);
    }
  } finally { rmSync(tmp, { recursive: true, force: true }); }
});

test('parseTimeOpt / parseNumberOpt never turn bad input into NaN', () => {
  assert.equal(parseTimeOpt('to', undefined), undefined);
  assert.equal(parseTimeOpt('to', '2026-12-01T00:00:00Z'), Date.UTC(2026, 11, 1));
  assert.equal(parseTimeOpt('to', '1700000000000'), 1_700_000_000_000);
  assert.throws(() => parseTimeOpt('to', 'nope'), /--to/);
  assert.equal(parseNumberOpt('hold', '120'), 120);
  assert.throws(() => parseNumberOpt('hold', '-1'), /--hold/);
  assert.throws(() => parseNumberOpt('hold', ''), /--hold/);
});

test('buildSimulator uses an injected strategy factory for unregistered strategies', () => {
  const seen: string[] = [];
  const sim = buildSimulator({ strategy: 'hello-taker', latencyMs: 0, strategyFactory: (name, cfg) => { seen.push(name); return new HelloTaker(cfg); } });
  assert.deepEqual(seen, ['hello-taker']);
  assert.equal(sim.machine.strategies[0].name, 'hello-taker');
  assert.throws(() => buildSimulator({ strategy: 'hello-taker', latencyMs: 0 }), /unknown strategy/);
});
