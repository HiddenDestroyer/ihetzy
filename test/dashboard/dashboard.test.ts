// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Machine } from '../../src/core/events.ts';
import { EventLog, readEvents, type EventInput } from '../../src/core/log.ts';
import { replay } from '../../src/core/replay.ts';
import { Hist, redactCfg } from '../../src/dashboard/stats.ts';
import { summarize } from '../../src/dashboard/load.ts';
import { serve } from '../../src/dashboard/serve.ts';
import { formatText } from '../../src/dashboard/summary.ts';
import { FixtureMachine } from './fixture-machine.ts';
import { TraderMachine } from '../../src/core/machines/trader.ts';

const FIXTURE = fileURLToPath(new URL('./fixture-machine.ts', import.meta.url));
const T0 = Date.UTC(2026, 11, 1, 10, 0, 0);
const H = (x: string) => '0x' + x.repeat(32);
const sub = (token: string) => JSON.stringify({ op: 'subscribe', channels: [{ name: 'orderbook', token_id: token }] });
const book = (kind: string, token: string, seq: number, bids: number[][], asks: number[][]) =>
  JSON.stringify({ op: 'update', channel: 'orderbook', token_id: token, sequence: seq, data: { kind, bids, asks, tick_size: 10, price_scale: 1000, size_scale: 1000 } });
const acct = (kind: string, data: Record<string, unknown>) => JSON.stringify({ op: 'update', channel: 'account_events', sequence: 1, data: { kind, ...data } });
const fill = (fid: string, oid: string, hash: string, token: string, side: string, price: number, shares: number) =>
  acct('fill', { role: 'TAKER', fill_id: fid, order_id: oid, order_hash: hash, token_id: token, side, price, size: shares * 100, price_scale: 100, size_scale: 100, settlement_mode: 'NORMAL', fee_micro: 0 });
const resolved = (cond: string, winner: string) => JSON.stringify({ op: 'update', channel: 'market_status', condition_id: cond, sequence: 9, data: { kind: 'market_resolved', winning_token_id: winner } });

/** Write a log as a live process would: each event goes to the machine and its actions are logged right after it. */
async function writeLog(dir: string, items: [number, EventInput][], machine?: Machine, extra?: (t: number) => EventInput[]): Promise<void> {
  const log = new EventLog(dir);
  for (const [t, body] of items) {
    const e = log.append(body, t);
    if (machine) for (const a of machine.update(e)) log.append({ k: 'act', a }, t + 0.001);
    for (const x of extra?.(t) ?? []) log.append(x, t + 0.002);
  }
  await log.close();
}

