// Agara as a VenueAdapter. Every function here WRAPS existing code; nothing was moved or rewritten:
//   decoding          src/sm/state.ts Decoder (market sockets, account stream, Pyth, Bybit/Binance, REST replies)
//   order replies     src/sm/acct.ts classifyPlace / classifyLookup / classifyCancel
//   endpoint policy   src/core/net/orders.ts allowedEndpoint
//   live / paper      src/core/net/orders.ts LiveExecutor, src/core/paper.ts PaperExecutor
//   venue limits      src/exchange/units.ts (min/max notional, batch cap, GTD lead)
//   recording         src/venue-api/agara-recorder.ts startCapture (in-process, on the shared loop of src/core/loop.ts)
//   credentials       src/exchange/config.ts loadExchangeEnv, with exactly the trader's old checks (live.loadEnv)
//   discovery         src/core/net/agara.ts AgaraMarkets (live) + Decoder's reply decoding of GET /api/v1/events/<slug>
//
// The maker (src/mm) has its OWN decode path (src/mm/state.ts MakerState reads agara-mkt / agara-acct frames itself)
// and its own executor (src/mm/exec.ts over src/venue/agara.ts AgaraVenue). Neither goes through this adapter yet.

import { startCapture } from './agara-recorder.ts';
import type { Event } from '../core/events.ts';
import { LiveExecutor, allowedEndpoint, type LiveOptions } from '../core/net/orders.ts';
import { secretValues } from '../core/net/redact.ts';
import { PaperExecutor, type PaperOptions } from '../core/paper.ts';
import { loadExchangeEnv } from '../exchange/config.ts';
import { MAX_BATCH_ORDERS, MAX_ORDER_NOTIONAL_MICRO, MIN_GTD_LEAD_SECONDS, MIN_ORDER_NOTIONAL_MICRO } from '../exchange/units.ts';
import { classifyCancel, classifyLookup, classifyPlace } from '../sm/acct.ts';
import { DEFAULT_STATE, Decoder, srcOf } from '../sm/state.ts';
import { AGARA_MAKER } from './agara-maker.ts';
import { VenueConfigError, type CapProvenance, type ConnSpec, type LiveEnv, type VenueAdapter, type VenueCapabilities } from './types.ts';
import { checkPlace, roundToTick } from './util.ts';

const zero = (): number => 0;

export const AGARA_CAPS: VenueCapabilities = {
  venue: 'agara',
  price: { unit: 'cents', min: 1, max: 99, orderTick: 1, bookTick: 1, binaryComplement: true },
  size: { step: 0.01, minShares: null, minNotionalUsd: Number(MIN_ORDER_NOTIONAL_MICRO) / 1e6, maxNotionalUsd: Number(MAX_ORDER_NOTIONAL_MICRO) / 1e6 },
  fee: { kind: 'zero', taker: zero, maker: zero, reportedOnFill: true },
  book: { granularity: 'levels', sides: 'bids-and-asks', sequence: 'per-token', checksum: false, snapshotOnSubscribe: true, queuePosition: false },
  orders: {
    tifs: ['GTC', 'GTD', 'FAK', 'FOK'], postOnly: 'any-tif',
    clientOrderId: false, idempotentClientId: false, lookupBy: 'order-hash', cancelByClientId: false,
    batchPlaceMax: MAX_BATCH_ORDERS, batchCancelMax: MAX_BATCH_ORDERS, ordersPerSec: null, cancelsRateLimited: true,
    oneRequestAtATime: false, gtdMinLeadS: MIN_GTD_LEAD_SECONDS,
  },
  timing: { takerHoldMs: 120, takerHoldAppliesTo: 'crossing-non-post-only', restLagMs: DEFAULT_STATE.restLagMs, fillVsReply: 'either' },
  settlement: {
    kind: 'binary-up-down', payoutUsd: 1, reference: 'first', observation: 'single-print', twapWindowS: null,
    resultSource: "market_status 'market_resolved' frame (winning_token_id) on agara-mkt; REST event listing state RESOLVED", settleDelayMs: null,
  },
  auth: { style: 'bearer+per-order-signature', perOrderSignature: true, envVars: ['AGARA_VENUE', 'AGARA_ORDER_ROUTE', 'AGARA_PAT', 'AGARA_PRIVATE_KEY', 'AGARA_DEPOSIT_WALLET'] },
  account: { openOrders: true, positions: true, cash: true, sharedAccountAttribution: 'order-hash' },
};

