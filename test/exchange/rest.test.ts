// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { AgaraRestClient } from '../../src/exchange/rest.ts';
import { AgaraError } from '../../src/exchange/errors.ts';
import { OrderSigner } from '../../src/exchange/signing.ts';
import type { SignedOrderEntry } from '../../src/exchange/signing.ts';

const vectors = JSON.parse(readFileSync(new URL('./vectors.json', import.meta.url), 'utf8'));
const TOKEN = 'agt_test_not_a_real_token';

interface Call {
  method: string;
  url: URL;
  headers: Record<string, string>;
  body: any;
}

type Reply = { status?: number; body?: unknown; headers?: Record<string, string>; throw?: unknown };

function fakeFetch(replies: Reply[] | ((c: Call) => Reply)) {
  const calls: Call[] = [];
  const fn = (async (input: URL | string, init: RequestInit = {}) => {
    const call: Call = {
      method: init.method ?? 'GET',
      url: new URL(String(input)),
      headers: { ...(init.headers as Record<string, string>) },
      body: init.body === undefined ? undefined : JSON.parse(String(init.body)),
    };
    calls.push(call);
    const r = typeof replies === 'function' ? replies(call) : replies.shift();
    if (!r) throw new Error('no reply queued');
    if (r.throw) throw r.throw;
    const text = r.body === undefined ? '' : typeof r.body === 'string' ? r.body : JSON.stringify(r.body);
    return new Response(text, { status: r.status ?? 200, headers: r.headers });
  }) as unknown as typeof fetch;
  return { fn, calls };
}

function client(f: typeof fetch, route: 'trade_v1' | 'order_v1' = 'order_v1', extra: object = {}) {
  return new AgaraRestClient({ baseUrl: 'https://trade.test/', apiUrl: 'https://api.test', token: TOKEN, orderRoute: route, fetch: f, sleep: async () => {}, ...extra });
}

async function entries(n: number, route: 'trade_v1' | 'order_v1'): Promise<SignedOrderEntry[]> {
  const signer = new OrderSigner({ privateKey: vectors.keys.k01, depositWallet: '0x279640887C3806d4FBd424bb0B58F0430CE661C1', domain: { chainId: 84532, exchangeContract: '0x933740F87931741dEB8944E177C21b8F497dcDAd' } });
  const out = [];
  for (let i = 0; i < n; i++) {
    out.push(await signer.signEntry({ tokenId: '123', side: i % 2 ? 'SELL' : 'BUY', priceMicro: 500_000n, sharesMicro: 1_000_000n, salt: BigInt(i + 1), timeInForce: 'GTC', postOnly: true, route, nowSeconds: 1_762_950_000 }));
  }
  return out;
}

test('auth header, base URL trimming, JSON content type', async () => {
  const { fn, calls } = fakeFetch([{ body: { summaries: [{ exchange: 'AGARA', accounting_status: 'AVAILABLE', cash_balance_micro: '12345678', free_cash_micro: '10000000', as_of: '2026-11-12T00:00:00Z' }] } }]);
  const cash = await client(fn).getCash();
  assert.equal(calls[0]!.url.toString(), 'https://trade.test/trade/v1/portfolio/summary?exchanges=AGARA');
  assert.equal(calls[0]!.headers.Authorization, `Bearer ${TOKEN}`);
  assert.equal(cash.cashBalanceMicro, 12_345_678n);
  assert.equal(cash.freeCashMicro, 10_000_000n);
});

test('rejects non-PAT token and bad route at construction', () => {
  assert.throws(() => new AgaraRestClient({ baseUrl: 'https://x', token: 'eyJhbGc', orderRoute: 'order_v1' }), /agt_/);
  assert.throws(() => new AgaraRestClient({ baseUrl: 'https://x', token: TOKEN, orderRoute: 'v2' as any }), /orderRoute/);
});

