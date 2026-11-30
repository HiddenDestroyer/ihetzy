// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
// Edge regressions: a queued placement is checked again per market right before it leaves (GTD never becomes GTC), a
// signature glued to a label is scrubbed, a document nested too deep is cut, the paper executor's tables stay
// bounded, and the boot event carries the code version. Fake venue and fake fetch only; no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { Event } from '../../../src/core/events.ts';
import { EventLog, readEvents, type EventInput } from '../../../src/core/log.ts';
import type { NewOrder, PlaceResult } from '../../../src/engine/types.ts';
import { DocWatcher, TOO_DEEP, redactDoc } from '../../../src/mm/edge/docs.ts';
import { installFetch, loggedFetch, writePolicy } from '../../../src/mm/edge/fetch.ts';
import { startLoop } from '../../../src/mm/edge/loop.ts';
import { credentialSecrets, scrubText, secretSafeLog } from '../../../src/mm/edge/secrets.ts';
import { LiveMmExecutor, PaperMmExecutor, gtdLeadProblem, type VenueWrites } from '../../../src/mm/exec.ts';
import { MakerMachine } from '../../../src/mm/machine.ts';
import { codeVersion, placementPermission, sendGuard, startMaker, venueEnv, type Running } from '../../../src/mm/run.ts';
import type { CtlIn, MakerProfile, MmAction, MmMarket } from '../../../src/mm/types.ts';
import { AgaraVenue } from '../../../src/venue/agara.ts';
import { bookFrame, makerDoc, mkt, T0 } from '../helpers.ts';
import { COND, ENV, FakeMachine, FakeWs, NO, PROFILE as FAKE_PROFILE, YES, ctls, fakeVenue, layout, until } from './helpers.ts';

type Place = Extract<MmAction, { type: 'place' }>;
const turns = async (n = 8) => { for (let i = 0; i < n; i++) await new Promise<void>((r) => setImmediate(r)); };
const tmp = (p: string) => mkdtempSync(join(tmpdir(), p));
const PROFILE: MakerProfile = {
  name: 'edge-review', fairs: { fair: () => null },
  quoters: [{ name: 'fixed', owns: () => true, quote: () => ({ levels: [{ side: 'bid', price: 40, size: 10 }], need: { min: 0, growth: 0 }, worst: 0, info: {} }) }],
};
const placedRows = (results: CtlIn[]) => results.flatMap((c) => (c.op === 'placed' ? c.results : []));

// ---- Per-market send checks: the real adapter, executor and machine, wired as src/mm/run.ts wires them

/**
 * A live machine on one market closing 90 s from now (quote cutoff 60 s before), the real venue adapter behind the
 * process's fetch guard, and the live executor. Returns the first placement the machine decides (GTD at the close).
 */