export const AGARA_PROVENANCE: CapProvenance = {
  price: { how: 'code', note: 'per-market engine_config (tick_size / price_scale); every Up/Down market traded so far quotes whole cents; State priceTick 1' },
  size: { how: 'documented', note: 'src/exchange/units.ts: min 0.10 USDC, max 100,000 USDC notional; 0.01-share step is what the trading gate enforces' },
  fee: { how: 'measured', note: 'fee_micro was 0 on every fill to date; RiskConfig.haltOnFee halts on any non-zero fee' },
  book: { how: 'code', note: 'orderbook snapshot/delta frames with a per-token sequence and sequence_reset frames (src/exchange/frames.ts)' },
  orders: { how: 'code', note: 'venue accepts GTC/GTD/FAK/FOK and signed batches of 32; the taker LiveExecutor refuses GTD and sends one order per request' },
  timing: { how: 'measured', note: 'observed: crossing orders are held about 110-120 ms before matching (TAKE_ORDER_DELAY), first on stock markets, later on crypto too' },
  'timing.restLagMs': { how: 'code', note: 'StateConfig.restLagMs default' },
  'timing.fillVsReply': { how: 'code', note: "State keeps an 'early' queue: account events can beat the placement reply" },
  settlement: { how: 'code', note: "StateConfig.refAuthority 'first': the relay (Pyth) print at reference_at or the published reference, whichever comes first" },
  'settlement.settleDelayMs': { how: 'unknown' },
  auth: { how: 'code', note: 'src/exchange/config.ts loadExchangeEnv; PAT bearer + EIP-712 order signature (src/exchange/signing.ts)' },
  account: { how: 'code', note: 'POST /trade/v1/portfolio/open-orders/list and /positions/list; the account may be shared with a market maker, own orders told apart by order hash' },
};

/** Connections the Agara capture writes. `slot` is what src/sm/state.ts srcOf() returns for the name today. */
const conn = (name: string, match: 'exact' | 'prefix', role: ConnSpec['role'], note?: string): ConnSpec => ({ name, match, role, slot: srcOf(match === 'prefix' ? name + '0' : name), decoded: true, ...(note ? { note } : {}) });
export const AGARA_CONNS: readonly ConnSpec[] = [
  conn('agara-mkt-', 'prefix', 'market', 'one socket per 64 subscriptions (agara-mkt-0, -1, ...)'),
  conn('agara-acct', 'exact', 'account'),
  conn('paper-acct', 'exact', 'account', "the paper executor's simulated account stream"),
  conn('pyth', 'exact', 'reference', 'Pyth relay SSE: the settlement feed'),
  conn('bybit', 'exact', 'lead'),
  { name: 'binance-fut', match: 'exact', role: 'lead', slot: 'bybit', decoded: true, note: "takes the 'bybit' slot only with Decoder({lead:'binance-fut'}); srcOf() alone maps it to nothing" },
  conn('stk-bybit', 'exact', 'lead', 'stock perpetual leads'),
  conn('stk-binance', 'exact', 'lead', 'stock perpetual leads'),
  { name: 'ctl', match: 'exact', role: 'control', slot: null, decoded: true, note: 'operator and executor control input (kill, refused, unresolved)' },
];

