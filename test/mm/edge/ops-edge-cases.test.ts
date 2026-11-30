// Maker process and discovery edge cases:
//   - a corrupt local P&L ledger or baseline exits 3 (never restarted); only remote checkpoint failures exit 5, which
//     the example unit does not restart either (RestartPreventExitStatus=2 3 5);
//   - discovery: a request while one runs is coalesced into a follow-up; a result begun under an older accepted markets
//     document is refused (version fence); an accepted earlier quote_until bounds placements at once;
//   - placements still pending past the alarm limit raise placements_unresolved_long while account reads fail.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { startMaker, placementPermission } from '../../../src/mm/run.ts';
import { MakerState } from '../../../src/mm/state.ts';
import { MakerMachine } from '../../../src/mm/machine.ts';
import { AgaraVenue } from '../../../src/venue/agara.ts';
import { RestReads } from '../../../src/mm/edge/reads.ts';
import type { Event } from '../../../src/core/events.ts';
import type { CtlIn, MmAction, MmMarket, MakerProfile } from '../../../src/mm/types.ts';
import { ENV, FakeMachine, FakeWs, PROFILE, YES, fakeVenue, layout, opLines } from './helpers.ts';
import { bookFrame, makerDoc, mkt, T0 } from '../helpers.ts';

const UNIT = readFileSync(join(import.meta.dirname, '../../../infra/systemd/maker@.service'), 'utf8');
const turns = async () => { for (let i = 0; i < 6; i++) await new Promise<void>((r) => setImmediate(r)); };

// ---- corrupt local P&L files
for (const corrupt of ['ledger', 'baseline'] as const) test(`a corrupt local P&L ${corrupt} exits 3 (not restarted), after sweeping`, async () => {
  const L = layout({ executor: 'live', restLagMs: 1, stopConfirmGapMs: 1 });
  mkdirSync(L.cfg.stateDir, { recursive: true });
  writeFileSync(join(L.cfg.stateDir, corrupt === 'ledger' ? 'pnl-ledger.jsonl' : 'pnl-baseline.json'), corrupt === 'ledger' ? '{not-json}\n' : '{not-json}');
  const fake = fakeVenue();
  fake.open.push({ internal_id: 'inherited', token_id: YES, side: 'BUY', price_micro: '400000', remaining_size_micro: '10000000', exchange: 'AGARA' });
  const at = opLines.length;
  const code = await startMaker({ cfg: L.cfg, configPath: 'offline-r6', live: true }, {
    env: ENV, fetch: fake.fetch, WebSocket: FakeWs as never, profile: PROFILE, machine: (p, c) => new FakeMachine(p, c), sleep: async () => {}, pnlOpen: { tries: 2, waitMs: 0 },
  });
  assert.equal(code, 3);
  assert.equal(fake.open.length, 0, 'the inherited order is swept');
  const refused = opLines.slice(at).map((l) => { try { return JSON.parse(l); } catch { return null; } }).find((l) => l?.event === 'pnl_open_refused');
  assert.match(String(refused?.reason), /local P&L book unreadable|torn last line/);
});

test('the example unit does not restart 2, 3 or 5', () => {
  assert.match(UNIT, /^RestartPreventExitStatus=2 3 5$/m);
});

test('a corrupt local baseline stays the reason (exit 3) when the last checkpoint read fails remotely', async () => {
  const L = layout({ executor: 'live', restLagMs: 1, stopConfirmGapMs: 1 });
  mkdirSync(L.cfg.stateDir, { recursive: true });
  writeFileSync(join(L.cfg.stateDir, 'pnl-baseline.json'), '{not-json}');
  const fake = fakeVenue();
  let attempts = 0;
  const fetch = (async (u: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(u instanceof Request ? u.url : u)).pathname;
    if (path === '/trade/v1/portfolio/pnl/realized' && ++attempts === 4) throw new Error('last checkpoint read of this start fails');
    return fake.fetch(u, init);
  }) as typeof globalThis.fetch;
  const code = await startMaker({ cfg: L.cfg, configPath: 'offline-r7', live: true }, {
    env: ENV, fetch, WebSocket: FakeWs as never, profile: PROFILE, machine: (p, c) => new FakeMachine(p, c), sleep: async () => {}, pnlOpen: { tries: 3, waitMs: 0 },
  });
  assert.equal(attempts, 4, 'three healthy checkpoint reads met the corrupt baseline, the fourth failed remotely');
  assert.equal(code, 3);
});

