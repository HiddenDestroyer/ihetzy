# Agara: observed venue behaviour for bot builders

Agara (`https://app.agara.xyz`) is a prediction-market venue: binary YES/NO markets (propositions, economic
releases, stock and commodity cycles, 5/15/30-minute crypto Up/Down cycles) on a central limit order book, with
collateral in USDC on Base. This page collects what a bot builder needs before touching the Agara code in this
repo.

This is not official Agara documentation. It is behaviour observed while building and running bots against the
venue, plus what the code assumes. The venue has changed its signing rule, its order route and its handling of
crossing orders before, without much notice. Re-verify anything that matters against the venue's own
documentation and a small live test before you rely on it.

## Where the code is

| Concern | File |
|---|---|
| Capability table, provenance, conformance sample | `src/venue-api/agara.ts` |
| Environments, chain ids, verifying exchange addresses, credential loading | `src/exchange/config.ts` |
| EIP-712 signing, timestamp rule per route | `src/exchange/signing.ts` (vectors in `test/exchange/signing.test.ts`) |
| Units, min/max notional, batch cap, GTD lead | `src/exchange/units.ts` |
| REST client, pagination, typed errors | `src/exchange/rest.ts`, `src/exchange/errors.ts` |
| Streams and frame decoding | `src/exchange/stream.ts`, `src/exchange/frames.ts` |
| Pyth relay prices | `src/exchange/prices.ts` |
| Market catalogue | `src/exchange/markets.ts` |
| Maker venue client: complement books, batching, pacing, cancel | `src/venue/agara.ts` |
| Taker edge: logged, allowlisted, one order in flight, hash lookup, kill file | `src/core/net/orders.ts`, `src/core/net/h2.ts`, `src/core/net/redact.ts` |
| Taker decoding and reply classification | `src/sm/state.ts` (`Decoder`), `src/sm/acct.ts` |
| Maker decoding, identity and executor | `src/mm/state.ts`, `src/mm/exec.ts`, `src/mm/edge/` |

The maker does not go through `src/venue-api/` yet; it decodes frames itself and drives `src/venue/agara.ts`
directly (see `ROADMAP.md`).

## Environments and credentials

| | Production | Sandbox |
|---|---|---|
| Host | `https://app.agara.xyz` | `https://app.sandbox.agara.xyz` |
| Chain | Base (8453) | Base Sepolia (84532) |
| Verifying exchange | see `src/exchange/config.ts` | see `src/exchange/config.ts` |

- Pin host, chain and exchange together. A mismatched exchange address makes every order fail with a generic
  `validation_failed`, which does not point at the cause.
- Auth: a bearer token (PAT) for trade and order REST; the account stream takes it in the subscribe frame.
  Orders are additionally signed by the holder EOA. Credentials come from `AGARA_PAT`, `AGARA_PRIVATE_KEY`,
  `AGARA_DEPOSIT_WALLET` (plus `AGARA_VENUE`, `AGARA_ORDER_ROUTE`) and never enter the log.
- A market maker needs the venue's MARKET_MAKER rate tier; the default tier caps signed batches at about 1/s.
- Run a maker and a taker on separate venue accounts. On one account they cancel each other's orders (the
  maker's shutdown cancels account-wide) and their P&L mixes.

## Endpoints

Order writes (route `/order/v1`):

| Method and path | Use |
|---|---|
| `POST /order/v1/orders/signed` | One signed order |
| `POST /order/v1/orders/signed/batch` | 1 to 32 signed orders; per-item results by index |
| `GET` / `DELETE /order/v1/orders/{uuid}` | Read or cancel by venue order id |
| `GET` / `DELETE /order/v1/orders/by-hash/{hash}` | Read or cancel by order hash |
| `POST /order/v1/orders/cancel-all` | Sweep, with a client `request_id` |

There is no order-list endpoint on `/order/v1`. The legacy `/trade/v1` write paths are asynchronous acks with
no cancel-by-hash. Health: `/order/v1/health` and `/trade/v1/status`. A 200 from either proves reachability,
not that books, streams or your account work: catalogue reads have been seen to succeed while books failed,
and some accounts have been seen frozen while others traded.

Replies: a single placement returns 200 with order state or 202 UNKNOWN/pending. A batch returns
`results[{index, outcome, order_id, status, failure}]`; treat a missing row as uncertain. `TAKE_ORDER_DELAY` is
pending execution even with an order id. Cancel `202 CANCEL_UNKNOWN` needs resolution; `409 PLACE_PENDING` is
not absence.

Reads (`/trade/v1` and `/api/v1`):