// ── conformance sample: verbatim frames in the shapes the Agara venue sends (fixtures from test/sm/state.test.ts) ──
const T0 = 1_796_000_000_000;
const HASH = '0x' + 'ab'.repeat(32);
const OID = '0b3c6d1e-1111-4222-8333-944455556666';
let n = 0;
const ev = (dt: number, e: Record<string, unknown>): Event => ({ n: ++n, t: T0 + dt, ...e }) as Event;
const SAMPLE: Event[] = [
  ev(0, { k: 'req', id: 1, m: 'GET', u: 'https://app.agara.xyz/api/v1/events/btc-up-or-down-15m' }),
  ev(40, { k: 'res', id: 1, s: 200, ms: 40, d: JSON.stringify({ markets: [{ condition_id: '0xc0de', state: 'OPEN', display: { reference_at: '2026-12-09T10:00:00Z', observe_at: '2026-12-09T10:15:00Z', pyth_pro_symbol: 'Crypto.BTC/USD', reference_price: '91000.5' }, outcomes: [{ index: 0, token_id: '7' }, { index: 1, token_id: '8' }] }] }) }),
  ev(50, { k: 'open', c: 'agara-mkt-0', url: 'wss://app.agara.xyz/trade/v1/market-stream' }),
  ev(60, { k: 'in', c: 'agara-mkt-0', d: JSON.stringify({ op: 'update', channel: 'orderbook', token_id: '7', sequence: '12', data: { kind: 'snapshot', bids: [['450', '1000']], asks: [[460, 5000]], tick_size: 10, price_scale: 1000, size_scale: 1000 } }) }),
  ev(70, { k: 'in', c: 'agara-mkt-0', d: JSON.stringify({ op: 'update', channel: 'trades', condition_id: '0xc0de', sequence: '13', data: { kind: 'trade', fill_id: 'f1', taker_token_id: '7', maker_token_id: '8', side: 'BUY', price: 460, size: 2000, price_scale: 1000, size_scale: 1000, settlement_mode: 'MINT' } }) }),
  ev(80, { k: 'in', c: 'pyth', d: JSON.stringify({ parsed: [{ id: 'Crypto.BTC/USD', price: { price: '9100050000000', expo: -8, publish_time_ms: T0 + 79 } }] }) }),
  ev(90, { k: 'in', c: 'bybit', d: JSON.stringify({ topic: 'orderbook.1.BTCUSDT', type: 'snapshot', data: { s: 'BTCUSDT', b: [['91010.5', '1.2']], a: [['91010.6', '0.4']] } }) }),
  ev(100, { k: 'act', a: { type: 'place', cid: 'c1', market: '0xc0de', token: '7', side: 'BUY', price: 46, size: 2, tif: 'FAK', tag: 'conformance:sample' } }),
  ev(101, { k: 'req', id: 2, m: 'POST', u: 'https://app.agara.xyz/order/v1/orders/signed', cid: 'c1', d: JSON.stringify({ order_hash: HASH, signature: '[REDACTED]' }) }),
  ev(130, { k: 'res', id: 2, s: 200, ms: 29, d: JSON.stringify({ order_id: OID, status: 'OPEN' }) }),
  ev(140, { k: 'in', c: 'agara-acct', d: JSON.stringify({ op: 'update', channel: 'account_events', sequence: 100, data: { kind: 'fill', role: 'TAKER', fill_id: 'f2', order_id: OID, order_hash: HASH, token_id: '7', side: 'BUY', price: 460, size: 2000, price_scale: 1000, size_scale: 1000, settlement_mode: 'MINT', fee_micro: 0 } }) }),
  ev(150, { k: 'timer' }),
  ev(900_000, { k: 'in', c: 'agara-mkt-0', d: JSON.stringify({ op: 'update', channel: 'market_status', condition_id: '0xc0de', sequence: '14', data: { kind: 'market_resolved', winning_token_id: '7' } }) }),
];

/** What src/core/trader.ts main() did before venues were selectable, unchanged: accept a 64-hex key without 0x, read the
 * credentials (throws naming the variable, never the value), require the config base to be the credentials' venue and
 * the /order/v1 route; identity 'live:<venue>:<deposit wallet>'. */
function loadAgaraEnv(base: string, env: Record<string, string | undefined>): LiveEnv {
  const key = env.AGARA_PRIVATE_KEY?.trim();
  if (key && /^[0-9a-fA-F]{64}$/.test(key)) env.AGARA_PRIVATE_KEY = `0x${key}`; // accept keys stored without 0x
  const ex = loadExchangeEnv(env);
  if (ex.venue.baseUrl.replace(/\/+$/, '') !== base) throw new VenueConfigError(`config base ${base} is not the venue's (${ex.venue.name}) base`);
  if (ex.orderRoute !== 'order_v1') throw new VenueConfigError('the trader only speaks /order/v1');
  return {
    identity: `live:${ex.venue.name}:${ex.depositWallet.toLowerCase()}`,
    label: ex.venue.name,
    secrets: secretValues(ex.pat, ex.privateKey),
    createExecutor: (d) => new LiveExecutor({ ctx: d.ctx, base: d.base, killFile: d.killFile, blockedTokens: d.blockedTokens, maxInFlight: d.maxInFlight, onSecret: d.onSecret, journal: d.journal, creds: { pat: ex.pat, privateKey: ex.privateKey, depositWallet: ex.depositWallet, domain: ex.venue.domain } }),
  };
}

