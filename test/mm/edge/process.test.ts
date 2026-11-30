// 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
// The maker's live process (src/mm/run.ts) end to end with a fake WebSocket, a fake venue behind fetch and a fake
// machine: boot order, shadow sends nothing, the live switches, results on ctl, kill file, config changes, the
// confirmed shutdown, a log without secrets, and replay of the recorded log.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Event, Machine } from '../../../src/core/events.ts';
import { gzLines, listLogFiles, readEvents } from '../../../src/core/log.ts';
import { replay } from '../../../src/core/replay.ts';
import { startMaker, type MmConfig, type Running } from '../../../src/mm/run.ts';
import { COND, ENV, FakeMachine, FakeWs, KEY, NO, PAT, PROFILE, YES, ctls, fakeVenue, layout, opLines, until, type FakeVenue } from './helpers.ts';

async function boot(over: Partial<MmConfig> = {}, o: { live?: boolean; venue?: FakeVenue; env?: Record<string, string> } = {}) {
  const L = layout(over);
  const v = o.venue ?? fakeVenue();
  FakeWs.all = [];
  let m: FakeMachine | null = null;
  const r = await startMaker({ cfg: L.cfg, configPath: 'test/mm.json', live: !!o.live }, {
    env: o.env ?? ENV, WebSocket: FakeWs as never, fetch: v.fetch, profile: PROFILE,
    machine: (p, c) => (m = new FakeMachine(p, c)), pnlOpen: { tries: 0, waitMs: 0 },
  });
  return { L, v, r: r as Running, code: typeof r === 'number' ? r : null, m: () => m! };
}

const send = (r: Running, d: Record<string, unknown>) => r.emit({ k: 'in', c: 'ctl', d: JSON.stringify(d) });
const ofKind = <K extends Event['k']>(es: Event[], k: K) => es.filter((e): e is Extract<Event, { k: K }> => e.k === k);
const isRead = (c: { m: string; path: string }) => c.m === 'GET' || ['/trade/v1/portfolio/open-orders/list', '/trade/v1/portfolio/positions/list'].includes(c.path);

test('boot: boot event first (no secrets), documents, P&L, then connections, discovery and the account', async () => {
  const { r, m } = await boot();
  await until(() => ctls(m().seen).some((c) => c.op === 'account'));
  const es = m().seen;
  assert.equal(es[0]!.k, 'boot');
  const b = es[0] as Extract<Event, { k: 'boot' }>;
  assert.deepEqual(b.cfg.mm, { profile: 'fake', executor: 'none', shadow: true, cidPrefix: r.cidPrefix, config: 'test/mm.json' });
  assert.ok(!JSON.stringify(b).includes(PAT) && !JSON.stringify(b).includes(KEY.slice(2)));
  const docs = ctls(es).filter((c) => c.op === 'doc');
  assert.deepEqual(docs.map((d) => d.name), ['maker', 'fairs', 'markets']);
  assert.deepEqual(es.slice(1, 4).map((e) => e.k === 'in' && JSON.parse(e.d).name), ['maker', 'fairs', 'markets'], 'documents right after boot');
  const first = (pred: (e: Event) => boolean) => es.findIndex(pred);
  const iPnlReq = first((e) => e.k === 'req' && e.u.includes('/pnl/realized'));
  const iPnl = first((e) => e.k === 'in' && e.c === 'ctl' && JSON.parse(e.d).op === 'pnl');
  const iOpen = first((e) => e.k === 'open');
  const iMarkets = first((e) => e.k === 'in' && e.c === 'ctl' && JSON.parse(e.d).op === 'markets');
  const iAccount = first((e) => e.k === 'in' && e.c === 'ctl' && JSON.parse(e.d).op === 'account');
  assert.ok(iPnlReq > 3 && iPnl > iPnlReq && iOpen > iPnl, 'P&L book opened before any connection');
  assert.ok(iMarkets > iOpen && iAccount > iMarkets, 'discovery before the first account resync');
  const acct = ctls(es).find((c) => c.op === 'account');
  assert.equal(acct.cash, 200);
  assert.ok(acct.reqT <= es[iAccount]!.t, 'reqT = when the read started');
  // the account stream subscribes with the PAT, but the log only has the redacted frame
  const ws = FakeWs.all.find((w) => w.url.endsWith('/trade/v1/account-stream'))!;
  assert.ok(ws.sent[0]!.includes(PAT));
  const out = ofKind(es, 'out').find((e) => e.c === 'agara-acct')!;
  assert.ok(out.d.includes('[REDACTED]') && !out.d.includes(PAT));
  // the market stream follows machine.subscriptions(): the YES book, logged before it is sent
  await until(() => ofKind(m().seen, 'out').some((e) => e.c === 'agara-mkt-0'));
  const sub = ofKind(m().seen, 'out').find((e) => e.c === 'agara-mkt-0')!;
  assert.deepEqual(JSON.parse(sub.d), { op: 'subscribe', channels: [{ name: 'orderbook', token_id: YES }] });
  assert.ok(opLines.some((l) => l.includes('"event":"markets_seen"')), 'machine notes reach the operator log');
  assert.equal(await r.stop('test'), 0);
});

