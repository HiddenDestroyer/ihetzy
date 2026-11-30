# src/exchange

The Agara exchange client: wire units, EIP-712 order signing, the REST client for both order routes, WebSocket
market/account streams and frame decoding, the Pyth relay price stream, error/recovery parsing and catalog parsers.
It is a TypeScript port of the Python `agara_sdk` plus rules learned from running bots against the venue, and it is
shared by every bot: the maker (`src/mm`, through `src/venue/agara.ts` and directly), the taker core
(`src/core/net`), the cycle maker (`src/cyc`), capture and the ops CLIs. Observed venue behaviour is summarized in
`docs/AGARA.md` (observed, not official Agara documentation).

## Files

| File | What it does |
|---|---|
| `index.ts` | Public surface; re-exports everything below. Import from here unless you need an unexported helper. |
| `config.ts` | `VENUES` (prod = Base mainnet, sandbox = Base Sepolia: hosts, chain id, exchange contract, default route) and `loadExchangeEnv(env)`, which validates credentials by name and never echoes values. |
| `units.ts` | Integer arithmetic: micro units (1e-6 USDC / shares), `orderAmounts`, `complementPriceMicro`, engine-unit <-> micro conversion, tick checks, min notional ($0.10), `MAX_BATCH_ORDERS = 32`, `MIN_GTD_LEAD_SECONDS = 30`. |
| `signing.ts` | `OrderSigner` (`signLimitOrder`, `signEntry`), `orderDigest`, `signedTimestamp` (per-route timestamp rule), `orderRequestBody` (SDK key order), `isResendable` (resend window for an identical envelope). |
| `rest.ts` | `AgaraRestClient`: catalog (public `apiUrl`), books, place batch/single, `lookupPlacement` by hash, cancel by id/hash, cancel-all with a reusable sweep id, open orders, positions, cash, trades, splits/merges, LP incentives, realized P&L. Parsers `parseOpenOrder`, `parsePosition`, `parseOrderbook`, `foundResult`. Optional `RetryPolicy` (off by default) and `beforeRequest` hook (pacer plug-in point). |
| `errors.ts` | `AgaraError` with `kind`, `status`, `code`, `retryAfterSeconds`, `notSent`, `definitelyUnsubmitted`; Problem Details and `Recovery` parsing with the SDK's retry semantics. |
| `frames.ts` | `decodeFrame`: market frames (snapshot, delta, best quote, lifecycle) and account events (`fill`, `order_accepted`, `order_cancelled`, `order_rejected`, mint/merge/redeem, deposits); `parseJsonLossless` keeps u64 sequences exact as `bigint`. |
| `stream.ts` | `AgaraStream`: one native WebSocket per endpoint, subscriptions replayed on reconnect, app ping 25 s, silence timeout 35 s, backoff 0.25-8 s, `onGap` whenever events may have been missed. Max 64 subscriptions per connection. |
| `prices.ts` | `PythPriceStream`: one SSE connection to `{apiUrl}/api/v1/prices/stream` for all symbols, 35 s idle timeout, reconnect on symbol change. |
| `markets.ts` | `parseMarket` (identity, engine config, earliest end across market/event/display, `observe_at`, neg-risk), `eventEnds`, `parseResolution`, `parseRealizedCheckpoint`, `parseLpTerms`. |
| `ops-source.ts` | `createOpsSource(env)`: read-only data source for the ops CLIs (`src/ops/source.ts` loads it by path). Builds a read-only `AgaraVenue`, installs the read-only fetch guard, reads `markets.json` and `fairs.json` from `OPS_CONFIG_DIR`. |

## Entry points

Library only; no CLI. Typical use:

```ts
import { loadExchangeEnv, AgaraRestClient, OrderSigner, AgaraStream, channels } from '../exchange/index.ts';
const env = loadExchangeEnv();                       // throws on a missing/malformed variable, names only
const rest = new AgaraRestClient({ baseUrl: env.venue.baseUrl, apiUrl: env.venue.apiUrl, token: env.pat, orderRoute: env.orderRoute });
const signer = new OrderSigner({ privateKey: env.privateKey, depositWallet: env.depositWallet, domain: env.venue.domain });
```

