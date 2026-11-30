// 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
// Local rehearsal of a supervised live run (infra/README.md, infra/systemd/maker@.service) with the REAL MakerMachine
// and the v2 profile against the fake venue and fake WebSockets of ./helpers.ts. No network, no credentials (test key only).
//   1. start with both live switches (config "executor": "live" AND --live, through main(), the command line the
//      unit runs), let it quote two-sided, stop it with SIGTERM: the fake venue's book is empty and the exit code is 0;
//      start again on the same state directory: it quotes again and the P&L ledger continues (no second baseline);
//   2. the kill file empties the book while the process keeps running;
//   3. after a tripped loss stop the restart is refused until the latch is dealt with (what run.ts / src/ops/pnl.ts
//      implement today: see the test for the exact steps).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { MakerMachine } from '../../../src/mm/machine.ts';
import { V2_PROFILE } from '../../../src/mm/quoters/v2.ts';
import { main, type MmConfig } from '../../../src/mm/run.ts';
import { clearTrip, parseCheckpoint, readLedger, rebaseline } from '../../../src/ops/pnl.ts';
import { bookFrame, fairsDoc, makerDoc } from '../helpers.ts';
import { COND, ENV, FakeWs, YES, fakeVenue, layout, opLines, until, type FakeVenue } from './helpers.ts';

/** The fake venue, but the open-order rows carry the price and size that were really placed (the helper rests every
 * order at 40 x 10), so a resync shows the machine its own book. */
function venue(): FakeVenue {
  const v = fakeVenue();
  const inner = v.fetch;
  v.fetch = (async (u: string | URL | Request, init?: RequestInit) => {
    const n = v.open.length;
    const res = await inner(u, init);
    if (new URL(String(u)).pathname === '/order/v1/orders/signed/batch' && typeof init?.body === 'string') {
      const sent = JSON.parse(init.body).orders as { price_micro: string; shares_micro: string }[];
      sent.forEach((o, i) => { const row = v.open[n + i]; if (row) (row.price_micro = o.price_micro, row.remaining_size_micro = o.shares_micro); });
    }
    return res;
  }) as typeof fetch;
  return v;
}

/** A live layout: the v2 maker document and a fresh reviewed fair for the one fake market. */
function liveLayout(over: Partial<MmConfig> = {}) {
  const L = layout({ executor: 'live', pnlEveryMs: 50, heartbeatEveryMs: 50, ...over });
  writeFileSync(join(L.configDir, 'maker.json'), JSON.stringify(makerDoc({ refreshMs: 500, resyncMs: 600_000, discoveryMs: 600_000, blindMs: 1e12 })));
  writeFileSync(join(L.configDir, 'fairs.json'), JSON.stringify(fairsDoc({ [COND]: 0.5 }, Date.now() - 3_600_000)));
  const configPath = join(L.dir, 'mm.live.json');
  writeFileSync(configPath, JSON.stringify(L.cfg));
  return { ...L, configPath };
}

/** Foreign book of the one market (YES space): 45 / 55, wide enough for a two-sided quote inside the band. */
function feedBook(): void {
  const ws = FakeWs.all.find((w) => w.url.includes('market') || w.sent.some((s) => s.includes(YES)));
  assert.ok(ws, 'a market-stream socket');
  ws.receive(bookFrame(YES, [[45, 100]], [[55, 100]]));
}

const sides = (v: FakeVenue) => new Set(v.open.map((o) => `${o.token_id}:${o.side}`));
const placedCount = (v: FakeVenue) => v.calls.filter((c) => c.path === '/order/v1/orders/signed/batch').length;

/** Start through main() with the command line of the live unit (`--config <file> --live`). Returns the machine, the
 * exit-code promise and `sigterm()`, which runs the SIGTERM handler main() installed (what `systemctl stop` sends). */
function startLive(L: ReturnType<typeof liveLayout>, v: FakeVenue, argv = ['--config', L.configPath, '--live']) {
  FakeWs.all = [];
  let m: MakerMachine | null = null;
  const before = new Set(process.listeners('SIGTERM'));
  const done = main(argv, {
    env: ENV, WebSocket: FakeWs as never, fetch: v.fetch, profile: V2_PROFILE,
    machine: (p, c) => (m = new MakerMachine(p, c)), pnlOpen: { tries: 0, waitMs: 0 },
  });
  let exited: number | null = null;
  void done.then((c) => { exited = c; });
  const sigterm = async (): Promise<number> => {
    const mine = process.listeners('SIGTERM').filter((fn) => !before.has(fn));
    assert.equal(mine.length, 1, 'main() installed its SIGTERM handler');
    (mine[0] as () => void)();
    process.off('SIGTERM', mine[0]!);
    return done;
  };
  return { done, sigterm, m: () => m, exited: () => exited };
}