async function r2Setup(clockStart: number) {
  const s = { clock: clockStart };
  const dir = tmp('mm-r2-');
  const cfg = join(dir, 'markets.json');
  writeFileSync(cfg, JSON.stringify({ markets: [{ condition_id: COND, slug: 'edge', event_slug: 'edge', family: 'economics_binary', quote_until: new Date(clockStart + 90_000).toISOString() }] }));
  const fake = fakeVenue();
  const results: CtlIn[] = [];
  const events: EventInput[] = [];
  let m!: MakerMachine, x!: LiveMmExecutor;
  let req = 0;
  const kill = join(dir, 'KILL');
  const execView = { get inhibited() { return x?.inhibited ?? null; }, sendCheck: (b: string | undefined) => x.sendCheck(b) };
  const restore = installFetch(loggedFetch({ emit: (e) => events.push(e), nextReqId: () => ++req, inner: fake.fetch, guard: writePolicy('live', sendGuard({ get halted() { return m.halted; }, get st() { return m.st; }, get guard() { return m.guard; }, get blind() { return m.blind; }, placeBlock: () => m.placeBlock() } as never, execView, kill)) }));
  const venue = new AgaraVenue({ env: venueEnv('live', 'sandbox', ENV), marketsFile: cfg, batchIntervalMs: 1 });
  const market = (await venue.listMarkets())[0]! as MmMarket;
  m = new MakerMachine(PROFILE, { cidPrefix: 'edge.' });
  let n = 0;
  const send = (e: EventInput): MmAction[] => m.update({ ...e, n: ++n, t: s.clock } as Event);
  const ctl = (c: CtlIn) => send({ k: 'in', c: 'ctl', d: JSON.stringify(c) });
  const boot = send({ k: 'boot', v: 1, cfg: {} }).find((a) => a.type === 'cancel_all')!;
  ctl({ op: 'doc', name: 'maker', body: makerDoc({ blindMs: 1000, restLagMs: 1, quoteCutoffMs: 60_000 }) });
  ctl({ op: 'cancel_all_done', cid: boot.cid, ok: true });
  ctl({ op: 'markets', reqT: s.clock, markets: [market] });
  send({ k: 'in', c: 'agara-mkt-0', d: bookFrame(YES, [], []) });
  const place = ctl({ op: 'account', reqT: s.clock, cash: 1000, positions: [], orders: [] }).find((a): a is Place => a.type === 'place')!;
  assert.equal(place?.tif, 'GTD');
  x = new LiveMmExecutor({
    emit: (e) => { events.push(e); if (e.k === 'in' && e.c === 'ctl') results.push(JSON.parse(e.d)); },
    venue, killFile: kill, orderOf: (cid) => m.st.own.get(cid), now: () => s.clock,
    allow: placementPermission(m, execView, kill), batchIntervalMs: 1,
  });
  x.observe({ k: 'in', c: 'ctl', n: ++n, t: s.clock, d: JSON.stringify({ op: 'markets', reqT: s.clock, markets: [market] }) } as Event);
  return { s, fake, m, x, send, ctl, place, market, results, events, restore, batches: () => fake.calls.filter((c) => c.path === '/order/v1/orders/signed/batch') };
}

/** Apply one restriction to the machine (synchronously). */
function restrict(h: Awaited<ReturnType<typeof r2Setup>>, kind: 'cutoff' | 'removed' | 'book_blind', start: number): void {
  if (kind === 'cutoff') {
    h.s.clock = start + 31_000; // the quote cutoff is +30 s; GTD would now have only 59 s lead
    h.ctl({ op: 'account', reqT: h.s.clock, cash: 1000, positions: [], orders: [] });
    h.send({ k: 'timer' });
    assert.equal(h.m.blind, false, 'account fresh at the cutoff');
  } else if (kind === 'removed') {
    h.ctl({ op: 'markets', reqT: h.s.clock, markets: [] });
  } else {
    h.send({ k: 'close', c: 'agara-mkt-0', code: 1006, why: 'offline gap' });
    h.s.clock += 2001;
    h.ctl({ op: 'account', reqT: h.s.clock, cash: 1000, positions: [], orders: [] });
    h.send({ k: 'timer' });
    assert.equal(h.m.blind, false, 'account fresh; only the market book is blind');
  }
}

