// Capacity and alarms: an unresolved placement
// held for hours raises an alarm and is not confirmed coverage (dollars still held); a slow but healthy venue (5 s
// replies) gets the whole 240-order start-up wave handed over.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LiveMmExecutor } from '../../../src/mm/exec.ts';
import { MakerMachine } from '../../../src/mm/machine.ts';
import { makerDoc, mkt, bookFrame, T0 } from '../helpers.ts';
import type { CtlIn, MmAction, MakerProfile } from '../../../src/mm/types.ts';
import type { Event } from '../../../src/core/events.ts';
type Place = Extract<MmAction, { type: 'place' }>;
const turns = async () => { for (let i = 0; i < 5; i++) await new Promise<void>((r) => setImmediate(r)); };
const M = mkt('q23', { groupId: undefined, closeAt: T0 + 14 * 86_400_000 });
const profile: MakerProfile = { name: 'q23', fairs: { fair: () => null }, quoters: [{ name: 'fixed', owns: () => true,
  quote: () => ({ levels: [{ side: 'bid', price: 40, size: 100 }, { side: 'ask', price: 60, size: 100 }], need: { min: 0, growth: 0 }, worst: 0, info: {} }) }] };
class Harness {
  m = new MakerMachine(profile, { cidPrefix: 'q23.' }); t = T0; n = 0;
  notes: string[] = [];
  feed(e: Record<string, unknown>) { const a = this.m.update({ ...e, n: ++this.n, t: this.t } as Event); this.notes.push(...this.m.drainNotes().map((n) => n.event)); return a; }
  ctl(c: Record<string, unknown>) { return this.feed({ k: 'in', c: 'ctl', d: JSON.stringify(c) }); }
  account() { return this.ctl({ op: 'account', reqT: this.t, cash: 1000, positions: [], orders: [] }); }
  boot() {
    const boot = this.feed({ k: 'boot', v: 1, cfg: {} }).find((a) => a.type === 'cancel_all')!;
    this.ctl({ op: 'doc', name: 'maker', body: makerDoc({ blindMs: 1e12, quote: { ...makerDoc().quote, marketCap: 50, ladderLevels: 0 }, bookAuditMs: 1e12 }) });
    this.ctl({ op: 'cancel_all_done', cid: boot.cid, ok: true });
    this.ctl({ op: 'markets', reqT: this.t, markets: [M] });
    this.feed({ k: 'in', c: 'agara-mkt-0', d: bookFrame(M.yesToken, [], []) });
    return this.account().filter((a): a is Place => a.type === 'place');
  }
}
test('a missing local placement result keeps both keys and dollars, raises an alarm, and is not confirmed coverage', (t) => {
  const h = new Harness(); const first = h.boot(); assert.equal(first.length, 2);
  h.t += 60_000; h.account();
  assert.ok(h.m.openOrders().every((o) => o.uncertain && o.placedAt === Infinity));
  for (let i = 0; i < 4; i++) { h.t += 1_800_000; h.account(); assert.deepEqual(h.feed({ k: 'timer' }).filter((a) => a.type === 'place'), []); }
  assert.equal(h.m.openOrders().length, 2, 'dollars held: never released by a timer');
  const c = h.m.coverage();
  assert.equal(c.twoSided, 0, 'not confirmed coverage'); assert.deepEqual(c.possibleOnly, [M.slug]); assert.equal(c.unresolved, 2);
  assert.ok(h.notes.includes('placements_unresolved_long'), 'a visible operator alarm');
  t.diagnostic(JSON.stringify({ elapsedMs: h.t - T0, actualVenueOrdersInFixture: 0, coverage: h.m.coverage(), expiresAt: M.closeAt }));
  // This is an absent local producer result, not an ordinary lost HTTP response (which becomes uncertain).
  h.ctl({ op: 'placed', results: first.map((a) => ({ cid: a.cid, ok: false, uncertain: true })) });
  h.t += 35_000; h.account(); h.t += 1_000;
  assert.equal(h.account().filter((a) => a.type === 'place').length, 2, 'uncertain reply plus two mature empty reads releases and re-plans');
});
test('a stale certainly-unsent refusal retries after the 30-second key cooldown', (t) => {
  const h = new Harness(); const first = h.boot();
  h.t += 30_001;
  h.ctl({ op: 'placed', results: first.map((a) => ({ cid: a.cid, ok: false, reason: 'edge_refused:stale:30001ms' })) });
  assert.equal(h.m.openOrders().length, 0);
  h.t += 29_999; assert.equal(h.feed({ k: 'timer' }).filter((a) => a.type === 'place').length, 0);
  h.t += 2_000; const retry = h.feed({ k: 'timer' }).filter((a) => a.type === 'place');
  assert.equal(retry.length, 2); t.diagnostic(JSON.stringify({ refusedAtMs: 30001, retryAtMs: h.t - T0, retryCount: retry.length }));
});
for (const responseMs of [100, 5000]) test(`startup: 240 simultaneous decisions, 32 per slot, ${responseMs}ms replies: all handed over`, async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: T0 });
  const calls: number[] = []; const results: CtlIn[] = [];
  const venue = {
    place: () => { const index = calls.length; calls.push(Date.now() - T0); return new Promise<{ ok: boolean; id: string }[]>((resolve) => setTimeout(() => resolve([{ ok: true, id: `v${index}` }]), responseMs)); },
    cancel: async () => [], cancelAll: async () => {}, listOpenOrders: async () => [],
  };
  const x = new LiveMmExecutor({ venue, now: Date.now, killFile: '/nonexistent-mm-capacity-KILL', orderOf: () => undefined, batchIntervalMs: 1000,
    emit: (e) => { if (e.k === 'in' && e.c === 'ctl') results.push(JSON.parse(e.d)); } });
  x.observe({ k: 'in', c: 'ctl', n: 1, t: T0, d: JSON.stringify({ op: 'markets', reqT: T0, markets: [M] }) });
  for (let i = 0; i < 240; i++) x.execute({ type: 'place', cid: `start.${i}`, market: M.id, token: M.yesToken, side: 'BUY', price: 40, size: 10, tif: 'GTD', expiresAt: M.closeAt!, postOnly: true, tag: 'startup' });
  await turns();
  for (let i = 0; i < 40; i++) { t.mock.timers.tick(1000); await turns(); }
  const rows = results.flatMap((r) => r.op === 'placed' ? r.results : []);
  const stale = rows.filter((r) => !r.ok && r.reason?.startsWith('edge_refused:stale:'));
  assert.equal(rows.length, 240); assert.equal(x.inFlight(), 0);
  assert.equal(calls.length, 240); assert.equal(stale.length, 0);
  if (responseMs === 100) assert.equal(Math.max(...calls), 7000);
  const starts = [...new Set(calls)]; t.diagnostic(JSON.stringify({ responseMs, starts, accepted: calls.length, stale: stale.length, maxStartMs: Math.max(...calls) }));
  x.inhibit('done'); await x.stop();
});
