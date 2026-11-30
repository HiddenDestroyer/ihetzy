// Regression tests for the dashboard: summary exit status, settlement chart, sequence resets and row limits.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import type { Event } from '../../src/core/events.ts';
import { EventLog, type EventInput } from '../../src/core/log.ts';
import { TraderMachine } from '../../src/core/machines/trader.ts';
import { Dashboard } from '../../src/dashboard/aggregate.ts';

const here = (p: string) => fileURLToPath(new URL(p, import.meta.url));
const SUMMARY = here('../../src/dashboard/summary.ts');
const T0 = Date.UTC(2026, 11, 1, 10);
const HASH = '0x' + 'b1'.repeat(32);
const place = (cid = 'c1', token = 'U1') => ({ type: 'place', cid, market: 'C1', token, side: 'BUY', price: 1, size: 10, tif: 'FAK', tag: 'old' });
const book = (kind: string, token: string, seq: number, bids = [[300, 1000]], asks = [[400, 1000]]) =>
  JSON.stringify({ op: 'update', channel: 'orderbook', token_id: token, sequence: seq, data: { kind, bids, asks, tick_size: 10, price_scale: 1000, size_scale: 1000 } });
const fill = (fid: string, hash = HASH, token = 'U1') => JSON.stringify({ op: 'update', channel: 'account_events', sequence: 1, data: { kind: 'fill', role: 'TAKER', fill_id: fid, order_id: 'W1', order_hash: hash, token_id: token, side: 'BUY', price: 1, size: 1000, price_scale: 100, size_scale: 100, settlement_mode: 'NORMAL', fee_micro: 0 } });
const reset = (token?: string) => JSON.stringify({ op: 'sequence_reset', channel: 'orderbook', reason: 'lagged', ...(token ? { token_id: token } : {}) });

// ── summary exit status ──

function runSummary(path: string, machine: string): { status: number | null; out: any } {
  const r = spawnSync(process.execPath, [SUMMARY, path, '--machine', machine, '--json'], { encoding: 'utf8' });
  return { status: r.status, out: JSON.parse(r.stdout) };
}

async function writeLog(dir: string, items: [number, EventInput][]): Promise<void> {
  const log = new EventLog(dir);
  for (const [t, body] of items) log.append(body, t);
  await log.close();
}

test('summary CLI exits 1 when the machine refuses the input at finish (maker on an empty log), with the error in the JSON', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'dash-fix-')), 'empty.jsonl.gz');
  writeFileSync(path, gzipSync(''));
  const r = runSummary(path, here('../../src/core/machines/maker.ts'));
  assert.equal(r.out.replay.checked, true);
  assert.equal(r.out.replay.replayMismatches, 0);
  assert.match(r.out.replay.error.message, /no boot event/);
  assert.equal(r.status, 1);
});

test('summary CLI exits 1 when the machine throws on update with zero mismatches, and 0 for a clean zero-mismatch run', async () => {
  const items: [number, EventInput][] = [[T0, { k: 'boot', v: 1, cfg: { fixture: true } }], [T0 + 1000, { k: 'timer' }]];
  const bad = mkdtempSync(join(tmpdir(), 'dash-fix-'));
  await writeLog(bad, items);
  const r = runSummary(bad, here('./throw-machine.ts'));
  assert.equal(r.out.replay.replayMismatches, 0);
  assert.match(r.out.run.machineError.message, /refused the timer/);
  assert.equal(r.status, 1);

  const ok = mkdtempSync(join(tmpdir(), 'dash-fix-'));
  await writeLog(ok, [[T0, { k: 'boot', v: 1, cfg: { fixture: true } }]]); // the fixture machine acts only on timers
  const g = runSummary(ok, here('./fixture-machine.ts'));
  assert.equal(g.out.replay.error, null);
  assert.equal(g.out.replay.replayMismatches, 0);
  assert.equal(g.status, 0);
});

// ── settlement chart from the post-event ledger ──