/** Wait until the machine has quoted the market on both sides (YES bid and NO bid = YES ask) at the fake venue. */
async function quoted(s: ReturnType<typeof startLive>, v: FakeVenue): Promise<void> {
  await until(() => FakeWs.all.some((w) => w.sent.some((x) => x.includes(YES))));
  feedBook();
  await until(() => s.m()!.coverage().twoSided === 1 && sides(v).size === 2);
}

/** Every resting order in YES space, as the reward band sees it: bids below 55, asks above 45 (post-only, no cross). */
function checkBook(v: FakeVenue): void {
  for (const o of v.open) {
    const p = Number(o.price_micro) / 10_000; // cents
    const yes = o.token_id === YES ? p : 100 - p;
    if (o.token_id === YES) assert.ok(yes < 55 && yes >= 45 - 4, `YES bid ${yes}`);
    else assert.ok(yes > 45 && yes <= 55 + 4, `YES ask ${yes}`);
  }
}

const lines = (from: number, event: string) => opLines.slice(from).filter((l) => l.includes(`"event":"${event}"`)).map((l) => JSON.parse(l));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test('rehearsal: live start with both switches quotes two-sided; SIGTERM empties the book and exits 0; a restart quotes again and continues the P&L ledger', async () => {
  const L = liveLayout();
  const v = venue();
  const stateDir = L.cfg.stateDir;

  // the command line alone is not enough, nor is the config alone
  const noFlag = startLive(L, v, ['--config', L.configPath]);
  assert.equal(await noFlag.done, 2, 'executor "live" without --live refuses to start');
  assert.equal(v.calls.length, 0, 'nothing was sent');

  // ---- run 1
  const n0 = opLines.length;
  const r1 = startLive(L, v);
  await quoted(r1, v);
  checkBook(v);
  assert.equal(lines(n0, 'boot')[0].executor, 'live');
  assert.ok(lines(n0, 'engine_started').length === 1);
  const baseline = readFileSync(join(stateDir, 'pnl-baseline.json'), 'utf8');
  assert.equal(r1.exited(), null, 'running');
  // the account earns 1.5 USD realized while run 1 is up: the next checkpoint carries it
  v.pnlTotal = '1.500000000000';
  await until(() => readLedger(stateDir).rows.some((r) => r.kind === 'checkpoint' && r.checkpoint.total === '1.500000000000'));
  assert.equal(await r1.sigterm(), 0, 'confirmed stop');
  assert.deepEqual(v.open, [], 'the fake venue book is empty');
  const stop1 = lines(n0, 'stopped');
  assert.equal(stop1.length, 1);
  assert.deepEqual([stop1[0].exitCode, stop1[0].confirmed, stop1[0].why], [0, true, 'SIGTERM']);
  assert.ok(lines(n0, 'cancel_all_confirmed').length >= 1);
  assert.ok(!existsSync(join(stateDir, 'mm.lock')), 'lock released');

  // ---- run 2 on the same state directory
  const n1 = opLines.length;
  const batches = placedCount(v);
  const r2 = startLive(L, v);
  await quoted(r2, v);
  checkBook(v);
  assert.ok(placedCount(v) > batches, 'placed again');
  assert.equal(readFileSync(join(stateDir, 'pnl-baseline.json'), 'utf8'), baseline, 'the same baseline: no second one');
  const { rows, torn } = readLedger(stateDir);
  assert.equal(torn, false);
  assert.deepEqual(rows.filter((r) => r.kind === 'run_start' || r.kind === 'stop' || r.kind === 'rebaseline' || r.kind === 'trip').map((r) => r.kind), ['run_start', 'stop', 'run_start']);
  const starts = rows.filter((r): r is Extract<typeof r, { kind: 'run_start' }> => r.kind === 'run_start');
  assert.equal(starts[1]!.baseline_total, starts[0]!.baseline_total, 'run 2 measures from the run-1 baseline');
  assert.equal(starts[1]!.checkpoint.total, '1.500000000000');
  const stopRow = rows.find((r) => r.kind === 'stop') as Extract<(typeof rows)[number], { kind: 'stop' }>;
  assert.deepEqual([stopRow.cancel_confirmed, stopRow.exit_code], [true, 0]);
  assert.equal(lines(n1, 'pnl_open_refused').length, 0);
  assert.equal(await r2.sigterm(), 0);
  assert.deepEqual(v.open, []);
});

