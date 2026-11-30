// Secrets never leak: redirects are never followed, operator records are scrubbed, config documents are redacted by
// key, and the signature shape is scrubbed from every logged string. Synthetic canaries only; no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Event } from '../../../src/core/events.ts';
import { EventLog, readEvents } from '../../../src/core/log.ts';
import { AgaraRestClient } from '../../../src/exchange/rest.ts';
import { DocWatcher, redactDoc } from '../../../src/mm/edge/docs.ts';
import { installFetch, loggedFetch, writePolicy } from '../../../src/mm/edge/fetch.ts';
import { startLoop } from '../../../src/mm/edge/loop.ts';
import { credentialSecrets, operatorLog, scrubLine, scrubText, secretSafeLog } from '../../../src/mm/edge/secrets.ts';
import { startMaker, type Running } from '../../../src/mm/run.ts';
import type { MmAction } from '../../../src/mm/types.ts';
import { ENV, FakeMachine, FakeWs, KEY, PAT, PROFILE, fakeVenue, layout, opLines } from './helpers.ts';

const BASE = 'https://mm-edge.invalid';
const SIG = (b: string) => `0x${b.repeat(65)}`;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const hasSecret = (text: string, sig?: string) => text.includes(PAT) || text.includes(KEY) || text.includes(KEY.slice(2)) || (!!sig && (text.includes(sig) || text.includes(sig.slice(2))));

// ---- redirects

test('a redirect of an allowed read is never followed (307/308, init or Request input); a 3xx fails like a network error', async () => {
  const mutations: string[] = [];
  const events: any[] = [];
  let rid = 0, status = 307;
  // standard fetch redirect semantics, without sockets: follow re-sends method, body and Authorization
  const follow = (async (u: string | URL | Request, init: RequestInit = {}) => {
    const req = new Request(u, init);
    const res = new Response(null, { status, headers: { location: '/order/v1/orders/cancel-all' } });
    if (req.redirect === 'error') throw new TypeError('fetch failed: redirect');
    if (req.redirect === 'manual') return res;
    const next = new Request(new URL(res.headers.get('location')!, req.url), { method: req.method, headers: req.headers, body: await req.text() });
    mutations.push(`${next.method} ${new URL(next.url).pathname} ${next.headers.get('authorization') ? 'auth' : ''}`);
    return json({ orders: [], pagination: { next_cursor: null } });
  }) as typeof fetch;
  const f = loggedFetch({ emit: (e) => events.push(e), nextReqId: () => ++rid, inner: follow, guard: writePolicy('none') });
  const restore = installFetch(f);
  try {
    const c = new AgaraRestClient({ baseUrl: BASE, token: PAT, orderRoute: 'order_v1' });
    for (status of [307, 308]) await assert.rejects(c.listOpenOrders());
    const url = `${BASE}/trade/v1/portfolio/open-orders/list`;
    await assert.rejects(f(new Request(url, { method: 'POST', body: '{}', redirect: 'follow', headers: { authorization: 'Bearer x' } })));
    await assert.rejects(f(url, { method: 'POST', body: '{}', redirect: 'follow' }));
    assert.deepEqual(mutations, [], 'no redirect hop was taken');
    // an inner fetch that hands back the 3xx itself (manual / opaque): still a failed read, never a success
    const manual = loggedFetch({ emit: (e) => events.push(e), nextReqId: () => ++rid, inner: (async () => new Response(null, { status: 308, headers: { location: '/x' } })) as typeof fetch, guard: writePolicy('none') });
    await assert.rejects(manual(url, { method: 'POST', body: '{}' }), /redirect refused/);
    const res = events.filter((e) => e.k === 'res');
    assert.ok(res.length >= 5 && res.every((e) => e.s === 0), 'every redirect attempt is logged as a failed request');
  } finally { restore(); }
});

// ---- operator log

