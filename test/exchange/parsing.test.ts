import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseLpTerms, parseMarket, parseRealizedCheckpoint, parseResolution } from '../../src/exchange/markets.ts';
import { PythPriceStream, parsePythPayload } from '../../src/exchange/prices.ts';
import { parseRecovery, normalizeResponseContracts } from '../../src/exchange/errors.ts';
import { loadExchangeEnv } from '../../src/exchange/config.ts';
import {
  checkEnginePrice, complementPriceMicro, engineToMicroPrice, meetsMinNotional, microToEnginePrice, minSharesForNotional,
  orderAmounts, roundPriceMicroToTick, tokenIdToBigInt,
} from '../../src/exchange/units.ts';

const ENGINE = { tick_size: 10, price_scale: 1000, size_scale: 1000, min_price: 10, max_price: 990 };
const market = (extra: object = {}) => ({
  id: 'm1', condition_id: '0xc', question: 'Q?', is_accepting_orders: true, neg_risk_id: null,
  outcomes: [{ index: 0, token_id: 'Y', label: 'Yes' }, { index: 1, token_id: 'N', label: 'No' }],
  engine_config: ENGINE, end_time: '2026-12-01T00:00:00Z', event: { id: 'e', slug: 's', title: 'T', end_time: '2026-11-30T00:00:00Z' },
  display: { observe_at: '2026-11-29T00:00:00Z', pyth_pro_symbol: 'Crypto.BTC/USD' }, ...extra,
});

test('units: amounts, complement, ticks, notional, ids', () => {
  assert.deepEqual(orderAmounts('BUY', 333_333n, 333_333n), { makerAmount: 111_110n, takerAmount: 333_333n });
  assert.deepEqual(orderAmounts('SELL', 500_000n, 2_000_000n), { makerAmount: 2_000_000n, takerAmount: 1_000_000n });
  assert.equal(complementPriceMicro(450_000n), 550_000n);
  const cfg = { tickSize: 10, priceScale: 1000, sizeScale: 1000, minPrice: 10, maxPrice: 990 };
  assert.equal(engineToMicroPrice(450, 1000), 450_000n);
  assert.equal(microToEnginePrice(455_999n, 1000), 455n);
  assert.equal(checkEnginePrice(455, cfg), 'off_tick');
  assert.equal(checkEnginePrice(1000, cfg), 'out_of_range');
  assert.equal(checkEnginePrice(450, cfg), 'ok');
  assert.equal(roundPriceMicroToTick(455_000n, cfg, 'down'), 450_000n);
  assert.equal(roundPriceMicroToTick(455_000n, cfg, 'up'), 460_000n);
  assert.equal(meetsMinNotional(10_000n, 10_000_000n), true); // 1c * 10 shares = 0.10
  assert.equal(meetsMinNotional(10_000n, 9_999_999n), false);
  assert.equal(minSharesForNotional(30_000n, 1_000_000n), 4_000_000n); // ceil(0.10/0.03)=3.34 → 4 whole shares
  assert.equal(tokenIdToBigInt('0x10'), 16n);
  assert.throws(() => tokenIdToBigInt('12a'), /invalid token id/);
});

test('parseMarket: identity, engine config, earliest end, observe_at, neg-risk', () => {
  const m = parseMarket(market())!;
  assert.equal(m.yesTokenId, 'Y');
  assert.equal(m.noTokenId, 'N');
  assert.deepEqual(m.engine, { tickSize: 10, priceScale: 1000, sizeScale: 1000, minPrice: 10, maxPrice: 990 });
  assert.equal(m.endsAtMs, Date.parse('2026-11-30T00:00:00Z'));
  assert.equal(m.observeAtMs, Date.parse('2026-11-29T00:00:00Z'));
  assert.equal(m.negRisk, false);
  assert.equal(parseMarket(market({ neg_risk_id: 'x' }))!.negRisk, true);
  assert.equal(parseMarket(market({ end_time: '2026-12-01' })), null, 'timezone-less end time rejects the market');
  assert.equal(parseMarket(market({ outcomes: [{ token_id: 'Y' }] })), null);
  assert.equal(parseMarket(market({ engine_config: null })), null);
});

