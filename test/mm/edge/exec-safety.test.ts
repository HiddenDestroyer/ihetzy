// 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
// Executor and process safety: flat confirmation at shutdown, the last HTTP guard during hold and account blindness,
// and bounded executor id tables. In-memory venues and fetch doubles only; no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Event } from '../../../src/core/events.ts';
import type { EventInput } from '../../../src/core/log.ts';
import type { LiveOrder, NewOrder, PlaceResult } from '../../../src/engine/types.ts';
import { loggedFetch, writePolicy } from '../../../src/mm/edge/fetch.ts';
import { LiveMmExecutor, Recent, type VenueWrites } from '../../../src/mm/exec.ts';
import { MakerMachine } from '../../../src/mm/machine.ts';
import { placementBlock, startMaker, type Running } from '../../../src/mm/run.ts';
import type { CtlIn, MakerProfile, MmAction, MmOrder } from '../../../src/mm/types.ts';
import { bookFrame, makerDoc, mkt, T0 } from '../helpers.ts';
import { ENV, FakeMachine, FakeWs, PROFILE as FAKE_PROFILE, ctls, fakeVenue, layout, opLines, until } from './helpers.ts';

const M = mkt('money');
const turn = () => new Promise<void>((r) => setImmediate(r));
async function flush() { for (let i = 0; i < 4; i++) await turn(); }
const NO_KILL = new URL('./never-created-KILL', import.meta.url).pathname;
const placeAction = (cid: string): Extract<MmAction, { type: 'place' }> => ({ type: 'place', cid, market: M.id, token: M.yesToken, side: 'BUY', price: 40, size: 10, tif: 'GTC', postOnly: true, tag: 'review' });

class MockVenue implements VenueWrites {
  calls: string[] = [];
  rows: LiveOrder[] = [];
  placeImpl: (orders: NewOrder[]) => Promise<PlaceResult[]> = async () => [{ ok: true, id: 'oid' }];
  place(os: NewOrder[]) { this.calls.push('place'); return this.placeImpl(os); }
  async cancel(ids: string[]) { this.calls.push(`cancel:${ids.join(',')}`); this.rows = this.rows.filter((r) => !ids.includes(r.id)); return ids; }
  async cancelAll() { this.calls.push('cancelAll'); this.rows = []; }
  async listOpenOrders() { this.calls.push('list'); return this.rows; }
}
function live(venue: MockVenue, now: () => number, lookup: (cid: string) => MmOrder | undefined = () => undefined, retainMs?: number) {
  const emitted: CtlIn[] = [];
  const x = new LiveMmExecutor({ venue, now, orderOf: lookup, killFile: NO_KILL, retainMs, emit: (e: EventInput) => { if (e.k === 'in' && e.c === 'ctl') emitted.push(JSON.parse(e.d)); } });
  x.observe({ k: 'in', c: 'ctl', n: 1, t: T0, d: JSON.stringify({ op: 'markets', reqT: T0, markets: [M] }) } as Event);
  return { x, emitted };
}

// ---- flat confirmation

test('no confirmation while a placement is unresolved; the final sweep is still sent', async () => {
  let clock = T0;
  let resolve!: (r: PlaceResult[]) => void;
  const venue = new MockVenue();
  venue.placeImpl = () => new Promise((r) => { resolve = r; });
  const { x } = live(venue, () => clock);
  x.execute(placeAction('slow'));
  x.inhibit('shutdown');
  clock += 30_000;
  assert.equal(await x.confirmFlat({ restLagMs: 35_000, confirmGapMs: 5_000, sleep: async (ms) => { clock += ms; } }), false);
  assert.equal(venue.calls.filter((c) => c === 'list').length, 0, 'no read can confirm while the placement is open');
  assert.equal(venue.calls.at(-1), 'cancelAll');
  resolve([{ ok: true, id: 'late' }]);
  await flush();
});