export const agaraAdapter: VenueAdapter<LiveOptions, PaperOptions> = {
  name: 'agara',
  caps: AGARA_CAPS,
  provenance: AGARA_PROVENANCE,
  conns: AGARA_CONNS,
  recording: {
    mode: 'in-process', entry: 'src/venue-api/agara-recorder.ts startCapture (opens the Agara, Pyth, Bybit and Binance sockets on the shared loop of src/core/loop.ts)',
    start: (o) => startCapture({ ...o, binance: o.feeds?.binance as boolean | 'fut' | undefined, stocks: o.feeds?.stocks as boolean | undefined }),
    defaultBase: 'https://app.agara.xyz',
  },
  newDecoder: (o) => new Decoder({ lead: o?.lead }),
  // DEFAULT_STATE in src/sm/state.ts IS the Agara configuration (priceTick 1 -> prices 1..99, sizeStep 0.01, refAuthority
  // 'first', Crypto.* leads), and DEFAULT_RISK its risk configuration (haltOnFee: fees are zero), so both stay empty.
  stateDefaults: () => ({}),
  secretEnvVars: ['AGARA_PAT', 'AGARA_PRIVATE_KEY'],
  // the taker trades on the market maker's account: a trader config must name the maker's markets (never traded)
  trader: { makerMarkets: 'required' },
  live: { loadEnv: (o) => loadAgaraEnv(o.base, o.env) },
  orders: {
    // Agara's allowlist takes the path only and refuses any query string itself
    allowedEndpoint: (method, path, query) => allowedEndpoint(method, path + query),
    classifyPlace: (status, body) => classifyPlace(status, body),
    // a null from the existing classifier means "still unknown" (404 is not proof of absence on Agara)
    classifyLookup: (status, body) => classifyLookup(status, body) ?? { kind: 'unknown' },
    classifyCancel: (status, body) => classifyCancel(status, body),
    roundPrice: (p, mode) => roundToTick(p, AGARA_CAPS.price.orderTick, mode, AGARA_CAPS.price.min, AGARA_CAPS.price.max),
    check: (a) => checkPlace(AGARA_CAPS, a),
    createLiveExecutor: (o) => new LiveExecutor(o),
    createPaperExecutor: (o) => new PaperExecutor(o),
  },
  account: { stream: 'agara-acct', resyncRequests: ['POST /trade/v1/portfolio/open-orders/list', 'POST /trade/v1/portfolio/positions/list'] },
  sim: {
    fee: AGARA_CAPS.fee.taker,
    // The existing Agara sim configs set the hold themselves (config sim.takerDelayMs); this is the measured default.
    simDefaults: () => ({ consume: 'change', takerDelayMs: AGARA_CAPS.timing.takerHoldMs, takerDelayCrypto: true }),
  },
  markets: {
    discovery: 'GET /api/v1/events/<series slug> every 60 s (src/core/net/agara.ts AgaraMarkets); the logged reply becomes cycle/ref/result Updates in Decoder.response()',
    lifecycle: ['market_created', 'market_halted', 'market_resumed', 'outcome_proposed', 'market_resolved'],
    // Agara condition ids are opaque hex: no parseMarketId.
  },
  maker: AGARA_MAKER,
  todo: [
    'The maker machine, replay and simulator read this venue through `maker` (src/venue-api/agara-maker.ts); the maker LIVE process (src/mm/run.ts) still builds AgaraVenue and the Agara sockets directly.',
    'Market halts (market_halted / market_resumed) are decoded by src/exchange/frames.ts but produce no Update: the taker State never learns a market is halted.',
    'Per-market engine_config (tick_size, price_scale, min/max price) is read by src/venue/agara.ts for the maker only; the taker assumes whole cents 1..99.',
  ],
  conformance: {
    sampleEvents: SAMPLE,
    expectKinds: ['cycle', 'ref', 'conn', 'book', 'trade', 'px', 'bybit', 'hash', 'ack', 'fill', 'timer', 'result'],
    place: [
      { status: 200, body: JSON.stringify({ order_id: OID, status: 'OPEN' }), expect: 'ack' },
      { status: 202, body: JSON.stringify({ status: 'UNKNOWN' }), expect: 'unknown' },
      { status: 0, body: 'timeout', expect: 'unknown' },
      { status: 400, body: JSON.stringify({ code: 'post_only_would_cross' }), expect: 'rejected' },
      { status: 409, body: JSON.stringify({ code: 'duplicate_order' }), expect: 'unknown' },
    ],
    lookup: [
      { status: 200, body: JSON.stringify({ order: { internal_id: OID, status: 'FILLED' } }), expect: 'ack', cid: 'c1' },
      { status: 404, body: JSON.stringify({ code: 'ORDER_NOT_FOUND' }), expect: 'unknown', cid: 'c1' },
    ],
    cancel: [
      { status: 200, body: JSON.stringify({ status: 'CANCELLED' }), expect: 'cancelled' },
      { status: 404, body: '{}', expect: 'check' },
      { status: 503, body: '', expect: 'unknown' },
    ],
    goodPlace: { type: 'place', cid: 'g1', market: '0xc0de', token: '7', side: 'BUY', price: 46, size: 2, tif: 'FAK', tag: 'conformance:good' },
  },
};
