// 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
// The live edge with a fake venue: what is logged and when, what is sent, uncertain outcomes, cancels, kill file,
// the endpoint allowlist, and a grep of a real log file written with fake credentials.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import type { Event } from '../../src/core/events.ts';
import { EventLog, type EventInput } from '../../src/core/log.ts';
import { counter } from '../../src/core/net/http.ts';
import { allowedEndpoint, authedHttp, EndpointRefused, LiveExecutor } from '../../src/core/net/orders.ts';
import { redactJson, scrubbingLog, secretValues, REDACTED } from '../../src/core/net/redact.ts';
import { VENUES } from '../../src/exchange/config.ts';
import { TradingMachine } from '../../src/sm/machine.ts';
import type { State, Update } from '../../src/sm/state.ts';
import type { Strategy, Wanted } from '../../src/sm/strategy/types.ts';

const PAT = 'agt_FAKE_test_token_0123456789abcdef';
const KEY = `0x${'5a'.repeat(32)}` as const;
const WALLET = `0x${'12'.repeat(20)}` as const;
const TOKEN = '7000000000000000000000000000000000000000000000000000000000000000000000000001'; // placeholder token id (a large uint256 like the venue's)
const OID = '0b6a3c4e-1111-4a2b-9c3d-123456789abc';

class FakeWs {
  static last: FakeWs | null = null;
  readyState = 0;
  sent: string[] = [];
  #l: Record<string, ((ev: any) => void)[]> = {};
  url: string;
  constructor(url: string) { this.url = url; FakeWs.last = this; setTimeout(() => { this.readyState = 1; this.#fire('open', {}); }, 1); }
  addEventListener(type: string, fn: (ev: any) => void) { (this.#l[type] ??= []).push(fn); }
  send(d: string) { this.sent.push(d); }
  close() { this.readyState = 3; }
  receive(d: string) { this.#fire('message', { data: d }); }
  #fire(type: string, ev: any) { for (const fn of this.#l[type] ?? []) fn(ev); }
}

type Route = (m: string, path: string, body: string | undefined) => Response | 'timeout' | Promise<Response | 'timeout'>;
const json = (s: number, b: unknown) => new Response(JSON.stringify(b), { status: s });
const until = async (cond: () => boolean, ms = 3000) => { for (const end = Date.now() + ms; !cond(); await new Promise((r) => setTimeout(r, 2))) if (Date.now() > end) throw new Error('timed out'); };

function harness(route: Route, o: { maxInFlight?: number; killFile?: string | null; log?: { append(e: EventInput): Event }; machine?: TradingMachine; onSecret?: (s: string) => void } = {}) {
  const events: Event[] = [];
  const timeline: string[] = [];
  const calls: { m: string; u: string; headers: Record<string, string>; body?: string }[] = [];
  let n = 0;
  let exec: LiveExecutor;
  const acts: unknown[] = [];
  const emit = (e: EventInput) => {
    const ev = o.log ? o.log.append(e) : ({ n: ++n, t: Date.now() + n / 1000, ...e } as Event);
    events.push(ev);
    timeline.push(`log ${ev.k}${'m' in ev ? ` ${ev.m}` : ''}`);
    exec?.observe(ev);
    if (o.machine) for (const a of o.machine.update(ev)) { acts.push(a); emit({ k: 'act', a }); exec.execute(a); }
  };
  const fetchFn = (async (u: string | URL, init: RequestInit = {}) => {
    const url = new URL(String(u));
    timeline.push(`fetch ${init.method}`);
    calls.push({ m: String(init.method), u: String(u), headers: init.headers as Record<string, string>, body: init.body as string | undefined, redirect: init.redirect } as any);
    const r = await route(String(init.method), url.pathname, init.body as string | undefined);
    if (r === 'timeout') throw new Error('The operation was aborted due to timeout');
    return r;
  }) as typeof fetch;
  exec = new LiveExecutor({
    ctx: { emit, nextReqId: counter() }, base: 'https://venue.test', creds: { pat: PAT, privateKey: KEY, depositWallet: WALLET, domain: VENUES.prod.domain },
    killFile: o.killFile ?? null, maxInFlight: o.maxInFlight, blockedTokens: new Set(['MAKERTOKEN']), fetch: fetchFn, WebSocket: FakeWs as any, lookupDelaysMs: [1, 1, 1], resyncEveryMs: 3_600_000,
    setTimeout: ((fn: () => void, _ms: number) => setTimeout(fn, 1)) as any, onSecret: o.onSecret,
  });
  return { exec, events, timeline, calls, emit, acts };
}
const place = (cid: string, extra: Partial<Extract<import('../../src/core/events.ts').Action, { type: 'place' }>> = {}) => ({ type: 'place' as const, cid, market: '0xc', token: TOKEN, side: 'BUY' as const, price: 1, size: 10, tif: 'FAK' as const, tag: 't', ...extra });

test('allowlist: only six per-order / scoped endpoints; every account-wide path is refused', () => {
  const ok: [string, string][] = [
    ['POST', '/order/v1/orders/signed'], ['DELETE', `/order/v1/orders/${OID}`], ['GET', `/order/v1/orders/${OID}`],
    ['GET', `/order/v1/orders/by-hash/0x${'ab'.repeat(32)}`], ['POST', '/trade/v1/portfolio/open-orders/list'], ['POST', '/trade/v1/portfolio/positions/list'],
  ];
  for (const [m, p] of ok) assert.equal(allowedEndpoint(m, p), true, `${m} ${p}`);
  const bad: [string, string][] = [
    ['POST', '/order/v1/orders/cancel-all'], ['POST', '/trade/v1/orders/cancel-all'], ['DELETE', '/order/v1/orders/cancel-all'], ['GET', '/order/v1/orders/cancel-all'],
    ['POST', '/order/v1/orders/signed/batch'], ['POST', '/trade/v1/orders/signed'], ['POST', '/trade/v1/orders/signed/batch'],
    ['DELETE', `/order/v1/orders/by-hash/0x${'ab'.repeat(32)}`], ['DELETE', `/trade/v1/orders/${OID}`], ['DELETE', '/order/v1/orders'],
    ['POST', '/order/v1/orders'], ['POST', '/trade/v1/orders/list'], ['POST', '/trade/v1/portfolio/positions/merge'], ['POST', '/trade/v1/portfolio/positions/split'],
    ['GET', '/trade/v1/portfolio/summary'], ['DELETE', `/order/v1/orders/${OID}/../cancel-all`], ['DELETE', `/order/v1/orders/${OID}?all=1`],
    ['DELETE', '/order/v1/orders/not-a-uuid'], ['PUT', '/order/v1/orders/signed'], ['POST', '//order/v1/orders/signed'], ['PATCH', `/order/v1/orders/${OID}`],
  ];
  for (const [m, p] of bad) assert.equal(allowedEndpoint(m, p), false, `${m} ${p}`);
});

test('authedHttp refuses a disallowed endpoint before anything is logged or sent', async () => {
  const logged: EventInput[] = [];
  let fetched = 0;
  const http = authedHttp({ emit: (e) => logged.push(e), base: 'https://venue.test', pat: PAT, nextId: counter(), fetch: (async () => { fetched++; return json(200, {}); }) as any });
  await assert.rejects(http('POST', '/order/v1/orders/cancel-all', { request_id: 'x' }), EndpointRefused);
  assert.equal(logged.length, 0);
  assert.equal(fetched, 0);
});

test('placement: hash logged (signature redacted) before the request leaves; Authorization sent but never logged', async () => {
  const h = harness((m, p) => (m === 'POST' && p === '/order/v1/orders/signed' ? json(200, { order_id: OID, status: 'OPEN' }) : json(404, {})));
  h.exec.execute(place('c1'));
  await until(() => h.events.some((e) => e.k === 'res'));
  assert.deepEqual(h.timeline.slice(0, 3), ['log req POST', 'fetch POST', 'log res']);
  const req = h.events.find((e) => e.k === 'req') as Extract<Event, { k: 'req' }>;
  assert.equal(req.cid, 'c1');
  const logged = JSON.parse(req.d!);
  assert.match(logged.order_hash, /^0x[0-9a-f]{64}$/);
  assert.equal(logged.signature, REDACTED);
  const sent = JSON.parse(h.calls[0].body!);
  assert.equal(sent.order_hash, logged.order_hash);
  assert.match(sent.signature, /^0x[0-9a-f]{130}$/);
  assert.equal(sent.price_micro, '10000');
  assert.equal(sent.shares_micro, '10000000');
  assert.equal(sent.time_in_force, 'FAK');
  assert.equal(h.calls[0].headers.Authorization, `Bearer ${PAT}`);
  assert.ok(!JSON.stringify(h.events).includes(PAT));
  assert.ok(!JSON.stringify(h.events).includes(sent.signature));
  await h.exec.stop();
});

test('timeout: resolved by looking the hash up (404 is not absence), never by sending again; one placement in flight', async () => {
  let lookups = 0;
  const h = harness((m, p) => {
    if (m === 'POST' && p === '/order/v1/orders/signed') return 'timeout';
    if (m === 'GET' && p.startsWith('/order/v1/orders/by-hash/')) return ++lookups < 3 ? json(404, { code: 'ORDER_NOT_FOUND' }) : json(200, { order_id: OID, status: 'CANCELLED', pending_operation: 'NONE' });
    return json(404, {});
  });
  h.exec.execute(place('c1'));
  await until(() => h.events.some((e) => e.k === 'res' && e.s === 0));
  h.exec.execute(place('c2')); // while c1 is unresolved: refused at the edge
  await until(() => lookups >= 3 && h.exec.idle());
  assert.equal(h.calls.filter((c) => c.m === 'POST').length, 1);
  const hash = JSON.parse((h.events.find((e) => e.k === 'req') as any).d).order_hash;
  assert.ok(h.calls.filter((c) => c.m === 'GET').every((c) => c.u.endsWith(`/by-hash/${hash}`)));
  assert.ok(h.events.some((e) => e.k === 'in' && e.c === 'ctl' && JSON.parse(e.d).op === 'refused' && JSON.parse(e.d).cid === 'c2' && JSON.parse(e.d).why === 'in_flight'));
  assert.equal(h.exec.orders.get('c1')!.state, 'done');
  await h.exec.stop();
});

test('still unknown after every lookup: a ctl "unresolved" event (the machine halts on it)', async () => {
  const h = harness((m, p) => (m === 'POST' && p === '/order/v1/orders/signed' ? json(202, { status: 'UNKNOWN' }) : json(404, {})));
  h.exec.execute(place('c1'));
  await until(() => h.events.some((e) => e.k === 'in' && e.c === 'ctl'));
  assert.deepEqual(JSON.parse((h.events.find((e) => e.k === 'in' && e.c === 'ctl') as any).d), { op: 'unresolved', cid: 'c1' });
  assert.equal(h.calls.filter((c) => c.m === 'POST').length, 1);
  await h.exec.stop();
});

test('cancel: only our own orders by their venue id; aborts an unsent order; deferred while the POST is out; 202 retried', async () => {
  let dels = 0, release: () => void = () => {};
  const gate = new Promise<void>((r) => { release = r; });
  const h = harness(async (m, p) => {
    if (m === 'POST' && p === '/order/v1/orders/signed') { await gate; return json(200, { order_id: OID, status: 'OPEN' }); }
    if (m === 'DELETE') return ++dels < 2 ? json(202, { status: 'CANCEL_UNKNOWN' }) : json(200, { order_id: OID, status: 'CANCELLED' });
    return json(404, {});
  });
  h.exec.execute({ type: 'cancel', cid: 'not-mine' });
  assert.ok(h.events.some((e) => e.k === 'in' && e.c === 'ctl' && JSON.parse(e.d).why === 'cancel_not_ours'));
  h.exec.execute(place('c0', { tif: 'GTC' }));
  h.exec.execute({ type: 'cancel', cid: 'c0' }); // still being signed: it is never sent
  await until(() => h.exec.idle());
  assert.ok(h.events.some((e) => e.k === 'in' && e.c === 'ctl' && JSON.parse(e.d).cid === 'c0' && JSON.parse(e.d).why === 'cancelled_before_send'));
  assert.equal(h.calls.length, 0);
  h.exec.execute(place('c1', { tif: 'GTC' }));
  await until(() => h.calls.length === 1); // the POST is out, its reply is held back
  h.exec.execute({ type: 'cancel', cid: 'c1' }); // deferred until the venue id is known
  release();
  await until(() => h.exec.idle());
  assert.deepEqual(h.calls.map((c) => `${c.m} ${new URL(c.u).pathname}`), ['POST /order/v1/orders/signed', `DELETE /order/v1/orders/${OID}`, `DELETE /order/v1/orders/${OID}`]);
  assert.ok(h.calls.every((c) => (c as any).redirect === 'error'));
  await h.exec.stop();
});

test('kill / halt / shutdown while a placement is being signed: it never leaves (sticky inhibit)', async () => {
  const h = harness(() => json(200, { order_id: OID, status: 'OPEN' }));
  h.exec.execute(place('c1'));
  h.exec.inhibit('kill'); // before signing finished
  await until(() => h.exec.idle());
  assert.equal(h.calls.length, 0);
  assert.ok(h.events.some((e) => e.k === 'in' && e.c === 'ctl' && JSON.parse(e.d).why === 'inhibited:kill'));
  h.exec.execute(place('c2'));
  assert.equal(h.calls.length, 0);
  const h2 = harness(() => json(200, { order_id: OID, status: 'OPEN' }));
  h2.exec.execute(place('c1'));
  h2.emit({ k: 'in', c: 'ctl', d: JSON.stringify({ op: 'kill', why: 'shutdown:x' }) }); // the logged kill reaches the edge too
  await until(() => h2.exec.idle());
  assert.equal(h2.calls.length, 0);
  await h.exec.stop(); await h2.exec.stop();
});

test('a replayed fill (same fill id) is counted once at the edge, so a later cancel still goes out', async () => {
  const h = harness((m) => (m === 'POST' ? json(200, { order_id: OID, status: 'OPEN' }) : json(200, { order_id: OID, status: 'CANCELLED' })));
  h.exec.execute(place('c1', { tif: 'GTC', size: 10 }));
  await until(() => h.exec.orders.get('c1')?.state === 'open');
  const hash = h.exec.orders.get('c1')!.hash!;
  const fill = JSON.stringify({ op: 'update', channel: 'account_events', sequence: 3, data: { kind: 'fill', role: 'MAKER', fill_id: 'F1', order_id: OID, order_hash: hash, token_id: TOKEN, side: 'BUY', price: 1, size: 500, price_scale: 100, size_scale: 100, settlement_mode: 'NORMAL', fee_micro: 0 } });
  h.emit({ k: 'in', c: 'agara-acct', d: fill });
  h.emit({ k: 'in', c: 'agara-acct', d: fill });
  assert.equal(h.exec.orders.get('c1')!.state, 'open');
  h.exec.execute({ type: 'cancel', cid: 'c1' });
  await until(() => h.exec.idle());
  assert.ok(h.calls.some((c) => c.m === 'DELETE'));
  await h.exec.stop();
});

test('cancel: a 2xx without CANCELLED is checked by reading the order; a journal failure never stops a cancel; confirmFlat needs a complete snapshot', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'journal-'));
  let reads = 0;
  const h = harness((m, p) => {
    if (m === 'POST' && p === '/order/v1/orders/signed') return json(200, { order_id: OID, status: 'OPEN' });
    if (m === 'DELETE') return json(200, {});
    if (m === 'GET') return json(200, { order_id: OID, status: ++reads < 2 ? 'OPEN' : 'CANCELLED' });
    if (p.endsWith('/open-orders/list')) return json(200, { orders: [] }); // no pagination: incomplete
    return json(404, {});
  });
  (h.exec as any).o.journal = join(dir, 'missing', '\0bad'); // unwritable journal path
  h.exec.execute(place('c1', { tif: 'GTC' }));
  await until(() => h.exec.orders.get('c1')?.state === 'done' || h.events.some((e) => e.k === 'in' && e.c === 'ctl'));
  assert.equal(h.calls.length, 0); // a placement is NOT sent when its journal line cannot be written
  (h.exec as any).o.journal = join(dir, 'orders.jsonl');
  h.exec.execute(place('c2', { tif: 'GTC' }));
  await until(() => h.exec.orders.get('c2')?.state === 'open');
  (h.exec as any).o.journal = join(dir, 'missing', '\0bad');
  h.exec.execute({ type: 'cancel', cid: 'c2' });
  await until(() => h.exec.idle(), 5000);
  assert.ok(h.calls.filter((c) => c.m === 'DELETE').length >= 2 && reads >= 2); // {} was not taken as cancelled
  assert.equal(await h.exec.confirmFlat(), false); // the venue's snapshot lacked pagination
  assert.ok(readFileSync(join(dir, 'orders.jsonl'), 'utf8').includes('"op":"place"'));
  await h.exec.stop();
});

test('kill file: a placement is refused at the edge and never sent', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'kill-'));
  const kill = join(dir, 'KILL');
  const h = harness(() => json(200, { order_id: OID, status: 'OPEN' }), { killFile: kill });
  writeFileSync(kill, '');
  h.exec.execute(place('c1'));
  assert.equal(h.calls.length, 0);
  assert.ok(h.events.some((e) => e.k === 'in' && e.c === 'ctl' && JSON.parse(e.d).why === 'kill_switch'));
  h.exec.execute(place('c2', { token: 'MAKERTOKEN' }));
  rmSync(kill);
  h.exec.execute(place('c3', { token: 'MAKERTOKEN' }));
  assert.ok(h.events.some((e) => e.k === 'in' && e.c === 'ctl' && JSON.parse(e.d).cid === 'c3' && JSON.parse(e.d).why === 'maker_market'));
  assert.equal(h.calls.length, 0);
  await h.exec.stop();
});

