// 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
// A trader replay must not pass on an input that never built a trader: an empty log directory
// or a --from slice without its boot event used to report 0 events / 0 mismatches and pass the preflight replay gate.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Event } from '../../src/core/events.ts';
import { TraderMachine } from '../../src/core/machines/trader.ts';
import { replay } from '../../src/core/replay.ts';

const boot = { n: 1, t: 1000, k: 'boot', cfg: { trader: { strategy: { name: 'place-cancel', cfg: {} }, cidPrefix: 'tt.' }, latched: null, priorRealizedUsd: 0 } } as unknown as Event;
const timer = (n: number, t: number) => ({ n, t, k: 'timer' }) as unknown as Event;

test('trader replay of an empty input throws at finish (no boot, nothing replayed)', () => {
  assert.throws(() => replay([], new TraderMachine()), /no boot event/);
});

test('trader replay of a bootless slice throws at finish; update itself never throws (the live trader uses it)', () => {
  const m = new TraderMachine(), lines: string[] = [];
  const m2 = new TraderMachine((l) => lines.push(l));
  assert.deepEqual(m2.update(timer(5, 2000)), []);
  assert.match(lines[0], /error no_boot_event timer/);
  assert.throws(() => replay([timer(5, 2000), timer(6, 3000)], m), /no boot event/);
  assert.throws(() => replay([timer(1, 500), { ...boot, n: 2 } as Event], new TraderMachine()), /1 events before the first boot/);
});

test('trader replay with its boot event first still finishes cleanly', () => {
  assert.deepEqual(replay([boot, timer(2, 2000)], new TraderMachine()), { events: 2, acts: 0, mismatches: 0 });
});

test('replay CLI exits non-zero on an empty log directory with the trader machine', () => {
  const dir = mkdtempSync(join(tmpdir(), 'empty-trader-log-'));
  const r = spawnSync(process.execPath, [fileURLToPath(new URL('../../src/core/replay.ts', import.meta.url)), dir, '--machine', fileURLToPath(new URL('../../src/core/machines/trader.ts', import.meta.url))], { encoding: 'utf8' });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /no boot event/);
});
