// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
// Merges at the edge: the write policy (classified, refused exactly where placements are), the live executor through
// the real venue adapter and the process's fetch guard against a fake venue, the paper executor, and the simulator's
// venue and a whole simulated run. Fake venue and fake fetch only; no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Event } from '../../../src/core/events.ts';
import type { EventInput } from '../../../src/core/log.ts';
import { classify, installFetch, loggedFetch, writePolicy } from '../../../src/mm/edge/fetch.ts';
import { LiveMmExecutor, PaperMmExecutor } from '../../../src/mm/exec.ts';
import { mergeGuard, mergePermission, venueEnv } from '../../../src/mm/run.ts';
import { MakerSim, report } from '../../../src/mm/sim.ts';
import { SimVenue } from '../../../src/mm/simlib/venue.ts';
import type { CtlIn, MmAction, MmMarket } from '../../../src/mm/types.ts';
import { AgaraVenue } from '../../../src/venue/agara.ts';
import { acctFrame, mkt } from '../helpers.ts';
import { LogBuilder, M1 } from '../sim/synth.ts';
import { COND, ENV, NO, YES, fakeVenue } from './helpers.ts';

type MergeAct = Extract<MmAction, { type: 'merge' }>;
const turns = async (n = 8) => { for (let i = 0; i < n; i++) await new Promise<void>((r) => setImmediate(r)); };
const HASH = '0x' + 'ab'.repeat(32);
const B = 'https://venue.test';

test('write policy: a merge is its own kind, refused by shadow and paper, and by live unless the merge guard lets it go', () => {
  assert.equal(classify('POST', `${B}/trade/v1/portfolio/positions/merge`), 'merge');
  assert.equal(classify('POST', `${B}/trade/v1/portfolio/positions/split`), 'write');
  assert.equal(classify('GET', `${B}/trade/v1/batches/${HASH}`), 'read');
  assert.ok(writePolicy('none')('merge'));
  assert.ok(writePolicy('paper')('merge'));
  assert.equal(writePolicy('live')('merge'), 'merge_not_allowed', 'no merge guard: refused');
  let block: string | null = null;
  const live = writePolicy('live', () => null, () => block);
  assert.equal(live('merge'), null);
  for (const why of ['halted:realized_loss_stop', 'account_blind', 'guard_hold', 'kill_file', 'inhibited:shutdown:SIGTERM']) {
    block = why;
    assert.equal(live('merge'), why);
  }
  assert.equal(live('write'), 'write_not_allowed', 'splits and the rest stay refused');
});

/** The machine view the process's guards read: one managed market, a 60 s quote cutoff; `block` = placeBlock(). */
function machineView(market: MmMarket) {
  const s = { block: null as string | null, market: market as MmMarket | undefined };
  const view = {
    halted: null, guard: 'ok', blind: false, placeBlock: () => s.block,
    st: { mode: 'normal' as const, market: (id: string) => (s.market && id === s.market.id ? s.market : undefined), book: () => ({}), doc: () => ({ quoteCutoffMs: 60_000 }) },
  };
  return { s, view };
}

