// free signals: https://194-242-56-10.sslip.io/m/gh
// Executor identity: a cancel targets the machine's binding of cid to venue id, and a key-matched order closing does
// not erase a distinct, still-unanswered placement.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LiveMmExecutor } from '../../../src/mm/exec.ts';
import { MakerState } from '../../../src/mm/state.ts';
import { MakerMachine } from '../../../src/mm/machine.ts';
import type { Event } from '../../../src/core/events.ts';
import type { EventInput } from '../../../src/core/log.ts';
import type { CtlIn, MakerProfile, MmAction, MmMarket, MmOrder } from '../../../src/mm/types.ts';
import type { PlaceResult } from '../../../src/engine/types.ts';
import { bookFrame, cancelFrame, makerDoc } from '../helpers.ts';

const T0 = Date.UTC(2026, 10, 18, 12);
const M: MmMarket = { id: '0xcc', slug: 'split-case', title: 'Split case', family: 'economics', eventSlug: 'e', yesToken: '111', noToken: '222', priceScale: 100, minTick: 1, maxTick: 99, sizeStep: 1, minNotional: 0.1, closeAt: null, lp: null };
type Place = Extract<MmAction, { type: 'place' }>;
const action = (cid: string): Place => ({ type: 'place', cid, market: M.id, token: M.yesToken, side: 'BUY', price: 40, size: 10, tif: 'GTC', postOnly: true, tag: 'split' });
const pending = (cid: string): MmOrder => ({ cid, marketId: M.id, token: M.yesToken, outcome: 'YES', side: 'BUY', price: 40, size: 10, remaining: 10, state: 'pending', sentT: T0, placedAt: T0, tag: 'split' });
const turns = async (n = 6) => { for (let i = 0; i < n; ++i) await new Promise<void>((r) => setImmediate(r)); };

class S {
  st = new MakerState(); n = 0;
  ctl(t: number, c: CtlIn | Record<string, unknown>): void { this.st.decode({ k: 'in', c: 'ctl', d: JSON.stringify(c), t, n: ++this.n } as Event); }
  init(): void { this.ctl(T0, { op: 'doc', name: 'maker', body: makerDoc({ restLagMs: 35_000 }) }); this.ctl(T0, { op: 'markets', markets: [M], reqT: T0 }); this.account(T0); }
  account(t: number, ids: string[] = []): void { this.ctl(t, { op: 'account', reqT: t, cash: 100, positions: [], orders: ids.map((oid) => ({ oid, token: M.yesToken, side: 'BUY', price: 40, remaining: 10 })) }); }
}

test('cancelling the original cid after a distinct-id split cancels its represented venue id', async (t) => {
  const s = new S(); s.init(); s.st.addPending(pending('p'));
  let clock = T0;
  let reply!: (rs: PlaceResult[]) => void;
  const live = new Set(['A']);
  const cancelled: string[][] = [];
  const events: CtlIn[] = [];
  const venue = {
    place: () => new Promise<PlaceResult[]>((r) => { reply = r; }),
    cancel: async (ids: string[]) => { cancelled.push([...ids]); for (const id of ids) live.delete(id); return ids; },
    cancelAll: async () => { live.clear(); },
    listOpenOrders: async () => [],
  };
  const x = new LiveMmExecutor({ venue, now: () => clock, killFile: '/nonexistent-mm-exec-KILL', orderOf: (cid) => s.st.own.get(cid), emit: (e: EventInput) => { if (e.k === 'in' && e.c === 'ctl') { const c = JSON.parse(e.d) as CtlIn; events.push(c); s.ctl(clock, c); } } });
  x.observe({ k: 'in', c: 'ctl', n: 1, t: clock, d: JSON.stringify({ op: 'markets', markets: [M], reqT: clock }) });
  x.execute(action('p'));
  await turns();
  clock = T0 + 35_000; s.account(clock, ['A']);
  // the same-price row A is its own order; the placement p waits for its reply
  assert.equal(s.st.own.get('p')?.oid, undefined);
  assert.equal(s.st.byOid.get('A'), 'adopt:A');
  clock = T0 + 36_000; live.add('B'); reply([{ ok: true, id: 'B' }]);
  await turns();
  assert.deepEqual([...s.st.byOid.keys()].sort(), ['A', 'B'], 'both venue ids represented');
  assert.equal(s.st.byOid.get('B'), 'p');
  s.st.markCancelling(s.st.own.get('p')!, clock);
  x.execute({ type: 'cancel', cid: 'p' });
  await turns();
  clock = T0 + 37_000; s.account(clock, [...live]);
  t.diagnostic(JSON.stringify({ cancelRequests: cancelled, live: [...live], stateVenueIds: [...s.st.byOid.keys()], results: events }));
  x.inhibit('done'); await x.stop();
  assert.deepEqual(cancelled, [['B']], 'cancelling p cancels p\'s own venue order');
  assert.equal(s.st.byOid.has('A'), live.has('A'), 'a currently resting A remains represented after cancellation and a fresh account row');
});

const FIXED: MakerProfile = { name: 'natural-split', fairs: { fair: () => null }, quoters: [{ name: 'fixed', owns: () => true, quote: (i) => ({ levels: (i.view.doc('target') as { off?: boolean } | undefined)?.off ? [] : [{ side: 'bid', price: 40, size: 10 }], need: { min: 0, growth: 0 }, worst: 0, info: {} }) }] };