test('operator records are scrubbed: start-up errors, checkpoint errors, nested error fields, the final sink and the loop fallback', async () => {
  const sig = SIG('9a');
  // an early start-up error (before the event log exists) carrying the PAT in a field
  const n0 = opLines.length;
  const L0 = layout();
  assert.equal(await startMaker({ cfg: { ...L0.cfg, profile: '' }, configPath: `cfg-${PAT}`, live: false }, { env: ENV }), 2);
  assert.ok(opLines.slice(n0).join('\n').includes('config_invalid'));
  // a checkpoint error echoing the PAT, the key and a signature (the P&L book open fails, a temporary reason: exit 5)
  const L = layout();
  const r = await startMaker({ cfg: L.cfg, configPath: 'test', live: false }, {
    env: ENV, WebSocket: FakeWs as never, profile: PROFILE, machine: (p, c) => new FakeMachine(p, c), pnlOpen: { tries: 0, waitMs: 0 },
    fetch: (async () => json({ error: `synthetic echo ${PAT} ${KEY} ${KEY.slice(2).toUpperCase()} ${sig}` }, 401)) as typeof fetch,
  });
  assert.equal(r, 5); // retried by the supervisor
  const operator = opLines.slice(n0).join('\n');
  assert.ok(operator.includes('pnl_open_refused') && operator.includes('[REDACTED]'));
  assert.ok(!hasSecret(operator, sig) && !operator.includes(KEY.slice(2).toUpperCase()), operator);
  assert.ok(!hasSecret(JSON.stringify([...readEvents(L.cfg.logDir)]), sig), 'and the event log');

  // nested error fields, error causes, arrays, keys
  const got: any[] = [];
  const base = { debug: () => {}, info: () => {}, warn: () => {}, error: (event: string, fields?: Record<string, unknown>) => got.push({ event, fields }) };
  const ol = operatorLog(credentialSecrets(ENV), base);
  const err = new Error(`outer ${PAT}`, { cause: Object.assign(new Error(`inner ${KEY}`), { code: `c-${sig}` }) });
  ol.error(`ev-${PAT}`, { err, deep: { list: [`x ${KEY.slice(2)}`, { y: sig }] }, n: 5, big: 7n });
  const text = JSON.stringify(got, (_k, v) => (typeof v === 'bigint' ? v.toString() : v));
  assert.ok(!hasSecret(text, sig), text);
  assert.equal(got[0].fields.err.cause.message, 'inner [REDACTED]', 'the cause is kept, scrubbed');
  assert.equal(got[0].fields.n, 5);

  // the final sink of the process: lines written through src/log.ts directly, as text (numbers are not re-serialized)
  const line = JSON.stringify({ event: 'place_batch_failed', err: { message: `echo ${PAT} ${sig}` } }).replace('}}', '},"seq":18446744073709551615}');
  const out = scrubLine(line, credentialSecrets(ENV));
  assert.ok(!hasSecret(out, sig) && out.includes('18446744073709551615'));
  assert.doesNotThrow(() => JSON.parse(out));

  // the loop without an error handler prints only what failed, never the error text
  const written: string[] = [];
  const prev = process.stderr.write.bind(process.stderr);
  const prevError = console.error;
  (process.stderr as any).write = (s: string) => { written.push(String(s)); return true; };
  console.error = (...xs: unknown[]) => { written.push(xs.map(String).join(' ')); };
  try {
    const loop = startLoop({ log: { append: (e) => ({ n: 1, t: 1, ...e }) as Event }, machine: { update: () => { throw new Error(`echo ${PAT} ${KEY} ${sig}`); }, drainNotes: () => [] } as never, dispatch: () => {}, note: () => {} });
    loop.emit({ k: 'timer' });
  } finally { (process.stderr as any).write = prev; console.error = prevError; }
  assert.equal(written.length, 1);
  assert.ok(written[0]!.includes('machine failed on event 1') && !hasSecret(written.join('\n'), sig));
});

// ---- config documents