test('fill before ack through the live edge and the machine: attributed by hash, position counted once, then resolved', async () => {
  class Once implements Strategy { readonly name = 'once'; done = false; desired(st: State, _n: number, u: Update): Wanted[] { if (this.done || u.u !== 'timer' || !st.cycles.size) return []; this.done = true; return [{ cond: '0xc', token: TOKEN, side: 'BUY', price: 40, size: 5, tif: 'FAK', tag: 'once:t' }]; } }
  const machine = new TradingMachine([new Once()], { risk: { maxOpenOrders: 1 } });
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => { release = r; });
  const h = harness(async (m, p) => {
    if (m === 'POST' && p === '/order/v1/orders/signed') { await gate; return json(200, { order_id: OID, status: 'OPEN' }); }
    return json(404, {});
  }, { machine });
  h.emit({ k: 'boot', v: 1, cfg: {} });
  machine.step({ t: Date.now(), u: 'cycle', cond: '0xc', up: TOKEN, down: 'D', series: 's', sym: 'X', refAt: 0, obsAt: Date.now() + 600_000 });
  h.emit({ k: 'in', c: 'agara-acct', d: JSON.stringify({ op: 'subscribed', channel: 'account_events' }) });
  await new Promise((r) => setTimeout(r, 600)); // past the reconnect grace
  h.emit({ k: 'timer' });
  await until(() => h.calls.length === 1);
  const hash = JSON.parse(h.calls[0].body!).order_hash;
  const frame = (kind: string, data: any) => JSON.stringify({ op: 'update', channel: 'account_events', sequence: 7, data: { kind, order_id: OID, order_hash: hash, token_id: TOKEN, side: 'BUY', price: 40, price_scale: 100, size_scale: 100, ...data } });
  h.emit({ k: 'in', c: 'agara-acct', d: frame('fill', { role: 'TAKER', fill_id: 'F1', size: 500, settlement_mode: 'NORMAL', fee_micro: 0 }) });
  assert.equal(machine.st.positions.get(TOKEN), 5);
  assert.equal(machine.st.fills[0].tag, 'once:t');
  assert.equal(machine.st.orders.size, 0); // fully filled: finished before the reply
  assert.equal(h.exec.orders.get(h.acts[0] ? (h.acts[0] as any).cid : '')!.state, 'done');
  release();
  await until(() => h.events.some((e) => e.k === 'res'));
  assert.equal(machine.st.positions.get(TOKEN), 5);
  assert.equal(machine.halted, null);
  await h.exec.stop();
});