/** The live executor on the real adapter behind the process's fetch guard; the fake venue answers merges as `merge` says. */
async function liveSetup(reply: { status: number; body: unknown }, batch: unknown = { batch_hash: HASH, status: 'SETTLED', unwound_at: null }) {
  const dir = mkdtempSync(join(tmpdir(), 'mm-merge-'));
  const cfg = join(dir, 'markets.json');
  writeFileSync(cfg, JSON.stringify({ markets: [{ condition_id: COND, slug: 'edge', event_slug: 'edge', family: 'economics_binary' }] }));
  const fake = fakeVenue();
  const calls: { m: string; path: string; body?: string }[] = [];
  const inner = (async (u: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(u instanceof Request ? u.url : u));
    const m = (init?.method ?? 'GET').toUpperCase();
    const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'content-type': status >= 400 ? 'application/problem+json' : 'application/json' } });
    if (url.pathname === '/trade/v1/portfolio/positions/merge') { calls.push({ m, path: url.pathname, body: init?.body as string }); return json(reply.body, reply.status); }
    if (url.pathname.startsWith('/trade/v1/batches/')) { calls.push({ m, path: url.pathname }); return json(batch); }
    return fake.fetch(u, init);
  }) as typeof fetch;
  const results: CtlIn[] = [];
  const events: EventInput[] = [];
  let x!: LiveMmExecutor;
  let req = 0;
  const kill = join(dir, 'KILL');
  const restore0 = installFetch(inner); // before the adapter: it binds the global fetch when it is built
  const venue0 = new AgaraVenue({ env: venueEnv('live', 'sandbox', ENV), marketsFile: cfg, batchIntervalMs: 1 });
  const market = (await venue0.listMarkets())[0]! as MmMarket;
  restore0();
  const { s, view } = machineView(market);
  const execView = { get inhibited() { return x?.inhibited ?? null; }, mergeCheck: (b: string | undefined) => x.mergeCheck(b) };
  const restore = installFetch(loggedFetch({ emit: (e) => events.push(e), nextReqId: () => ++req, inner, guard: writePolicy('live', () => 'no_placements_here', mergeGuard(view as never, execView, kill)) }));
  const venue = new AgaraVenue({ env: venueEnv('live', 'sandbox', ENV), marketsFile: cfg, batchIntervalMs: 1 });
  x = new LiveMmExecutor({
    emit: (e) => { events.push(e); if (e.k === 'in' && e.c === 'ctl') results.push(JSON.parse(e.d)); },
    venue, killFile: kill, orderOf: () => undefined, mergePollMs: 2,
    merges: { merge: (c, sh) => venue.rest.mergePosition(c, sh), batch: (h) => venue.rest.getBatch(h) },
    allowMerge: mergePermission(view as never, execView, kill),
  });
  x.observe({ k: 'in', c: 'ctl', n: 1, t: 1, d: JSON.stringify({ op: 'markets', reqT: 1, markets: [market] }) } as Event);
  const merge = (cid: string, shares = 12): MergeAct => ({ type: 'merge', cid, market: market.id, shares, why: 'idle_pairs' });
  return { x, s, calls, results, events, restore, kill, merge, market };
}

test('live executor: the merge goes through the fetch guard as {condition_id, shares_micro}; accepted, then settled from the batch status', async () => {
  const h = await liveSetup({ status: 201, body: { batch_hash: HASH, status: 'PENDING', as_of: new Date().toISOString() } });
  try {
    h.x.execute(h.merge('m1'));
    await turns(40);
    await new Promise((r) => setTimeout(r, 30));
    await turns(10);
    const mergeCalls = h.calls.filter((c) => c.path.endsWith('/merge'));
    assert.equal(mergeCalls.length, 1);
    assert.deepEqual(JSON.parse(mergeCalls[0]!.body!), { condition_id: COND, shares_micro: '12000000' });
    assert.deepEqual(h.results.filter((c) => c.op === 'merged'), [{ op: 'merged', cid: 'm1', status: 'accepted', batch: HASH }, { op: 'merged', cid: 'm1', status: 'settled' }]);
    assert.ok(h.events.some((e) => e.k === 'req' && e.u.endsWith('/trade/v1/portfolio/positions/merge')), 'the request is logged');
    // a second execute of the same cid is refused, never sent again
    h.x.execute(h.merge('m1'));
    await turns();
    assert.equal(h.calls.filter((c) => c.path.endsWith('/merge')).length, 1);
    assert.deepEqual(h.results.at(-1), { op: 'merged', cid: 'm1', status: 'failed', reason: 'duplicate_cid' });
  } finally { h.restore(); await h.x.stop(); }
});