test('a late answer restarts confirmation; every read follows the REST lag from the latest answer', async () => {
  {
    let clock = T0;
    let resolve!: (r: PlaceResult[]) => void;
    const venue = new MockVenue();
    venue.placeImpl = () => new Promise((r) => { resolve = r; });
    const { x } = live(venue, () => clock);
    x.execute(placeAction('late-answer'));
    x.inhibit('shutdown'); clock += 30_000;
    const readTimes: number[] = [];
    venue.listOpenOrders = async () => { readTimes.push(clock); return []; };
    let sleeps = 0;
    assert.equal(await x.confirmFlat({ restLagMs: 35_000, confirmGapMs: 5_000, sleep: async (ms) => {
      clock += ms;
      if (++sleeps === 1) { resolve([{ ok: true, id: 'late-answer' }]); await flush(); } // answered while shutdown waits
    } }), true);
    assert.ok(readTimes.length === 2 && readTimes.every((t) => t - x.lastPlaceAt() >= 35_000), 'both reads after the lag from the answer');
  }
  // an answer between the two empty reads: that attempt does not confirm, the next one waits the lag again
  let clock = T0;
  const venue = new MockVenue();
  const { x } = live(venue, () => clock);
  x.execute(placeAction('a'));
  await flush(); // answered at T0
  let resolve!: (r: PlaceResult[]) => void;
  venue.placeImpl = () => new Promise((r) => { resolve = r; });
  const readTimes: number[] = [];
  let reads = 0;
  venue.listOpenOrders = async () => {
    readTimes.push(clock);
    if (++reads === 1) { x.execute(placeAction('b')); clock += 1; resolve([{ ok: true, id: 'b' }]); await flush(); } // placed and answered mid-check
    return [];
  };
  const notes: string[] = [];
  assert.equal(await x.confirmFlat({ restLagMs: 35_000, confirmGapMs: 5_000, sleep: async (ms) => { clock += ms; }, note: (_l, ev) => notes.push(ev) }), true);
  assert.ok(notes.includes('shutdown_placement_changed'));
  assert.ok(readTimes.slice(-2).every((t) => t - x.lastPlaceAt() >= 35_000), 'the confirming reads follow the later answer by the lag');
});

test('the process exits 4 when the shutdown drain times out with a placement still in flight', async () => {
  const L = layout({ executor: 'live', shutdownTimeoutMs: 60 });
  const v = fakeVenue();
  let release!: () => void, reached = false;
  const hung = new Promise<void>((r) => { release = r; });
  const inner = (async (u: string | URL | Request, init?: RequestInit) => {
    if (new URL(String(u)).pathname === '/order/v1/orders/signed/batch') { reached = true; await hung; } // never answers in time
    return v.fetch(u, init);
  }) as typeof fetch;
  let m: FakeMachine | null = null;
  const r = (await startMaker({ cfg: L.cfg, configPath: 'test', live: true }, {
    env: ENV, WebSocket: FakeWs as never, fetch: inner, profile: FAKE_PROFILE, machine: (p, c) => (m = new FakeMachine(p, c)), pnlOpen: { tries: 0, waitMs: 0 },
    sleep: (ms) => new Promise((res) => setTimeout(res, Math.min(ms, 5))),
  })) as Running;
  await until(() => ctls(m!.seen).some((c) => c.op === 'account'));
  r.emit({ k: 'in', c: 'ctl', d: JSON.stringify({ op: 'test_place' }) });
  await until(() => reached && r.exec.inFlight() === 1); // the request has left and hangs
  const n0 = opLines.length;
  assert.equal(await r.stop('test'), 4, 'not confirmed: the placement can still come to rest');
  assert.ok(opLines.slice(n0).some((l) => l.includes('"event":"shutdown_drain_timeout"')));
  assert.ok(opLines.slice(n0).some((l) => l.includes('"event":"cancel_all_unconfirmed"')));
  release();
});

// ---- the last HTTP guard

