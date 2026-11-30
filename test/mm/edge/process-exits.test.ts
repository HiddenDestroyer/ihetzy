// Process exits around the P&L book and the boot sweep: a temporary P&L outage at start exits 5 after sweeping, which
// the example unit does not restart; an open loss-stop latch exits 3; a cancel-all whose outcome stays unknown is a
// failure, never a success.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { startMaker } from '../../../src/mm/run.ts';
import { AgaraVenue } from '../../../src/venue/agara.ts';
import { LiveMmExecutor } from '../../../src/mm/exec.ts';
import { appendTrip } from './exit-helpers.ts';
import { ENV, FakeMachine, FakeWs, PROFILE, YES, fakeVenue, layout } from './helpers.ts';

const UNIT = readFileSync(join(import.meta.dirname, '../../../infra/systemd/maker@.service'), 'utf8');

test('a finite checkpoint outage at start exits 5 (not restarted by the unit) after sweeping; a healthy start then runs; an open trip still refuses with 3', async () => {
  const L = layout({ executor: 'live', restLagMs: 30, stopConfirmGapMs: 10 });
  const fake = fakeVenue();
  fake.open.push({ internal_id: 'inherited', token_id: YES, side: 'BUY', price_micro: '400000', remaining_size_micro: '10000000', exchange: 'AGARA' });
  let down = true;
  const fetch = (async (u: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(u instanceof Request ? u.url : u));
    if (down && url.pathname === '/trade/v1/portfolio/pnl/realized') throw new Error('modeled checkpoint outage');
    return fake.fetch(u, init);
  }) as typeof globalThis.fetch;
  const start = () => startMaker({ cfg: L.cfg, configPath: 'offline', live: true }, { env: ENV, fetch, WebSocket: FakeWs as never, profile: PROFILE, machine: (p, c) => new FakeMachine(p, c), sleep: async () => {}, pnlOpen: { tries: 3, waitMs: 0 } });
  assert.equal(await start(), 5);
  assert.equal(fake.open.length, 0, 'swept before exiting');
  assert.match(UNIT, /^RestartPreventExitStatus=2 3 5$/m, 'a temporary refusal (5) is not restarted; a corrupt local book exits 3');
  down = false;
  const r = await start();
  if (typeof r === 'number') throw new Error(`healthy start refused with ${r}`);
  assert.equal(await r.stop('test'), 0);
  appendTrip(L.cfg.stateDir);
  assert.equal(await start(), 3);
});

test('a cancel-all whose outcome stays unknown is reported failed (the boot sweep is retried, quoting waits)', async () => {
  const v = Object.create(AgaraVenue.prototype) as AgaraVenue;
  let calls = 0;
  Object.assign(v, { signer: {}, rest: { cancelAll: async () => { calls++; return { outcomeUnknown: true }; } } });
  await assert.rejects(() => v.cancelAll(), /unknown/);
  assert.equal(calls, 5);
  const results: { op: string; ok?: boolean }[] = [];
  const x = new LiveMmExecutor({ venue: { place: async () => [], cancel: async () => [], cancelAll: async () => { throw new Error('cancel-all outcome still unknown'); }, listOpenOrders: async () => [] }, killFile: '/nonexistent-test-KILL', orderOf: () => undefined, emit: (e) => { if (e.k === 'in' && e.c === 'ctl') results.push(JSON.parse(e.d)); } });
  x.execute({ type: 'cancel_all', cid: 'boot', why: 'boot' });
  for (let i = 0; i < 200 && !results.length; i++) await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(results, [{ op: 'cancel_all_done', cid: 'boot', ok: false }]);
});