test('batch placement goes to the configured route with SDK-identical bodies', async () => {
  for (const route of ['order_v1', 'trade_v1'] as const) {
    const es = await entries(3, route);
    const { fn, calls } = fakeFetch([
      {
        status: route === 'order_v1' ? 202 : 200,
        body: {
          as_of: '2026-11-12T00:00:00Z',
          results: [
            { index: 0, outcome: 'accepted', order_id: '11111111-1111-4111-8111-111111111111', status: 'OPEN' },
            { index: 1, outcome: 'rejected', failure: { code: 'post_only_would_cross', title: 'Post-only order would cross', recovery: { strategy: 'none' } } },
            { index: 2, outcome: 'unknown', status: 'UNKNOWN', pending_operation: 'SUBMIT', code: 'OUTCOME_UNKNOWN' },
          ],
        },
      },
    ]);
    const res = await client(fn, route).placeOrders(es);
    assert.equal(calls[0]!.method, 'POST');
    assert.equal(calls[0]!.url.pathname, route === 'order_v1' ? '/order/v1/orders/signed/batch' : '/trade/v1/orders/signed/batch');
    assert.equal(calls[0]!.body.orders.length, 3);
    assert.equal(calls[0]!.body.orders[0].timestamp, route === 'order_v1' ? '1762950000' : '0');
    assert.equal(calls[0]!.body.orders[0].order_hash, es[0]!.signed.orderHash);
    assert.deepEqual(res.results.map((r) => r.outcome), ['accepted', 'rejected', 'unknown']);
    assert.equal(res.results[0]!.orderId, '11111111-1111-4111-8111-111111111111');
    assert.equal(res.results[1]!.failure?.code, 'post_only_would_cross');
    assert.equal(res.results[2]!.orderHash, es[2]!.signed.orderHash);
  }
});

test('batch: missing rows, duplicate_order and legacy rejections become typed outcomes', async () => {
  const es = await entries(3, 'trade_v1');
  const { fn } = fakeFetch([
    {
      body: {
        results: [
          { index: 0, outcome: 'rejected', code: 'INSUFFICIENT_BALANCE', message: 'provider text' }, // legacy shape
          { index: 1, outcome: 'rejected', failure: { code: 'duplicate_order', title: 'Duplicate order', recovery: { strategy: 'none' } } },
          { index: 7, outcome: 'accepted', order_id: 'x' }, // out of range: ignored
        ],
      },
    },
  ]);
  const res = await client(fn, 'trade_v1').placeOrders(es);
  assert.equal(res.results[0]!.outcome, 'rejected');
  assert.equal(res.results[0]!.failure?.code, 'insufficient_balance');
  assert.equal(res.results[1]!.outcome, 'unknown', 'duplicate_order must be resolved by hash');
  assert.equal(res.results[2]!.outcome, 'unknown');
  assert.equal(res.results[2]!.code, 'missing_result');
});

test('batch cap is 32', async () => {
  const es = await entries(1, 'order_v1');
  await assert.rejects(client(fakeFetch([]).fn).placeOrders(Array(33).fill(es[0])), /exceeds 32/);
});

test('429 Problem Details: typed, retryable, Retry-After honoured by the opt-in policy', async () => {
  const problem = { type: 'urn:agara:problem:rate-limited', title: 'Rate limited', status: 429, code: 'rate_limited', request_id: 'r1', recovery: { strategy: 'retry_after', after_seconds: 1 } };
  const slept: number[] = [];
  const { fn, calls } = fakeFetch([
    { status: 429, body: problem, headers: { 'content-type': 'application/problem+json', 'retry-after': '2' } },
    { body: { summaries: [{ exchange: 'AGARA', accounting_status: null, cash_balance_micro: '1', free_cash_micro: '1' }] } },
  ]);
  const c = client(fn, 'order_v1', { retry: { maxRetries: 3, initialBackoffMs: 250, maxBackoffMs: 8000, jitter: 0, respectRetryAfter: true }, sleep: async (ms: number) => void slept.push(ms) });
  await c.getCash();
  assert.equal(calls.length, 2);
  assert.deepEqual(slept, [2000]);

  // Without a policy the typed error surfaces.
  const { fn: fn2 } = fakeFetch([{ status: 429, body: problem }]);
  const err: AgaraError = await client(fn2).getCash().catch((e) => e);
  assert.ok(err instanceof AgaraError);
  assert.equal(err.kind, 'rate_limited');
  assert.equal(err.code, 'rate_limited');
  assert.equal(err.isRetryable, true);
  assert.equal(err.retryAfterSeconds, 1);
  assert.equal(err.requestId, 'r1');
  assert.equal(err.definitelyUnsubmitted, true);
});