for (const kind of ['cutoff', 'removed', 'book_blind'] as const) {
  test(`a placement already in the adapter's hands is refused at the fetch guard after ${kind}; reported not placed`, async () => {
    const realNow = Date.now;
    const start = Date.now();
    let h: Awaited<ReturnType<typeof r2Setup>> | undefined;
    Date.now = () => h?.s.clock ?? start;
    try {
      h = await r2Setup(start);
      h.x.execute(h.place); // handed over at once (the slot is due); the adapter paces and signs before its request
      assert.equal(h.x.inFlight(), 1);
      restrict(h, kind, start);
      await turns();
      assert.equal(h.batches().length, 0, 'no placement request left after the market stopped being placeable');
      const refusedReq = h.events.find((e) => e.k === 'res' && e.s === 0 && /^refused: /.test(e.d ?? ''));
      assert.ok(refusedReq, 'the fetch guard refused it');
      const rows = placedRows(h.results);
      assert.deepEqual(rows.map((r) => [r.cid, r.ok, !!r.uncertain]), [[h.place.cid, false, false]], 'placed ok:false, certainly not sent');
      await turns();
      assert.equal(h.x.inFlight(), 0);
    } finally { h?.restore(); Date.now = realNow; }
  });

  test(`a placement waiting for its pacer slot is refused at the hand-over after ${kind}; the others still go`, async () => {
    const realNow = Date.now;
    const start = Date.now();
    let h: Awaited<ReturnType<typeof r2Setup>> | undefined;
    Date.now = () => h?.s.clock ?? start;
    try {
      h = await r2Setup(start);
      // a first placement takes the slot and is answered; the second waits for the next slot
      const first: Place = { ...h.place, cid: 'edge.first', price: 30 };
      h.x.execute(first);
      await until(() => placedRows(h!.results).length === 1);
      h.x.execute(h.place);
      assert.equal(h.x.inFlight(), 1, 'waiting in the executor, not in the adapter');
      restrict(h, kind, start);
      h.s.clock += 5; // the slot is due
      await until(() => placedRows(h!.results).length === 2);
      assert.equal(h.batches().length, 1, 'only the first placement left');
      const row = placedRows(h.results)[1]!;
      assert.equal(row.cid, h.place.cid);
      assert.equal(row.ok, false);
      assert.ok(!row.uncertain);
      assert.match(row.reason!, kind === 'cutoff' ? /past_quote_cutoff|gtd_lead_too_short/ : kind === 'removed' ? /market_not_managed/ : /book_unknown/);
      assert.equal(h.x.inFlight(), 0);
    } finally { h?.restore(); Date.now = realNow; }
  });
}

test('a GTD placement whose lead is too short for the adapter to sign GTD is refused, never sent as GTC', async () => {
  const realNow = Date.now;
  const start = Date.now();
  let h: Awaited<ReturnType<typeof r2Setup>> | undefined;
  Date.now = () => h?.s.clock ?? start;
  try {
    h = await r2Setup(start);
    // a maker document whose cutoff would still allow the order: only the GTD lead stops it
    h.ctl({ op: 'doc', name: 'maker', body: makerDoc({ blindMs: 1000, restLagMs: 1, quoteCutoffMs: 1_000 }) });
    h.s.clock = start + 31_000; // 59 s to the close: the adapter would sign GTC
    h.ctl({ op: 'account', reqT: h.s.clock, cash: 1000, positions: [], orders: [] });
    h.x.execute(h.place);
    await until(() => placedRows(h!.results).length === 1);
    assert.equal(h.batches().length, 0);
    assert.match(placedRows(h.results)[0]!.reason!, /gtd_lead_too_short/);
  } finally { h?.restore(); Date.now = realNow; }
});

test('the GTD lead and expiry rule; the send check refuses a body that would turn GTD into GTC or change the expiry', async () => {
  const M = mkt('g', { closeAt: T0 + 3_600_000 });
  const a: Place = { type: 'place', cid: 'g1', market: M.id, token: M.yesToken, side: 'BUY', price: 40, size: 10, tif: 'GTD', expiresAt: M.closeAt!, postOnly: true, tag: 't' };
  assert.equal(gtdLeadProblem(a, M, T0, 5), null);
  assert.equal(gtdLeadProblem(a, M, M.closeAt! - 64_000, 5), 'gtd_lead_too_short');
  assert.equal(gtdLeadProblem(a, M, M.closeAt! - 60_000, 0), null, 'exactly the adapter\'s 60 s');
  assert.equal(gtdLeadProblem(a, M, M.closeAt! - 59_000, 0), 'gtd_lead_too_short');
  assert.equal(gtdLeadProblem(a, { ...M, closeAt: M.closeAt! + 1000 }, T0, 5), 'gtd_expiry_changed');
  assert.equal(gtdLeadProblem({ ...a, expiresAt: undefined }, M, T0, 5), 'gtd_without_expiry');
  assert.equal(gtdLeadProblem({ ...a, tif: 'GTC', expiresAt: undefined }, { ...M, closeAt: null }, T0, 5), null);

  let body = '';
  let verdict: string | null = 'unset';
  const venue: VenueWrites = {
    place: async (_os: NewOrder[]): Promise<PlaceResult[]> => { verdict = x.sendCheck(body); return [{ ok: true, id: 'o1' }]; },
    cancel: async (ids) => ids, cancelAll: async () => {}, listOpenOrders: async () => [],
  };
  const x = new LiveMmExecutor({ emit: () => {}, venue, killFile: '/nonexistent/KILL', orderOf: () => undefined, now: () => T0 });
  x.observe({ k: 'in', c: 'ctl', n: 1, t: T0, d: JSON.stringify({ op: 'markets', reqT: T0, markets: [M] }) } as Event);
  const order = (over: Record<string, unknown>) => JSON.stringify({ orders: [{ token_id: M.yesToken, side: 'BUY', price_micro: '400000', shares_micro: '10000000', time_in_force: 'GTD', expiration_unix_seconds: Math.floor(M.closeAt! / 1000), ...over }] });
  const run = async (b: string, cid: string) => { body = b; x.execute({ ...a, cid }); await turns(); return verdict; };
  assert.equal(await run(order({}), 'ok1'), null, 'the decided GTD with its expiry passes');
  assert.match(String(await run(order({ time_in_force: 'GTC', expiration_unix_seconds: undefined }), 'gtc')), /^gtd_not_kept/);
  assert.match(String(await run(order({ expiration_unix_seconds: Math.floor(M.closeAt! / 1000) + 60 }), 'exp')), /^gtd_not_kept/);
  assert.equal(await run(order({ price_micro: '410000' }), 'other'), 'unknown_placement', 'an order the executor did not hand over');
  assert.equal(await run('not json', 'bad'), 'unreadable_placement');
  assert.equal(x.sendCheck(order({})), 'unknown_placement', 'nothing handed over now');
});