test('account stream: the subscribe frame is sent with the token and logged redacted; resync is scoped, never account-wide', async () => {
  const h = harness((m, p) => (p.endsWith('/open-orders/list') ? json(200, { orders: [], pagination: { next_cursor: null } }) : p.endsWith('/positions/list') ? json(200, { positions: [] }) : json(404, {})));
  h.exec.start();
  await until(() => !!FakeWs.last && FakeWs.last.sent.length > 0);
  assert.deepEqual(JSON.parse(FakeWs.last!.sent[0]), { op: 'subscribe', channels: [{ name: 'account_events', token: PAT }] });
  const out = h.events.find((e) => e.k === 'out') as Extract<Event, { k: 'out' }>;
  assert.deepEqual(JSON.parse(out.d), { op: 'subscribe', channels: [{ name: 'account_events', token: REDACTED }] });
  FakeWs.last!.receive(JSON.stringify({ op: 'subscribed', channel: 'account_events' }));
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(h.calls.length, 0); // no cycles followed yet: no resync with an empty (= whole account) filter
  h.emit({ k: 'req', id: 900, m: 'GET', u: 'https://venue.test/api/v1/events/btc-5m' });
  h.emit({ k: 'res', id: 900, s: 200, ms: 1, d: JSON.stringify({ markets: [{ condition_id: '0xc', outcomes: [{ index: 0, token_id: 'U1' }, { index: 1, token_id: 'D1' }], display: { reference_at: new Date().toISOString(), observe_at: new Date(Date.now() + 300_000).toISOString(), pyth_pro_symbol: 'Crypto.BTC/USD' } }] }) });
  await h.exec.resync();
  assert.deepEqual(h.calls.map((c) => [new URL(c.u).pathname, JSON.parse(c.body!)]), [
    ['/trade/v1/portfolio/open-orders/list', { token_ids: ['U1', 'D1'], exchanges: ['AGARA'], limit: 500 }],
    ['/trade/v1/portfolio/positions/list', { condition_ids: ['0xc'], exchanges: ['AGARA'] }],
  ]);
  await h.exec.stop();
});

