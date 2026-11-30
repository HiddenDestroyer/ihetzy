// Warm restart of vol-edge: the saved price history is a cache. It may make a restart fast; it must never stop the
// trader from starting, never fail the machine boot, and never put a disk sync on the order path.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildMachine } from '../../src/core/machines/trader.ts';
import { LedgerCheckpoint, warmVolEdge } from '../../src/core/trader.ts';
import { State } from '../../src/sm/state.ts';
import { VolEdge, type VolEdgeRestart } from '../../src/sm/strategy/vol-edge.ts';

const spec = { name: 'vol-edge', cfg: { side: 'underdog', maxShares: 4, minShares: 1, minNotionalUsd: 0.1 } };
const quiet = <T>(fn: () => T): { out: T; lines: string[] } => {
  const lines: string[] = [], orig = console.error;
  console.error = (...a: unknown[]) => { lines.push(a.join(' ')); };
  try { return { out: fn(), lines }; } finally { console.error = orig; }
};

/** A vol-edge with `minutes` minutes of one-per-second relay prints ending at `end` (ms). */
function warmed(end: number, minutes = 125): VolEdge {
  const v = new VolEdge(spec.cfg), st = new State();
  for (let pt = end - minutes * 60000; pt <= end; pt += 1000) {
    for (const [sym, base] of [['Crypto.BTC/USD', 90000], ['Crypto.ETH/USD', 3000]] as const) {
      v.after(st, { t: pt + 5, u: 'px', sym, p: base * (1 + 0.001 * Math.sin(pt / 97000)), pt });
    }
  }
  return v;
}
const END = Date.UTC(2026, 0, 15, 12, 0, 30);

test('warm start: a good saved history is restored and every already-started cycle is excluded', () => {
  const saved = warmed(END).restartState();
  const { out, lines } = quiet(() => warmVolEdge(spec, saved, undefined, END + 2000));
  assert.deepEqual(lines, []);
  assert.deepEqual(out.minutes, saved.minutes);
  assert.equal(out.notBefore, END + 2000);
  const v = new VolEdge(spec.cfg);
  v.restoreRestart(out, END + 2000);
  const hist = v.minutes.get('Crypto.BTC/USD')!.returns(END + 2000, 120);
  assert.ok(hist && hist.r.length === 120 && hist.r.every(Number.isFinite), 'the full 120-minute history is usable at once');
});

test('warm start: a malformed or incompatible saved history means a cold start, not a refusal', () => {
  const good = warmed(END).restartState();
  const broken: unknown[] = [
    { ...good, v: 1 },
    { ...good, historyId: '0'.repeat(64) }, // another config / model / source
    { ...good, notBefore: END + 3_600_000 }, // saved by a clock that ran ahead
    { ...good, minutes: [{ ...good.minutes[0], lastPt: END + 3_600_000 }] }, // a print from the future
    { ...good, minutes: 'x' },
    null,
    'garbage',
  ];
  for (const saved of broken) {
    const { out, lines } = quiet(() => warmVolEdge(spec, saved as VolEdgeRestart, undefined, END + 2000));
    assert.equal(out.notBefore, END + 2000);
    assert.deepEqual(out.minutes, [], JSON.stringify(saved).slice(0, 60));
    assert.equal(lines.length, 1);
    assert.match(lines[0], /discarded/);
  }
});

test('warm start: an unreadable capture folder means a cold start, not a refusal', () => {
  const saved = warmed(END).restartState();
  let t = END + 2000;
  const { out, lines } = quiet(() => warmVolEdge(spec, saved, join(tmpdir(), 'no-such-capture-folder-xyz'), END + 2000, () => (t += 50)));
  assert.deepEqual(out.minutes, [], 'history from before the downtime is not trusted when the capture cannot fill the gap');
  assert.ok(out.notBefore! >= END + 2000);
  assert.match(lines.join('\n'), /warm start unavailable .*cold history/);
});

test('warm start: an empty capture folder gives empty history and still excludes started cycles', () => {
  const dir = mkdtempSync(join(tmpdir(), 'warm-empty-'));
  let t = END + 2000;
  const { out } = quiet(() => warmVolEdge(spec, warmed(END).restartState(), dir, END + 2000, () => (t += 50)));
  assert.deepEqual(out.minutes, []);
  assert.ok(out.notBefore! > END + 2000);
});

