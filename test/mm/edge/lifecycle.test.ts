// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
// Order lifecycle on the actual executor / adapter / fetch guard / process: placement deadlines, HTTP refusals after
// a restriction, the loss-stop latch at restart, --cancel-only, the process lock and event-end discovery. In-memory
// fetch and WebSocket doubles only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs, { mkdtempSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Event } from '../../../src/core/events.ts';
import type { EventInput } from '../../../src/core/log.ts';
import { MakerReplay } from '../../../src/core/machines/maker.ts';
import { replay } from '../../../src/core/replay.ts';
import { AgaraVenue } from '../../../src/venue/agara.ts';
import { LiveMmExecutor } from '../../../src/mm/exec.ts';
import { MakerMachine } from '../../../src/mm/machine.ts';
import { installFetch, loggedFetch, writePolicy } from '../../../src/mm/edge/fetch.ts';
import { cancelOnly, placementPermission, sendGuard, startMaker, takeLock, venueEnv } from '../../../src/mm/run.ts';
import { openTrip, readLedger } from '../../../src/ops/pnl.ts';
import { acquirePidLock } from '../../../src/ops/statefile.ts';
import type { CtlIn, MakerProfile, MmAction, MmMarket, MmOrder } from '../../../src/mm/types.ts';
import { bookFrame, makerDoc } from '../helpers.ts';
import { COND, ENV, FakeMachine, FakeWs, PROFILE, YES, fakeVenue, layout } from './helpers.ts';

const turns = async (n = 4) => { for (let i = 0; i < n; i++) await new Promise<void>((r) => setImmediate(r)); };
const until = async (cond: () => boolean) => { for (const end = performance.now() + 4000; !cond(); await new Promise((r) => setTimeout(r, 5))) if (performance.now() > end) throw new Error('wall-clock fixture timeout'); };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
type Place = Extract<MmAction, { type: 'place' }>;
const placed = (cs: CtlIn[]) => cs.flatMap((c) => (c.op === 'placed' ? c.results : []));