function traderSession(): { d: Dashboard; feed: (offset: number, body: object) => void } {
  const d = new Dashboard({ factory: () => new TraderMachine(), machineName: 'trader' });
  let n = 0;
  const feed = (offset: number, body: object) => {
    const e = { n: ++n, t: T0 + offset, ...body } as Event;
    for (const a of d.feed(e)) d.feed({ n: ++n, t: T0 + offset + 0.001, k: 'act', a } as Event);
  };
  feed(0, { k: 'boot', v: 1, cfg: { trader: { strategy: { name: 'place-cancel', cfg: { price: 1, size: 10 } }, cidPrefix: 't', risk: { maxSharesPerOrder: 100 } } } });
  feed(5, { k: 'req', id: 1, m: 'GET', u: 'https://fixture.invalid/api/v1/events/btc-up-down-15m' });
  feed(30, { k: 'res', id: 1, s: 200, ms: 25, d: discovery(false) });
  feed(40, { k: 'open', c: 'agara-acct', url: 'wss://fixture.invalid/acct' });
  feed(41, { k: 'in', c: 'agara-acct', d: JSON.stringify({ op: 'subscribed', channel: 'account_events' }) });
  feed(50, { k: 'open', c: 'agara-mkt-0', url: 'wss://fixture.invalid/mkt' });
  feed(60, { k: 'in', c: 'agara-mkt-0', d: book('snapshot', 'U1', 1) });
  feed(1000, { k: 'timer' });
  feed(1010, { k: 'req', id: 2, m: 'POST', u: 'https://fixture.invalid/order/v1/orders/signed', cid: 't1', d: JSON.stringify({ order_hash: HASH }) });
  feed(1030, { k: 'res', id: 2, s: 200, ms: 20, d: JSON.stringify({ order_id: 'W1', status: 'OPEN' }) });
  feed(1040, { k: 'in', c: 'agara-acct', d: fill('G1') });
  return { d, feed };
}
const iso = (offset: number) => new Date(T0 + offset).toISOString();
const discovery = (resolved: boolean) => JSON.stringify({ markets: [{ condition_id: 'C1', ...(resolved ? { state: 'RESOLVED', resolution_outcome: 'Down' } : {}), display: { reference_at: iso(60_000), observe_at: iso(900_000), pyth_pro_symbol: 'Crypto.BTC/USD' }, outcomes: [{ index: 0, token_id: 'U1' }, { index: 1, token_id: 'D1' }] }] });

test('settlement chart point from a raw market_resolved frame is the ledger after the machine processed it', () => {
  const { d, feed } = traderSession();
  feed(3000, { k: 'in', c: 'agara-mkt-0', d: JSON.stringify({ op: 'update', channel: 'market_status', condition_id: 'C1', sequence: 9, data: { kind: 'market_resolved', winning_token_id: 'D1' } }) });
  const s = d.snapshot();
  assert.equal(s.fills.ledger?.realized, -0.1);
  assert.deepEqual(s.fills.pnlSeries, [[T0 + 3000, -0.1]]);
});

test('settlement chart point from a discovery-response result is the ledger after the machine processed it', () => {
  const { d, feed } = traderSession();
  feed(3000, { k: 'req', id: 3, m: 'GET', u: 'https://fixture.invalid/api/v1/events/btc-up-down-15m' });
  feed(3020, { k: 'res', id: 3, s: 200, ms: 20, d: discovery(true) });
  const s = d.snapshot();
  assert.equal(s.fills.settledMarkets, 1);
  assert.equal(s.fills.ledger?.realized, -0.1);
  assert.deepEqual(s.fills.pnlSeries, [[T0 + 3020, -0.1]]);
});

// ── sequence resets invalidate the dashboard's own books ──