function fixtureSession(): [number, EventInput][] {
  return [
    [T0, { k: 'boot', v: 1, cfg: { fixture: true, apiKey: 'sk-live-abcdef', venue: { privateKey: H('ab'), url: 'https://x' }, maxTokens: 5 } }],
    [T0 + 10, { k: 'open', c: 'agara-mkt-0', url: 'wss://x/stream?token=SECRETQUERY' }],
    [T0 + 11, { k: 'open', c: 'agara-acct', url: 'wss://x/acct' }],
    [T0 + 12, { k: 'out', c: 'agara-mkt-0', d: sub('T1') }],
    [T0 + 20, { k: 'in', c: 'agara-mkt-0', d: book('snapshot', 'T1', 1, [[400, 10000]], [[420, 10000]]) }],
    [T0 + 1000, { k: 'timer' }], // -> place c1
    [T0 + 1005, { k: 'req', id: 1, m: 'POST', u: 'https://x/order/v1/orders/signed', cid: 'c1', d: JSON.stringify({ order_hash: H('a1'), signature: '[REDACTED]' }) }],
    [T0 + 1017, { k: 'res', id: 1, s: 200, ms: 12, d: JSON.stringify({ order_id: 'V1', status: 'OPEN' }) }],
    [T0 + 1020, { k: 'in', c: 'agara-acct', d: fill('F1', 'V1', H('A1'), 'T1', 'BUY', 41, 5) }],
    [T0 + 1021, { k: 'in', c: 'agara-acct', d: fill('F1', 'V1', H('a1'), 'T1', 'BUY', 41, 5) }], // duplicate
    [T0 + 1022, { k: 'in', c: 'agara-acct', d: fill('MK1', 'MAKER', H('cd'), 'T1', 'SELL', 41, 9) }], // not ours
    [T0 + 1500, { k: 'in', c: 'agara-mkt-0', d: book('delta', 'T1', 2, [[430, 5000]], [[420, 0], [440, 5000]]) }], // mid 43.5
    [T0 + 2000, { k: 'timer' }], // -> place c2
    [T0 + 2005, { k: 'req', id: 2, m: 'POST', u: 'https://x/order/v1/orders/signed', cid: 'c2', d: JSON.stringify({ order_hash: H('a2') }) }],
    [T0 + 2030, { k: 'res', id: 2, s: 400, ms: 25, d: JSON.stringify({ code: 'insufficient_balance' }) }],
    [T0 + 3000, { k: 'timer' }], // -> place c3
    [T0 + 3004, { k: 'req', id: 3, m: 'POST', u: 'https://x/order/v1/orders/signed', cid: 'c3', d: JSON.stringify({ order_hash: H('a3') }) }],
    [T0 + 3504, { k: 'res', id: 3, s: 0, ms: 500, d: '' }],
    [T0 + 4000, { k: 'timer' }], // -> cancel c3
    [T0 + 4003, { k: 'req', id: 4, m: 'DELETE', u: 'https://x/order/v1/orders/V3', cid: 'c3' }],
    [T0 + 4010, { k: 'res', id: 4, s: 200, ms: 7, d: JSON.stringify({ status: 'CANCELLED' }) }],
    [T0 + 4500, { k: 'in', c: 'ctl', d: JSON.stringify({ op: 'kill', why: 'operator' }) }],
    [T0 + 5000, { k: 'timer' }],
    [T0 + 5900, { k: 'in', c: 'agara-mkt-0', d: book('delta', 'T1', 3, [[430, 0]], []) }], // mid 42
    [T0 + 20_000, { k: 'close', c: 'agara-mkt-0', code: 1006 }], // 13.9 s gap before it
    [T0 + 21_000, { k: 'open', c: 'agara-mkt-0', url: 'wss://x/stream?token=SECRETQUERY' }],
    [T0 + 21_010, { k: 'in', c: 'agara-mkt-0', d: book('snapshot', 'T1', 4, [[500, 1000]], [[520, 1000]]) }], // mid 51
    [T0 + 22_000, { k: 'timer' }], [T0 + 23_000, { k: 'timer' }], [T0 + 24_000, { k: 'timer' }], [T0 + 25_000, { k: 'timer' }],
    [T0 + 40_000, { k: 'in', c: 'agara-mkt-0', d: resolved('M1', 'T1') }],
    [T0 + 40_001, { k: 'timer' }],
  ];
}