test('parseResolution: all advertised winners must agree', () => {
  assert.equal(parseResolution(market()), null, 'not resolved');
  const r = parseResolution(market({ state: 'RESOLVED', winning_token_id: 'N', resolution_outcome: 'no', outcomes: [{ index: 0, token_id: 'Y', label: 'Yes', resolution_price_micro: '0' }, { index: 1, token_id: 'N', label: 'No', resolution_price_micro: 1000000 }] }))!;
  assert.equal(r.winningTokenId, 'N');
  assert.equal(r.winningOutcome, 1);
  assert.equal(parseResolution(market({ state: 'RESOLVED', winning_token_id: 'Y', resolution_outcome: 'No' })), null, 'conflict');
  assert.equal(parseResolution(market({ state: 'RESOLVED', resolution_outcome: 'VOID' })), null);
});

test('parseRealizedCheckpoint', () => {
  const ok = {
    currency: 'USDC', amountScale: 12, timezone: 'UTC', throughEvent: { shardId: 3, eventSeq: '123456789012345678901' },
    totals: { allTime: { sales: '1.500000000000', directMerges: '-0.250000000000', redemptions: '0.000000000001', total: '1.250000000001' } },
    coverageStartedAt: '2026-10-01T00:00:00Z', reportingStartedAt: '2026-10-01T00:00:00+00:00', asOf: '2026-11-12T00:00:00Z', pendingOperations: 0,
  };
  const c = parseRealizedCheckpoint(ok);
  assert.equal(c.total, 1_250_000_000_001n);
  assert.equal(c.directMerges, -250_000_000_000n);
  assert.equal(c.eventSeq, 123456789012345678901n);
  assert.throws(() => parseRealizedCheckpoint({ ...ok, totals: { allTime: { ...ok.totals.allTime, total: '1.000000000000' } } }), /do not match/);
  assert.throws(() => parseRealizedCheckpoint({ ...ok, amountScale: 6 }), /scale/);
});

test('parseLpTerms', () => {
  const now = Date.parse('2026-11-12T00:00:00Z');
  const base = { eligible: true, epoch_date: '2026-11-12', epoch_ends_at: '2026-11-13T00:00:00Z', markets: [{ market_id: 'm1', phase: 'ACTIVE', max_spread_micro: 30000, min_shares_micro: '50000000', pool_micro: '100000000' }, { market_id: 'm2', phase: 'UPCOMING' }] };
  const t = parseLpTerms(base, now);
  assert.equal(t.markets.size, 1);
  assert.equal(t.markets.get('m1')!.minSharesMicro, 50_000_000n);
  assert.throws(() => parseLpTerms({ ...base, eligible: false }, now), /eligible/);
  assert.throws(() => parseLpTerms({ ...base, markets: [...base.markets, base.markets[0]] }, now), /duplicate/);
  assert.throws(() => parseLpTerms({ ...base, markets: [{ market_id: 'x', phase: 'PAUSED' }] }, now), /phase/);
  assert.throws(() => parseLpTerms(base, Date.parse('2026-11-14T00:00:00Z')), /past/);
});

test('recovery parsing and legacy normalisation', () => {
  assert.deepEqual(parseRecovery({ strategy: 'retry_after', after_seconds: 2 }), { strategy: 'retry_after', afterSeconds: 2, resource: null, known: true });
  assert.equal(parseRecovery({ strategy: 'retry_after', after_seconds: 1.5 }).known, false);
  assert.equal(parseRecovery({ strategy: 'retry', extra: 1 }).known, false);
  assert.equal(parseRecovery({ strategy: 'check_status', resource: { kind: 'order', order_id: '11111111-1111-4111-8111-111111111111' } }).known, true);
  assert.equal(parseRecovery({ strategy: 'teleport' }).known, false);
  const n = normalizeResponseContracts({ internal_id: 'a', exchange: 'AGARA', status: 'FAILED', error: 'provider stack trace' }) as any;
  assert.equal(n.error, undefined);
  assert.equal(n.failure.code, 'internal_error');
});

