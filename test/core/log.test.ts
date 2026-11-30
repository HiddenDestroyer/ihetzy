// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventLog, listLogFiles, readEvents } from '../../src/core/log.ts';
import type { Event } from '../../src/core/events.ts';

const tmp = () => mkdtempSync(join(tmpdir(), 'evlog-'));
const H5 = Date.UTC(2026, 10, 14, 5, 59, 59, 0); // 05:59:59 UTC

test('round trip with hourly rotation, sub-ms time and verbatim strings', async () => {
  const dir = tmp();
  const log = new EventLog(dir);
  const live: Event[] = [];
  live.push(log.append({ k: 'boot', v: 1, cfg: { a: 1 } }, H5 + 0.1234567));
  live.push(log.append({ k: 'in', c: 'agara-mkt-0', d: '{"op":"update","x":"é\\n\\"q\\""}' }, H5 + 500));
  live.push(log.append({ k: 'close', c: 'bybit', code: undefined, why: 'silence' }, H5 + 900));
  for (let i = 0; i < 2000; i++) live.push(log.append({ k: 'timer' }, H5 + 1000 + i)); // crosses 06:00
  live.push(log.append({ k: 'res', id: 1, s: 200, d: 'x'.repeat(100_000), ms: 12.3 }, H5 + 5000));
  await log.close();

  assert.deepEqual(readdirSync(join(dir, '2026-11-14')).sort(), ['05.jsonl.gz', '06.jsonl.gz']);
  const back = [...readEvents(dir)];
  assert.deepEqual(back, JSON.parse(JSON.stringify(live)));
  assert.deepEqual(back.map((e) => e.n), live.map((_, i) => i + 1));
  assert.equal(back[0].t, Math.round((H5 + 0.1234567) * 1000) / 1000); // microseconds, fixed at append time
  assert.equal(live[0].t, back[0].t);
  assert.ok(!('code' in live[2])); // undefined fields are dropped from the live object too
  // one file, and a time window
  assert.equal([...readEvents(join(dir, '2026-11-14', '05.jsonl.gz'))].length, 3); // 06:00:00.000 belongs to the next hour
  const win = [...readEvents(dir, { from: H5 + 1000, to: H5 + 1010 })];
  assert.deepEqual(win.map((e) => e.t), Array.from({ length: 10 }, (_, i) => H5 + 1000 + i));
});

test('a restart inside the same hour writes a new part file, read after the first', async () => {
  const dir = tmp();
  const a = new EventLog(dir);
  a.append({ k: 'boot', v: 1, cfg: {} }, H5 - 10_000);
  a.append({ k: 'timer' }, H5 - 9_000);
  await a.close();
  const b = new EventLog(dir);
  b.append({ k: 'boot', v: 1, cfg: {} }, H5 - 5_000);
  b.append({ k: 'timer' }, H5 - 4_000);
  await b.close();
  assert.deepEqual(listLogFiles(dir).map((f) => f.path.slice(dir.length + 1)), ['2026-11-14/05.jsonl.gz', '2026-11-14/05.1.jsonl.gz']);
  assert.deepEqual([...readEvents(dir)].map((e) => [e.n, e.k]), [[1, 'boot'], [2, 'timer'], [1, 'boot'], [2, 'timer']]);
});

test('a truncated gzip tail (crash) yields the complete lines before it', async () => {
  const dir = tmp();
  const log = new EventLog(dir);
  for (let i = 0; i < 5000; i++) log.append({ k: 'in', c: 'bybit', d: `{"i":${i},"pad":"${'abc'.repeat(i % 50)}"}` }, H5 - 50_000 + i);
  await log.close();
  const f = join(dir, '2026-11-14', '05.jsonl.gz');
  const whole = readFileSync(f);
  for (const cut of [8, 40, Math.floor(whole.length / 2)]) {
    writeFileSync(f, whole.subarray(0, whole.length - cut));
    const got = [...readEvents(f)];
    // cut 8 removes only the CRC/size trailer: all data is still there
    assert.ok(cut === 8 ? got.length === 5000 : got.length > 0 && got.length < 5000, `cut ${cut}: ${got.length}`);
    got.forEach((e, i) => assert.equal(e.n, i + 1));
    assert.equal((got.at(-1) as any).d, `{"i":${got.length - 1},"pad":"${'abc'.repeat((got.length - 1) % 50)}"}`);
  }
  writeFileSync(f, whole.subarray(0, 5)); // not even a full header
  assert.deepEqual([...readEvents(f)], []);
});

test('prune keeps the total under maxGb by deleting the oldest files, never the current one', async () => {
  const dir = tmp();
  const log = new EventLog(dir, { maxGb: 1e-9 }); // 1 byte: everything but the open file goes
  for (let h = 0; h < 4; h++) { log.append({ k: 'timer' }, H5 + h * 3_600_000); await new Promise((r) => setTimeout(r, 20)); }
  await log.close();
  const left = listLogFiles(dir).map((f) => f.path.slice(dir.length + 1));
  assert.deepEqual(left, ['2026-11-14/08.jsonl.gz']);
  assert.ok(!existsSync(join(dir, '2026-11-14', '05.jsonl.gz')));
});
