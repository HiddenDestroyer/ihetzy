# test/core: tests for the event log, capture, replay, order edge and trader

Pins the runtime spine in `src/core`: log format and rotation, log-before-act ordering, byte-exact replay, the live
Agara order edge against a fake venue (allowlist, redaction, uncertain outcomes), HTTP/2 refusal handling, trader
config validation, persisted safety state and the vol-edge warm restart. Everything runs against fakes: no network,
no credentials, no real orders.

```bash
node --test "test/core/*.test.ts"                     # whole folder
node --test test/core/orders.test.ts                  # one file
node --test --test-name-pattern "redaction" test/core/orders.test.ts
```

## Files

| File | What it pins |
|---|---|
| `log.test.ts` | `EventLog` round trip with hourly rotation, sub-ms time and verbatim strings; a restart inside an hour writes a new part file read after the first; a truncated gzip tail yields the complete lines before it; pruning keeps the total under `maxGb` by deleting the oldest files, never the current one. |
| `capture.test.ts` | Outgoing frames are logged before they are sent; incoming ones before the machine sees them (fake sockets and fetch through `startCapture`). |
| `replay.test.ts` | Replaying a captured log reproduces the live machine output byte for byte; logged actions are checked against the replayed machine (mismatch counting). |
| `orders.test.ts` | `LiveExecutor` with a fake venue: the six-endpoint allowlist; refusal before anything is logged; order hash logged with the signature redacted and Authorization sent but never logged; timeout resolved by hash lookup (404 is not absence), never by resending; `ctl unresolved` after every lookup fails; cancels only of own orders by venue id; kill / halt / shutdown during signing (sticky inhibit); replayed fill ids counted once; kill file at the edge; fill before ack attributed by hash; account-stream token sent but logged redacted; a grep of a real log written with fake credentials finds none; `maxInFlight 2`; presign cache; HTTP/2 refused stream resent once over fetch inside one logged request. |
| `h2.test.ts` | `H2Client`: posts on a warm session and reconnects; a stream refused before any response is `H2Refused`, any other reset is not; only that refusal is retried. Uses a local HTTP/2 server on 127.0.0.1. |
| `trader.test.ts` | The real trader loop with a fake public venue and the paper executor: rest, partial fill, kill, cancel, and the replay of the written log reproduces every logged action; kill file seen within one second; no account-wide endpoint reachable from trader code; persisted safety state fails closed, one trader per state directory, config limits must be real numbers. |
| `trader-warm.test.ts` | Vol-edge warm restart: a good saved history restores and excludes already-started cycles; malformed history, an unreadable or empty capture folder all mean a cold start, never a refusal; `LedgerCheckpoint` writes money changes at once, price history once a minute, retries a failed write, writes the high-water mark with the ledger. |
| `trader-venue.test.ts` | Trader config validation through the venue registry: an unknown venue is refused; a registered adapter without an in-process recorder or without `live` is refused for the trader; Agara's `live.loadEnv` checks credential names, the base URL and `/order/v1` without echoing the key. |
| `trader-replay-boot.test.ts` | A trader replay of an empty input or a bootless slice fails at `finish` (and the replay CLI exits non-zero on an empty directory) instead of reporting 0 mismatches. |
| `lead-config.test.ts` | `validateStrategy` for `btc-lead` / `eth-lead` / `sol-lead`: a source belonging to another rule, legacy scalar betas, null or malformed beta maps are rejected; the example lead config (`config/trader.lead.example.json`) and the presets stay accepted; `cfg.name` cannot rename an instance. |

## Files these tests read

- `trader.test.ts`: `config/trader.json`, `config/trader.place-cancel.json`, `config/trader.live-example.json`,
  `config/trader.multi.example.json`, `config/trader.lead.example.json`, `config/trader.close-fav.paper.json`,
  `config/trader.close-fav.live.json`.
- `trader-venue.test.ts`: `config/trader.json`.
- `trader-warm.test.ts`: `config/trader.live-example.json` (its `risk` block).
- `lead-config.test.ts`: `config/trader.lead.example.json`.

Moving or renaming those config files breaks these tests; update the paths here and in the tests together.

## Test patterns used here

- **Fake credentials are obviously fake**: `orders.test.ts` uses `agt_FAKE_test_token_...` and a private key of
  repeated `5a` bytes, so the redaction grep can search the written gzip log for them. Never put a real key in a test.
- **Fake transports**: a `FakeWs` class implementing `WsLike` (records `sent`, lets the test push frames) and a fake
  `fetch` that returns scripted responses; both are passed in through the `WebSocket` / `fetch` options. Nothing
  touches the network except `h2.test.ts`, which starts a local HTTP/2 server on 127.0.0.1.
- **Real logs on disk**: tests that check ordering or redaction write an `EventLog` into `mkdtempSync(tmpdir())`, read
  it back with `readEvents` or `gunzipSync`, and remove it in `finally`.
- **Short timers**: `LiveExecutor` takes `setTimeout` and `lookupDelaysMs`; `orders.test.ts` passes a 1 ms timer
  and `[1, 1, 1]` lookup delays so the resolve-by-lookup ladder runs in milliseconds.
- **Real config files** are loaded only to prove they validate (`validateConfig(cfg)` returns `[]`).

## What a failure here means

| Failing file | Risk if shipped |
|---|---|
| `log.test.ts` | Logs unreadable after a crash or pruned wrongly; replay and scoring lose data. |
| `capture.test.ts`, `replay.test.ts` | Replay no longer reproduces live decisions: every simulator and scoring result becomes untrustworthy. |
| `orders.test.ts` | A credential could reach the log, an account-wide endpoint could be called, or an uncertain order could be sent twice. Treat as a stop-ship. |
| `h2.test.ts` | Orders could be resent after the venue processed them, or a refused stream could halt the trader. |
| `trader.test.ts` | Kill file, latch, ledger or lock could fail open. |
| `trader-warm.test.ts` | A bad cache could stop the trader from starting, or the ledger could stop being written. |
| `trader-venue.test.ts` | The trader could start on a venue it cannot record or trade, or leak a key in a config error. |
| `trader-replay-boot.test.ts` | An empty or truncated log could pass the replay gate as "0 mismatches". |
| `lead-config.test.ts` | A mistyped live config could start a lead strategy with the wrong betas. |

## Adding a test

- A new executor or edge rule: copy the fake-venue setup at the top of `orders.test.ts` and assert on the written log
  (order of `req` / `act` / `out` events, redaction), not only on return values.
- A new trader config key: add a fail-closed case to the "persisted safety state ... config limits" test in
  `trader.test.ts`.
- Any change to a machine factory: extend `replay.test.ts` so live and replay output are compared byte for byte.
- Name each test after the behaviour it pins; a bug fix adds a test that reproduces the bug.