test('5xx without retry recovery is not retried; 503 Order Service body maps its code', async () => {
  const { fn, calls } = fakeFetch([{ status: 503, body: { status: 'REJECTED', error_code: 'AUTH_UNAVAILABLE', message: 'try later' } }]);
  const c = client(fn, 'order_v1', { retry: { maxRetries: 3, initialBackoffMs: 1, maxBackoffMs: 1, jitter: 0, respectRetryAfter: true } });
  const err: AgaraError = await c.placeOrders(await entries(1, 'order_v1')).catch((e) => e);
  assert.equal(calls.length, 1);
  assert.equal(err.kind, 'server');
  assert.equal(err.code, 'AUTH_UNAVAILABLE');
  assert.equal(err.isRetryable, false);
  assert.equal(err.definitelyUnsubmitted, false);
});

test('retry recovery on a non-retryable code is inert (SDK downgrade rule)', async () => {
  const { fn } = fakeFetch([{ status: 422, body: { type: 't', title: 'Bad', status: 422, code: 'validation_failed', recovery: { strategy: 'retry' } } }]);
  const err: AgaraError = await client(fn).getCash().catch((e) => e);
  assert.equal(err.kind, 'rejected');
  assert.equal(err.recovery?.known, false);
  assert.equal(err.isRetryable, false);
});

test('per-request timeout yields a transport error with unknown submission', async () => {
  const hang = (async (_u: unknown, init: RequestInit) =>
    new Promise((_r, reject) => init.signal!.addEventListener('abort', () => reject(init.signal!.reason)))) as unknown as typeof fetch;
  const c = new AgaraRestClient({ baseUrl: 'https://t', token: TOKEN, orderRoute: 'order_v1', fetch: hang, timeoutMs: 20 });
  const err: AgaraError = await c.getCash().catch((e) => e);
  assert.equal(err.kind, 'transport');
  assert.match(err.message, /timeout after 20 ms/);
  assert.equal(err.definitelyUnsubmitted, false);
  assert.equal(err.isRetryable, true);
});

test('connect failure is definitely unsubmitted', async () => {
  const { fn } = fakeFetch([{ throw: Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }) }]);
  const err: AgaraError = await client(fn).getCash().catch((e) => e);
  assert.equal(err.kind, 'transport');
  assert.equal(err.definitelyUnsubmitted, true);
});

test('cancel by id / by hash on both routes', async () => {
  const hash = `0x${'ab'.repeat(32)}`;
  const id = '22222222-2222-4222-8222-222222222222';
  {
    const { fn, calls } = fakeFetch([{ status: 202, body: { order_id: id, status: 'CANCEL_UNKNOWN', pending_operation: 'CANCEL' } }, { body: { order_id: id, status: 'CANCELLED', pending_operation: 'NONE' } }]);
    const c = client(fn, 'order_v1');
    const r1 = await c.cancelOrder(id);
    assert.equal(calls[0]!.method, 'DELETE');
    assert.equal(calls[0]!.url.pathname, `/order/v1/orders/${id}`);
    assert.equal(r1.outcomeUnknown, true);
    const r2 = await c.cancelOrderByHash(hash);
    assert.equal(calls[1]!.url.pathname, `/order/v1/orders/by-hash/${hash}`);
    assert.equal(r2.outcomeUnknown, false);
    assert.equal(r2.status, 'CANCELLED');
  }
  {
    const { fn, calls } = fakeFetch([{ body: { order: { internal_id: id, status: 'OPEN' } } }, { status: 202, body: { order_id: id, status: 'OPEN', pending_operation: 'CANCEL' } }]);
    const r = await client(fn, 'trade_v1').cancelOrderByHash(hash);
    assert.equal(calls[0]!.method, 'GET');
    assert.equal(calls[0]!.url.pathname, `/trade/v1/orders/by-hash/${hash}`);
    assert.equal(calls[1]!.method, 'DELETE');
    assert.equal(calls[1]!.url.pathname, `/trade/v1/orders/${id}`);
    assert.equal(r.outcomeUnknown, true);
  }
});