/** Every byte of every log file under `dir`, decompressed. */
function logText(dir: string): string {
  let out = '';
  const walk = (d: string) => { for (const f of readdirSync(d)) { const p = join(d, f); if (statSync(p).isDirectory()) walk(p); else if (f.endsWith('.gz')) out += gunzipSync(readFileSync(p), { finishFlush: 2 }).toString('utf8'); } };
  walk(dir);
  return out;
}

test('redaction grep: a real log written with fake credentials contains none of them', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'redact-'));
  const raw = new EventLog(dir);
  const secrets = secretValues(PAT, KEY);
  const log = scrubbingLog(raw, secrets);
  let sigSeen = '';
  const h = harness((m, p, body) => {
    if (m === 'POST' && body) sigSeen = JSON.parse(body).signature;
    if (m === 'POST' && p === '/order/v1/orders/signed') return json(200, { order_id: OID, status: 'OPEN', echo: `Bearer ${PAT}` }); // even a reply echoing it
    if (m === 'DELETE') return json(400, { code: 'x', detail: `cannot cancel ${sigSeen}` }); // a reply echoing the signature as text
    if (m === 'GET') return json(200, { order_id: OID, status: 'CANCELLED' });
    return json(200, { orders: [], positions: [], pagination: { next_cursor: null } });
  }, { log, onSecret: (sig: string) => secrets.push(sig, sig.slice(2)) });
  h.emit({ k: 'boot', v: 1, cfg: { note: 'no secrets here', token: PAT, nested: { private_key: KEY } } }); // even if a caller put them in
  h.exec.start();
  await until(() => !!FakeWs.last && FakeWs.last.sent.length > 0);
  h.exec.execute(place('c1', { tif: 'GTC' }));
  await until(() => h.exec.orders.get('c1')?.state === 'open');
  h.exec.execute({ type: 'cancel', cid: 'c1' });
  await until(() => h.exec.idle());
  h.emit({ k: 'in', c: 'agara-acct', d: JSON.stringify({ op: 'error', message: `bad token ${PAT}` }) });
  const signature = JSON.parse(h.calls.find((c) => c.m === 'POST')!.body!).signature;
  await h.exec.stop();
  await raw.close();
  const text = logText(dir);
  assert.ok(text.length > 500);
  for (const secret of [PAT, KEY, KEY.slice(2), signature, signature.slice(2), 'Bearer agt_', 'agt_']) assert.ok(!text.includes(secret), `log contains ${secret.slice(0, 12)}...`);
  assert.ok(text.includes(REDACTED));
  assert.ok(text.includes('"order_hash'));
  assert.ok(text.includes('account_events'));
  // and the structural redactor keeps shape
  assert.deepEqual(JSON.parse(redactJson(JSON.stringify({ op: 'subscribe', channels: [{ name: 'account_events', token: PAT }], signature: '0xabc', order_hash: '0x12' }))), { op: 'subscribe', channels: [{ name: 'account_events', token: REDACTED }], signature: REDACTED, order_hash: '0x12' });
});

