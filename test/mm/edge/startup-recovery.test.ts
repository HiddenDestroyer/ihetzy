// Start-up recovery: the sweep of orders inherited from a dead process honours the confirmation gap and runs before
// the P&L checkpoint retries; replay refuses events before the boot event; eventEnds indexes zoned aliases.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startMaker, sweepAccount } from '../../../src/mm/run.ts';
import { operatorLog } from '../../../src/mm/edge/secrets.ts';
import { replay } from '../../../src/core/replay.ts';
import { MakerReplay } from '../../../src/core/machines/maker.ts';
import { eventEnds } from '../../../src/exchange/markets.ts';
import type { Event } from '../../../src/core/events.ts';
import { ENV, FakeMachine, FakeWs, PROFILE, fakeVenue, layout } from './helpers.ts';

const safe = true; // the safe invariant, unconditionally

test('the sweep of inherited orders honours the confirmation gap', async () => {
  let t = 0;
  const sleeps: number[] = [];
  const reads: number[] = [];
  const cancels: number[] = [];
  // This represents an already-submitted request from the dead process. The local process has no handle for it.
  // Its remote commitment occurs at +37s. No server-side acceptance/cancellation fence is supplied to sweepAccount.
  let open = false;
  let accepted = false;
  const advance = (ms: number) => {
    t += ms;
    if (!accepted && t >= 37_000) { accepted = true; open = true; }
  };
  const venue = {
    async place() { throw new Error('no placements permitted in this test'); },
    async cancel() { return []; },
    async cancelAll() { cancels.push(t); open = false; },
    async listOpenOrders() { reads.push(t); return open ? [{ id: 'late-inherited', token: '1111', side: 'BUY', price: 40, remaining: 10 }] as never : []; },
  };
  const confirmed = await sweepAccount({ venue, killFile: '/nonexistent-mm-exec-KILL',
    why: 'loss_stop_latch', restLagMs: 35_000, confirmGapMs: 5_000,
    sleep: async (ms) => { sleeps.push(ms); advance(ms); }, log: operatorLog([]) });
  const returnedAt = t;
  advance(2_000);
  const result = { confirmed, returnedAt, sleeps, reads, cancels, remainingAfter37s: open ? ['late-inherited'] : [] };
  if (safe) {
    assert.ok(sleeps.includes(5_000), 'sweep must honor the configured gap between independent empty reads');
    assert.deepEqual(result.remainingAfter37s, [], 'the inherited remote request must not outlive a confirmed sweep');
  } else {
    assert.equal(confirmed, true);
    assert.deepEqual(reads, [35_000, 35_000]);
    assert.equal(returnedAt, 35_000);
    assert.deepEqual(result.remainingAfter37s, ['late-inherited']);
  }
});

test('inherited orders are swept before the P&L retries, not after 270 s', async () => {
  const L = layout({ executor: 'live', restLagMs: 35_000, stopConfirmGapMs: 5_000 });
  const fake = fakeVenue();
  fake.open.push({ internal_id: 'inherited', token_id: '1111', side: 'BUY', price_micro: '400000', remaining_size_micro: '10000000', exchange: 'AGARA' });
  let elapsed = 0;
  let checkpoints = 0;
  let firstCancelAt: number | undefined;
  const inner = fake.fetch;
  const fetch = (async (u: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(u instanceof Request ? u.url : u));
    if (url.pathname === '/trade/v1/portfolio/pnl/realized') {
      checkpoints++;
      elapsed += 10_000; // model each real default per-request timeout without waiting or a server
      throw new Error('modeled checkpoint timeout');
    }
    if (url.pathname === '/order/v1/orders/cancel-all') firstCancelAt ??= elapsed;
    return inner(u, init);
  }) as typeof globalThis.fetch;
  const exitCode = await startMaker({ cfg: L.cfg, configPath: 'offline', live: true }, {
    env: ENV, fetch, WebSocket: FakeWs as never, profile: PROFILE, machine: (p, c) => new FakeMachine(p, c),
    sleep: async (ms) => { elapsed += ms; }, codeVersion: 'test',
  });
  const result = { checkpoints, firstCancelAt, exitCode, remaining: fake.open.length,
    placementCalls: fake.calls.filter((c) => c.path === '/order/v1/orders/signed/batch').length };
  assert.equal(exitCode, 5); // a temporary refusal is retried by the supervisor
  assert.equal(result.remaining, 0, 'the eventual refusal still sweeps first');
  assert.equal(result.placementCalls, 0);
  if (safe) assert.ok(firstCancelAt !== undefined && firstCancelAt < 35_000, 'recovery must sweep before repeated P&L opening delays');
  else { assert.equal(checkpoints, 21); assert.equal(firstCancelAt, 270_000); }
});

test('every event kind before bootstrap and empty input are refused', () => {
  assert.throws(() => replay([], new MakerReplay()), /no boot event/);
  for (const k of ['in', 'timer', 'open', 'close', 'act', 'req', 'res', 'out']) {
    const e = { k, n: 2, t: 1_794_910_000_000, id: 1, s: 200, d: '{}', ms: 1 } as unknown as Event;
    assert.throws(() => replay([e], new MakerReplay()), /boot|bootstrap/i, k);
  }
  assert.deepEqual(replay([{ k: 'boot', v: 1, n: 1, t: 1_794_910_000_000,
    cfg: { mm: { profile: 'v2', shadow: true, cidPrefix: 'r4.' } } }] as Event[], new MakerReplay()),
  { events: 1, acts: 0, mismatches: 0 });
});

test('eventEnds: earliest valid zoned alias is indexed by event id and slug', () => {
  const ends = eventEnds([{ id: 'e1', slug: 'ev', end_time: '2026-12-02T00:00:00Z', close_time: '2026-12-01T04:00:00+04:00' }]);
  assert.equal(ends.get('e1'), Date.parse('2026-12-01T00:00:00Z'));
  assert.equal(ends.get('ev'), ends.get('e1'));
});