test('placementPermission fails closed without the machine\'s market reads; cancels always pass the guard', () => {
  const ex = { inhibited: null as string | null };
  const M = mkt('p', { closeAt: T0 + 3_600_000 });
  const a: Place = { type: 'place', cid: 'p1', market: M.id, token: M.yesToken, side: 'BUY', price: 40, size: 10, tif: 'GTD', expiresAt: M.closeAt!, postOnly: true, tag: 't' };
  const bare = { halted: null, st: { mode: 'normal' as const }, blind: false, guard: 'ok' };
  assert.equal(placementPermission(bare as never, ex, '/nonexistent/KILL')(a, T0), 'no_market_view');
  let book: unknown = { bids: [], asks: [], ts: 0 };
  let doc: unknown = { quoteCutoffMs: 600_000 };
  const full = { ...bare, st: { mode: 'normal' as const, market: (id: string) => (id === M.id ? M : undefined), book: () => book, doc: () => doc } };
  const allow = placementPermission(full as never, ex, '/nonexistent/KILL');
  assert.equal(allow(a, T0), null);
  assert.equal(allow({ ...a, market: '0xother' }, T0), 'market_not_managed');
  assert.equal(allow({ ...a, token: 'zz' }, T0), 'token_not_in_market');
  assert.equal(allow(a, M.closeAt! - 600_000), 'past_quote_cutoff');
  assert.equal(allow({ ...a, expiresAt: M.closeAt! + 1 }, T0), 'gtd_expiry_changed');
  book = null; assert.equal(allow(a, T0), 'book_unknown');
  book = {}; doc = undefined; assert.equal(allow(a, T0), 'no_quote_cutoff');
  ex.inhibited = 'shutdown'; assert.equal(allow(a, T0), 'inhibited:shutdown');
  const policy = writePolicy('live', sendGuard(full as never, { inhibited: null, sendCheck: () => 'nope' }, '/nonexistent/KILL'));
  assert.equal(policy('cancel'), null, 'cancels and cancel-all always pass');
  assert.equal(policy('place', 'POST', 'u', '{}'), 'nope');
});