test('maxInFlight 2: two placements on different tokens leave together; a third, and a second on the same token, are refused', async () => {
  let release: (() => void) | null = null;
  const gate = new Promise<void>((r) => { release = r; });
  const h = harness(async (m, p) => {
    if (m === 'POST' && p === '/order/v1/orders/signed') { await gate; return json(422, { code: 'order_not_fillable' }); }
    return json(404, {});
  }, { maxInFlight: 2 });
  const refused = (cid: string) => h.events.some((e) => e.k === 'in' && e.c === 'ctl' && JSON.parse(e.d).op === 'refused' && JSON.parse(e.d).cid === cid && JSON.parse(e.d).why === 'in_flight');
  h.exec.execute(place('a1'));
  h.exec.execute(place('a2')); // same token as a1
  h.exec.execute(place('b1', { token: '222' }));
  h.exec.execute(place('c1', { token: '333' })); // third in flight
  await until(() => h.calls.filter((c) => c.m === 'POST').length === 2);
  assert.ok(refused('a2') && refused('c1') && !refused('a1') && !refused('b1'));
  release!();
  await until(() => h.exec.idle());
  assert.equal(h.calls.filter((c) => c.m === 'POST').length, 2);
  await h.exec.stop();
});

test('presign: a candidate signed ahead of time is used once; a different order is signed at send time; both verify', async () => {
  const bodies: any[] = [];
  const h = harness((m, p, body) => {
    if (m === 'POST' && p === '/order/v1/orders/signed') { bodies.push(JSON.parse(body!)); return json(422, { code: 'order_not_fillable' }); }
    return json(404, {});
  });
  const ex = h.exec as any;
  ex.presign([{ token: TOKEN, side: 'BUY', price: 1, size: 10, tif: 'FAK' }, { token: 'MAKERTOKEN', side: 'BUY', price: 5, size: 1, tif: 'FAK' }, { token: '222', side: 'BUY', price: 7, size: 3, tif: 'GTC' }]);
  await until(() => ex.pre.size === 1); // the maker's token and the resting order are never signed ahead
  h.exec.execute(place('p1')); // matches the candidate
  await until(() => h.exec.idle() && bodies.length === 1);
  assert.deepEqual(ex.preHits, [1, 0]);
  await until(() => ex.pre.size === 1); // signed again in the background, with a new salt
  h.exec.execute(place('p2', { price: 2 })); // not a candidate
  await until(() => h.exec.idle() && bodies.length === 2);
  assert.deepEqual(ex.preHits, [1, 1]);
  h.exec.execute(place('p3')); // the re-signed candidate
  await until(() => h.exec.idle() && bodies.length === 3);
  assert.deepEqual(ex.preHits, [2, 1]);
  assert.equal(new Set(bodies.map((b) => b.order_hash)).size, 3);
  assert.equal(new Set(bodies.map((b) => b.salt)).size, 3);
  assert.ok(bodies.every((b) => /^0x[0-9a-f]{130}$/i.test(b.signature) && Number(b.timestamp) > 1.7e9));
  await h.exec.stop();
});