test('cancel-all: order_v1 sends a request_id that the caller can reuse; trade_v1 sends no body', async () => {
  const { fn, calls } = fakeFetch([
    { status: 202, body: { status: 'CANCEL_UNKNOWN', pending_operation: 'CANCEL_ALL', code: 'OUTCOME_UNKNOWN' } },
    { body: { request_id: 'x', status: 'COMPLETED', cancelled_count: '3', command_sequence: '12346' } },
  ]);
  const c = client(fn, 'order_v1');
  const first = await c.cancelAll();
  assert.match(first.requestId!, /^[0-9a-f-]{36}$/);
  assert.deepEqual(calls[0]!.body, { request_id: first.requestId });
  assert.equal(first.outcomeUnknown, true);
  const second = await c.cancelAll({ requestId: first.requestId! });
  assert.deepEqual(calls[1]!.body, { request_id: first.requestId });
  assert.equal(second.outcomeUnknown, false);
  assert.equal(second.cancelledCount, 3n);

  const t = fakeFetch([{ status: 202, body: { pending_operation: 'CANCEL_ALL', wallet_ids: ['w1'] } }]);
  const r = await client(t.fn, 'trade_v1').cancelAll();
  assert.equal(t.calls[0]!.url.pathname, '/trade/v1/orders/cancel-all');
  assert.equal(t.calls[0]!.body, undefined);
  assert.deepEqual(r.walletIds, ['w1']);
  assert.equal(r.outcomeUnknown, true);
});

test('lookupPlacement: 404 is absence (null), unresolved is null, OPEN is accepted', async () => {
  const hash = `0x${'cd'.repeat(32)}` as const;
  const { fn } = fakeFetch([
    { status: 404, body: { status: 'REJECTED', code: 'ORDER_NOT_FOUND' } },
    { body: { status: 'UNKNOWN', pending_operation: 'SUBMIT', order_id: 'a' } },
    { body: { order_id: 'b', status: 'OPEN', pending_operation: 'NONE' } },
    { body: { order: { internal_id: 'c', status: 'REJECTED', failure: { code: 'insufficient_balance', title: 'x', recovery: { strategy: 'none' } } } } },
  ]);
  const c = client(fn, 'order_v1');
  assert.equal(await c.lookupPlacement(hash), null);
  assert.equal(await c.lookupPlacement(hash), null);
  const ok = await c.lookupPlacement(hash, 4);
  assert.equal(ok?.outcome, 'accepted');
  assert.equal(ok?.index, 4);
  const rej = await c.lookupPlacement(hash);
  assert.equal(rej?.outcome, 'rejected');
  assert.equal(rej?.failure?.code, 'insufficient_balance');
});

test('open orders: walks pages and refuses incomplete snapshots', async () => {
  const row = (id: string, extra: object = {}) => ({ exchange: 'AGARA', internal_id: id, token_id: '1', side: 'BUY', price_micro: '450000', original_size_micro: '10000000', size_matched_micro: '2500000', order_hash: `0x${'00'.repeat(32)}`, ...extra });
  const { fn, calls } = fakeFetch([
    { body: { orders: [row('a')], pagination: { next_cursor: 'c1' }, unavailable_exchanges: [] } },
    { body: { orders: [row('b', { remaining_size_micro: '5' })], pagination: { next_cursor: null }, unavailable_exchanges: [] } },
  ]);
  const orders = await client(fn).listOpenOrders(['1']);
  assert.deepEqual(calls[0]!.body, { token_ids: ['1'], exchanges: ['AGARA'], limit: 500 });
  assert.deepEqual(calls[1]!.body, { token_ids: ['1'], exchanges: ['AGARA'], limit: 500, cursor: 'c1' });
  assert.equal(orders.length, 2);
  assert.equal(orders[0]!.remainingSizeMicro, 7_500_000n);
  assert.equal(orders[1]!.remainingSizeMicro, 5n);

  for (const bad of [
    { orders: [], pagination: { next_cursor: null }, unavailable_exchanges: ['AGARA'] },
    { orders: [], unavailable_exchanges: [] },
    { orders: [{ ...row('z'), exchange: 'OTHER_EXCHANGE' }], pagination: { next_cursor: null } },
  ]) {
    const err: AgaraError = await client(fakeFetch([{ body: bad }]).fn).listOpenOrders().catch((e) => e);
    assert.equal(err.kind, 'invalid_response');
  }
  const loop = fakeFetch(() => ({ body: { orders: [], pagination: { next_cursor: 'same' } } }));
  await assert.rejects(client(loop.fn).listOpenOrders(), /did not advance/);
});