test('control: 33 placements leave as 32+1 correctly signed GTD batches through the per-order send check', async () => {
  const dir = tmp('mm-r2-batch-');
  const cfg = join(dir, 'markets.json');
  const deadline = Date.now() + 3_600_000;
  writeFileSync(cfg, JSON.stringify({ markets: [{ condition_id: COND, slug: 'batch', event_slug: 'batch', family: 'economics_binary', quote_until: new Date(deadline).toISOString() }] }));
  const fake = fakeVenue();
  let req = 0;
  let x!: LiveMmExecutor;
  const restore = installFetch(loggedFetch({ emit: () => {}, nextReqId: () => ++req, inner: fake.fetch, guard: writePolicy('live', (b) => x.sendCheck(b)) }));
  try {
    const venue = new AgaraVenue({ env: venueEnv('live', 'sandbox', ENV), marketsFile: cfg, batchIntervalMs: 5 });
    const market = (await venue.listMarkets())[0]!;
    const results: CtlIn[] = [];
    x = new LiveMmExecutor({ emit: (e) => { if (e.k === 'in') results.push(JSON.parse(e.d)); }, venue, killFile: join(dir, 'KILL'), orderOf: () => undefined, batchIntervalMs: 5 });
    x.observe({ k: 'in', c: 'ctl', n: 1, t: Date.now(), d: JSON.stringify({ op: 'markets', reqT: Date.now(), markets: [market] }) } as Event);
    for (let i = 0; i < 33; i++) x.execute({ type: 'place', cid: `batch.${i}`, market: COND, token: i % 2 ? NO : YES, side: 'BUY', price: 40, size: 10, tif: 'GTD', expiresAt: deadline, postOnly: true, tag: 'test' });
    await until(() => x.inFlight() === 0, 2_000);
    await turns();
    const batches = fake.calls.filter((c) => c.path === '/order/v1/orders/signed/batch').map((c) => JSON.parse(c.body!).orders);
    assert.deepEqual(batches.map((b) => b.length), [32, 1]);
    for (const order of batches.flat()) {
      assert.equal(order.time_in_force, 'GTD');
      assert.equal(order.expiration_unix_seconds, Math.floor(deadline / 1000));
      assert.equal(order.post_only, true);
      assert.match(order.signature, /^0x[0-9a-fA-F]{130}$/);
    }
    const rows = placedRows(results);
    assert.equal(rows.length, 33);
    assert.equal(new Set(rows.map((r) => r.oid)).size, 33);
    assert.ok(rows.every((r) => r.ok));
    x.inhibit('shutdown');
    let clock = x.lastPlaceAt();
    assert.equal(await x.confirmFlat({ restLagMs: 35000, confirmGapMs: 5000, now: () => clock, sleep: async (ms) => { clock += ms; } }), true);
    assert.equal(fake.open.length, 0);
  } finally { restore(); }
});

test('waiting placements are refused at inhibit (never sent) and stop() waits for the cancels still on their way', async () => {
  const M = mkt('w');
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const log: string[] = [];
  const venue: VenueWrites = {
    place: async (os) => { log.push('place'); return os.map(() => ({ ok: true, id: `o${log.length}` })); },
    cancel: async (ids) => { await gate; log.push(`cancel ${ids}`); return ids; },
    cancelAll: async () => {}, listOpenOrders: async () => [],
  };
  const results: CtlIn[] = [];
  let clock = T0;
  const x = new LiveMmExecutor({ emit: (e) => { if (e.k === 'in') results.push(JSON.parse(e.d)); }, venue, killFile: '/nonexistent/KILL', orderOf: () => undefined, now: () => clock, batchIntervalMs: 1000 });
  x.observe({ k: 'in', c: 'ctl', n: 1, t: T0, d: JSON.stringify({ op: 'markets', reqT: T0, markets: [M] }) } as Event);
  const p = (cid: string): Place => ({ type: 'place', cid, market: M.id, token: M.yesToken, side: 'BUY', price: 40, size: 10, tif: 'GTC', postOnly: true, tag: 't' });
  x.execute(p('a'));
  await turns();
  x.execute(p('b')); // the slot is not due for another second
  assert.equal(x.inFlight(), 1);
  x.inhibit('shutdown');
  assert.equal(x.inFlight(), 0);
  assert.deepEqual(results.filter((c) => c.op === 'refused'), [{ op: 'refused', cid: 'b', why: 'inhibited:shutdown' }]);
  clock += 5_000;
  await turns();
  assert.deepEqual(log, ['place'], 'b never reached the adapter');
  x.execute({ type: 'cancel', cid: 'a' });
  await turns(2);
  let stopped = false;
  const s = x.stop().then(() => { stopped = true; });
  await turns(4);
  assert.equal(stopped, false, 'stop waits for the cancel in flight');
  release();
  await s;
  assert.ok(log.includes('cancel o1'));
});