test('presign: duplicate candidates are merged before the cut at 64, so distinct orders of a later strategy are kept', async () => {
  const h = harness(() => json(404, {}));
  const ex = h.exec as any;
  const cand = (i: number) => ({ token: String(1000 + i), side: 'BUY' as const, price: 50, size: 64, tif: 'FAK' });
  const first = Array.from({ length: 35 }, (_, i) => cand(i)), late = Array.from({ length: 5 }, (_, i) => cand(35 + i));
  ex.presign([...first, ...first, ...late]); // 75 raw, 40 distinct: a cut of the raw list at 64 would keep only 35
  assert.equal(ex.preWant.size, 40);
  assert.ok(late.every((c) => [...ex.preWant.values()].some((w: any) => w.token === c.token)));
  ex.presign(Array.from({ length: 70 }, (_, i) => cand(i))); // 70 distinct: still at most 64
  assert.equal(ex.preWant.size, 64);
  await h.exec.stop();
});

// Observed once: the CDN refused the HTTP/2 stream of an order POST (NGHTTP2_REFUSED_STREAM, status 0). The venue never
// saw it, every lookup said 404 and the trader halted "unresolved". A refused stream is now sent again once.
test('order POST: an HTTP/2 stream refused before processing is sent again once over fetch, inside one logged request', async () => {
  const { H2Refused } = await import('../../src/core/net/h2.ts');
  const mk = (h2err: Error, o: { retryOk?: (cid?: string) => boolean; fetchFails?: boolean } = {}) => {
    const logged: EventInput[] = [], fetched: string[] = [];
    let h2calls = 0;
    const http = authedHttp({
      emit: (e) => logged.push(e), base: 'https://venue.test', pat: PAT, nextId: counter(), retryOk: o.retryOk,
      h2: { ready: () => true, request: async () => { h2calls++; throw h2err; } },
      fetch: (async (_u: string, init: RequestInit) => { fetched.push(String(init.body)); if (o.fetchFails) throw new Error('connect failed'); return json(200, { order_id: OID, status: 'MATCHED' }); }) as any,
    });
    return { http, logged, fetched, h2calls: () => h2calls };
  };
  const orig = console.error; const lines: string[] = []; console.error = (...a: unknown[]) => { lines.push(a.join(' ')); };
  try {
    const body = { order_hash: '0xabc', signature: 'sig' };
    // refused -> the same body once more over fetch; one req and one res in the log, the res is the retry's
    const a = mk(new H2Refused('Stream closed with error code NGHTTP2_REFUSED_STREAM'));
    const ra = await a.http('POST', '/order/v1/orders/signed', body, 'c1');
    assert.equal(ra.s, 200);
    assert.deepEqual(a.logged.map((e) => e.k), ['req', 'res']);
    assert.deepEqual(a.fetched, [JSON.stringify(body)]);
    assert.equal(a.h2calls(), 1);
    assert.equal(lines.length, 1); assert.match(lines[0], /refused before processing/); assert.ok(!lines[0].includes(PAT));
    // any other HTTP/2 failure (timeout, reset after the server started, connection lost): NOT sent again, status 0 (unknown)
    for (const err of [new Error('h2 timeout after 5000 ms'), new Error('Stream closed with error code NGHTTP2_INTERNAL_ERROR'), new Error('Stream closed with error code NGHTTP2_REFUSED_STREAM')]) {
      const b = mk(err);
      const rb = await b.http('POST', '/order/v1/orders/signed', body, 'c1');
      assert.equal(rb.s, 0); assert.equal(b.fetched.length, 0); assert.deepEqual(b.logged.map((e) => e.k), ['req', 'res']);
    }
    // kill / halt / shutdown between the two sends: no second send
    let asked: string | undefined;
    const c = mk(new H2Refused('refused'), { retryOk: (cid) => { asked = cid; return false; } });
    assert.equal((await c.http('POST', '/order/v1/orders/signed', body, 'c1')).s, 0);
    assert.equal(c.fetched.length, 0); assert.equal(asked, 'c1', 'the order is named, so its own cancel stops the second send');
    // the second send fails too: one res with status 0 (unknown, resolved by lookup as before), never a third send
    const d = mk(new H2Refused('refused'), { fetchFails: true });
    const rd = await d.http('POST', '/order/v1/orders/signed', body, 'c1');
    assert.equal(rd.s, 0); assert.match(rd.d, /connect failed/); assert.equal(d.fetched.length, 1); assert.deepEqual(d.logged.map((e) => e.k), ['req', 'res']);
  } finally { console.error = orig; }
});