test('a placement queued behind 32 slow hash lookups is refused, never sent at decision +320 s', async () => {
  const realNow = Date.now;
  const start = realNow();
  let clock = start;
  Date.now = () => clock;
  const dir = mkdtempSync(join(tmpdir(), 'r3-late-handover-'));
  writeFileSync(join(dir, 'markets.json'), JSON.stringify({ markets: [{ condition_id: COND, slug: 'late', event_slug: 'late', family: 'economics_binary', quote_until: new Date(start + 3_600_000).toISOString() }] }));
  const fake = fakeVenue();
  const sends: { at: number; n: number }[] = [];
  let lookups = 0;
  let releaseLookup!: () => void;
  const lookupGate = new Promise<void>((r) => { releaseLookup = r; });
  const inner = (async (u, init) => {
    const path = new URL(String(u)).pathname;
    if (path === '/order/v1/orders/signed/batch') {
      const n = JSON.parse(String(init!.body)).orders.length;
      sends.push({ at: clock, n });
      if (sends.length === 1) return json({ results: [] });
    }
    if (path.startsWith('/order/v1/orders/by-hash/')) {
      ++lookups;
      if (lookups === 1) await lookupGate;
      await turns(1);
      clock += 10_000; // the REST client's default 10 s deadline, modelled
      throw new DOMException('synthetic request deadline', 'TimeoutError');
    }
    return fake.fetch(u, init);
  }) as typeof fetch;
  let x!: LiveMmExecutor;
  let market!: MmMarket;
  const results: CtlIn[] = [];
  const view = { halted: null, guard: 'ok', blind: false, st: { mode: 'normal', market: (id: string) => (id === market?.id ? market : undefined), book: () => ({}), doc: () => ({ quoteCutoffMs: 60_000 }) } } as const;
  let req = 0;
  const kill = join(dir, 'KILL');
  const execView = { get inhibited() { return x?.inhibited ?? null; }, sendCheck: (b: string | undefined) => x.sendCheck(b) };
  const restore = installFetch(loggedFetch({ inner, emit: () => {}, nextReqId: () => ++req, guard: writePolicy('live', sendGuard(view, execView, kill)) }));
  try {
    const venue = new AgaraVenue({ env: venueEnv('live', 'sandbox', ENV), marketsFile: join(dir, 'markets.json'), batchIntervalMs: 1 });
    market = (await venue.listMarkets())[0]! as MmMarket;
    const known: MmOrder = { cid: 'known', oid: 'known-oid', marketId: market.id, token: market.yesToken, outcome: 'YES', side: 'BUY', price: 20, size: 10, remaining: 10, state: 'live', sentT: start, placedAt: start, tag: 'test' };
    x = new LiveMmExecutor({ venue, now: () => clock, emit: (e) => { if (e.k === 'in' && e.c === 'ctl') results.push(JSON.parse(e.d)); }, orderOf: (cid) => (cid === 'known' ? known : undefined), killFile: kill, allow: placementPermission(view, execView, kill), batchIntervalMs: 1 });
    x.observe({ k: 'in', c: 'ctl', n: 1, t: start, d: JSON.stringify({ op: 'markets', reqT: start, markets: [market] }) });
    for (let i = 0; i < 33; i++) x.execute({ type: 'place', cid: `late.${i}`, market: market.id, token: market.yesToken, side: 'BUY', price: 40, size: 10, tif: 'GTD', expiresAt: market.closeAt!, postOnly: true, tag: 'test' });
    await until(() => lookups >= 1);
    x.execute({ type: 'cancel', cid: 'known' });
    x.execute({ type: 'cancel_all', cid: 'sweep', why: 'control' });
    await until(() => results.some((c) => c.op === 'cancel_all_done' && c.ok) && results.some((c) => c.op === 'cancelled' && c.results.some((r) => r.cid === 'known' && r.gone)));
    assert.equal(x.inFlight(), 33, 'cancels complete while the first placement batch is still resolving');
    releaseLookup();
    await until(() => placed(results).length === 33);
    assert.equal(lookups, 32);
    assert.deepEqual(sends.map((s) => s.n), [32], 'the 33rd never reaches HTTP');
    assert.equal(x.inFlight(), 0);
    assert.equal(placed(results).filter((r) => r.uncertain).length, 32);
    const late = placed(results).find((r) => r.cid === 'late.32')!;
    assert.equal(late.ok, false, 'a placement past its deadline is refused before hand-over');
    assert.ok(!late.uncertain, 'certainly never sent');
    assert.match(late.reason!, /^edge_refused:stale:/);
    x.inhibit('test done');
    await x.stop();
  } finally { restore(); Date.now = realNow; }
});

test('the fetch guard refuses a handed placement older than the deadline plus the send grace', async () => {
  let clock = 1_000_000;
  const dir = mkdtempSync(join(tmpdir(), 'r3-send-stale-'));
  const market: MmMarket = { id: COND, slug: 's', title: 's', family: 'e', eventSlug: 'e', yesToken: YES, noToken: '2222', priceScale: 100, minTick: 1, maxTick: 99, sizeStep: 1, minNotional: 0.1, closeAt: null, lp: null };
  let release!: (r: { ok: boolean; id?: string }[]) => void;
  const venue = { place: () => new Promise<{ ok: boolean; id?: string }[]>((r) => { release = r; }), cancel: async () => [], cancelAll: async () => {}, listOpenOrders: async () => [] };
  const x = new LiveMmExecutor({ venue, now: () => clock, emit: () => {}, orderOf: () => undefined, killFile: join(dir, 'KILL'), placeDeadlineMs: 30_000, sendGraceMs: 10_000 });
  x.observe({ k: 'in', c: 'ctl', n: 1, t: clock, d: JSON.stringify({ op: 'markets', reqT: clock, markets: [market] }) });
  x.execute({ type: 'place', cid: 'a', market: COND, token: YES, side: 'BUY', price: 40, size: 10, tif: 'GTC', postOnly: true, tag: 't' });
  await turns(2);
  const body = JSON.stringify({ orders: [{ token_id: YES, side: 'BUY', price_micro: '400000', shares_micro: '10000000' }] });
  assert.equal(x.sendCheck(body), null);
  clock += 40_001;
  assert.equal(x.sendCheck(body), 'stale:a');
  release([{ ok: false }]);
  x.inhibit('done'); await x.stop();
});