// ---- labelled signatures

test('a signature glued to a label is scrubbed from the event log; hashes, longer hex blobs and amounts are kept', async () => {
  const dir = tmp('mm-r6-');
  const signature = `0x${'cd'.repeat(65)}`;
  const raw = new EventLog(join(dir, 'events'));
  const safe = secretSafeLog(raw, credentialSecrets(ENV));
  safe.append({ k: 'res', id: 1, s: 400, ms: 1, d: JSON.stringify({ error: `order_signature${signature}` }) });
  await raw.close();
  const text = JSON.stringify([...readEvents(join(dir, 'events'))]);
  assert.ok(!text.includes(signature) && !text.includes('cd'.repeat(65)), 'the labelled signature is gone');

  const s = (x: string) => scrubText(x, []);
  for (const glued of [`order_signature${signature}`, `sig${signature}z`, `${signature}_tail`, `x0x${'Ab'.repeat(65)}`]) assert.ok(!s(glued).includes(glued.match(/0x[0-9a-fA-F]{130}/)![0]), glued.slice(0, 20));
  const hash32 = `0x${'ab'.repeat(32)}`, hash64 = `0x${'ef'.repeat(64)}`, longer = `0x${'12'.repeat(66)}`, longer2 = `0x${'3'.repeat(131)}`;
  for (const keep of [hash32, `tx_hash${hash32}`, hash64, `order_hash${hash64}`, longer, `blob${longer2}`, 'amount 1234567890123456789 micro', 'price_micro":"400000"'])
    assert.equal(s(keep), keep, `kept: ${keep.slice(0, 24)}`);
  assert.equal(s(`a ${signature} b`), 'a [REDACTED] b');
});

// ---- deep documents

test('a credential under 67 nested objects never reaches the event log; the deep part is replaced and warned about', async () => {
  const dir = tmp('mm-r7-');
  const canary = 'MM_DEEP_DOCUMENT_CANARY';
  let nested: unknown = { api_key: canary, harmless: canary };
  for (let i = 0; i < 67; i++) nested = { child: nested };
  for (const name of ['maker', 'fairs', 'markets']) writeFileSync(join(dir, `${name}.json`), JSON.stringify(name === 'fairs' ? nested : { markets: [{ yes_token_id: '123', tokenId: '456', api_key: 'k' }] }));
  const raw = new EventLog(join(dir, 'events'));
  const loop = startLoop({ log: secretSafeLog(raw, credentialSecrets(ENV)), machine: { update: () => [], drainNotes: () => [] } as never, dispatch: () => {}, note: () => {} });
  const warned: string[] = [];
  const watcher = new DocWatcher({ dir, ctl: loop.ctl, warn: (ev) => warned.push(ev) });
  assert.deepEqual(watcher.check(), []);
  await raw.close();
  const text = JSON.stringify([...readEvents(join(dir, 'events'))]);
  assert.ok(!text.includes(canary), 'nothing below the depth limit is passed on');
  assert.ok(text.includes('nested too deep'));
  assert.deepEqual(warned, ['doc_too_deep']);
  assert.ok(text.includes('123') && text.includes('456'), 'token ids of an ordinary document stay');
  // deep arrays too, and an ordinary document is unchanged
  let arr: unknown = ['secret-in-array'];
  for (let i = 0; i < 70; i++) arr = [arr];
  assert.ok(!JSON.stringify(redactDoc(arr)).includes('secret-in-array'));
  const ok = { a: [1, { b: 'x', yes_token_id: '9' }], n: null, password: 'p' };
  assert.deepEqual(redactDoc(ok), { a: [1, { b: 'x', yes_token_id: '9' }], n: null, password: '[REDACTED]' });
  let edge: unknown = { v: 'kept' };
  for (let i = 0; i < 64; i++) edge = { c: edge };
  assert.ok(JSON.stringify(redactDoc(edge)).includes('kept'), '64 levels are still passed on');
  assert.ok(JSON.stringify(redactDoc({ c: edge })).includes(TOO_DEEP));
});