Environment variables (names only; values come from the environment, never from files in the repo):
`AGARA_VENUE` (`prod` | `sandbox`, default `sandbox`), `AGARA_ORDER_ROUTE` (`order_v1` | `trade_v1`),
`AGARA_PAT` (`agt_...`), `AGARA_PRIVATE_KEY`, `AGARA_DEPOSIT_WALLET`. `ops-source.ts` adds `OPS_CONFIG_DIR`,
`OPS_MIN_REQUEST_MS`, `OPS_ACCOUNT` and substitutes a dummy key, because reads need only the PAT.

Tests: `node --test "test/exchange/*.test.ts"` (no network). See `test/exchange/README.md`.

## Invariants (do not break)

- Everything on the wire is an integer: micro units as decimal strings on REST, engine integers with
  `priceScale`/`sizeScale` on streams. Floats appear only in the two marked bridges at the bottom of `units.ts`.
- Signing must stay byte-identical to the Python SDK; `test/exchange/vectors.json` proves it. `maker` is the deposit
  wallet, the signature is the holder EOA's (ERC-1271): signer address != maker address is correct.
- Order identity is the signed hash. There is no client order id. Resending the identical envelope cannot create a
  second order; re-signing does (new salt, new hash). Resolve an `unknown` placement with `lookupPlacement(hash)`,
  never by re-placing.
- A placement with outcome `unknown` (missing row, `UNKNOWN`, `duplicate_order`, `202` without an id) stays reserved
  by the caller until resolved. A by-hash 404 is not proof of absence.
- Mutations are never retried after an ambiguous attempt, only after a definite refusal (`rest.test.ts`).
  `definitelyUnsubmitted` is true only for connect-phase failures and 4xx other than 408.
- Cancel-all on `order_v1`: reuse the pending `request_id` until `COMPLETED`; `newSweep: true` forces a new one.
- Secrets only from the environment; `loadExchangeEnv` errors name the variable, never its value.
- Never call `/api/v1/prices/point` (shares the quota settlement depends on; comment in `prices.ts`).

## How to extend

- New REST endpoint: add a method to `AgaraRestClient` in `rest.ts`, a parser if it returns rows, export it from
  `index.ts`, and add a stubbed-fetch case to `test/exchange/rest.test.ts` (the tests inject `fetch`).
- New stream frame type: extend the union and `decodeFrame` in `frames.ts`; malformed known frames must throw (they
  become gaps). Add a case to `test/exchange/stream.test.ts`.
- New venue or deployment: add an entry to `VENUES` in `config.ts` (domain chain id and exchange contract matter for
  signing) and a `loadExchangeEnv` test in `parsing.test.ts`. Another exchange altogether should get its own folder
  next to this one, exposing the same shapes the venue adapter needs.
- Pacing is not done here; plug a limiter into `RestConfig.beforeRequest` or use `Pacer` from `src/venue/agara.ts`.

## Gotchas (observed behaviour and code comments)

- Timestamp rule: `trade_v1` signs 0; `order_v1` signs current Unix seconds and the service admits only
  now-65 min .. now+5 min, so host clock skew breaks placement (run NTP). A GTD rule variant exists for the sandbox.
- A 200/202 on placement is not a resting order; wait for `order_accepted` or a REST row. REST open orders lag the
  matching engine by up to ~30 s.
- `display.observe_at` is a cycle's hard close; orders are rejected from that instant with no event.
- Neg-risk markets have no auto-redeem path for split collateral: never split there. There is no redeem endpoint.
- `/order/v1` has no list endpoint; open orders come from `/trade/v1/portfolio/open-orders/list`.
- An idle Pyth feed only sends a keep-alive every 15 s; the old 15 s timeout raced it (hence 35 s).
- Sandbox exchange contract is `0x9337...` on Base Sepolia (`config.ts`).

## Agara-specific, legacy, unfinished

- The whole folder is Agara-specific (hosts, EIP-712 domain, Problem Details codes, Kong rate-limit tiers).
- `trade_v1` is legacy; prod order writes go to `/order/v1`. Keep `trade_v1` only for tests and old configs.
- `ops-source.ts` reaches up into `src/venue` and `src/strategy`, so it is not a pure exchange-layer file; it lives
  here because `src/ops/source.ts` loads it by this path.
- No client-side rate limiting and no retry by default: callers own both.