test('kill file: the book empties within the check period while the process keeps running; removing it does not resume that process; a restart does', async () => {
  const L = liveLayout();
  const v = venue();
  const kill = join(L.cfg.stateDir, 'KILL');
  const n0 = opLines.length;
  const r = startLive(L, v);
  await quoted(r, v);
  writeFileSync(kill, '');
  await until(() => v.open.length === 0, 2_000);
  assert.equal(r.m()!.halted, 'kill:kill_file');
  assert.equal(lines(n0, 'kill_file_seen').length, 1);
  const batches = placedCount(v);
  await sleep(700); // > refreshMs: the machine would requote now if it could
  assert.equal(r.exited(), null, 'still running: the kill file stops quoting, not the process');
  assert.equal(placedCount(v), batches, 'nothing placed after the kill');
  assert.deepEqual(v.open, []);
  // the KILL file removed while it runs: the halt is sticky for this process
  rmSync(kill);
  await sleep(700);
  assert.equal(placedCount(v), batches, 'no placement after the kill file is removed: a restart is needed');
  assert.equal(await r.sigterm(), 0, 'the stop after a kill is still confirmed');
  // a restart without the kill file quotes again
  const r2 = startLive(L, v);
  await quoted(r2, v);
  assert.equal(await r2.sigterm(), 0);
  assert.deepEqual(v.open, []);
});

test('loss stop: exit 3 with an empty book; the restart is refused while latched; clear-trip alone re-trips at startup; a rebaseline plus clear-trip lets it quote again', async () => {
  const L = liveLayout();
  const v = venue();
  const stateDir = L.cfg.stateDir;
  const r = startLive(L, v);
  await quoted(r, v);
  v.pnlTotal = '-250.000000000000'; // limits.realizedStop is 150
  assert.equal(await r.done, 3, 'the loss stop ends the process with 3');
  assert.deepEqual(v.open, [], 'cancelled before exiting');
  const trips = () => readLedger(stateDir).rows.filter((x) => x.kind === 'trip').length;
  assert.equal(trips(), 1);

  // restart while latched: refused before anything is placed (the P&L book is opened before the executor exists); it
  // still sweeps the account, cancellation only
  const noPlacement = (from: number) => v.calls.slice(from).every((c) => c.m === 'GET' || c.path === '/order/v1/orders/cancel-all' || c.path === '/trade/v1/portfolio/open-orders/list');
  let n = opLines.length;
  let calls = v.calls.length;
  assert.equal(await startLive(L, v).done, 3);
  assert.match(lines(n, 'pnl_open_refused')[0].reason, /loss stop latched/);
  assert.ok(noPlacement(calls), 'only reads and the cancellation-only sweep');
  assert.ok(v.calls.slice(calls).some((c) => c.path === '/order/v1/orders/cancel-all'), 'the sweep ran');

  // clear-trip alone (node src/ops/pnl.ts clear-trip): the lineage is still beyond the limit, so the next start trips again
  assert.equal(clearTrip(stateDir, 'rehearsal: reviewed', 'test'), true);
  n = opLines.length;
  calls = v.calls.length;
  assert.equal(await startLive(L, v).done, 3);
  assert.match(lines(n, 'pnl_open_refused')[0].reason, /already reached at startup/);
  assert.equal(trips(), 2, 'a new trip row: latched again');
  assert.ok(noPlacement(calls));

  // an approved rebaseline (node src/ops/pnl.ts rebaseline) plus clear-trip: it quotes again
  const cp = parseCheckpoint(await (await v.fetch('https://app.sandbox.agara.xyz/trade/v1/portfolio/pnl/realized')).json());
  rebaseline(stateDir, cp, 'rehearsal: new loss budget', 'test');
  assert.equal(clearTrip(stateDir, 'rehearsal: reviewed', 'test'), true);
  const r3 = startLive(L, v);
  await quoted(r3, v);
  assert.equal(await r3.sigterm(), 0);
  assert.deepEqual(v.open, []);
});