// ---- paper executor tables

test('paper executor: finished orders and used liquidity are bounded', async () => {
  const M = mkt('p', { closeAt: null });
  const results: CtlIn[] = [];
  let id = 0;
  const x = new PaperMmExecutor({ emit: (e) => { if (e.k === 'in' && e.c === 'ctl') results.push(JSON.parse(e.d)); }, nextReqId: () => ++id, cash: 1000, later: (fn) => fn(), maxFinished: 50 });
  x.observe({ k: 'in', c: 'ctl', n: 1, t: T0, d: JSON.stringify({ op: 'markets', reqT: T0, markets: [M] }) } as Event);
  let n = 1;
  const book = (bids: [number, number][], asks: [number, number][], kind: 'snapshot' | 'delta' = 'snapshot') => x.observe({ k: 'in', c: 'agara-mkt-0', n: ++n, t: T0, d: bookFrame(M.yesToken, bids, asks, n, kind) } as Event);
  book([[30, 100]], [[60, 100]]);
  const p = (cid: string, price = 40): Place => ({ type: 'place', cid, market: M.id, token: M.yesToken, side: 'BUY', price, size: 10, tif: 'GTC', postOnly: true, tag: 't' });
  for (let i = 0; i < 200; i++) { x.execute(p(`c${i}`)); x.execute({ type: 'cancel', cid: `c${i}` }); }
  assert.deepEqual(x.tables(), { orders: 0, finished: 50, used: 0 });
  x.execute(p('c199'));
  assert.ok(results.some((c) => c.op === 'refused' && c.cid === 'c199' && c.why === 'duplicate_cid'), 'a recent duplicate is still refused');
  // a resting bid at 40 trades against a new ask at 40 (5 shown): that liquidity is used until the level changes
  x.execute(p('fill'));
  book([], [[40, 5]], 'delta');
  await turns();
  assert.equal(x.tables().used, 1);
  book([], [[40, 0]], 'delta');
  assert.equal(x.tables().used, 0, 'the level went: its entry goes too');
  book([], [[40, 5]], 'delta');
  await turns();
  assert.equal(x.tables().used, 1);
  book([[30, 100]], [[60, 100]]); // a snapshot without that level
  assert.equal(x.tables().used, 0);
  assert.ok((await x.account()).positions.some((q) => q.yes === 10), 'both pieces of liquidity filled the order');
});

// ---- code version in the boot event

test('code version: git checkout, else VERSION next to package.json, else unknown; the boot event carries it', async () => {
  const repo = resolve(import.meta.dirname, '../../..');
  if (existsSync(join(repo, '.git'))) assert.equal(codeVersion(repo), execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim());
  const shipped = tmp('mm-ver-');
  assert.equal(codeVersion(shipped), 'unknown');
  writeFileSync(join(shipped, 'VERSION'), 'abc1234\n');
  assert.equal(codeVersion(shipped), 'abc1234');
  writeFileSync(join(shipped, 'VERSION'), 'not a version; rm -rf\n');
  assert.equal(codeVersion(shipped), 'unknown');

  const L = layout();
  FakeWs.all = [];
  let m: FakeMachine | null = null;
  const r = (await startMaker({ cfg: L.cfg, configPath: 'test/mm.json', live: false }, {
    env: ENV, WebSocket: FakeWs as never, fetch: fakeVenue().fetch, profile: FAKE_PROFILE, machine: (pr, c) => (m = new FakeMachine(pr, c)), pnlOpen: { tries: 0, waitMs: 0 },
  })) as Running;
  try {
    await until(() => ctls(m!.seen).some((c) => c.op === 'account'));
    const boot = m!.seen[0] as Extract<Event, { k: 'boot' }>;
    assert.equal(boot.k, 'boot');
    assert.equal((boot.cfg as { code?: string }).code, codeVersion());
  } finally { assert.equal(await r.stop('test'), 0); }
});