- Discovery: paginated `GET /api/v1/markets` and `/api/v1/events`, plus detail reads
  (`/api/v1/events/<slug>` drives the taker's cycles, for example `btc-updown-5m`).
- Portfolio: `/trade/v1/portfolio/open-orders/list`, `/positions/list`, `/summary?exchanges=AGARA`, `/trades`,
  `/activities`, `/pnl/realized` (the server-FIFO checkpoint the loss stop uses). Keep `AGARA` exchange
  filters explicit.
- Incentives: `/trade/v1/lp-incentives`.
- Split and merge: `/trade/v1/portfolio/positions/*`; poll `/trade/v1/batches/{batch_hash}`.
- Settlement prices: SSE `/api/v1/prices/stream?symbols=...` (price, exponent, publish time). Its cadence says
  nothing about book freshness.
- Avoid `/api/v1/prices/point`: it is understood to share the provider quota that settlement depends on.

## Streams and sequences

- Public `wss://.../trade/v1/market-stream`; authenticated `/trade/v1/account-stream`.
  Subscribe with `{"op":"subscribe","channels":[...]}`.
- Channels: `orderbook(token_id)`, `best_quote(token_id)`, `market_status(condition_id)`,
  `trades(condition_id)`, `account_events`.
- At most 64 subscriptions per socket (`MAX_SUBSCRIPTIONS_PER_CONNECTION`); the capture opens
  `agara-mkt-0`, `agara-mkt-1`, ...
- Updates carry `op, channel, sequence, subject, data.kind`. Book snapshots and deltas carry integer
  price/size pairs plus per-frame scales; size zero deletes a level. Snapshots arrive often, repeated with one
  sequence.
- Account fills carry fill id, order id, order hash, token, role, side, price, size, scales, settlement mode
  (`NORMAL`, `MINT`, `MERGE`) and `fee_micro`. Accept and cancel carry remaining size; rejection carries the
  failure.
- Market events: halt and resume, proposed and resolved winner, fee changes, cross-match changes. The taker
  decodes halts but produces no update from them yet (`ROADMAP.md`).
- Sequences: keep them as lossless u64 strings with subject and connection epoch. Contiguity is not
  guaranteed as far as observed; router rejections carry sequence 0. They are not a global clock.
- Keep-alive: app-level ping every 25 s, reconnect after 35 s of silence (`src/exchange/stream.ts`).
  Reconnect, reset, silence or a decode failure invalidates the books of that connection: rebuild from a fresh
  snapshot before any book-dependent order.
- Pyth relay (SSE): idle comments every 15 s or so. A 15 s timeout races healthy quiet feeds; use 35 s.
  The relay prints about once a second; on stocks it has lagged the perpetual futures by a few hundred
  milliseconds and has frozen for many seconds.

## Orders, signing and identity

- Signed LIMIT body: `token_id, side, type, time_in_force, price_micro, shares_micro, post_only, order_hash,
  signature, salt, maker, chain_token_id, maker_amount, taker_amount, side_u8, timestamp, metadata, builder`;
  GTD adds `expiration_unix_seconds`. Decimal amounts are strings.
- EIP-712 domain "Agara CTF Exchange", version "1". The order signs salt, maker, tokenId, makerAmount,
  takerAmount, side, timestamp, metadata, builder. `maker` is the deposit account; the EOA signs through its
  ERC-1271 check. BUY gives floored collateral for shares; SELL the reverse.
- Timestamp rule: production currently expects the current UTC second for every TIF; for a period it required
  timestamp = GTD expiry instead. The accepted window is about -65 min / +5 min, so host clock skew breaks
  orders: run NTP. `signedTimestamp(route, tif, expiration, opts)` in `src/exchange/signing.ts` encodes both
  rules.
- Identity: the order hash identifies a placement; the UUID identifies the venue order. A new salt or
  signature is a new hash, therefore a new order. Resolve the original hash before re-signing anything and
  keep its reservation meanwhile.
- TIFs: GTC, GTD, FAK, FOK. Post-only with GTC and GTD; a crossing post-only is rejected
  (`post_only_would_cross`), not filled. GTD needs at least 30 s lead. The taker executor refuses GTD and sends
  one order per request.

## Units, ticks, sizes

- Read tick, price scale and size scale per market (`engine_config`). The Up/Down markets seen so far quoted
  whole cents (1-99); engine sizes go to 0.01 shares; the maker deliberately uses whole shares.
- Minimum notional 0.10 USDC, documented maximum 100,000 USDC (`src/exchange/units.ts`). Validate after
  rounding: jittered cheap rungs can fall below the minimum.
- The 10-share LP minimum is a reward rule, not an admission rule.
- Micro means 1e-6 USDC or shares. Engine price converts by `units x 1e6 / price_scale`; collateral is
  `floor(price_micro x shares_micro / 1e6)`. Token ids are u256 strings.
- REST micro amounts are decimal strings, stream frames carry their own scales, REST books are doubles. Convert
  once into exact integers; never send a float.
- The legacy route sometimes rested off-tick signed orders; `/order/v1` rejects them. Venue leniency is not a
  contract.

## YES/NO mechanics

- A complete set (one YES plus one NO) costs and pays 1 USDC. The two token books mirror one economic YES book:
  a YES bid is a BUY YES or a SELL NO. Do not count complementary liquidity twice.
- Cross-outcome matching ranks native and complementary orders together: effective price first, then FIFO;
  execution at the resting price or its complement. Complementary BUYs can mint-match, complementary SELLs
  merge-match.
- Trade prices of MINT and MERGE fills are in the taker token's price space. Decoding them in the other
  token's space silently misprices those fills.
- Self-crosses happen across outcomes: an Up bid crosses your own stale Down bid. Token-local checks miss it.
- The trade side on public trades is the taker's side.

## Mint, merge, redeem, balances

- Split `{condition_id, collateral_amount_micro}` and merge `{condition_id, shares_micro}` are asynchronous
  batches: HTTP 201/PENDING is not inventory. Poll the batch; one account batch at a time (`batch_in_flight`);
  no idempotency key, so an uncertain split has no safe blind retry. Reserve the assets until `SETTLED` or
  proven failure.
- Neg-risk markets (`neg_risk_id` set) have no auto-redeem path for split collateral: never split there.
- Redemption is automatic on resolution but not instant cash. Check
  `payout_micro x size_scale = winning_shares x 1e6`. Credit only evidenced payouts.
- Merges and splits move the P&L checkpoint and trigger the loss guard's catch-up, which can cancel all.
- Cash reads can lag stream debits. BUY admission has been seen to reuse cash per market while SELL shares
  lock, so resting BUYs can exceed cash; insufficient collateral later can cancel orders. Venue acceptance is
  not solvency: budget simultaneous fills yourself.

## Fees

- Maker fees have been zero. Taker fills observed so far carried `fee_micro = 0`, but the cross-match rules
  allow taker fees in all modes. Do not assume a fee schedule; read it.
- The taker gate halts on any non-zero fee (`haltOnFee`, required true for live in `validateConfig`,
  `src/core/trader.ts`). Keep `fee_micro` on every fill.

## Liquidity rewards

Mechanics as observed; terms change, so read the venue's current rules.

- Each eligible order scores `q((v - d) / v)^2`, with `v` the max scoring distance (for example 4 cents), `d`
  the distance from the economic midpoint, and a minimum remaining size (10 shares). Distance equal to `v`
  scores zero. The raw midpoint includes your own orders.
- Bid and ask totals form Q1 and Q2. For midpoints from 0.10 to 0.90 the score is
  `max(min(Q1, Q2), max(Q1, Q2) / 3)`, so one side earns a third; in the tails both sides are required.
- Sampling about every 60 s plus or minus 15 s. The first 50 FIFO orders per native price bucket are selected
  before eligibility. New York daily epoch. A wallet's daily payout under one dollar is not paid.
- Your share is relative to other wallets, and other makers can match your price and size quickly. Stepping
  inside the spread does not reliably buy share; a simulator that holds the rest of the book fixed overstates
  it.
- Eligibility changes independently of tradability: pools appear, expire and get funded on markets you already
  quote. Check per physical order: an inventory split into small pieces can leave every piece below the size
  minimum.
- Report credited rewards, projected rewards and trading P&L separately. A window rate over a few samples is
  not a payment.

## Rate limits and pacing

| Item | Observed value |
|---|---|
| Production maker on `/order/v1` | about 1.0 placement batch/s. AUTHENTICATED tier: PlaceBatch capacity 10 refilling 1/s; Cancel capacity 200 refilling 25/s |
| Edge budget | 50 requests/s per IP across all trade routes |
| Sandbox | place_batch 10 per 10 s per account; read bucket 100 |
| Read | capacity 100 refilling 50/s |
| Sharing | Allowances are shared across an account's tokens. A batch counts once. Placements and cancels also count toward Read; a 429'd request can still count |

Honour `Retry-After`, then `x-ratelimit-reset`. Use one pacer for the whole account, with capacity reserved for
cancels: two processes on one account with independent pacers will together exceed the limit. Measure your own
queue: a cancel pacer set too slow queues cancels for seconds while the venue confirms in milliseconds.

## Replies, REST lag and retries

- 200 or 202 on placement is not a resting order. Wait for `order_accepted` or a REST row. Only a minority of
  `/order/v1` confirmations already carry real state; the rest arrive on the stream.
- Fills can arrive before the placement reply. Join by hash; keep early fills.
- REST open orders and positions lag the stream by up to 30-35 s (`restLagMs`). An empty or stale page proves
  nothing; a missing cursor or a malformed row fails the reconciliation.
- Retry: lost response, 408 or 5xx means the request may have executed (unknown); ordinary whole-request 4xx
  and 429 are refusals. A 5xx alone is not a retry signal. Retry an identical signed body only when the
  failure certainly changed nothing (an HTTP/2 refused stream, a 429, a connect failure).
- A by-hash 404 says `status:"REJECTED"` about the lookup, not the order.

## Cancel semantics

- Cancel by uuid or hash. Carry the venue id you aimed at through the result.
- Cancel 404 does not prove the order is gone. The maker client's cancel loop in `src/venue/agara.ts` still
  treats it as gone: harden this before reuse (the adapter's conformance case says "check").
- Cancel-all on `/order/v1` returns `200 COMPLETED` with a count, or `202 CANCEL_UNKNOWN`. Reuse the same
  `request_id` to resolve that sweep; a new sweep needs a new id. A placement still in validation can land
  after COMPLETED, so a flat proof needs draining, the REST lag, two empty reads a gap apart and a final sweep
  (the shutdown in `src/mm/exec.ts`).
- Scope: the taker has no cancel-all at all; the maker's shutdown cancels account-wide, which is why maker and
  taker must not share an account.
- A non-graceful exit leaves GTC orders resting, possibly in closed markets. At boot, read open orders account
  wide.

## The crossing-order hold

- Crossing orders on stock and crypto cycles are observed to return HTTP 202 `TAKE_ORDER_DELAY` and match about
  110-120 ms later against the book as it is then, within the limit. During the hold the order is invisible and
  cannot be cancelled (409). Non-crossable arrivals still fail immediately (422).
- The hold was switched on without notice. Watch for new reply codes and treat one as a regime change.
- A held order can still fail if the market closes or the liquidity is withdrawn during the hold; a final
  rejection does not erase fills already evidenced.
- It applies to crossing limit orders as well as FAK/FOK; post-only never takes. Crossing SELLs and GTC under the
  hold were not separately tested.
- A taker rule that depends on reacting faster than resting liquidity must be simulated with the hold; any
  latency edge it shows without the hold is not evidence.
- Simulation: `src/sim/sim.ts` holds any crossing order except post-only (`takerDelayMs`, `takerDelayCrypto`);
  the adapter default is 120 ms. `src/sim/score.ts` does not apply it yet (`ROADMAP.md`).

## Market lifecycle

- Status: created, halted and resumed, outcome proposed, resolved. Proposed is not final. Order closing,
  resolution and cash redemption are three separate transitions.
- Decode a resolution only with a resolved flag and agreeing winner and payout fields. VOID or ambiguous
  results are not supported by the current binary parser.
- SELL needs actual outcome shares, cross-book matches included.
- `display.observe_at` is a cycle's hard close: orders are rejected from that instant with no event.
- ACTIVE listings can include markets already closed. Proposition end times sometimes live on the event, not
  the market. Resolve market, event and observation cutoffs at every discovery and follow extensions.
- Ties: the reference is the relay print at `reference_at` or the published reference, whichever comes first
  (`refAuthority: 'first'`); an observed tie paid Up.
- Stop quoting a market once its result is public, even if the venue still lists it: anyone who knows the
  result can pick off your quotes.

## Observed quirks

- Sandbox docs have named a different exchange deployment from the one the sandbox host verifies against;
  orders then fail with `validation_failed`.
- Catalogue and status endpoints have returned 200 while books and streams were broken; an invalid
  subscription can look like an outage.
- Sandbox orders have stayed in `STUCK` for minutes.
- The GTD timestamp rule has changed more than once in production.
- Maintenance has blocked trading from some network origins and not others: a check from one host says nothing
  about another.
- A 202 on placement has meant durable queueing, not price-time priority; parallel submissions can race into
  the engine in any order.
- The crossing-order hold appeared without notice.

## What the harness still assumes about Agara

Feed slots named `agara`, `pyth` and `bybit` (behind role constants in `src/venue-api/util.ts`); whole-cent
prices; zero fees with `haltOnFee`; hash-based attribution; the maker's own decode path; no halt updates.
`ROADMAP.md` tracks them.