test('config documents are redacted by key before they are pushed; token ids and account tokens are kept', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mm-doc-'));
  const canary = 'SYNTHETIC_CONFIG_API_CREDENTIAL';
  writeFileSync(join(dir, 'maker.json'), JSON.stringify({ limits: { realizedStop: 150 }, api_key: canary, nested: [{ accessToken: canary, 'private-key': canary, Authorization: canary, password: canary, clientSecret: canary }] }));
  writeFileSync(join(dir, 'fairs.json'), JSON.stringify({ fairs: {}, token: 'SYNTHETIC_ID_TOKEN', signature: SIG('ab'), auth: { bearer: canary } }));
  writeFileSync(join(dir, 'markets.json'), JSON.stringify({ _source: { market_ids_tokens: 'GET /api/v1/markets' }, markets: [{ condition_id: 'c', yes_token_id: '1111', no_token_id: '2222', tokenId: '3333', tokens: ['1111'] }] }));
  const pushed: any[] = [];
  const w = new DocWatcher({ dir, ctl: (c) => pushed.push(c) });
  assert.deepEqual(w.check(), []);
  const by = Object.fromEntries(pushed.map((c) => [c.name, c.body]));
  assert.ok(!JSON.stringify(pushed).includes(canary) && !JSON.stringify(pushed).includes('SYNTHETIC_ID_TOKEN') && !JSON.stringify(pushed).includes('ab'.repeat(65)));
  assert.equal(by.maker.api_key, '[REDACTED]');
  assert.equal(by.maker.limits.realizedStop, 150);
  assert.deepEqual(by.fairs.auth, '[REDACTED]');
  assert.deepEqual(by.markets, { _source: { market_ids_tokens: 'GET /api/v1/markets' }, markets: [{ condition_id: 'c', yes_token_id: '1111', no_token_id: '2222', tokenId: '3333', tokens: ['1111'] }] }, 'ordinary fields untouched');
  assert.deepEqual(redactDoc({ seed: 1, sigma_floor: 0.005, signed_timestamp: 'x', token: '' }), { seed: 1, sigma_floor: 0.005, signed_timestamp: 'x', token: '' });

  // through the process's event log: nothing of the canaries; an account input keeps its normalized `token`
  const logDir = mkdtempSync(join(tmpdir(), 'mm-doc-log-'));
  const raw = new EventLog(logDir);
  const loop = startLoop({ log: secretSafeLog(raw, credentialSecrets(ENV)), machine: { update: () => [], drainNotes: () => [] } as never, dispatch: (_a: MmAction) => {}, note: () => {} });
  new DocWatcher({ dir, ctl: loop.ctl }).check();
  loop.ctl({ op: 'account', reqT: 1, cash: 1, positions: [], orders: [{ oid: 'o1', token: '1111', side: 'BUY', price: 40, remaining: 10 }] });
  await raw.close();
  const events = [...readEvents(logDir)];
  const text = JSON.stringify(events);
  assert.ok(!text.includes(canary) && !text.includes('SYNTHETIC_ID_TOKEN'));
  const acct = events.map((e) => (e.k === 'in' ? JSON.parse(e.d) : null)).find((c) => c?.op === 'account');
  assert.equal(acct.orders[0].token, '1111');
});

// ---- signature shapes

test('the signature shape is scrubbed from every logged string, with boundaries, however many signatures came before', async () => {
  const s = credentialSecrets(ENV);
  const lower = SIG('bc'), upper = `0x${'BC'.repeat(65)}`, bare = 'De'.repeat(65);
  for (const x of [lower, upper, bare, `"${lower}"`, `sig=${lower},`, `[${bare}]`]) assert.ok(!scrubText(x, s).toLowerCase().includes('bc'.repeat(65)) && !scrubText(x, s).toLowerCase().includes('de'.repeat(65)), x);
  const longer = '0x' + 'ab'.repeat(66), shorter = '0x' + 'ab'.repeat(32), glued = 'g' + 'ab'.repeat(65);
  for (const x of [longer, shorter, glued]) assert.equal(scrubText(x, s), x, 'not a 65-byte signature: kept');

  // one signature, 2,000 more, then a delayed unstructured echo of the first
  const L = layout();
  const v = fakeVenue();
  const old = SIG('bc');
  const inner = (async (u, init) => (new URL(String(u)).pathname === '/echo' ? json({ error: `old echo ${old} ${old.slice(2).toUpperCase()}` }, 400) : v.fetch(u, init))) as typeof fetch;
  const r = await startMaker({ cfg: L.cfg, configPath: 'test', live: false }, { env: ENV, WebSocket: FakeWs as never, fetch: inner, profile: PROFILE, machine: (p, c) => new FakeMachine(p, c), pnlOpen: { tries: 0, waitMs: 0 } });
  const run = r as Running;
  try {
    const register = (signature: string) => globalThis.fetch(`${BASE}/order/v1/orders/signed`, { method: 'POST', body: JSON.stringify({ signature }) }).catch(() => {});
    await register(old);
    for (let i = 1; i <= 2000; i++) await register(`0x${i.toString(16).padStart(130, '0')}`);
    await globalThis.fetch(`${BASE}/echo`);
    // a signature in an action and in a stream frame too
    run.emit({ k: 'in', c: 'agara-acct', d: `{"note":"${old}"}` });
  } finally { await run.stop('test'); }
  const text = JSON.stringify([...readEvents(L.cfg.logDir)]).toLowerCase();
  assert.ok(text.includes('old echo [redacted]'));
  assert.ok(!text.includes('bc'.repeat(65)), 'the old signature is gone from every event');
});