test('Pyth payload parsing and strictly-newer ingest', () => {
  const pts = parsePythPayload({ parsed: [{ id: 'Crypto.BTC/USD', price: { price: '10123456789', expo: -8, publish_time_ms: 1000 } }, { id: 'X', price: { price: 0, expo: 0, publish_time_ms: 1 } }, { id: 'Y', price: {} }] });
  assert.equal(pts.length, 1);
  assert.equal(pts[0]!.mantissa, 10_123_456_789n);
  assert.ok(Math.abs(pts[0]!.price - 101.23456789) < 1e-9);
  const seen: number[] = [];
  const s = new PythPriceStream({ apiUrl: 'https://api.test', fetch: (async () => { throw new Error('unused'); }) as any, onPrice: (p) => seen.push(p.publishTimeMs) });
  s.setSymbols(['A']);
  const f = (t: number, id = 'A') => ({ parsed: [{ id, price: { price: 5, expo: 0, publish_time_ms: t } }] });
  s.ingest(f(10));
  s.ingest(f(10));
  s.ingest(f(9));
  s.ingest(f(11));
  s.ingest(f(12, 'B'));
  assert.deepEqual(seen, [10, 11]);
  s.ingest(f(20), -1); // stale generation dropped
  assert.equal(s.latest('A')!.publishTimeMs, 11);
});

test('Pyth stream: one SSE connection for sorted symbols; reconnects on symbol change', async () => {
  const urls: string[] = [];
  const enc = new TextEncoder();
  const fetchFn = (async (url: string, init: RequestInit) => {
    urls.push(url);
    const body = new ReadableStream<Uint8Array>({
      start(ctrl) {
        ctrl.enqueue(enc.encode(': keepalive\n'));
        ctrl.enqueue(enc.encode('data: {"parsed":[{"id":"B","price":{"price":"7","expo":-1,"publish_time_ms":5}}]}\n'));
        init.signal!.addEventListener('abort', () => ctrl.error(new Error('aborted')));
      },
    });
    return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  }) as unknown as typeof fetch;
  const got: string[] = [];
  const s = new PythPriceStream({ apiUrl: 'https://api.test/', fetch: fetchFn, onPrice: (p) => got.push(`${p.symbol}@${p.price}`), reconnectDelayMs: 5 });
  s.setSymbols(['B', 'A']);
  s.start();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(urls[0], 'https://api.test/api/v1/prices/stream?symbols=A%2CB');
  assert.deepEqual(got, [`B@${7 * 10 ** -1}`]);
  s.setSymbols(['C']);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(urls.at(-1), 'https://api.test/api/v1/prices/stream?symbols=C');
  assert.equal(s.latest('B'), null);
  await s.stop();
});

test('loadExchangeEnv validates names without echoing values', () => {
  const env = { AGARA_VENUE: 'prod', AGARA_PAT: 'agt_x', AGARA_PRIVATE_KEY: `0x${'01'.repeat(32)}`, AGARA_DEPOSIT_WALLET: '0x279640887C3806d4FBd424bb0B58F0430CE661C1' };
  const e = loadExchangeEnv(env);
  assert.equal(e.venue.domain.chainId, 8453);
  assert.equal(e.orderRoute, 'order_v1');
  assert.equal(loadExchangeEnv({ ...env, AGARA_ORDER_ROUTE: 'trade_v1' }).orderRoute, 'trade_v1');
  assert.throws(() => loadExchangeEnv({ ...env, AGARA_PAT: 'secret-value' }), (err: Error) => /AGARA_PAT/.test(err.message) && !err.message.includes('secret-value'));
  assert.throws(() => loadExchangeEnv({ ...env, AGARA_VENUE: 'mainnet' }), /AGARA_VENUE/);
});

test('Pyth stream retries after a non-2xx without leaking the body', async () => {
  let n = 0;
  let cancelled = 0;
  const fetchFn = (async () => {
    n++;
    const body = new ReadableStream({ cancel() { cancelled++; } });
    return new Response(body, { status: 503 });
  }) as unknown as typeof fetch;
  const states: string[] = [];
  const s = new PythPriceStream({ apiUrl: 'https://api.test', fetch: fetchFn, reconnectDelayMs: 5, onState: (x) => states.push(String(x.error)) });
  s.setSymbols(['A']);
  s.start();
  await new Promise((r) => setTimeout(r, 30));
  await s.stop();
  assert.ok(n >= 2, 'retried');
  assert.equal(cancelled, n, 'every rejected body cancelled');
  assert.match(states[0]!, /HTTP 503/);
});