const PROFILE: MakerProfile = {
  name: 'review', fairs: { fair: () => ({ p: 0.5, asOf: T0, expiresAt: null }) as unknown as ReturnType<MakerProfile['fairs']['fair']> },
  quoters: [{ name: 'fixed', owns: () => true, quote: () => ({ levels: [{ side: 'bid', price: 40, size: 60 }], need: { min: 0, growth: 0 }, worst: 0, info: {} }) }],
};
class Harness {
  t = T0;
  n = 0;
  m = new MakerMachine(PROFILE, { cidPrefix: 'review.' });
  send(body: EventInput): MmAction[] { const a = this.m.update({ ...body, n: ++this.n, t: this.t } as Event); this.m.drainNotes(); return a; }
  ctl(d: CtlIn): MmAction[] { return this.send({ k: 'in', c: 'ctl', d: JSON.stringify(d) }); }
  account(): MmAction[] { return this.ctl({ op: 'account', reqT: this.t, cash: 1000, positions: [], orders: [] }); }
  boot(over: Record<string, unknown> = {}): Extract<MmAction, { type: 'place' }>[] {
    const b = this.send({ k: 'boot', v: 1, cfg: {} }).find((a) => a.type === 'cancel_all')!;
    this.ctl({ op: 'doc', name: 'maker', body: makerDoc({ blindMs: 1e12, restLagMs: 1, ...over }) });
    this.ctl({ op: 'cancel_all_done', cid: b.cid, ok: true });
    this.ctl({ op: 'markets', reqT: this.t, markets: [M] });
    this.send({ k: 'in', c: 'agara-mkt-0', d: bookFrame(M.yesToken, [], []) });
    return this.account().filter((a): a is Extract<MmAction, { type: 'place' }> => a.type === 'place');
  }
}

for (const kind of ['hold', 'blind'] as const) test(`a placement queued before a ${kind} cancel-all never leaves; it is reported as not placed; quoting resumes after recovery`, async () => {
  const h = new Harness();
  const initial = h.boot(kind === 'blind' ? { blindMs: 1_000 } : {})[0]!;
  assert.ok(initial, 'the machine quotes');
  const venue = new MockVenue();
  const { x, emitted } = live(venue, () => h.t, (cid) => h.m.st.own.get(cid));
  let release!: () => void;
  const queued = new Promise<void>((r) => { release = r; });
  let sends = 0, reqId = 0;
  const logged: any[] = [];
  const f = loggedFetch({ emit: (e) => logged.push(e), nextReqId: () => ++reqId, guard: writePolicy('live', placementBlock(h.m, x, NO_KILL)), inner: (async () => { sends++; return new Response('{}'); }) as typeof fetch });
  // the adapter: a queued placement whose HTTP request leaves later; a refusal there is "not sent" -> not placed
  venue.placeImpl = async () => { await queued; try { await f('https://offline.invalid/order/v1/orders/signed/batch', { method: 'POST', body: '{}' }); return [{ ok: true, id: 'after' }]; } catch (err) { return [{ ok: false, reason: String((err as Error).message) }]; } };
  x.execute(initial);
  let acts: MmAction[];
  if (kind === 'hold') {
    h.ctl({ op: 'pnl', lineageUsd: null, status: 'invalid' });
    h.t += 300_001;
    acts = h.ctl({ op: 'pnl', lineageUsd: null, status: 'invalid' });
    assert.equal(h.m.guard, 'hold');
  } else {
    h.t += 2_001;
    acts = h.send({ k: 'timer' });
    assert.equal(h.m.blind, true);
  }
  for (const a of acts) if (a.type === 'cancel_all') x.execute(a);
  assert.equal(x.inhibited, null, 'a reversible state does not inhibit the executor');
  await flush();
  assert.ok(venue.calls.includes('cancelAll'));
  // cancels always pass the guard
  await f('https://offline.invalid/order/v1/orders/cancel-all', { method: 'POST', body: '{}' });
  await f('https://offline.invalid/order/v1/orders/abc', { method: 'DELETE' });
  assert.equal(sends, 2);
  release(); await flush();
  assert.equal(sends, 2, `no placement HTTP after the ${kind} cancel-all`);
  assert.ok(logged.some((e) => e.k === 'res' && e.s === 0 && /refused: (guard_hold|account_blind)/.test(e.d)));
  const placed = emitted.find((c) => c.op === 'placed');
  assert.deepEqual(placed && placed.op === 'placed' && placed.results.map((r) => [r.cid, r.ok, !!r.uncertain]), [[initial.cid, false, false]], 'reported on ctl as not placed');
  // recovery lifts the block by itself
  if (kind === 'hold') h.ctl({ op: 'pnl', lineageUsd: null, status: 'ok' }); else h.account();
  assert.equal(placementBlock(h.m, x, NO_KILL)(), null);
});