const FIXED: MakerProfile = { name: 'refusal-review', fairs: { fair: () => null }, quoters: [{ name: 'fixed', owns: () => true, quote: () => ({ levels: [{ side: 'bid', price: 40, size: 10 }], need: { min: 0, growth: 0 }, worst: 0, info: {} }) }] };

for (const restriction of ['cutoff', 'removed', 'book_blind'] as const) test(`control: an HTTP refusal after ${restriction} reaches the real machine; no phantom resting order or blocked cancel`, async () => {
  const realNow = Date.now;
  const start = realNow();
  let clock = start;
  Date.now = () => clock;
  const dir = mkdtempSync(join(tmpdir(), 'r3-refusal-'));
  writeFileSync(join(dir, 'markets.json'), JSON.stringify({ markets: [{ condition_id: COND, slug: 'refusal', event_slug: 'refusal', family: 'economics_binary', quote_until: new Date(start + 90_000).toISOString() }] }));
  const fake = fakeVenue();
  let m!: MakerMachine, x!: LiveMmExecutor, n = 0;
  const results: CtlIn[] = [];
  const kill = join(dir, 'KILL');
  const execView = { get inhibited() { return x?.inhibited ?? null; }, sendCheck: (b: string | undefined) => x.sendCheck(b) };
  const view = { get halted() { return m.halted; }, get st() { return m.st; }, get guard() { return m.guard; }, get blind() { return m.blind; }, placeBlock: () => m.placeBlock() };
  let req = 0;
  const restore = installFetch(loggedFetch({ inner: fake.fetch, emit: () => {}, nextReqId: () => ++req, guard: writePolicy('live', sendGuard(view, execView, kill)) }));
  try {
    const venue = new AgaraVenue({ env: venueEnv('live', 'sandbox', ENV), marketsFile: join(dir, 'markets.json'), batchIntervalMs: 1 });
    const market = (await venue.listMarkets())[0]! as MmMarket;
    m = new MakerMachine(FIXED, { cidPrefix: 'refusal.' });
    const send = (e: EventInput) => { const acts = m.update({ ...e, t: clock, n: ++n } as Event); m.drainNotes(); return acts; };
    const ctl = (c: CtlIn) => send({ k: 'in', c: 'ctl', d: JSON.stringify(c) });
    const boot = send({ k: 'boot', v: 1, cfg: {} }).find((a) => a.type === 'cancel_all')!;
    ctl({ op: 'doc', name: 'maker', body: makerDoc({ blindMs: 1000, restLagMs: 1, quoteCutoffMs: 60_000 }) });
    ctl({ op: 'cancel_all_done', cid: boot.cid, ok: true });
    ctl({ op: 'markets', reqT: clock, markets: [market] });
    send({ k: 'in', c: 'agara-mkt-0', d: bookFrame(YES, [], []) });
    const first = ctl({ op: 'account', reqT: clock, cash: 1000, positions: [], orders: [] }).find((a): a is Place => a.type === 'place')!;
    x = new LiveMmExecutor({ venue, killFile: kill, now: () => clock, orderOf: (cid) => m.st.own.get(cid), allow: placementPermission(view, execView, kill), batchIntervalMs: 1, emit: (e) => { if (e.k === 'in' && e.c === 'ctl') { results.push(JSON.parse(e.d)); for (const a of send(e)) x.execute(a); } } });
    x.observe({ k: 'in', c: 'ctl', n: ++n, t: clock, d: JSON.stringify({ op: 'markets', reqT: clock, markets: [market] }) });
    x.execute(first);
    if (restriction === 'removed') for (const a of ctl({ op: 'markets', reqT: clock, markets: [] })) x.execute(a);
    else if (restriction === 'cutoff') { clock += 31_000; ctl({ op: 'account', reqT: clock, cash: 1000, positions: [], orders: [] }); for (const a of send({ k: 'timer' })) x.execute(a); }
    else { send({ k: 'close', c: 'agara-mkt-0', code: 1006, why: 'synthetic' }); clock += 2001; ctl({ op: 'account', reqT: clock, cash: 1000, positions: [], orders: [] }); for (const a of send({ k: 'timer' })) x.execute(a); }
    x.execute({ type: 'cancel', cid: first.cid });
    await until(() => results.some((c) => c.op === 'cancelled' && c.results.some((r) => r.cid === first.cid && r.gone)));
    assert.deepEqual(placed(results).map((r) => [r.cid, r.ok, !!r.uncertain]), [[first.cid, false, false]]);
    assert.equal(m.st.own.size, 0);
    assert.equal(x.inFlight(), 0);
    assert.equal(fake.calls.filter((c) => c.path === '/order/v1/orders/signed/batch').length, 0);
    x.inhibit('test done'); await x.stop();
  } finally { restore(); Date.now = realNow; }
});