test('live executor: refused where placements are refused (hold, blind, halted, kill file, market gone, past cutoff) and never sent', async () => {
  const h = await liveSetup({ status: 201, body: { batch_hash: HASH, status: 'PENDING' } });
  try {
    for (const why of ['guard_hold', 'account_blind', 'halted:realized_loss_stop', 'mode_stopped']) {
      h.s.block = why;
      h.x.execute(h.merge(`b-${why}`));
      await turns();
      assert.deepEqual(h.results.at(-1), { op: 'merged', cid: `b-${why}`, status: 'failed', reason: `edge_refused:${why}` });
    }
    h.s.block = null;
    h.s.market = undefined;
    h.x.execute(h.merge('gone'));
    await turns();
    assert.deepEqual(h.results.at(-1), { op: 'merged', cid: 'gone', status: 'failed', reason: 'edge_refused:market_not_managed' });
    h.s.market = { ...h.market, closeAt: Date.now() + 30_000 };
    h.x.execute(h.merge('late'));
    await turns();
    assert.deepEqual(h.results.at(-1), { op: 'merged', cid: 'late', status: 'failed', reason: 'edge_refused:past_quote_cutoff' });
    h.s.market = h.market;
    writeFileSync(h.kill, '');
    h.x.execute(h.merge('k'));
    await turns();
    assert.deepEqual(h.results.at(-1), { op: 'merged', cid: 'k', status: 'failed', reason: 'kill_file' });
    assert.equal(h.calls.filter((c) => c.path.endsWith('/merge')).length, 0, 'nothing reached the venue');
    // the fetch guard alone: a merge body the executor is not carrying out never leaves
    assert.equal(h.x.mergeCheck(JSON.stringify({ condition_id: COND, shares_micro: '1000000' })), 'unknown_merge');
  } finally { h.restore(); await h.x.stop(); }
});

test('live executor: a 4xx refusal is failed (certainly not merged), a 5xx is uncertain, a FAILED batch with unwound_at is failed', async () => {
  const a = await liveSetup({ status: 422, body: { type: 'urn:agara:problem:insufficient-balance', title: 'Insufficient balance', status: 422, code: 'insufficient_balance', request_id: '00000000-0000-4000-8000-0000000000aa', recovery: { strategy: 'none' } } });
  try {
    a.x.execute(a.merge('r'));
    await turns(40);
    const r = a.results.filter((c) => c.op === 'merged');
    assert.equal(r.length, 1);
    assert.equal((r[0] as { status: string }).status, 'failed');
    assert.match(String((r[0] as { reason?: string }).reason), /^422:/);
  } finally { a.restore(); await a.x.stop(); }
  const b = await liveSetup({ status: 502, body: { error: 'bad gateway' } });
  try {
    b.x.execute(b.merge('u'));
    await turns(40);
    assert.equal((b.results.find((c) => c.op === 'merged') as { status: string }).status, 'uncertain');
  } finally { b.restore(); await b.x.stop(); }
  const c = await liveSetup({ status: 201, body: { batch_hash: HASH, status: 'PENDING' } }, { batch_hash: HASH, status: 'FAILED', unwound_at: new Date().toISOString() });
  try {
    c.x.execute(c.merge('f'));
    await turns(40);
    await new Promise((r) => setTimeout(r, 30));
    await turns(10);
    assert.deepEqual(c.results.filter((x) => x.op === 'merged').map((x) => (x as { status: string }).status), ['accepted', 'failed']);
  } finally { c.restore(); await c.x.stop(); }
});

