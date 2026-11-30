# src/core: event log, capture loop, replay, executors, trader

The runtime spine of the harness. Every network message in and out, every timer tick and every action a
machine decides becomes one `Event` appended to a gzip JSONL log, in the order it happened; a pure machine
reads only those events, so replaying the log reproduces every decision. `trader.ts` wraps the loop with a
trading machine (`src/sm`), an executor (none / paper / live) and the operator safety files.

Background: `docs/ARCHITECTURE.md`. Subfolders: `net/` (logged connections, live order edge, redaction),
`machines/` (machine factories for capture and replay). Each has its own README.

## Files

| File | What it does |
|---|---|
| `events.ts` | The contract: `Event` union (`boot`, `open`, `close`, `in`, `out`, `req`, `res`, `timer`, `act`), `Action` (`place` / `cancel`), `Machine` interface. Read this first. |
| `log.ts` | `EventLog` (append-only writer, `<dir>/YYYY-MM-DD/HH.jsonl.gz`, size cap by deleting oldest hours), `readEvents`, `gzLines`, `listLogFiles`, `now()` (sub-ms wall clock, used only by the edge). |
| `loop.ts` | `startRecorder(options, openSources)`: the shared, venue-neutral recorder loop. Writes the boot event, builds and starts the executor, pushes every logged event through one synchronous queue into the machine, logs and executes returned actions, runs the one-second (or UTC-phase-aligned) decision timer, stops in the order timer, sources, executor. A venue's `recording.start` is this plus its own sources (Agara: `src/venue-api/agara-recorder.ts`). |
| `capture.ts` | The capture CLI (the public capture service): picks the recorder by `CAPTURE_VENUE` (default `agara`) and the base by `CAPTURE_BASE_URL` or the adapter's `recording.defaultBase`. Re-exports `startCapture`, the Agara recorder (Agara market sockets, Pyth SSE relay, Bybit, optionally Binance and stock perps), which lives in `src/venue-api/agara-recorder.ts` so that this CLI entry is not in the registry's import cycle. |
| `replay.ts` | `replay(events, machine)` and the CLI: feeds a log to a machine with no network or clock, compares returned actions with the logged `act` events. `loadMachine(module)` loads a machine factory. |
| `exec.ts` | `Executor` interface, `NoneExecutor`, `refuse()` (an edge refusal logged as a `ctl` event, which the decoder turns into a rejection, which halts the machine). |
| `paper.ts` | `PaperExecutor`: simulated venue inside the live process. Fills against the live book with `src/sim/book.ts` rules after a seeded delay; all its traffic is logged as synthetic `paper:` URLs and `paper-acct` frames, so replay stays exact. Agara's own paper executor. |
| `paper-frames.ts` | A venue-neutral paper frame format (connection `paper-venue`), `PaperDecoder` (frames -> ack / accepted / fill / cancelled / rejected / resync / account connected), `decodeCtl`, and `composeDecoder` (what `TradingMachine` runs: paper frames and, for venues whose decoder ignores it, `ctl` in front of the venue decoder). |
| `trader.ts` | The trader CLI: config validation (incl. `venue`: registered, has `recording.start`, has `live` for executor live), venue selection (recorder, credentials via `live.loadEnv`, secrets via `secretEnvVars`, paper executor from the adapter; boot `trader.venue` when the config names one), executor choice, kill file, latch, ledger, lock, graceful stop, vol-edge warm start. Exports `validateConfig`, `validateStrategy`, `makerMarkets`, `watchKillFile`, `takeLock`, `loadPersisted`, `LedgerCheckpoint`, `resolveQ90Files`, `warmVolEdge`, `main`. |

## Entry points

```bash
# public capture (no credentials), default machine = MidPrinter, output <dir>/machine.out
CAPTURE_DIR=data/capture CAPTURE_MAX_GB=20 node src/core/capture.ts
#   CAPTURE_BASE_URL (default https://app.agara.xyz), CAPTURE_MACHINE=<module>, CAPTURE_MACHINE_OUT=<file>|-|off,
#   CAPTURE_BINANCE=1 (Binance bookTicker fut+spot), CAPTURE_STOCKS=1 (stock perp feeds of src/stocks/feeds.ts)

# replay a log (file or directory) through a machine; exit 1 if any action mismatches
node src/core/replay.ts <log dir> --machine src/core/machines/trader.ts [--out out.txt] [--from <ms>] [--to <ms>]

# trader: paper by default (config/trader.json ships "executor": "paper")
node src/core/trader.ts --config config/trader.json --minutes 30
#   live needs BOTH "executor": "live" in the config AND --live; it places real orders (docs/GO-LIVE-CHECKLIST.md)
#   env overrides: TRADER_LOG_DIR, TRADER_STATE_DIR (also sets killFile <stateDir>/KILL), TRADER_KILL_FILE
#   exit codes: 0 clean, 2 config error, 3 stopped by a latched halt, 4 shutdown not confirmed flat
```