test('shadow: actions are logged, nothing is sent, nothing is reported, writes are refused at the fetch layer', async () => {
  const { r, v, m } = await boot();
  await until(() => ctls(m().seen).some((c) => c.op === 'account'));
  send(r, { op: 'test_place' });
  send(r, { op: 'test_cancel', cid: `${r.cidPrefix}1` });
  send(r, { op: 'test_cancel_all' });
  send(r, { op: 'test_resync' });
  await new Promise((res) => setTimeout(res, 100));
  assert.deepEqual(ofKind(m().seen, 'act').map((e) => e.a.type), ['place', 'cancel', 'cancel_all', 'resync']);
  assert.deepEqual(m().results, [], 'shadow reports nothing');
  assert.ok(v.calls.every(isRead), `only reads: ${JSON.stringify(v.calls.filter((c) => !isRead(c)))}`);
  const before = v.calls.length;
  await assert.rejects(fetch('https://app.sandbox.agara.xyz/order/v1/orders/cancel-all', { method: 'POST', body: '{}' }), /refused by the edge/);
  await assert.rejects(fetch('https://app.sandbox.agara.xyz/order/v1/orders/abc', { method: 'DELETE' }), /refused by the edge/);
  assert.equal(v.calls.length, before, 'a refused request never reaches the network');
  assert.ok(ofKind(m().seen, 'res').some((e) => e.s === 0 && e.d.startsWith('refused: none_executor_reads_only')));
  assert.equal(await r.stop('test'), 0);
  assert.ok(v.calls.every(isRead), 'the shadow shutdown sends nothing either');
});

test('live needs both switches: config executor "live" AND --live', async () => {
  const v = fakeVenue();
  assert.equal((await boot({ executor: 'live' }, { venue: v })).code, 2);
  assert.equal((await boot({ executor: 'none' }, { live: true, venue: v })).code, 2);
  assert.equal((await boot({ executor: 'paper' }, { live: true, venue: v })).code, 2);
  assert.equal(v.calls.length, 0);
  assert.equal((await boot({ executor: 'none' }, { env: { ...ENV, AGARA_VENUE: 'prod' } })).code, 2, 'venue must match the environment');
});