test('order POST retry: executor rechecks cancellation, kill, halt, shutdown and completed order', async () => {
  const http2 = (await import('node:http2')).default;
  const { EventEmitter } = await import('node:events');
  const { H2Client, H2Refused } = await import('../../src/core/net/h2.ts');
  const connect0 = http2.connect, ready0 = H2Client.prototype.ready, request0 = H2Client.prototype.request, fetch0 = globalThis.fetch;
  const dir = mkdtempSync(join(tmpdir(), 'h2-retry-'));
  let refuseH2: ((e: Error) => void) | undefined;
  // Constructor connection is a local in-memory fake; no DNS, TCP, TLS, account stream or live endpoint is used.
  (http2 as any).connect = () => Object.assign(new EventEmitter(), { close() {}, closed: false, destroyed: false });
  H2Client.prototype.ready = () => true;
  H2Client.prototype.request = () => new Promise((_resolve, reject) => { refuseH2 = reject; });
  try {
    for (const scenario of ['allowed', 'cancel', 'kill-file', 'halt', 'shutdown', 'filled'] as const) {
      refuseH2 = undefined;
      const events: Event[] = [], posts: string[] = [];
      const killFile = join(dir, scenario);
      let exec: LiveExecutor;
      let n = 0;
      const emit = (e: EventInput) => { const ev = { n: ++n, t: Date.now(), ...e } as Event; events.push(ev); exec?.observe(ev); };
      globalThis.fetch = (async (_u, init) => {
        if (init?.method === 'POST') { posts.push(String(init.body)); return json(200, { order_id: OID, status: 'MATCHED' }); }
        return json(404, { code: 'order_not_found' });
      }) as typeof fetch;
      exec = new LiveExecutor({
        ctx: { emit, nextReqId: counter() }, base: 'https://venue.test',
        creds: { pat: PAT, privateKey: KEY, depositWallet: WALLET, domain: VENUES.prod.domain },
        killFile, blockedTokens: new Set(), WebSocket: FakeWs as any, lookupDelaysMs: [1],
      });
      try {
        exec.execute(place('retry-c1', { tif: 'GTC', size: 5, price: 40 }));
        await until(() => !!refuseH2);
        if (scenario === 'cancel') exec.execute({ type: 'cancel', cid: 'retry-c1' });
        else if (scenario === 'kill-file') writeFileSync(killFile, '');
        else if (scenario === 'halt') exec.inhibit('halt');
        else if (scenario === 'shutdown') await exec.stop();
        else if (scenario === 'filled') {
          const hash = exec.orders.get('retry-c1')!.hash;
          emit({ k: 'in', c: 'agara-acct', d: JSON.stringify({ op: 'update', channel: 'account_events', sequence: 1,
            data: { kind: 'fill', role: 'TAKER', fill_id: 'RETRY-F1', order_id: OID, order_hash: hash, token_id: TOKEN,
              side: 'BUY', price: 40, size: 500, price_scale: 100, size_scale: 100, settlement_mode: 'NORMAL', fee_micro: 0 } }) });
          assert.equal(exec.orders.get('retry-c1')!.state, 'done');
        }
        refuseH2!(new H2Refused('Stream closed with error code NGHTTP2_REFUSED_STREAM'));
        await until(() => events.some(e => e.k === 'res'));
        assert.equal(posts.length, scenario === 'allowed' ? 1 : 0, scenario);
        const res = events.find(e => e.k === 'res') as Extract<Event, { k: 'res' }>;
        assert.equal(res.s, scenario === 'allowed' ? 200 : 0, scenario);
        if (scenario !== 'allowed' && scenario !== 'filled') await until(() => events.some(e => e.k === 'in' && e.c === 'ctl'));
      } finally { await exec.stop(); }
    }
  } finally {
    (http2 as any).connect = connect0;
    H2Client.prototype.ready = ready0; H2Client.prototype.request = request0; globalThis.fetch = fetch0;
    rmSync(dir, { recursive: true, force: true });
  }
});