test('control: a bootless timer slice fails loudly before pretending to replay', () => {
  assert.throws(() => replay([{ k: 'timer', n: 2, t: 1794910000000 }] as Event[], new MakerReplay()), /boot|bootstrap/i);
});

test('an open loss-stop latch refuses the restart but sweeps orders left after an unconfirmed stop; the latch stays', async () => {
  const L = layout({ executor: 'live', pnlEveryMs: 20 });
  const fake = fakeVenue();
  const boot = (extra = {}) => startMaker({ cfg: L.cfg, configPath: 'offline', live: true }, { env: ENV, WebSocket: FakeWs as never, fetch: fake.fetch, profile: PROFILE, machine: (p, c) => new FakeMachine(p, c), pnlOpen: { tries: 0, waitMs: 0 }, sleep: async () => {}, ...extra });
  const first = await boot();
  if (typeof first === 'number') throw new Error('first start failed');
  fake.open.push({ internal_id: 'left-after-crash', token_id: YES, side: 'BUY', price_micro: '400000', remaining_size_micro: '10000000', exchange: 'AGARA' });
  fake.sticky = true; // the stop's cancellation is not confirmed
  fake.pnlTotal = '-201.000000000000';
  assert.equal(await first.done, 3);
  const before = fake.calls.filter((c) => c.path === '/order/v1/orders/cancel-all').length;
  const placesBefore = fake.calls.filter((c) => c.path === '/order/v1/orders/signed/batch').length;
  assert.equal(await boot(), 3, 'still refused: the latch is respected');
  assert.ok(fake.calls.filter((c) => c.path === '/order/v1/orders/cancel-all').length - before >= 1, 'a cancellation-only pass ran');
  assert.equal(fake.calls.filter((c) => c.path === '/order/v1/orders/signed/batch').length, placesBefore, 'nothing placed');
  assert.ok(openTrip(readLedger(L.cfg.stateDir).rows), 'the latch is not cleared');
  // and once the venue does cancel, the refused start leaves the account flat
  fake.sticky = false;
  assert.equal(await boot(), 3);
  assert.equal(fake.open.length, 0);
});

test('a stop asked while the P&L book opens ends the start with a sweep (exit 0 when flat), nothing placed', async () => {
  const L = layout({ executor: 'live' });
  const fake = fakeVenue();
  fake.open.push({ internal_id: 'inherited', token_id: YES, side: 'BUY', price_micro: '400000', remaining_size_micro: '10000000', exchange: 'AGARA' });
  const code = await startMaker({ cfg: L.cfg, configPath: 'offline', live: true }, { env: ENV, WebSocket: FakeWs as never, fetch: fake.fetch, profile: PROFILE, machine: (p, c) => new FakeMachine(p, c), pnlOpen: { tries: 0, waitMs: 0 }, sleep: async () => {}, stopRequested: () => 'SIGTERM' });
  assert.equal(code, 0);
  assert.equal(fake.open.length, 0);
  assert.equal(fake.calls.filter((c) => c.path === '/order/v1/orders/signed/batch').length, 0);
});