test('live: place / cancel / cancel_all reach the venue and come back as ctl results; confirmed shutdown; no secrets in the log; replay', async () => {
  const { r, v, m, L } = await boot({ executor: 'live' }, { live: true });
  await until(() => ctls(m().seen).some((c) => c.op === 'account'));
  // the boot cancel-all, decided on the boot event, leaves only after the P&L book opened
  await until(() => m().results.some((c) => c.op === 'cancel_all_done' && c.cid === `${r.cidPrefix}boot`));
  const iPnl = v.calls.findIndex((c) => c.path === '/trade/v1/portfolio/pnl/realized');
  const iEarly = v.calls.findIndex((c) => c.path === '/order/v1/orders/cancel-all');
  const iCa = v.calls.findIndex((c, i) => i > iPnl && c.path === '/order/v1/orders/cancel-all');
  assert.ok(iEarly >= 0 && iEarly < iPnl, 'inherited orders are pulled before the P&L book opens (cancellation only)');
  assert.ok(iPnl >= 0 && iCa > iPnl, 'P&L book first, then the machine\'s clean-slate cancel-all');
  send(r, { op: 'test_place' });
  await until(() => m().results.some((c) => c.op === 'placed'));
  const cid1 = `${r.cidPrefix}1`;
  assert.deepEqual(m().results.find((c) => c.op === 'placed'), { op: 'placed', results: [{ cid: cid1, ok: true, oid: 'oid-1' }] });
  const batch = v.calls.find((c) => c.path === '/order/v1/orders/signed/batch')!;
  const sent = JSON.parse(batch.body!).orders[0];
  assert.equal(sent.post_only ?? sent.postOnly ?? true, true);
  send(r, { op: 'test_cancel', cid: cid1 });
  await until(() => m().results.some((c) => c.op === 'cancelled'));
  assert.deepEqual(m().results.find((c) => c.op === 'cancelled'), { op: 'cancelled', results: [{ cid: cid1, gone: true, oid: 'oid-1' }] }); // oid: the venue order acted on
  assert.ok(v.calls.some((c) => c.m === 'DELETE' && c.path === '/order/v1/orders/oid-1'));
  send(r, { op: 'test_place', token: NO, side: 'BUY', price: 55 });
  await until(() => m().results.filter((c) => c.op === 'placed').length === 2);
  send(r, { op: 'test_cancel_all' });
  await until(() => m().results.filter((c) => c.op === 'cancel_all_done').length === 2);
  assert.ok(m().results.filter((c) => c.op === 'cancel_all_done').every((c: any) => c.ok));
  send(r, { op: 'test_resync' });
  const n = r.reads.resyncs;
  await until(() => r.reads.resyncs > n);

  const mark = v.calls.length;
  assert.equal(await r.stop('test'), 0);
  // ctl kill -> the machine's cancel_all; then Engine.stop(): cancel-all, REST lag, two empty reads, final cancel-all
  const tail = v.calls.slice(mark).map((c) => `${c.m} ${c.path}`);
  const ca = 'POST /order/v1/orders/cancel-all', oo = 'POST /trade/v1/portfolio/open-orders/list';
  const i = tail.lastIndexOf(oo);
  assert.deepEqual(tail.slice(i - 2, i + 2), [ca, oo, oo, ca], tail.join('\n'));
  assert.ok(ctls(m().seen).some((c) => c.op === 'kill' && c.why === 'shutdown:test'));
  assert.ok(opLines.some((l) => l.includes('"event":"cancel_all_confirmed"')));

  // no credential and no signature anywhere in the written log (raw lines, not parsed)
  const text = listLogFiles(L.cfg.logDir).flatMap((f) => [...gzLines(f.path)]).join('\n');
  assert.ok(v.signatures.length >= 2);
  for (const s of [PAT, KEY, KEY.slice(2), KEY.slice(2).toUpperCase(), ...v.signatures, ...v.signatures.map((x) => x.slice(2))]) assert.ok(!text.includes(s), `secret in the log: ${s.slice(0, 12)}...`);
  assert.ok(text.includes('[REDACTED]'));
  assert.ok(!/authorization|bearer/i.test(text), 'headers never enter the log');

  // the recorded log replays to the same actions with the same machine
  const events = [...readEvents(L.cfg.logDir)];
  const bootEv = events[0] as Extract<Event, { k: 'boot' }>;
  const cfg = (bootEv.cfg.mm as { cidPrefix: string; shadow: boolean });
  // replay() is typed for the core Machine (Action[]); a maker returns MmAction[] (cancel_all, resync): see events.ts
  const res = replay(events, new FakeMachine(PROFILE, { cidPrefix: cfg.cidPrefix, shadow: cfg.shadow, latched: null }) as unknown as Machine);
  assert.ok(res.acts >= 5, `acts ${res.acts}`);
  assert.equal(res.mismatches, 0);
});

test('kill file: ctl kill within the check period; no placement leaves after it (executor and fetch guard)', async () => {
  const { r, v, m, L } = await boot({ executor: 'live' }, { live: true });
  await until(() => ctls(m().seen).some((c) => c.op === 'account'));
  mkdirSync(L.cfg.stateDir, { recursive: true });
  writeFileSync(join(L.cfg.stateDir, 'KILL'), '');
  await until(() => ctls(m().seen).some((c) => c.op === 'kill'));
  assert.equal(ctls(m().seen).find((c) => c.op === 'kill').why, 'kill_file');
  r.exec.execute({ type: 'place', cid: 'x1', market: COND, token: YES, side: 'BUY', price: 40, size: 10, tif: 'GTC', postOnly: true, tag: 't' });
  await until(() => ctls(m().seen).some((c) => c.op === 'refused'));
  assert.deepEqual(ctls(m().seen).find((c) => c.op === 'refused'), { op: 'refused', cid: 'x1', why: 'inhibited:kill_file' });
  await assert.rejects(fetch('https://app.sandbox.agara.xyz/order/v1/orders/signed/batch', { method: 'POST', body: '{"orders":[]}' }), /inhibited:kill_file/);
  assert.ok(!v.calls.some((c) => c.path.includes('/orders/signed')));
  assert.equal(await r.stop('test'), 0, 'the kill switch stops quoting, it does not end the process');
});