test('summary aggregates: run header, feeds, orders, latency, fills, markouts, P&L, risk, replay', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dash-'));
  await writeLog(dir, fixtureSession(), new FixtureMachine(() => {}));
  const s = await summarize(dir, { machine: FIXTURE, rows: 100 });
  const events = [...readEvents(dir)].length;
  // run header
  assert.equal(s.run.events, events);
  assert.equal(s.run.byKind.act, 4);
  assert.equal(s.run.byKind.timer, 10);
  assert.equal(s.run.firstT, T0);
  assert.equal(s.run.gaps.count, 2);
  assert.deepEqual(s.run.gaps.list.map((g) => g.ms), [14_100, 15_000]);
  assert.equal(s.run.seqBreaks.count, 0);
  assert.equal(s.run.boots.length, 1);
  const cfg = s.run.boots[0].cfg as any;
  assert.equal(cfg.apiKey, '[redacted]');
  assert.equal(cfg.venue.privateKey, '[redacted]');
  assert.equal(cfg.maxTokens, 5);
  const json = JSON.stringify(s);
  for (const secret of ['sk-live', 'abababab', 'SECRETQUERY']) assert.ok(!json.includes(secret), secret);
  // feeds
  const mkt = s.feeds.find((f) => f.conn === 'agara-mkt-0')!;
  assert.deepEqual([mkt.opens, mkt.closes, mkt.downMs, mkt.open, mkt.in, mkt.out], [2, 1, 1000, true, 5, 1]);
  assert.equal(mkt.lastAgeLogMs, 1);
  assert.equal(s.feeds.find((f) => f.conn === 'agara-acct')!.in, 3);
  // orders
  assert.deepEqual(s.orders.actions, { place: 3, cancel: 1 });
  assert.deepEqual(s.orders.outcomes, { place: { filled: 1, rejected: 1, unknown: 1 }, cancel: { acked: 1 } });
  assert.deepEqual(s.orders.rejectReasons, { insufficient_balance: 1 });
  const byCid = Object.fromEntries(s.orders.rows.filter((r) => r.type === 'place').map((r) => [r.cid, r]));
  assert.equal(byCid.c1.rttMs, 12);
  assert.equal(byCid.c1.oid, 'V1');
  assert.equal(byCid.c1.filled, 5);
  assert.ok(Math.abs(byCid.c1.decideToReqMs! - 4.999) < 1e-6);
  const lat = s.orders.latency.place;
  assert.equal(lat.decideToRequestMs.n, 3);
  assert.equal(lat.requestToResponseMs.n, 3);
  assert.ok(Math.abs(lat.requestToResponseMs.p50! - 25) <= 0.25, String(lat.requestToResponseMs.p50));
  assert.equal(lat.requestToResponseMs.max, 500);
  assert.equal(s.orders.latency.cancel.requestToResponseMs.n, 1);
  // fills, markouts (BUY 5 at 41; mids 43.5 at +1 s, 42 at +5 s, 51 at +30 s) and P&L (result pays 5 x 1 USD)
  assert.deepEqual([s.fills.count, s.fills.foreign, s.fills.duplicates], [1, 1, 1]);
  const f = s.fills.rows[0];
  assert.deepEqual([f.cid, f.tag, f.side, f.price, f.size, f.mid], ['c1', 'fx:a', 'BUY', 41, 5, 41]);
  assert.deepEqual(f.markout, [2.5, 1, 10]);
  assert.equal(s.fills.realizedUsd, 2.95);
  assert.equal(s.fills.settledMarkets, 1);
  assert.deepEqual(s.fills.pnlSeries, [[T0 + 40_000, 2.95]]);
  const tag = s.fills.byTag.find((t) => t.tag === 'fx:a')!;
  assert.deepEqual([tag.fills, tag.shares, tag.notionalUsd, tag.realizedUsd], [1, 5, 2.05, 2.95]);
  assert.deepEqual(tag.markout.map((m) => [m.n, m.centsPerShare, m.usd]), [[1, 2.5, 0.125], [1, 1, 0.05], [1, 10, 0.5]]);
  // risk
  assert.deepEqual(s.risk.kills.map((k) => k.why), ['operator']);
  assert.deepEqual(s.risk.halts.map((h) => [h.t, h.why]), [[T0 + 4500, 'kill']]);
  assert.equal(s.risk.halted, 'kill');
  assert.deepEqual(s.risk.refusals, { halted: 6 });
  assert.deepEqual(s.risk.ctl, { kill: 1 });
  assert.deepEqual(s.risk.notes, { 'warn killed': 1 });
  // replay
  assert.deepEqual([s.replay.checked, s.replay.acts, s.replay.mismatches, s.replay.replayMismatches], [true, 4, 0, 0]);
  // text rendering carries the same numbers
  const text = formatText(s);
  assert.match(text, /place outcomes: filled=1 rejected=1 unknown=1/);
  assert.match(text, /mismatches=0/);
});

