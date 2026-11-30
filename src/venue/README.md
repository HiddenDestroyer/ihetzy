# src/venue

`agara.ts` adapts the Agara exchange client (`src/exchange`) to the engine's `Venue` interface
(`src/engine/types.ts`): market discovery from a seed list, YES-space books, open orders, positions, cash, paced
batch placement with hash lookup, cancel and cancel-all. It also holds `Pacer`, the token-bucket request spacer that
the maker (`src/mm/run.ts`, `src/mm/exec.ts`) and the cycle maker (`src/cyc/run.ts`) reuse. It is the live maker's
order path.

## Files

| File | What it does |
|---|---|
| `agara.ts` | `Pacer` (token bucket with an ordered wait queue, monotonic clock, 429 penalty), `AgaraVenue implements Venue`, `AgaraVenueOptions`. |

## Key types and entry points

- `new Pacer(intervalMs, burst = 1)`: `await pacer.wait()` before each request; `pacer.penalize(ms, holdMs)` after a
  429 (holds for Retry-After, then no burst and double gap for the penalty time). Over any T ms at most
  `burst + T / intervalMs` requests start, even after the process stalls.
- `new AgaraVenue({ env, marketsFile, seedRows?, readOnly?, bookMaxAgeMs?, batchIntervalMs?, cancelIntervalMs?, cancelBurst? })`
  - `env`: an `ExchangeEnv` from `loadExchangeEnv()`.
  - `marketsFile`: `markets.json` with `{ markets: [{ condition_id, slug, event_slug, family, quote_until?, group_id? }] }`;
    `seedRows` overrides it (the maker passes its last accepted markets document).
  - `readOnly: true`: no signer; `place`/`cancel` throw, `cancelAll` is a no-op. Used by ops and shadow mode.
  - Defaults: batch 1000 ms (prod PlaceBatch refills 1/s), cancel 125 ms burst 1, reads 60 ms, book cache 4 s.
    The maker sets cancel 50 ms burst 40 and `bookMaxAgeMs: 0` (`src/mm/run.ts`).
- `listMarkets()`: ACTIVE agara markets in the seed list, accepting orders, `tickSize === 1` only; `closeAt` = earliest
  of `quote_until`, market end, event end and `observe_at`; LP terms from `/trade/v1` incentives (keeps last known terms
  if that read fails).
- `place(orders)`: all markets share one queue; each pacer slot sends up to 32 orders. Orders are post-only, GTD at
  the market's `closeAt` when that is at least 60 s away, else GTC. Returns `PlaceResult` per order.
- `cancel(ids)`: returns only ids confirmed gone; others stay unresolved for a later tick.
- `start(onEvent)`: subscribes to the account stream and maps frames to engine `AccountEvent`s. Only the legacy
  `Engine` calls it; `src/mm/run.ts` never calls `start()` because the core owns the account stream.

No CLI. Used by `src/mm/run.ts`, `src/mm/exec.ts` (live executor),
`src/exchange/ops-source.ts`.

Tests live elsewhere: `test/mm/edge/cancel-pacer.test.ts` (Pacer), the other `test/mm/edge/*.test.ts` files and a few
`test/mm/*.test.ts` files that drive `AgaraVenue` against a fake exchange, and the legacy-engine tests in `test/engine`.
Run them with `node --test "test/mm/edge/*.test.ts"`.

## Invariants (do not break)

- An order whose placement outcome is unknown is reported `{ ok: false, uncertain: true }` after one hash lookup; the
  caller must keep it reserved (counted as live) until REST or the stream settles it. Never re-sign and resend.
- `accepted` with a terminal status (CANCEL/FILLED/EXPIRED/REJECT/FAILED) is NOT live.
- A whole-request refusal (4xx other than 408, or a connection that never opened) means nothing was submitted; only
  then is a placement a plain failure.
- `cancel` treats 404 and terminal 409 as gone; `409 PLACE_*/PENDING/UNKNOWN` as still settling (retry later). It
  classifies by `AgaraError.status`/`code`, never by message text.
- `cancelAll` reuses one `request_id` for up to 5 attempts; still unknown is a thrown failure, never a success.
  Shutdown must not be reported confirmed after it.
- A stream reconnect or gap only emits `{ type: "gap" }` (re-read state); it never cancels quotes.
- Positions with no average price are costed at $1/share and flagged `unknownCost`, so exposure is never understated.
- Credentials come from `env` only; the adapter never reads key files.

## How to extend

- Another venue: write a sibling file (`src/venue/<name>.ts`) implementing the same shapes the caller uses
  (`src/mm/exec.ts` for the live maker), with its own pacer settings. Keep the uncertain-placement and
  cancel-confirmation semantics above. Add tests next to the existing ones in `test/mm/edge/`.
- Different pacing: pass options; do not change defaults, which other users (ops, cyc) rely on.
- Market seed fields: add to `SeedRow` and to the markets document checks in `src/mm/docs.ts`.

## Gotchas

- Placing per market with a shared 1/s pacer starved other markets for tens of seconds; hence the single cross-market
  queue.
- Cancels queued for seconds behind 125 ms spacing while the venue confirmed in about 10 ms; the maker therefore
  passes a shorter interval with a burst. Earlier Pacer versions had clock bugs (a stalled process could release a
  burst larger than the bucket); `test/mm/edge/cancel-pacer.test.ts` pins the fixed behaviour.
- The account-wide `cancelAll` also cancels another bot's orders on a shared account.
- Orders, fills and positions on tokens outside the seed list are ignored (logged once per token); open orders on
  them are still returned as `unmanaged:<token>` so a shutdown check sees them.
- Markets with `tickSize != 1` are skipped: the quoting logic steps one price unit at a time.

## Agara-specific, legacy, unfinished

- Entirely Agara-specific (rate-limit numbers, `/trade/v1` incentives, the YES book mirroring NO orders, as observed).
- `start()`/`onFrame` and the `Venue` interface serve the legacy `Engine`; the live maker uses only the REST and
  placement half.
- `listOpenOrders` prices unmanaged orders as `priceMicro / 10_000` (cents), a display approximation.
