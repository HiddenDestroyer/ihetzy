# src/core/net: logged connections, the live order edge, redaction

Every byte the harness exchanges with the outside world passes through this folder, and every one of those
bytes is appended to the event log (`src/core/log.ts`) in the order it happened. Market-data transports are
generic (WebSocket, SSE, HTTP); the authenticated order edge (`orders.ts`, `account.ts`) and market discovery
(`agara.ts`) are Agara-specific. `redact.ts` keeps credentials out of the log.

## Files

| File | What it does |
|---|---|
| `ws.ts` | `LoggedSocket`: one WebSocket with reconnect (exponential backoff 0.25 s to 8 s, plus or minus 20 %), keepalive `ping` every `pingMs`, reconnect after `silenceMs` of silence. Logs `open` before the handshake, every frame `in` before `onMessage` runs, every `out` before `ws.send`, exactly one `close` per attempt. Exports `Emit`, `WsLike`, `WsCtor` (injectable for tests). |
| `sse.ts` | `LoggedSse`: one Server-Sent-Events connection (the Pyth price relay). One `in` per SSE event (data lines joined by `\n`, verbatim); comment lines only reset the idle timer; `setUrl` reconnects at once. |
| `http.ts` | `loggedHttp`: `req` before the request leaves, `res` (status, body verbatim, round trip) when it is back; status 0 = network error or timeout. `counter()`: one request-id sequence per log, shared by every HTTP client of that log. Never logs headers and never sends credentials (it sends only an `Accept` header). |
| `h2.ts` | `H2Client`: one warm HTTP/2 session for order POSTs, PING every 2 s, reconnect on close. `H2Refused`: a stream refused before processing (safe to resend). While not ready, callers fall back to fetch. |
| `agara.ts` | `AgaraMarkets`: discovers Agara Up/Down cycles from the public REST API (series every 10 min, each series every 60 s), follows a cycle from 90 s before it opens to 20 s after it closes, opens `agara-mkt-0`, `-1`, ... with at most 64 subscriptions each. |
| `account.ts` | `AccountStream`: the authenticated account stream on connection `agara-acct`. The real subscribe frame carries the PAT; the logged copy is redacted. |
| `orders.ts` | `LiveExecutor` (real orders), `authedHttp` (the only authenticated HTTP), `allowedEndpoint` (the allowlist), `EndpointRefused`, `LiveCredentials`, `LiveOptions`. |
| `redact.ts` | `redactJson` / `redactObject` (structural: secret-named keys become `[REDACTED]`), `scrub` / `secretValues` (value scrub of the actual PAT and private key, with and without 0x, plus anything shaped like an Agara PAT `agt_...`), `scrubbingLog` (wraps a log so every event is scrubbed before it is written). |

## Key types and how they are used

- `Emit = (e: EventInput) => void`: every transport takes an `emit` and never writes anywhere else.
- `new LoggedSocket({ c, url, emit, ping, pingMs, silenceMs, onOpen, onMessage })`; `start()`, `send(frame, loggedFrame?)`
  (the second argument is what gets logged, used for the redacted subscribe), `stop()`.
- `new LiveExecutor({ ctx, base, creds, killFile, blockedTokens, maxInFlight, journal, onSecret })`: constructed only
  by `src/core/trader.ts` when the config says `"executor": "live"` and the command line has `--live`.

There is no CLI here. These classes run inside `src/core/capture.ts` (through `src/venue-api/agara-recorder.ts`),
`src/core/trader.ts` and `src/stocks/probe.ts`.

## Invariants (never break)

1. **Incoming frames are logged before decoding.** `onMessage` is called after the `in` event is emitted.
2. **Outgoing frames and requests are logged before they are sent.** For the live edge the logged body is the
   redacted one; the real body is only sent.
3. **The Authorization header and every credential stay out of the log.** Structural redaction plus value scrub,
   two independent layers. `scrubbingLog` also re-redacts `res` bodies and account-stream (`agara-acct`) frames that
   carry a secret-named key (a venue could echo a submitted body). Market data stays verbatim.
4. **The allowlist is closed.** `allowedEndpoint` permits exactly: POST `/order/v1/orders/signed`, POST
   `/trade/v1/portfolio/open-orders/list` and `/positions/list`, GET `/order/v1/orders/by-hash/<0x 64 hex>`, GET or
   DELETE `/order/v1/orders/<uuid>`. Paths with `?`, `#`, `..` or `//` are refused. Every account-wide endpoint
   (cancel-all, batch placement, cancel by hash) is refused before anything is logged or sent.
5. **One placement in flight** (default `maxInFlight` 1, never two on the same token). An uncertain outcome (timeout,
   status 0, 202 UNKNOWN, 5xx) is resolved by looking the order hash up with backoff, never by sending again; still
   unknown after about 30 s produces a `ctl unresolved` event and the machine halts.
6. **The single exception**: an `H2Refused` stream is resent once, the same signed body, over fetch, inside the same
   logged request. A duplicate hash is then "unknown" and resolved by lookup.
7. **Cancels only go to venue ids this process learned for its own orders.** Nothing here can cancel an order this
   process did not place.
8. **The kill file is checked synchronously right before every placement leaves.** `inhibit()` is sticky.
9. **The order hash is computed and logged (inside the placement body) before the request leaves**, so the decoder can
   attribute account events on a shared account.
10. **Wire values are integers.** Prices are integer cents converted to venue units by `src/exchange/signing.ts`.

## How to extend

- **New public feed**: create a `LoggedSocket` with a new, stable connection name (it appears in every log and in
  the decoders' `srcOf` / `CONN_OF` tables, so never rename one later). Add a fake-socket test like
  `test/core/capture.test.ts` that asserts log order.
- **New venue order edge**: copy the structure of `orders.ts`: an allowlist function tested against every
  account-wide path, an authed HTTP that refuses before logging, redacted logged body, resolve-by-lookup. Tests: copy
  `test/core/orders.test.ts`, including the grep of a real log file written with fake credentials.
- **New secret type**: add its key name to `SECRET_KEYS` and `SECRET_KEY_RE`, its shape to `PAT_RE`, and a test that
  greps a written log for the value.

## Gotchas and lessons

- fetch's pooled HTTP/1.1 connections close after 4 s idle and queue behind polling calls; that is why `h2.ts` exists
  (a warm HTTP/2 session measured clearly faster per order POST than fetch).
- A refused HTTP/2 stream once halted the trader on an order that never existed (the venue had not processed it);
  hence `H2Refused` and the single resend.
- A 404 on a by-hash lookup is not proof of absence (`test/core/orders.test.ts`, "timeout" case).
- Account events can beat the placement reply; the decoder stashes them by venue id (`src/sm/state.ts`, `early`).
- `ACTIVE_ACTION_BY_CODE` (server error code -> reconnect or resubscribe) is duplicated in `agara.ts` and
  `account.ts` from `src/exchange/stream.ts`. Change all three together.
- The reasoning behind these rules (resolve by lookup, never resend blind, one in flight) is in `docs/LESSONS.md`
  ("Order identity and reconciliation") and `docs/AGARA.md`.

## Agara-specific or unfinished

- `agara.ts`, `account.ts` and `orders.ts` are Agara only (paths `/order/v1`, `/trade/v1`, EIP-712 signing through
  `src/exchange`). `ws.ts`, `sse.ts`, `http.ts`, `h2.ts` and `redact.ts` are venue-neutral.
- The presign cache (`PRESIGN_MAX` 64, refresh 20 min) exists because Agara signs every order; a venue without
  signing does not need it.