// ---- discovery
const A = mkt('r6A', { closeAt: T0 + 86_400_000 });
const B = mkt('r6B', { closeAt: T0 + 86_400_000 });
const row = (m: MmMarket, extra: Record<string, unknown> = {}) => ({ condition_id: m.id, slug: m.slug, event_slug: m.eventSlug, family: m.family, quote_until: new Date(m.closeAt!).toISOString(), ...extra });
const raw = (m: MmMarket) => ({ id: `market-${m.id}`, condition_id: m.id, question: m.title, is_accepting_orders: true, neg_risk_id: null,
  outcomes: [{ index: 0, token_id: m.yesToken }, { index: 1, token_id: m.noToken }], engine_config: { tick_size: 1, price_scale: 100, size_scale: 1000, min_price: 1, max_price: 99 }, event: { slug: m.eventSlug } });

function discoveryHarness(withRev: boolean) {
  const st = new MakerState(); st.marketsDocRequired = true;
  let clock = T0, seq = 0, listCalls = 0;
  const ctls: CtlIn[] = [];
  const ctl = (c: CtlIn) => { ctls.push(c); return st.decode({ k: 'in', c: 'ctl', n: ++seq, t: clock, d: JSON.stringify(c) } as Event); };
  ctl({ op: 'doc', name: 'maker', body: makerDoc() });
  ctl({ op: 'doc', name: 'markets', body: { markets: [row(A)] } });
  let resolve!: (r: unknown[]) => void;
  const adapter = Object.create(AgaraVenue.prototype) as AgaraVenue;
  Object.assign(adapter, { opt: { marketsFile: '/nonexistent-r6-markets', seedRows: () => (st.doc('markets') as { markets: never[] })?.markets ?? null },
    readPacer: { wait: async () => {} }, byToken: new Map(), byCondition: new Map(), eventEnd: new Map(),
    rest: { listAllMarkets: () => { listCalls++; return listCalls === 1 ? new Promise<unknown[]>((r) => { resolve = r; }) : Promise.resolve([raw(A), raw(B)]); },
      listAllEvents: async () => [], getLpIncentives: async () => ({ eligible: true, epoch_date: '2099-01-01', epoch_ends_at: '2099-01-02T00:00:00Z', markets: [] }) } });
  const reads = new RestReads({ src: { listMarkets: () => adapter.listMarkets(), readAccount: async () => ({ orders: [], positions: [], cash: 1000 }) }, ctl, now: () => clock,
    ...(withRev ? { rev: () => st.marketsRev } : {}) });
  return { st, ctl, ctls, reads, advance: () => { clock += 1000; }, complete: () => resolve([raw(A), raw(B)]), calls: () => listCalls };
}

for (const withRev of [false, true]) test(`discovery: a discovery asked for while one runs is coalesced into a follow-up (rev fence ${withRev ? 'on' : 'off'})`, async () => {
  const h = discoveryHarness(withRev);
  const pending = h.reads.discover(); await turns();
  h.advance(); h.ctl({ op: 'doc', name: 'markets', body: { markets: [row(B)] } });
  void h.reads.discover(); // the live DocWatcher's action after an accepted markets document
  h.complete(); await pending; await turns();
  assert.equal(h.calls(), 2, 'the follow-up ran without waiting for the timer');
  assert.deepEqual([...h.st.mkts.keys()], [B.id]);
  if (withRev) {
    const results = h.ctls.filter((c) => c.op === 'markets') as Extract<CtlIn, { op: 'markets' }>[];
    assert.deepEqual(results.map((c) => c.rev), [1, 2], 'each result carries the revision it started under');
    assert.ok(h.st.notes.some((x) => x.event === 'discovery_stale'), 'the older result was refused');
  }
  h.reads.stop();
});

test('discovery: without a request during the run, there is no follow-up', async () => {
  const h = discoveryHarness(true);
  const pending = h.reads.discover(); await turns();
  h.complete(); await pending; await turns();
  assert.equal(h.calls(), 1);
  assert.deepEqual([...h.st.mkts.keys()], [A.id]);
  h.reads.stop();
});