test('replay check: a logged action the machine did not take is a mismatch, counted as replay() counts it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dash-'));
  // an extra cancel logged after the 2nd timer, and the machine's own 3rd placement missing (a dropped act)
  const items = fixtureSession();
  const log = new EventLog(dir);
  const m = new FixtureMachine(() => {});
  for (const [t, body] of items) {
    const e = log.append(body, t);
    for (const a of m.update(e)) if (!(a.type === 'place' && a.cid === 'c3')) log.append({ k: 'act', a }, t + 0.001);
    if (body.k === 'timer' && t === T0 + 2000) log.append({ k: 'act', a: { type: 'cancel', cid: 'zz' } }, t + 0.002);
  }
  await log.close();
  const r = replay(readEvents(dir), new FixtureMachine(() => {}));
  const s = await summarize(dir, { machine: FIXTURE });
  assert.equal(r.mismatches, 2);
  assert.equal(s.replay.mismatches, 2);
  assert.equal(s.replay.replayMismatches, 2);
  assert.equal(s.replay.examples.length, 2);
  // without a machine there is no check, the rest still works
  const g = await summarize(dir, { machine: 'none' });
  assert.equal(g.replay.checked, false);
  assert.equal(g.replay.mismatches, null);
  assert.equal(g.orders.actions.place, 2);
});

test('server: JSON endpoints, page, and following a live directory', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dash-'));
  await writeLog(dir, fixtureSession().slice(0, 12), new FixtureMachine(() => {}));
  const s = await serve(dir, { machine: FIXTURE, port: 0, pollS: 0.1 });
  try {
    await s.ready;
    const get = async (p: string) => { const r = await fetch(`http://127.0.0.1:${s.port}${p}`); assert.equal(r.status, 200, p); return p === '/' ? r.text() : r.json(); };
    const page = await get('/') as string;
    assert.match(page, /<title>Run Dashboard<\/title>/);
    assert.ok(!/https?:\/\/(?!127)/.test(page.replace(/http:\/\/www\.w3\.org\/2000\/svg/g, '')), 'no external URLs in the page');
    const a = await get('/api/summary') as any;
    const before = a.run.events;
    assert.equal(a.fills.count, 1);
    assert.equal((await get('/api/orders?rows=1') as any).rows.length, 1);
    assert.equal((await get('/api/fills?tag=nope') as any).rows.length, 0);
    assert.equal((await get('/api/replay') as any).mismatches, 0);
    assert.ok(Array.isArray(await get('/api/feeds')));
    assert.equal((await fetch(`http://127.0.0.1:${s.port}/api/summary`, { method: 'POST' })).status, 405);
    // a second process writes into the same directory (a new part file): the server picks it up
    await writeLog(dir, [[T0 + 50_000, { k: 'boot', v: 1, cfg: {} }], [T0 + 51_000, { k: 'timer' }]]);
    let after = before;
    for (let i = 0; i < 50 && after === before; i++) { await new Promise((d) => setTimeout(d, 100)); after = ((await get('/api/run')) as any).events; }
    assert.equal(after, before + 2);
    assert.equal(((await get('/api/run')) as any).boots.length, 2);
  } finally {
    await s.close();
  }
});