test('positions, orderbook float→micro, split/merge bodies, batch identity', async () => {
  const hash = `0x${'12'.repeat(32)}`;
  const { fn, calls } = fakeFetch([
    { body: { positions: [{ exchange: 'AGARA', token_id: '9', condition_id: '0xc', shares_micro: '3000000', avg_price_micro: '410000' }], unavailable_exchanges: [] } },
    { body: { bids: [{ price: 0.53, size: 120.5 }], asks: [{ price: 0.57, size: 10 }], timestamp: 't', hash: 'h', tick_size: '0.01' } },
    { status: 201, body: { batch_hash: hash, status: 'PENDING', as_of: 'x' } },
    { status: 201, body: { batch_hash: hash, status: 'PENDING', as_of: 'x' } },
    { body: { batch_hash: hash.toUpperCase().replace('0X', '0x'), status: 'SETTLED' } },
  ]);
  const c = client(fn);
  const pos = await c.listPositions();
  assert.deepEqual(calls[0]!.body, { condition_ids: [], exchanges: ['AGARA'] });
  assert.equal(pos[0]!.sharesMicro, 3_000_000n);
  const book = await c.getOrderbook('9');
  assert.equal(calls[1]!.url.pathname, '/trade/v1/orderbook/9');
  assert.deepEqual(book.bids[0], { priceMicro: 530_000n, sizeMicro: 120_500_000n });
  await c.splitPosition('0xc', 5_000_000n);
  assert.deepEqual(calls[2]!.body, { condition_id: '0xc', collateral_amount_micro: '5000000' });
  await c.mergePosition('0xc', 2_000_000n);
  assert.deepEqual(calls[3]!.body, { condition_id: '0xc', shares_micro: '2000000' });
  const b = await c.getBatch(hash);
  assert.equal(b.status, 'SETTLED');
});

test('catalog: public host, no auth, cursor walk with cap and repeat guard', async () => {
  const { fn, calls } = fakeFetch([
    { body: { markets: [{ condition_id: 'a' }], pagination: { next_cursor: 'p2' } } },
    { body: { markets: [{ condition_id: 'b' }], pagination: { next_cursor: null } } },
  ]);
  const all = await client(fn).listAllMarkets();
  assert.equal(all.length, 2);
  assert.equal(calls[0]!.url.origin, 'https://api.test');
  assert.equal(calls[0]!.url.searchParams.get('source'), 'agara');
  assert.equal(calls[0]!.url.searchParams.get('state'), 'ACTIVE');
  assert.equal(calls[0]!.url.searchParams.get('limit'), '100');
  assert.equal(calls[0]!.headers.Authorization, undefined);
  assert.equal(calls[1]!.url.searchParams.get('cursor'), 'p2');

  const ev = fakeFetch([{ body: { events: [], pagination: { next_cursor: null } } }]);
  await client(ev.fn).listAllEvents({ category: 'crypto' });
  const q = ev.calls[0]!.url.searchParams;
  assert.equal(q.get('source'), 'AGARA');
  assert.equal(q.get('exclude_ended'), 'false');
  assert.equal(q.get('category'), 'crypto');
  assert.equal(q.get('root'), 'crypto');
  // events are strict about pagination
  await assert.rejects(client(fakeFetch([{ body: { events: [] } }]).fn).listAllEvents(), /next_cursor/);
});

test('trades walk stops at the since cutoff and skips non-AGARA rows', async () => {
  const t = (id: string, at: string, exchange = 'AGARA') => ({ trade_id: id, exchange, executed_at: at });
  const { fn } = fakeFetch([
    { body: { trades: [t('1', '2026-11-12T10:00:00Z'), t('2', '2026-11-12T09:00:00Z', 'OTHER_EXCHANGE')], pagination: { next_cursor: 'n' }, unavailable_exchanges: [] } },
    { body: { trades: [t('3', '2026-11-12T08:00:00Z'), t('4', '2026-11-11T00:00:00Z')], pagination: { next_cursor: 'n2' }, unavailable_exchanges: [] } },
  ]);
  const rows = await client(fn).listTrades(new Date('2026-11-12T00:00:00Z'));
  assert.deepEqual(rows.map((r) => r.trade_id), ['1', '3']);
});