test('discovery: an older discovery result cannot put back an earlier-accepted document\'s rows (state fence)', () => {
  const st = new MakerState(); st.marketsDocRequired = true;
  let n = 0;
  const ctl = (c: unknown) => st.decode({ k: 'in', c: 'ctl', n: ++n, t: T0 + n, d: JSON.stringify(c) } as Event);
  ctl({ op: 'doc', name: 'maker', body: makerDoc() });
  ctl({ op: 'doc', name: 'markets', body: { markets: [row(A)] } });
  ctl({ op: 'markets', reqT: T0, rev: 1, markets: [A] });
  ctl({ op: 'doc', name: 'markets', body: { markets: [row(A, { quote_until: new Date(T0 + 5000).toISOString() })] } });
  assert.equal(st.market(A.id)?.closeAt, T0 + 5000, 'the accepted earlier quote_until applies at once');
  ctl({ op: 'markets', reqT: T0, rev: 1, markets: [A] }); // begun under the first document
  assert.equal(st.market(A.id)?.closeAt, T0 + 5000);
  ctl({ op: 'markets', reqT: T0 + 10, rev: 2, markets: [{ ...A, closeAt: T0 + 5000 }] });
  assert.equal(st.market(A.id)?.closeAt, T0 + 5000);
  // a LATER quote_until waits for a discovery under its document (the venue's own end still bounds it there)
  ctl({ op: 'doc', name: 'markets', body: { markets: [row(A)] } });
  assert.equal(st.market(A.id)?.closeAt, T0 + 5000);
  ctl({ op: 'markets', reqT: T0 + 20, rev: 3, markets: [A] });
  assert.equal(st.market(A.id)?.closeAt, A.closeAt);
});

test('discovery: an accepted earlier quote_until refuses placements at once, even under an older in-flight discovery', async () => {
  const h = discoveryHarness(false);
  const pending = h.reads.discover(); await turns();
  h.advance(); h.ctl({ op: 'doc', name: 'markets', body: { markets: [row(A, { quote_until: new Date(T0 + 1000).toISOString() })] } });
  h.complete(); await pending; await turns();
  h.st.decode({ k: 'in', c: 'agara-mkt-0', n: 100, t: T0 + 1000, d: bookFrame(A.yesToken, [], []) } as Event);
  const m = h.st.market(A.id)!;
  assert.equal(m.closeAt, T0 + 1000);
  const allow = placementPermission({ st: h.st, halted: null, guard: 'ok', blind: false }, { inhibited: null }, '/nonexistent-r6-KILL');
  const a: Extract<MmAction, { type: 'place' }> = { type: 'place', cid: 'r6.after-cutoff', market: A.id, token: A.yesToken, side: 'BUY', price: 40, size: 10, tif: 'GTD', expiresAt: m.closeAt!, postOnly: true, tag: 'r6' };
  assert.equal(allow(a, T0 + 1000), 'past_quote_cutoff');
  h.reads.stop();
});

// ---- unresolved placements
const fixed: MakerProfile = { name: 'r6', fairs: { fair: () => null }, quoters: [{ name: 'fixed', owns: () => true,
  quote: () => ({ levels: [{ side: 'bid', price: 40, size: 100 }, { side: 'ask', price: 60, size: 100 }], need: { min: 0, growth: 0 }, worst: 0, info: {} }) }] };

test('pending placements past the limit raise placements_unresolved_long while account reads fail', () => {
  const m = new MakerMachine(fixed, { cidPrefix: 'r6.' }); let clock = T0, n = 0; const notes: { event: string; fields: Record<string, unknown> }[] = [];
  const feed = (r: Record<string, unknown>) => { const out = m.update({ ...r, n: ++n, t: clock } as Event); notes.push(...m.drainNotes()); return out; };
  const ctl = (c: Record<string, unknown>) => feed({ k: 'in', c: 'ctl', d: JSON.stringify(c) });
  const boot = feed({ k: 'boot', v: 1, cfg: {} }).find((a) => a.type === 'cancel_all')!;
  ctl({ op: 'doc', name: 'maker', body: makerDoc({ bookAuditMs: 1e12 }) });
  ctl({ op: 'cancel_all_done', cid: boot.cid, ok: true }); ctl({ op: 'markets', reqT: clock, markets: [A] });
  feed({ k: 'in', c: 'agara-mkt-0', d: bookFrame(A.yesToken, [], []) });
  assert.equal(ctl({ op: 'account', reqT: clock, orders: [], positions: [], cash: 1000 }).filter((a) => a.type === 'place').length, 2);
  // no alarm before the limit
  clock += 170_000; feed({ k: 'timer' });
  assert.equal(notes.some((x) => x.event === 'placements_unresolved_long'), false);
  for (let i = 0; i < 3; i++) { clock += 30_000; ctl({ op: 'account_failed', reqT: clock, why: 'modeled read outage' }); feed({ k: 'timer' }); }
  assert.equal(m.openOrders().filter((o) => o.state === 'pending').length, 2, 'still pending: no successful read turned them unresolved');
  const alarm = notes.find((x) => x.event === 'placements_unresolved_long');
  assert.ok(alarm, 'alarm raised although account reads fail');
  assert.equal(alarm!.fields.count, 2);
});