test('--cancel-only sweeps without the P&L book (exit 0 flat, 4 not), and never while another maker holds the lock', async () => {
  const L = layout({ executor: 'live' });
  const fake = fakeVenue();
  fake.open.push({ internal_id: 'inherited', token_id: YES, side: 'BUY', price_micro: '400000', remaining_size_micro: '10000000', exchange: 'AGARA' });
  const run = () => cancelOnly({ cfg: L.cfg, configPath: 'offline', live: true, why: 'test' }, { env: ENV, fetch: fake.fetch, sleep: async () => {} });
  const release = takeLock(L.cfg.stateDir);
  assert.equal(await run(), 2, 'lock held: refused');
  assert.equal(fake.calls.filter((c) => c.m !== 'GET').length, 0, 'nothing sent while another maker holds the lock');
  release();
  fake.sticky = true;
  assert.equal(await run(), 4);
  fake.sticky = false;
  assert.equal(await run(), 0);
  assert.equal(fake.open.length, 0);
  assert.equal(fake.calls.filter((c) => c.path === '/trade/v1/portfolio/pnl/realized').length, 0, 'the P&L book is never read');
  assert.equal(await cancelOnly({ cfg: { ...L.cfg, executor: 'none' }, configPath: 'offline', live: false, why: 'x' }, { env: ENV, fetch: fake.fetch }), 2);
});

// The process lock under two syscall interleavings. takeLock writes the pid before an atomic link and takes over a
// stale lock only under a second exclusive file, so the contender that links first legitimately holds the lock and the
// later caller is refused. The invariant: never two successful holders.
const tryLock = (f: () => () => void): (() => void) | null => { try { return f(); } catch { return null; } };

test('a contender during the holder\'s lock creation never makes two holders (schedule 1)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'r3-lock-race-'));
  const original = fs.closeSync;
  let contender: (() => void) | null = null;
  let interleaved = false;
  fs.closeSync = ((fd: number) => { original(fd); if (!interleaved) { interleaved = true; contender = tryLock(() => takeLock(dir)); } }) as typeof fs.closeSync;
  syncBuiltinESMExports();
  let holder: (() => void) | null = null;
  try {
    holder = tryLock(() => takeLock(dir));
    assert.ok(interleaved, 'the interleaving happened');
    assert.ok([holder, contender].filter(Boolean).length <= 1, 'at most one holder');
  } finally { fs.closeSync = original; syncBuiltinESMExports(); (contender as (() => void) | null)?.(); holder?.(); }
});

test('a stale lock read by two callers never makes two holders (schedule 2, and distinct pids)', () => {
  // the file content "0" is refused as unreadable (no automatic takeover of an unverifiable lock)
  const dir0 = mkdtempSync(join(tmpdir(), 'r3-lock-stale0-'));
  writeFileSync(join(dir0, 'mm.lock'), '0');
  assert.equal(tryLock(() => takeLock(dir0)), null);
  // two distinct processes (pids 101, 102) take over a dead holder's lock (pid 999); B runs inside A's stale-file unlink
  const dir = mkdtempSync(join(tmpdir(), 'r3-lock-stale-'));
  const file = join(dir, 'mm.lock');
  writeFileSync(file, '999\n');
  const alive = (p: number) => p === 101 || p === 102;
  for (const at of ['before', 'after'] as const) {
    writeFileSync(file, '999\n');
    const original = fs.unlinkSync;
    let b: { release(): void } | null = null;
    let interleaved = false;
    fs.unlinkSync = ((p: fs.PathLike) => {
      if (!interleaved && String(p) === file) {
        interleaved = true;
        if (at === 'before') b = tryLock(() => { const l = acquirePidLock(file, 102, { holderAlive: alive }); return () => l.release(); }) ? { release: () => {} } : null;
        original(p);
        if (at === 'after') b = tryLock(() => { const l = acquirePidLock(file, 102, { holderAlive: alive }); return () => l.release(); }) ? { release: () => {} } : null;
        return;
      }
      original(p);
    }) as typeof fs.unlinkSync;
    syncBuiltinESMExports();
    let a: unknown = null;
    try { a = tryLock(() => { const l = acquirePidLock(file, 101, { holderAlive: alive }); return () => l.release(); }); }
    finally { fs.unlinkSync = original; syncBuiltinESMExports(); }
    assert.ok(interleaved, `${at}: the interleaving happened`);
    assert.ok([a, b].filter(Boolean).length <= 1, `${at}: at most one holder`);
    assert.ok([a, b].filter(Boolean).length === 1, `${at}: and one does own it`);
    try { fs.unlinkSync(file); } catch { /* */ }
  }
});