Operator files under `stateDir` (see the header of `trader.ts`): `KILL` (exists = no new orders within 200 ms,
own resting orders cancelled), `latch.json` (any halt; trader starts halted while it exists; only an operator
deletes it after review), `ledger.json` (own realized P&L, open positions and high-water mark across runs,
tagged executor/venue/wallet; a mismatch refuses the start), `orders.jsonl` (live: every placement and cancel,
fsync'd before it leaves), `trader.lock` (one trader per state directory).

## Invariants (never break)

1. **Machines read time only from events.** `e.t` is the only clock a machine sees. `now()` in `log.ts` is for
   the edge. A one-second `timer` event exists so a machine can act when nothing else happens.
2. **Log before decode, log before send, log before execute.** An incoming frame is appended verbatim before
   anything parses it; an outgoing frame or request is appended before it leaves; an action is appended (`act`)
   before the executor sees it. `emit` in `loop.ts` is the only way into the log.
3. **One queue, log order.** Events reach the machine through one synchronous queue in exactly log order.
   `Executor.observe` must never emit synchronously. Breaking this breaks byte-exact replay.
4. **Secrets never enter the log.** The `boot` cfg holds no secrets; request headers are never logged; bodies
   are redacted structurally and every string is value-scrubbed (`net/redact.ts`, `scrubbingLog`).
5. **Wire values are integers.** `Action.price` is integer ticks in the token's own price space (Agara: cents),
   `size` is shares. The live edge converts to venue units; never float-round a value that goes to a venue.
6. **The executor never decides.** Its checks (kill file, allowlist, one in flight, blocked maker markets) are a
   second line that refuses and logs; the machine then halts.
7. **`n` restarts at 1 per process; every run begins with `boot`.** A restart inside an hour writes `HH.1.jsonl.gz`
   rather than appending to a gzip member a crash may have left without a trailer.
8. **Replay must report 0 mismatches** for logs written by the same code version after any machine change.

## How to extend

- **New machine for capture/replay**: write a module whose default export is `(out: (line) => void) => Machine`,
  rebuilt from the `boot` event if it has config (copy `machines/trader.ts`). Pass it with `CAPTURE_MACHINE=` or
  `--machine`. Test: add a case to `test/core/replay.test.ts` that captures with fake sockets and replays.
- **New feed**: open a `LoggedSocket` / `LoggedSse` inside the venue's sources (Agara: `startCapture` in
  `src/venue-api/agara-recorder.ts`; another venue: its `recording.start` on `loop.ts` `startRecorder`) with a
  stable connection name; decode it in the venue decoder (`src/sm/state.ts` `Decoder`). Test with fake `WsCtor` as `test/core/capture.test.ts` does.
- **New executor**: implement `Executor` in `exec.ts`; log every request through a logged HTTP; select it in
  `trader.ts` `makeExec`. Copy the safety pattern of `net/orders.ts` (allowlist, one in flight, resolve-by-lookup).
  Tests: copy `test/core/orders.test.ts` (fake venue, redaction grep of a real written log).
- **New trader config key**: add it to `TraderConfig`, reject bad values in `validateConfig` (fail closed), and
  add a case to `test/core/trader.test.ts`.

## Gotchas and lessons

- Order POSTs go over a warm HTTP/2 session (`net/h2.ts`): pooled fetch connections go idle and queue behind
  polling calls, and a warm session was measurably faster. An HTTP/2 stream refused before processing once halted
  the trader on an order that never existed; such a stream is now resent once (`net/orders.ts` header).
- If a maker and a taker share one venue account, the maker's cancel-all also cancels taker orders, and a taker
  order resting during a maker stop can make the maker's shutdown unconfirmed. Touch the taker's KILL file before
  any maker restart.
- `paper` mode uses the same fill rules as the offline simulator but has no queue model and no maker reaction.
  It is a plumbing check, not evidence of edge.
- `readEvents` tolerates a truncated last gzip member; a large compressed hour can exceed Node's maximum string
  length, so readers stream (`src/sim/read.ts`).

## Agara-specific or unfinished

- The capture CLI and the trader select the venue through the adapter registry (recorder, decoder, credentials,
  executors). `makerMarkets` (the maker's markets, never traded) is required only where the adapter says
  `trader.makerMarkets: 'required'` (Agara); `risk.haltOnFee` is required live only on a zero-fee venue. The
  registry holds one adapter, `agara` (`src/venue-api/README.md`).
- Bybit/Binance symbols are hard-coded to BTC/ETH/SOL in the Agara recorder (`src/venue-api/agara-recorder.ts`).
- `warmVolEdge` reads Pyth prints with Agara's `Decoder` (vol-edge is an Agara strategy).
- `ACTIVE_ACTION_BY_CODE` is copied in `net/account.ts` and `net/agara.ts` from `src/exchange/stream.ts`; keep the
  three in step.