test('the process fetch guard refuses a queued placement while the machine is blind, then lets placements go again', async () => {
  const L = layout({ executor: 'live' });
  const v = fakeVenue();
  let m: FakeMachine | null = null;
  const r = (await startMaker({ cfg: L.cfg, configPath: 'test', live: true }, {
    env: ENV, WebSocket: FakeWs as never, fetch: v.fetch, profile: FAKE_PROFILE, machine: (p, c) => (m = new FakeMachine(p, c)), pnlOpen: { tries: 0, waitMs: 0 },
  })) as Running;
  try {
    await until(() => ctls(m!.seen).some((c) => c.op === 'account'));
    r.emit({ k: 'in', c: 'ctl', d: JSON.stringify({ op: 'test_place' }) }); // handed to the adapter, queued behind its pacer
    m!.blind = true; // the machine goes blind before the request leaves
    await until(() => m!.results.some((c) => c.op === 'placed'));
    const first = m!.results.find((c) => c.op === 'placed') as Extract<CtlIn, { op: 'placed' }>;
    assert.equal(first.results[0]!.ok, false);
    assert.ok(!first.results[0]!.uncertain, 'certainly not placed');
    assert.ok(!v.calls.some((c) => c.path.includes('/orders/signed')), 'nothing left');
    assert.ok(m!.seen.some((e) => e.k === 'res' && e.s === 0 && e.d === 'refused: account_blind'));
    m!.blind = false;
    r.emit({ k: 'in', c: 'ctl', d: JSON.stringify({ op: 'test_place' }) });
    await until(() => m!.results.filter((c) => c.op === 'placed').length === 2);
    assert.equal((m!.results.filter((c) => c.op === 'placed')[1] as Extract<CtlIn, { op: 'placed' }>).results[0]!.ok, true);
  } finally { assert.equal(await r.stop('test'), 0); }
});

test('placementBlock covers the sticky inhibit, the kill file, halt, stopped mode, blindness and hold', () => {
  const mm: { halted: string | null; st: { mode: 'normal' | 'stopped' }; blind: boolean; guard: string } = { halted: null, st: { mode: 'normal' }, blind: false, guard: 'ok' };
  const ex = { inhibited: null as string | null };
  const block = placementBlock(mm as never, ex, NO_KILL);
  assert.equal(block(), null);
  mm.guard = 'minimum_only'; assert.equal(block(), null, 'minimum-only still quotes');
  mm.guard = 'hold'; assert.equal(block(), 'guard_hold');
  mm.blind = true; assert.equal(block(), 'account_blind');
  mm.st.mode = 'stopped'; assert.equal(block(), 'mode_stopped');
  mm.halted = 'kill'; assert.equal(block(), 'halted:kill');
  ex.inhibited = 'shutdown:x'; assert.equal(block(), 'inhibited:shutdown:x');
  const live = writePolicy('live', block);
  assert.equal(live('cancel'), null, 'cancels and cancel-all always pass');
  assert.ok(live('place'));
});

// ---- bounded id tables

test('completed placement ids are remembered for a bounded time and number', async () => {
  let clock = T0;
  const venue = new MockVenue();
  let k = 0;
  venue.placeImpl = async (os) => os.map(() => ({ ok: true, id: `oid-${++k}` }));
  const { x, emitted } = live(venue, () => clock, () => undefined, 60_000);
  for (let i = 0; i < 128; i++) x.execute(placeAction(`c-${i}`));
  await flush();
  assert.equal(x.remembered(), 128);
  x.execute(placeAction('c-0'));
  assert.ok(emitted.some((c) => c.op === 'refused' && c.why === 'duplicate_cid'), 'a recent duplicate is still refused');
  clock += 60_001;
  x.execute(placeAction('fresh'));
  await flush();
  assert.equal(x.remembered(), 1, 'older entries expired');
  // and a hard cap
  let t = 0;
  const r = new Recent<number>({ now: () => t, retainMs: 1e12, max: 100 });
  for (let i = 0; i < 1000; i++) r.set(`k${i}`, i);
  assert.equal(r.size, 100);
  assert.equal(r.get('k999'), 999);
  assert.equal(r.get('k0'), undefined);
});