test('an empty input and an HTTP-response-only slice fail clearly instead of replaying zero mismatches', () => {
  assert.throws(() => replay([], new MakerReplay()), /no boot event/);
  const m = new MakerReplay();
  assert.throws(() => replay([{ k: 'res', n: 2, t: 1794910000000, id: 1, s: 200, d: '{}', ms: 1 }] as Event[], m), /boot|bootstrap/i);
  assert.equal(m.inner, null);
  const ok = new MakerReplay();
  assert.deepEqual(replay([{ k: 'boot', v: 1, n: 1, t: 1794910000000, cfg: { mm: { profile: 'v2', shadow: true, cidPrefix: 'n4.' } } }] as Event[], ok), { events: 1, acts: 0, mismatches: 0 });
});

test('discovery: a market whose own end is null takes its EVENT end time as a closeAt candidate (earliest of all, current values)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'r3-event-end-'));
  const iso = (ms: number) => new Date(ms).toISOString();
  const now = Date.now();
  const files = (quoteUntil?: number) => writeFileSync(join(dir, 'markets.json'), JSON.stringify({ markets: [{ condition_id: COND, slug: 'ev-end', event_slug: 'ev', family: 'economics_binary', ...(quoteUntil ? { quote_until: iso(quoteUntil) } : {}) }] }));
  let eventEnd: number | null = now + 3 * 86_400_000;
  let eventsFail = false;
  let eventCalls = 0;
  const fetch = (async (u: string | URL | Request) => {
    const url = new URL(String(u instanceof Request ? u.url : u));
    if (url.pathname === '/api/v1/markets') {
      return json({ markets: [{ id: 'mkt-1', condition_id: COND, question: 'Will it?', is_accepting_orders: true, neg_risk_id: null,
        outcomes: [{ index: 0, token_id: YES, label: 'Yes' }, { index: 1, token_id: '2222', label: 'No' }],
        engine_config: { tick_size: 1, price_scale: 100, size_scale: 100, min_price: 1, max_price: 99 },
        end_time: null, event: { id: 'e1', slug: 'ev', title: 'Ev' }, display: {} }], pagination: { next_cursor: null } });
    }
    if (url.pathname === '/api/v1/events') {
      eventCalls++;
      if (eventsFail) return json({ error: 'down' }, 503);
      return json({ events: [{ id: 'e1', slug: 'ev', end_time: eventEnd === null ? null : iso(eventEnd) }, { id: 'e2', slug: 'other', end_time: iso(now + 3_600_000) }], pagination: { next_cursor: null } });
    }
    if (url.pathname === '/trade/v1/lp-incentives') return json({ error: 'not here' }, 404);
    return json({ error: 'no route' }, 404);
  }) as typeof globalThis.fetch;
  const restore = installFetch(fetch);
  try {
    files();
    const venue = new AgaraVenue({ env: venueEnv('live', 'sandbox', ENV), marketsFile: join(dir, 'markets.json') });
    let [m] = await venue.listMarkets();
    assert.equal(m!.closeAt, Date.parse(iso(eventEnd)), 'the event end');
    assert.equal(eventCalls, 1, 'one events listing per discovery');
    eventEnd += 86_400_000; // the venue moved the event end later: followed at once
    [m] = await venue.listMarkets();
    assert.equal(m!.closeAt, Date.parse(iso(eventEnd)));
    files(now + 86_400_000); // an earlier quote_until wins
    [m] = await venue.listMarkets();
    assert.equal(m!.closeAt, Date.parse(iso(now + 86_400_000)));
    files();
    eventsFail = true; // a failed events read keeps the latest event ends
    [m] = await venue.listMarkets();
    assert.equal(m!.closeAt, Date.parse(iso(eventEnd)));
    eventsFail = false; eventEnd = null; // the event has no end any more: none
    [m] = await venue.listMarkets();
    assert.equal(m!.closeAt, null);
  } finally { restore(); }
});