test('config documents: a change that parses becomes a doc event; a broken edit is skipped', async () => {
  const { r, m, L } = await boot({ docEveryMs: 20 });
  await until(() => ctls(m().seen).some((c) => c.op === 'markets'));
  await new Promise((res) => setTimeout(res, 30));
  writeFileSync(join(L.configDir, 'fairs.json'), JSON.stringify({ fairs: { a: 2 } }));
  await until(() => ctls(m().seen).some((c) => c.op === 'doc' && c.name === 'fairs' && c.body.fairs.a === 2));
  writeFileSync(join(L.configDir, 'maker.json'), '{"limits": ');
  await new Promise((res) => setTimeout(res, 120));
  assert.equal(ctls(m().seen).filter((c) => c.op === 'doc' && c.name === 'maker').length, 1, 'only the boot copy');
  assert.ok(opLines.some((l) => l.includes('"event":"doc_unparsable"')));
  assert.equal(await r.stop('test'), 0);
});

test('shutdown not confirmed (orders keep resting) exits 4', async () => {
  const v = fakeVenue();
  v.sticky = true;
  v.open.push({ internal_id: 'stuck', token_id: YES, side: 'BUY', price_micro: '400000', remaining_size_micro: '10000000', exchange: 'AGARA' });
  const { r, m } = await boot({ executor: 'live' }, { live: true, venue: v });
  await until(() => ctls(m().seen).some((c) => c.op === 'account'));
  assert.equal(await r.stop('test'), 4);
  assert.equal(v.calls.filter((c) => c.path === '/order/v1/orders/cancel-all').length >= 7, true, 'six attempts and a final cancel-all');
  assert.ok(opLines.some((l) => l.includes('"event":"cancel_all_unconfirmed"')));
});

test('loss stop: a tripped P&L book ends the process with exit 3 after a confirmed cancel-all', async () => {
  const v = fakeVenue();
  const { r, m } = await boot({ executor: 'live', pnlEveryMs: 30 }, { live: true, venue: v });
  await until(() => ctls(m().seen).some((c) => c.op === 'account'));
  v.pnlTotal = '-250.000000000000'; // limits.realizedStop is 150
  assert.equal(await r.done, 3);
  assert.ok(ctls(m().seen).some((c) => c.op === 'pnl' && c.status === 'tripped'));
  assert.ok(v.calls.some((c) => c.path === '/order/v1/orders/cancel-all'));
});

test('a machine halt (loss stop) ends the process with exit 3; a latched P&L trip refuses the start with 3', async () => {
  const { r, m } = await boot();
  await until(() => ctls(m().seen).some((c) => c.op === 'markets'));
  send(r, { op: 'test_halt', why: 'realized_loss_stop' });
  assert.equal(await r.done, 3);

  const L = layout();
  mkdirSync(L.cfg.stateDir, { recursive: true });
  appendFileSync(join(L.cfg.stateDir, 'pnl-ledger.jsonl'), JSON.stringify({ kind: 'trip', at: new Date().toISOString(), run_id: 'x', reason: 'realized_loss_limit', lineage_usd: -250, limit_usd: 200 }) + '\n');
  const v = fakeVenue();
  const code = await startMaker({ cfg: L.cfg, configPath: 't', live: false }, { env: ENV, WebSocket: FakeWs as never, fetch: v.fetch, profile: PROFILE, machine: (p, c) => new FakeMachine(p, c), pnlOpen: { tries: 0, waitMs: 0 } });
  assert.equal(code, 3);
  assert.ok(opLines.some((l) => l.includes('"event":"pnl_open_refused"')));
});

test('paper: no credentials, no account stream, placements answered by the paper venue on ctl and paper-acct', async () => {
  const v = fakeVenue();
  const { r, m } = await boot({ executor: 'paper', paper: { cash: 50, latencyMs: 5 } }, { venue: v, env: {} });
  await until(() => ctls(m().seen).some((c) => c.op === 'account'));
  assert.equal(ctls(m().seen).find((c) => c.op === 'account').cash, 50);
  assert.ok(!FakeWs.all.some((w) => w.url.endsWith('/account-stream')));
  assert.ok(!v.calls.some((c) => c.path.startsWith('/trade/v1/portfolio')), 'the paper account is never read from the venue');
  send(r, { op: 'test_place' });
  await until(() => m().results.some((c) => c.op === 'placed'));
  assert.deepEqual(m().results.find((c) => c.op === 'placed'), { op: 'placed', results: [{ cid: `${r.cidPrefix}1`, ok: true, oid: 'paper-1' }] });
  assert.ok(m().results.some((c) => c.op === 'cancel_all_done' && c.cid === `${r.cidPrefix}boot`), 'the paper venue answered the boot cancel-all');
  assert.ok(ofKind(m().seen, 'in').some((e) => e.c === 'paper-acct' && e.d.includes('order_accepted')));
  assert.ok(v.calls.every(isRead));
  assert.equal(await r.stop('test'), 0);
});