test('paper executor: a merge of pairs beyond what resting SELLs lock becomes cash and a tokens_merged frame; otherwise it fails', async () => {
  const events: EventInput[] = [];
  const later: (() => void)[] = [];
  let id = 0;
  const x = new PaperMmExecutor({ emit: (e) => events.push(e), nextReqId: () => ++id, cash: 100, latencyMs: 1, later: (fn) => void later.push(fn) });
  const run = () => { while (later.length) later.shift()!(); };
  const M: MmMarket = { ...mkt(1), id: COND, yesToken: YES, noToken: NO };
  const ob = (n: number, kind: 'snapshot' | 'delta', bids: number[][], asks: number[][]): Event => ({ n, t: n, k: 'in', c: 'agara-mkt-0', d: JSON.stringify({ op: 'update', channel: 'orderbook', token_id: YES, sequence: n, data: { kind, bids, asks, tick_size: 1, price_scale: 100, size_scale: 100 } }) });
  const place = (cid: string, token: string, side: 'BUY' | 'SELL', price: number, size: number): MmAction => ({ type: 'place', cid, market: COND, token, side, price, size, tif: 'GTC', postOnly: true, tag: 't' });
  const ctl = () => events.filter((e) => e.k === 'in' && e.c === 'ctl').map((e) => JSON.parse((e as { d: string }).d)).filter((c) => c.op === 'merged');
  x.start();
  x.observe({ n: 1, t: 1, k: 'in', c: 'ctl', d: JSON.stringify({ op: 'markets', reqT: 0, markets: [M] }) } as Event);
  x.observe(ob(2, 'snapshot', [[30, 5000]], [[70, 5000]]));
  x.execute({ type: 'merge', cid: 'none', market: COND, shares: 5, why: 't' });
  run();
  assert.deepEqual(ctl().at(-1), { op: 'merged', cid: 'none', status: 'failed', reason: '422:insufficient_balance' });
  x.execute(place('y', YES, 'BUY', 40, 10)); // fills when asks reach 40
  x.execute(place('n', NO, 'BUY', 50, 10)); // YES ask at 50: fills when bids reach 50
  run();
  x.observe(ob(3, 'snapshot', [[55, 5000]], [[40, 5000]]));
  run();
  await turns();
  assert.deepEqual((await x.account()).positions, [{ marketId: COND, yes: 10, no: 10, costYes: 4, costNo: 5 }]);
  x.execute(place('s', NO, 'SELL', 60, 4)); // rests (a YES-space bid at 40) and locks 4 NO
  x.observe(ob(4, 'snapshot', [[30, 5000]], [[70, 5000]]));
  run();
  x.execute({ type: 'merge', cid: 'big', market: COND, shares: 7, why: 't' }); // 10 NO - 4 locked = 6 < 7
  run();
  assert.deepEqual(ctl().at(-1), { op: 'merged', cid: 'big', status: 'failed', reason: '422:insufficient_balance' });
  x.execute({ type: 'merge', cid: 'ok', market: COND, shares: 6, why: 't' });
  run();
  await turns();
  assert.deepEqual(ctl().at(-1), { op: 'merged', cid: 'ok', status: 'accepted' });
  const frame = events.filter((e) => e.k === 'in' && e.c === 'paper-acct' && (e as { d: string }).d.includes('tokens_merged')).map((e) => JSON.parse((e as { d: string }).d).data);
  assert.deepEqual(frame, [{ kind: 'tokens_merged', condition_id: COND, size: 600, size_scale: 100 }]);
  const acct = await x.account();
  assert.deepEqual(acct.positions, [{ marketId: COND, yes: 4, no: 4, costYes: 1.6, costNo: 2 }]);
  assert.ok(Math.abs(acct.cash - (100 - 4 - 5 + 6)) < 1e-9);
});