test('LP terms and realized P&L endpoints', async () => {
  const { fn, calls } = fakeFetch([{ body: { eligible: true } }, { body: { currency: 'USDC' } }]);
  const c = client(fn);
  await c.getLpIncentives();
  await c.getRealizedPnl();
  assert.equal(calls[0]!.url.pathname, '/trade/v1/lp-incentives');
  assert.equal(calls[1]!.url.pathname, '/trade/v1/portfolio/pnl/realized');
  assert.equal(calls[1]!.url.search, '?granularity=day&window=1d');
});

test('beforeRequest hook runs before every attempt (pacer plug-in point)', async () => {
  const seen: string[] = [];
  const { fn } = fakeFetch([{ body: { status: 'ok' } }]);
  await client(fn, 'order_v1', { beforeRequest: async (i: any) => void seen.push(`${i.method} ${i.path} ${i.host}`) }).getStatus();
  assert.deepEqual(seen, ['GET /trade/v1/status trade']);
});

test('mutations are never retried after an ambiguous attempt, only after a refusal', async () => {
  const policy = { retry: { maxRetries: 3, initialBackoffMs: 1, maxBackoffMs: 1, jitter: 0, respectRetryAfter: false } };
  const problem429 = { type: 't', title: 'Rate limited', status: 429, code: 'rate_limited', recovery: { strategy: 'retry_after', after_seconds: 1 } };
  // timeout on a split: surfaced, not repeated
  let n = 0;
  const hangOnce = (async (_u: unknown, init: RequestInit) => {
    n++;
    return new Promise((_r, reject) => init.signal!.addEventListener('abort', () => reject(init.signal!.reason)));
  }) as unknown as typeof fetch;
  const c = new AgaraRestClient({ baseUrl: 'https://t', token: TOKEN, orderRoute: 'order_v1', fetch: hangOnce, timeoutMs: 10, sleep: async () => {}, ...policy });
  const err: AgaraError = await c.splitPosition('0xc', 1n).catch((e) => e);
  assert.equal(n, 1);
  assert.equal(err.definitelyUnsubmitted, false);
  // 429 on a placement: refused, so retried
  const { fn, calls } = fakeFetch([{ status: 429, body: problem429 }, { status: 202, body: { results: [] } }]);
  await client(fn, 'order_v1', policy).placeOrders(await entries(1, 'order_v1'));
  assert.equal(calls.length, 2);
  // retryable 5xx (server_restarting) on a GET is retried, on a POST it is not
  const p503 = { type: 't', title: 'Restarting', status: 503, code: 'server_restarting', recovery: { strategy: 'retry' } };
  const g = fakeFetch([{ status: 503, body: p503 }, { body: { status: 'ok' } }]);
  await client(g.fn, 'order_v1', policy).getStatus();
  assert.equal(g.calls.length, 2);
  const m = fakeFetch([{ status: 503, body: p503 }]);
  await assert.rejects(client(m.fn, 'order_v1', policy).mergePosition('0xc', 1n));
  assert.equal(m.calls.length, 1);
});

test('cancel-all keeps its sweep id across failures until COMPLETED', async () => {
  const { fn, calls } = fakeFetch([
    { status: 503, body: { type: 't', title: 'x', status: 503, code: 'service_unavailable', recovery: { strategy: 'none' } } },
    { status: 202, body: { status: 'CANCEL_UNKNOWN', pending_operation: 'CANCEL_ALL' } },
    { body: { status: 'COMPLETED', cancelled_count: '0' } },
    { body: { status: 'COMPLETED', cancelled_count: '0' } },
  ]);
  const c = client(fn, 'order_v1');
  await assert.rejects(c.cancelAll());
  const id = c.pendingCancelAllRequestId;
  assert.ok(id);
  await c.cancelAll();
  await c.cancelAll();
  assert.equal(calls[1]!.body.request_id, id);
  assert.equal(calls[2]!.body.request_id, id);
  assert.equal(c.pendingCancelAllRequestId, null);
  await c.cancelAll();
  assert.notEqual(calls[3]!.body.request_id, id, 'a new sweep after completion');
});
