# src/mm/edge: the maker's non-deterministic edge

The pieces `src/mm/run.ts` wires together to talk to the outside world: the HTTP guard and logger, the single event
queue, the market-stream sockets, the REST reads, the config-document watcher and secret scrubbing. Nothing here
decides anything about quoting. Its job is to log every input before the machine sees it, and to stop any request
the machine's current state does not allow.

## Files

| File | What it does |
|---|---|
| `fetch.ts` | `classify(method, url)` -> `read` / `cancel` / `place` / `merge` / `write`. `writePolicy(executor, placeBlock, mergeBlock)` decides what may leave. `loggedFetch()` logs `req` (redacted body, no headers) before and `res` after, never follows redirects, hands signatures to the scrubber. `installFetch()` replaces `globalThis.fetch` (must happen BEFORE `AgaraVenue` is built). |
| `loop.ts` | `startLoop()`: the one queue. `emit` -> log.append -> `observe` (paper venue) -> machine.update in log order -> each action logged as `act` -> `dispatch` -> notes to the operator log. |
| `market.ts` | `MarketBooks`: market-stream sockets `agara-mkt-0..N`, at most 64 subscriptions per socket (`MAX_SUBSCRIPTIONS_PER_CONNECTION`), YES-token order books plus `trades:<condition id>` (logged for the simulator; the machine ignores trades). Resubscribes the full set on every reconnect; subscribe frames logged as `out`. |
| `reads.ts` | `RestReads`: discovery -> ctl `markets`; account resync -> ctl `account` / `account_failed`. One read at a time, requests while one runs coalesce into one follow-up. `reqT` = start time on the log's monotonic clock. `venueAccount()` adapts `AgaraVenue`. |
| `docs.ts` | `DocWatcher`: pushes `maker.json`, `fairs.json`, `markets.json` (`BASE_DOCS`) plus profile docs as ctl `doc` at boot and whenever a file changes and parses. `redactDoc()` replaces credential-named keys (`isDocSecretKey`) and anything nested deeper than 64. |
| `secrets.ts` | `credentialSecrets(env)` (PAT + private key variants), `SIGNATURE_RE` (65-byte signature shapes), `secretSafeLog()` wraps the event log, `operatorLog()` / `scrubLine()` wrap the operator log. |

## Entry points

None of these files is a CLI. They are used by:

- `src/mm/run.ts` (`startMaker`, `cancelOnly`) - the live, shadow and paper process;
- `src/mm/merge-pairs.ts` - uses `installFetch`, `loggedFetch`, `writePolicy`, `credentialSecrets`, `operatorLog`.

Tests: `node --test "test/mm/edge/*.test.ts"` (see `test/mm/edge/README.md`).

## Invariants

- **Log before act.** `loggedFetch` emits `req` before the request leaves; `startLoop` appends an event before the
  machine sees it and logs each action as `act` before `dispatch`. Replay depends on this ordering.
- **The fetch guard is the last check.** Shadow (`none`) and `paper` send reads only. `live` always lets reads and
  cancels out; placements only while `placeBlock(body)` returns null (kill file, inhibited, halted, stopped,
  account blind, guard hold, and every order in the body re-checked for its market, cutoff, book, GTD lead);
  merges only via the merge executor's own body check; every other write is refused. A refused request fails like a
  refused connection, so the caller knows nothing was sent.
- **Cancels always pass.** Never add a condition that can block a cancel or cancel-all.
- **No redirects.** `redirect: 'error'` is forced; a 3xx would carry method, body and Authorization to an
  unclassified path.
- **No secrets in any log.** Headers are never logged; secret-named JSON fields become `[REDACTED]`; the PAT, the
  private key (with and without `0x`, both cases) and every 65-byte signature shape are scrubbed from every string of
  every event and operator record, for the whole run. Credentials are read only from the environment.
- **Doc watcher keeps the last good copy.** A half-written or unparsable file is skipped; validation happens in
  `src/mm/docs.ts` when the state accepts it.
- **`reqT` is monotonic.** It comes from `src/core/log.ts now`, so a wall-clock step cannot make a newer read look
  older. The first resync waits for the first discovery (the adapter maps tokens from the listing).

## How to extend

- **New endpoint the maker must call:** classify it in `fetch.ts` `classify()` (a read-only POST goes in
  `READ_POSTS`), decide its rule in `writePolicy()`, add a case to `test/mm/edge/parts.test.ts` ("classify") and a
  refusal case to the fetch-guard safety tests in `test/mm/edge/` (see `test/mm/edge/README.md`).
- **New feed / socket:** follow `market.ts`: open through `LoggedSocket` (`src/core/net/ws.ts`) so `in`/`out`/`open`
  events are logged; declare it in `MakerProfile.feeds` so replay and the simulator see it.
- **New config document:** add the file name to the profile's `docs` (the watcher pushes it), and a validator in the
  profile's `validators` or `src/mm/docs.ts VALIDATORS`.
- **New secret type:** extend `credentialSecrets()` or `isDocSecretKey()`; add a canary test next to the secret
  scrubbing tests in `test/mm/edge/`.

## Gotchas

- `installFetch()` must run before the venue adapter is constructed: `AgaraVenue` captures `fetch` at construction.
- `market.ts` holds a copy of an unexported table from `src/exchange/stream.ts` (`ACTIVE_ACTION_BY_CODE`); keep
  them in sync if the venue adds error codes.
- The venue lists portfolio data with POST bodies; without `READ_POSTS` the shadow guard would refuse its own reads.
- A loop error never prints the raw error to stderr unless `onError` is the scrubbed operator log: an error text can
  carry a credential.
- Signatures that are not 65 bytes are added to the secret list per request by `run.ts` (`addSecret`), capped at
  about 6,000 entries.

## Agara-specific / legacy

- Endpoint paths (`/order/v1`, `/trade/v1`, `/trade/v1/portfolio/positions/merge`), the `agara-acct` / `agara-mkt-N`
  connection names, `AGARA_PAT` / `AGARA_PRIVATE_KEY` are Agara's.
- Everything goes through `src/venue/agara.ts` unchanged; that adapter predates this core and still owns pacing,
  batching (32 per batch) and placement lookup.