test('simulator venue: merges free pairs (cash, cost basis, realized at the average cost), refuses locked ones', () => {
  const out: { t: number; e: EventInput }[] = [];
  const M = mkt(1);
  const v = new SimVenue({ latencyMs: 10, jitterMs: 0, seed: 1 }, {
    market: (id) => (id === M.id ? M : undefined),
    byToken: (t) => (t === M.yesToken ? { m: M, outcome: 'YES' } : t === M.noToken ? { m: M, outcome: 'NO' } : undefined),
    foreign: () => ({ bids: [{ price: 45, size: 10 }], asks: [{ price: 55, size: 10 }], ts: 0 }), bookEvent: () => null, fair: () => 0.5,
  }, (t, e) => out.push({ t, e }));
  v.setAccount([{ marketId: M.id, yes: 20, no: 20, costYes: 9, costNo: 9 }], 50);
  v.act({ type: 'place', cid: 's', market: M.id, token: M.noToken, side: 'SELL', price: 56, size: 5, tif: 'GTC', postOnly: true, tag: 't' }, 0);
  v.drain(50);
  v.act({ type: 'merge', cid: 'x', market: M.id, shares: 16, why: 't' }, 100); // 20 NO - 5 locked = 15
  v.act({ type: 'merge', cid: 'y', market: M.id, shares: 15, why: 't' }, 100);
  v.drain(1000);
  const ctl = out.filter((x) => x.e.k === 'in' && x.e.c === 'ctl').map((x) => JSON.parse((x.e as { d: string }).d)).filter((c) => c.op === 'merged');
  assert.deepEqual(ctl, [{ op: 'merged', cid: 'x', status: 'failed', reason: '422:insufficient_balance' }, { op: 'merged', cid: 'y', status: 'accepted' }]);
  assert.deepEqual(v.positions.get(M.id), { marketId: M.id, yes: 5, no: 5, costYes: 2.25, costNo: 2.25 });
  assert.equal(v.cash, 65);
  assert.ok(Math.abs(v.realized.get(M.id)! - 15 * (1 - 0.9)) < 1e-9);
  assert.equal(out.filter((x) => x.e.k === 'in' && x.e.c === 'paper-acct' && (x.e as { d: string }).d.includes('tokens_merged')).length, 1);
});

/** A recorded live log whose account holds 60 pairs in M1, with the merge section switched on and cash binding. */
function pairsLog(merge: boolean): Event[] {
  const b = new LogBuilder().boot({ cash: 100, bids: [[48, 100]], asks: [[52, 100]], maker: { portfolioBuyMultiple: 0.5, ...(merge ? { merge: { enabled: true, quietMs: 5_000, everyMs: 10_000 } } : {}) } });
  const acct = b.events.find((e) => e.k === 'in' && e.c === 'ctl' && (e as { d: string }).d.includes('"op":"account"'))! as Event & { d: string };
  const body = JSON.parse(acct.d);
  body.positions = [{ marketId: M1.id, yes: 60, no: 60, costYes: 28.2, costNo: 28.2 }];
  acct.d = JSON.stringify(body);
  b.timers(30);
  // the recorded process's own merge and its frame: the simulator must not hand them to its machine
  b.ctl({ op: 'merged', cid: 'rec.99', status: 'accepted' });
  b.push({ k: 'in', c: 'agara-acct', d: acctFrame('tokens_merged', { condition_id: M1.id, size: 5000, size_scale: 1000 }) });
  b.timers(120);
  return b.events;
}

test('simulator: the machine merges in a simulated run, both sides stay quoted, and the run is deterministic', () => {
  const sim = new MakerSim({ latencyMs: 20, jitterMs: 20, seed: 3 }).run(pairsLog(true));
  assert.equal(sim.actions.get('merge'), 1);
  assert.equal(sim.venue.counts.get(M1.id)?.merged, 1);
  const p = sim.venue.positions.get(M1.id)!;
  assert.ok(p.yes < 60 && p.yes === p.no, `position ${JSON.stringify(p)}`);
  assert.equal(sim.notes.get('merge_done'), 1);
  const r = sim.result().all;
  assert.equal(r.twoSided, 1, 'two-sided every second');
  assert.equal(report(new MakerSim({ latencyMs: 20, jitterMs: 20, seed: 3 }).run(pairsLog(true))), report(sim));
  const off = new MakerSim({ latencyMs: 20, jitterMs: 20, seed: 3 }).run(pairsLog(false));
  assert.equal(off.actions.get('merge') ?? 0, 0);
  assert.equal(off.venue.positions.get(M1.id)!.yes, 60);
});