function bookSession(): { d: Dashboard; feed: (body: object) => void } {
  const d = new Dashboard();
  let n = 0;
  const feed = (body: object) => { n++; d.feed({ n, t: T0 + n * 10, ...body } as Event); };
  feed({ k: 'act', a: place('c1', 'U1') });
  feed({ k: 'act', a: place('c2', 'U2') });
  feed({ k: 'act', a: place('c3', 'U3') });
  feed({ k: 'in', c: 'agara-mkt-0', d: book('snapshot', 'U1', 1) });
  feed({ k: 'in', c: 'agara-mkt-0', d: book('snapshot', 'U2', 1) });
  feed({ k: 'in', c: 'agara-mkt-1', d: book('snapshot', 'U3', 1) });
  for (const t of ['U1', 'U2', 'U3']) assert.equal(d.midOf(t), 35);
  return { d, feed };
}

test('tokenless sequence reset drops every book of its connection only; deltas wait for a fresh snapshot', () => {
  const { d, feed } = bookSession();
  feed({ k: 'in', c: 'agara-mkt-0', d: reset() });
  assert.ok(Number.isNaN(d.midOf('U1')));
  assert.ok(Number.isNaN(d.midOf('U2')));
  assert.equal(d.midOf('U3'), 35); // another connection is untouched
  feed({ k: 'in', c: 'agara-mkt-0', d: book('delta', 'U1', 2, [[300, 1000]], [[400, 1000]]) });
  assert.ok(Number.isNaN(d.midOf('U1')), 'a delta does not restore a reset book');
  feed({ k: 'in', c: 'agara-mkt-0', d: book('snapshot', 'U1', 3, [[500, 1000]], [[600, 1000]]) });
  assert.equal(d.midOf('U1'), 55);
});

test('token-scoped sequence reset drops only the named book', () => {
  const { d, feed } = bookSession();
  feed({ k: 'in', c: 'agara-mkt-0', d: reset('U1') });
  assert.ok(Number.isNaN(d.midOf('U1')));
  assert.equal(d.midOf('U2'), 35);
  assert.equal(d.midOf('U3'), 35);
});

test('fill after a tokenless sequence reset has no mid and no markout from the stale book', () => {
  const d = new Dashboard();
  d.feed({ n: 1, t: T0, k: 'act', a: place() } as Event);
  d.feed({ n: 2, t: T0 + 10, k: 'in', c: 'agara-mkt-0', d: book('snapshot', 'U1', 1) });
  d.feed({ n: 3, t: T0 + 20, k: 'in', c: 'agara-mkt-0', d: reset() });
  d.feed({ n: 4, t: T0 + 30, k: 'in', c: 'paper-acct', d: fill('F1', 'paper:c1') });
  d.feed({ n: 5, t: T0 + 1031, k: 'timer' });
  const row = d.snapshot().fills.rows[0];
  assert.equal(row.mid, null);
  assert.equal(row.markout[0], null);
});

// ── row limits ──

test('snapshot rows=0 returns no order or fill rows; rows=1 the latest; fractions round down; aggregates unchanged', () => {
  const d = new Dashboard();
  d.feed({ n: 1, t: T0, k: 'act', a: place('c1') } as Event);
  d.feed({ n: 2, t: T0 + 5, k: 'act', a: place('c2') } as Event);
  d.feed({ n: 3, t: T0 + 10, k: 'in', c: 'paper-acct', d: fill('F1', 'paper:c1') });
  d.feed({ n: 4, t: T0 + 20, k: 'in', c: 'paper-acct', d: fill('F2', 'paper:c2') });
  const zero = d.snapshot({ rows: 0 });
  assert.deepEqual([zero.orders.rows.length, zero.fills.rows.length], [0, 0]);
  assert.deepEqual([zero.orders.rowsKept, zero.fills.count, zero.fills.rowsKept], [2, 2, 2]);
  assert.deepEqual(zero.orders.actions, { place: 2 });
  const one = d.snapshot({ rows: 1 });
  assert.deepEqual([one.orders.rows.map((r) => r.cid), one.fills.rows.map((r) => r.cid)], [['c2'], ['c2']]);
  assert.equal(d.snapshot({ rows: 0.9 }).orders.rows.length, 0);
  assert.equal(d.snapshot({ rows: 1.5 }).orders.rows.length, 1);
  assert.equal(d.snapshot({ rows: -3 }).fills.rows.length, 0);
});