test('machine boot: a history that does not restore gives a working machine with cold vol-edge', () => {
  const trader = { strategies: [spec], risk: JSON.parse(readFileSync('config/trader.live-example.json', 'utf8')).risk, cidPrefix: 't.' };
  const good = warmed(END).restartState();
  for (const volEdge of [good, { ...good, historyId: 'f'.repeat(64) }, { ...good, minutes: 'x' }, { ...good, notBefore: END + 999_999 }] as VolEdgeRestart[]) {
    const m = buildMachine({ trader, volEdge } as never, END + 2000);
    const vol = m.strategies.find((s) => s.name === 'vol-edge') as VolEdge;
    assert.ok(vol.restartState().notBefore! >= END + 2000, 'cycles started before the boot stay excluded whatever the cache holds');
  }
  const vol = buildMachine({ trader, volEdge: good } as never, END + 2000).strategies.find((s) => s.name === 'vol-edge') as VolEdge;
  assert.equal(vol.minutes.size, 2);
  const cold = buildMachine({ trader, volEdge: { ...good, minutes: 'x' } } as never, END + 2000).strategies.find((s) => s.name === 'vol-edge') as VolEdge;
  assert.equal(cold.minutes.size, 0);
});

test('ledger checkpoint: money changes are written at once, price-only history once a minute, nothing when idle', () => {
  const writes: unknown[] = [];
  const write = (_p: string, v: unknown) => { writes.push(v); };
  const cp = new LedgerCheckpoint({ realizedUsd: 0, open: [], volEdge: undefined });
  const vol = warmed(END);
  const t0 = END + 2000;
  assert.equal(cp.persist('x', 'id', 0, [], vol, t0, false, write), true, 'first history save');
  assert.equal(cp.persist('x', 'id', 0, [], vol, t0 + 59_000, false, write), false, 'price-only: not again within a minute');
  assert.equal(cp.persist('x', 'id', 0, [], vol, t0 + 60_000, false, write), true, 'price-only: once a minute');
  assert.equal(cp.persist('x', 'id', -1.25, [], vol, t0 + 60_001, false, write), true, 'a realized P&L change is written at once');
  assert.equal(cp.persist('x', 'id', -1.25, [], vol, t0 + 60_002, false, write), false);
  assert.equal(cp.persist('x', 'id', -1.25, [], vol, t0 + 60_003, true, write), true, 'forced (final stop)');
  assert.equal(writes.length, 4);
  assert.equal((writes[3] as { realizedUsd: number }).realizedUsd, -1.25);
});

test('ledger checkpoint: a failed write is retried on the next call', () => {
  const cp = new LedgerCheckpoint({ realizedUsd: 0, open: [], volEdge: undefined });
  let fail = true, n = 0;
  const write = () => { if (fail) throw new Error('disk full'); n++; };
  assert.throws(() => cp.persist('x', 'id', -2, [], undefined, 1, false, write), /disk full/);
  fail = false;
  assert.equal(cp.persist('x', 'id', -2, [], undefined, 2, false, write), true);
  assert.equal(n, 1);
});

test('ledger checkpoint: the high-water mark is written with the ledger, and a higher mark alone forces a write', () => {
  const writes: { realizedUsd: number; peakUsd?: number }[] = [];
  const write = (_p: string, v: unknown) => { writes.push(v as { realizedUsd: number; peakUsd?: number }); };
  const cp = new LedgerCheckpoint({ realizedUsd: 5, open: [], volEdge: undefined, peakUsd: 8 });
  assert.equal(cp.persist('x', 'id', 5, [], undefined, 1, false, write), false, 'nothing changed');
  cp.peakUsd = 9;
  assert.equal(cp.persist('x', 'id', 5, [], undefined, 2, false, write), true, 'a new mark is saved at once');
  assert.deepEqual([writes[0].realizedUsd, writes[0].peakUsd], [5, 9]);
  const old = new LedgerCheckpoint({ realizedUsd: 5, open: [], volEdge: undefined }); // a ledger written before the mark existed
  assert.equal(old.persist('x', 'id', 5, [], undefined, 3, true, write), true);
  assert.equal('peakUsd' in writes[1], false);
});