test('machine: stopping its target after a split leaves no live order hidden by successful cancels', async (t) => {
  let clock = T0, n = 0;
  const m = new MakerMachine(FIXED, { cidPrefix: 'natural.' });
  let x: LiveMmExecutor | undefined;
  const actions: MmAction[] = [];
  const feed = (e: EventInput): MmAction[] => {
    const event = { ...e, t: clock, n: ++n } as Event;
    x?.observe(event);
    const out = m.update(event); m.drainNotes();
    actions.push(...out);
    if (x) for (const a of out) x.execute(a);
    return out;
  };
  const ctl = (c: CtlIn | Record<string, unknown>) => feed({ k: 'in', c: 'ctl', d: JSON.stringify(c) });
  const account = (ids = [...live]) => ctl({ op: 'account', reqT: clock, cash: 1000, positions: [], orders: ids.map((oid) => ({ oid, token: M.yesToken, side: 'BUY', price: 40, remaining: 10 })) });
  const boot = feed({ k: 'boot', v: 1, cfg: {} }).find((a) => a.type === 'cancel_all')!;
  ctl({ op: 'doc', name: 'maker', body: makerDoc({ blindMs: 1e12, restLagMs: 35_000 }) });
  ctl({ op: 'cancel_all_done', cid: boot.cid, ok: true });
  ctl({ op: 'markets', reqT: clock, markets: [M] });
  feed({ k: 'in', c: 'agara-mkt-0', d: bookFrame(M.yesToken, [], []) });
  const live = new Set<string>();
  const first = account().find((a): a is Place => a.type === 'place')!;
  assert.ok(first, 'this is a real machine-generated placement');
  let reply!: (rs: PlaceResult[]) => void;
  let placeCalls = 0;
  const cancellations: string[][] = [];
  const results: CtlIn[] = [];
  const venue = { place: () => { if (++placeCalls === 1) return new Promise<PlaceResult[]>((r) => { reply = r; }); const id = `C${placeCalls}`; live.add(id); return Promise.resolve([{ ok: true, id }]); }, cancel: async (ids: string[]) => { cancellations.push([...ids]); for (const id of ids) live.delete(id); return ids; }, cancelAll: async () => { live.clear(); }, listOpenOrders: async () => [] };
  x = new LiveMmExecutor({ venue, now: () => clock, killFile: '/nonexistent-mm-exec-KILL', orderOf: (cid) => m.st.own.get(cid), emit: (e) => { if (e.k === 'in' && e.c === 'ctl') results.push(JSON.parse(e.d)); feed(e); } });
  x.observe({ k: 'in', c: 'ctl', n: ++n, t: clock, d: JSON.stringify({ op: 'markets', reqT: clock, markets: [M] }) });
  x.execute(first); await turns();
  // A is a distinct same-key order already on this account. B's actual acceptance is +10 s;
  // the +35 s account read may still omit B within the configured 35 s REST lag.
  clock = T0 + 1_000; live.add('A');
  clock = T0 + 10_000; live.add('B');
  clock = T0 + 35_000; account(['A']);
  assert.equal(m.st.byOid.get('A'), 'adopt:A'); // its own order, not the placement's identity
  clock = T0 + 36_000; reply([{ ok: true, id: 'B' }]); await turns();
  clock = T0 + 37_000; ctl({ op: 'doc', name: 'target', body: { off: true } }); await turns();
  clock = T0 + 38_000; account(); await turns();
  const actualUnrepresented = [...live].filter((oid) => !m.st.byOid.has(oid));
  t.diagnostic(JSON.stringify({ firstCid: first.cid, naturalCancelActions: actions.filter((a) => a.type === 'cancel'), cancelRequests: cancellations, live: [...live], stateVenueIds: [...m.st.byOid.keys()], actualUnrepresented, results }));
  x.inhibit('done'); await x.stop();
  assert.equal(live.size, 0, 'all machine-emitted successful cancels after switching off should leave the account flat');
  assert.deepEqual(actualUnrepresented, [], 'any order surviving cancellation must remain represented');
});

test('an unrelated adopted order closing does not erase the still-unanswered original placement', async (t) => {
  const s = new S(); s.init(); s.st.addPending(pending('p'));
  let clock = T0;
  let reply!: (rs: PlaceResult[]) => void;
  const results: CtlIn[] = [];
  const venue = { place: () => new Promise<PlaceResult[]>((r) => { reply = r; }), cancel: async () => [], cancelAll: async () => {}, listOpenOrders: async () => [] };
  const x = new LiveMmExecutor({ venue, now: () => clock, killFile: '/nonexistent-mm-exec-KILL', orderOf: (cid) => s.st.own.get(cid), emit: (e) => { if (e.k === 'in' && e.c === 'ctl') { const c = JSON.parse(e.d) as CtlIn; results.push(c); s.ctl(clock, c); } } });
  x.observe({ k: 'in', c: 'ctl', n: 1, t: clock, d: JSON.stringify({ op: 'markets', reqT: clock, markets: [M] }) });
  x.execute(action('p')); await turns();
  clock = T0 + 35_000; s.account(clock, ['A']);
  assert.equal(s.st.byOid.get('A'), 'adopt:A'); // its own order
  clock = T0 + 36_000;
  s.st.decode({ k: 'in', c: 'agara-acct', n: ++s.n, t: clock, d: cancelFrame('A', M.yesToken, 'BUY', 40, 'USER_CANCELLED') } as Event);
  const retainedAfterAClosed = s.st.own.has('p');
  const executorInFlightAfterAClosed = x.inFlight();
  clock = T0 + 320_000; reply([{ ok: true, id: 'B' }]); await turns();
  t.diagnostic(JSON.stringify({ retainedAfterAClosed, executorInFlightAfterAClosed, finalResults: results, finalStateVenueIds: [...s.st.byOid.keys()] }));
  x.inhibit('done'); await x.stop();
  assert.equal(retainedAfterAClosed, true, 'closing A must preserve the dollars/identity of a distinct unanswered placement p');
  assert.equal(s.st.byOid.get('B'), 'p', 'its actual later accepted reply must remain represented');
});
