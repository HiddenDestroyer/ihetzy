// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
// Determinism: the same event list fed twice, and fed to a machine built by the replay factory from the log's boot
// event, gives identical actions and notes; src/core/replay.ts finds no mismatch against the logged actions.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Event } from '../../src/core/events.ts';
import makerFactory from '../../src/core/machines/maker.ts';
import { replay } from '../../src/core/replay.ts';
import { MakerMachine } from '../../src/mm/machine.ts';
import { V2_PROFILE } from '../../src/mm/quoters/v2.ts';
import { Edge, mkt, T0 } from './helpers.ts';

/** A busy session: boot, refreshes, fills, a fair change, a book gap, a P&L guard swing, a removed market. */
function session(): Edge {
  const ms = [mkt(1), mkt(2, { lp: null }), mkt(3, { closeAt: T0 + 100_000 })];
  const foreign = new Map(ms.map((m) => [m.id, { bids: [{ price: 46, size: 60 }], asks: [{ price: 54, size: 60 }], ts: 0 }]));
  const e = new Edge({ markets: ms, foreign, fairs: { [ms[0]!.id]: 0.5, [ms[1]!.id]: 0.55, [ms[2]!.id]: [0.45, T0 - 1000] }, cash: 400 });
  e.boot();
  for (let s = 0; s < 60; s++) {
    e.timer(1000);
    if (s % 7 === 3 && e.orders.size) e.fill([...e.orders.keys()].sort()[s % e.orders.size]!, 3);
    if (s === 20) e.ctl({ op: 'doc', name: 'fairs', body: { fairs: { [ms[0]!.id]: { probability: 0.6, asOf: new Date(e.t).toISOString(), effective_deadline: new Date(T0 + 86_400_000).toISOString() }, [ms[1]!.id]: { probability: 0.55, asOf: new Date(e.t).toISOString(), effective_deadline: new Date(T0 + 86_400_000).toISOString() }, [ms[2]!.id]: { probability: 0.45, asOf: new Date(T0 - 2000).toISOString(), effective_deadline: new Date(T0 - 1000).toISOString() } } } });
    if (s === 30) e.feed({ k: 'in', c: 'agara-mkt-0', d: JSON.stringify({ op: 'sequence_reset', channel: 'orderbook', reason: 'lagged', token_id: ms[1]!.yesToken }) });
    if (s === 33) e.snapshot(ms[1]!.id);
    if (s % 10 === 0) e.ctl({ op: 'pnl', lineageUsd: s > 25 ? null : -3, status: s > 25 ? 'invalid' : 'ok' });
    if (s === 50) e.ctl({ op: 'markets', reqT: e.t, markets: ms.slice(0, 2) });
  }
  return e;
}

const run = (events: Event[]) => {
  const m = new MakerMachine(V2_PROFILE, { cidPrefix: 'k' });
  const acts: string[] = [];
  const notes: string[] = [];
  for (const e of events) {
    for (const a of m.update(e)) acts.push(`${e.n} ${JSON.stringify(a)}`);
    for (const n of m.drainNotes()) notes.push(`${e.n} ${JSON.stringify(n)}`);
  }
  return { acts, notes };
};

test('determinism: the same events give the same actions and notes, also through the replay factory', () => {
  const e = session();
  assert.ok(e.acts.length > 50 && e.notesOf('fill').length >= 5, 'the session does something');
  const a = run(e.events);
  const b = run(e.events);
  assert.deepEqual(a, b);
  // the same as the live run that produced the log
  assert.deepEqual(a.acts.length, e.acts.length);
  assert.deepEqual(a.notes.length, e.notes.length);

  const lines = () => {
    const out: string[] = [];
    const m = makerFactory((l) => out.push(l));
    for (const ev of e.events) m.update(ev);
    return out;
  };
  const l1 = lines();
  assert.deepEqual(l1, lines());
  assert.ok(l1.some((l) => / place k\d+ /.test(l)) && l1.some((l) => / note info fill /.test(l)) && l1.some((l) => / cancel_all /.test(l)));
});

test('replay: a log with the machine actions logged after each event replays with no mismatch', () => {
  const e = session();
  // The log as the live process writes it: every event, then the actions the machine returned for it.
  const live = new MakerMachine(V2_PROFILE, { cidPrefix: 'k' });
  const withActs: Event[] = [];
  let n = 0;
  for (const ev of e.events) {
    withActs.push({ ...ev, n: ++n });
    for (const a of live.update(ev)) withActs.push({ n: ++n, t: ev.t, k: 'act', a: a as never });
  }
  const r = replay(withActs, makerFactory(() => {}));
  assert.equal(r.mismatches, 0);
  assert.ok(r.acts > 50);
});