test('taker machine chosen from the boot config: markouts from its books, its ledger, its refusals', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dash-'));
  const iso = (t: number) => new Date(t).toISOString();
  const disc = JSON.stringify({ markets: [{ condition_id: 'C1', display: { reference_at: iso(T0 + 60_000), observe_at: iso(T0 + 900_000), pyth_pro_symbol: 'Crypto.BTC/USD' }, outcomes: [{ index: 0, token_id: 'U1' }, { index: 1, token_id: 'D1' }] }] });
  const cfg = { trader: { strategy: { name: 'place-cancel', cfg: { price: 1, size: 10 } }, cidPrefix: 't', risk: { maxSharesPerOrder: 100 } } };
  const items: [number, EventInput][] = [
    [T0, { k: 'boot', v: 1, cfg }],
    [T0 + 5, { k: 'req', id: 1, m: 'GET', u: 'https://x/api/v1/events/btc-up-down-15m' }],
    [T0 + 30, { k: 'res', id: 1, s: 200, ms: 25, d: disc }],
    [T0 + 40, { k: 'open', c: 'agara-acct', url: 'wss://x/acct' }],
    [T0 + 41, { k: 'in', c: 'agara-acct', d: JSON.stringify({ op: 'subscribed', channel: 'account_events' }) }],
    [T0 + 50, { k: 'open', c: 'agara-mkt-0', url: 'wss://x/mkt' }],
    [T0 + 51, { k: 'out', c: 'agara-mkt-0', d: sub('U1') }],
    [T0 + 60, { k: 'in', c: 'agara-mkt-0', d: book('snapshot', 'U1', 1, [[300, 1000]], [[400, 1000]]) }],
    [T0 + 1000, { k: 'timer' }], // place-cancel: one FAK BUY at 1 cent on U1 -> cid t1
    [T0 + 1010, { k: 'req', id: 2, m: 'POST', u: 'https://x/order/v1/orders/signed', cid: 't1', d: JSON.stringify({ order_hash: H('b1') }) }],
    [T0 + 1030, { k: 'res', id: 2, s: 200, ms: 20, d: JSON.stringify({ order_id: 'W1', status: 'OPEN' }) }],
    [T0 + 1040, { k: 'in', c: 'agara-acct', d: fill('G1', 'W1', H('b1'), 'U1', 'BUY', 1, 10) }], // pretend it filled
    [T0 + 1500, { k: 'in', c: 'agara-mkt-0', d: book('snapshot', 'U1', 2, [[500, 1000]], [[600, 1000]]) }], // mid 55
    [T0 + 2100, { k: 'timer' }],
    [T0 + 3000, { k: 'in', c: 'agara-mkt-0', d: resolved('C1', 'D1') }], // Down won: the 10 shares pay nothing
    [T0 + 3100, { k: 'timer' }],
  ];
  const live = new TraderMachine();
  await writeLog(dir, items, live);
  assert.equal(live.inner!.st.fills.length, 1, 'the live machine placed and saw the fill');
  const s = await summarize(dir);
  assert.equal(s.run.machine, 'auto:trader');
  assert.deepEqual([s.replay.acts, s.replay.mismatches, s.replay.replayMismatches], [1, 0, 0]);
  assert.equal(s.orders.rows[0].tag, live.inner!.st.fills[0].tag);
  assert.deepEqual(s.orders.outcomes.place, { filled: 1 });
  const f = s.fills.rows[0];
  assert.equal(f.mid, 35); // the machine's Up-space book at the fill
  assert.equal(f.markout[0], 54); // 55 - 1 at +1 s
  assert.equal(s.fills.realizedUsd, -0.1);
  assert.equal(s.fills.ledger!.realized, -0.1);
  assert.equal(f.realized, 0);
  assert.equal(s.risk.halted, null);
});

test('helpers: histogram percentiles within 1%, config redaction', () => {
  const h = new Hist();
  for (let i = 1; i <= 1000; i++) h.add(i);
  const j = h.json();
  assert.equal(j.n, 1000);
  assert.ok(Math.abs(j.p50! - 500) <= 5 && Math.abs(j.p99! - 990) <= 10, JSON.stringify(j));
  assert.equal(j.max, 1000);
  assert.deepEqual(redactCfg({ secret: 'x', token: 7, list: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10], pk: H('12'), addr: '0x' + '1'.repeat(40), name: 'trader' }),
    { secret: '[redacted]', token: 7, list: [1, 2, 3, 4, 5, 6, 7, 8, '(+2 more)'], pk: '[redacted]', addr: '[redacted]', name: 'trader' }); // long opaque values go too, public or not
});
