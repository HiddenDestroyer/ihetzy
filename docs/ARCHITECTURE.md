# Architecture

The Agara Trading Harness is for building maker and taker bots on the Agara prediction-market venue.
Its structure follows one idea: packets in, a deterministic state machine, packets out, and one log
that can be replayed. Everything else exists to keep that true.

## 1. The event log

`src/core/events.ts` defines the only things the system can see or do:

| Event | Meaning |
|---|---|
| `boot` | Process start, with the full non-secret config. A machine is rebuilt from this alone. |
| `open`, `close` | A connection came up or went down. |
| `in`, `out` | One websocket or SSE message, verbatim. Operator inputs arrive as `in` on connection `ctl`. |
| `req`, `res` | One HTTP request and its response, with round-trip time. |
| `timer` | Fires every second so the machine can act when nothing else happens. |
| `act` | An action the machine decided: `place` or `cancel`. |

`src/core/log.ts` appends events to hourly gzip JSON-lines files and reads them back. Each event has a
sequence number `n` and a local receive time `t`. Rules for the edge: log an incoming message before
decoding it, log a request before sending it, log an action before executing it, and never let a
secret into the log.

## 2. Machines

A machine (`Machine` in `events.ts`) is `update(event) -> Action[]`: synchronous, pure, time only from
`event.t`. Two machines exist.

**Taker (`src/sm`).** `Decoder` turns raw events into a normalized `Update` union (books, trades,
reference prices, own order replies, fills, gaps). `State` applies updates: books, cycles, prices, own
orders, positions, feed health. Strategies (`src/sm/strategy`) read the state and propose orders.
`reconcile` compares wanted orders with actual ones. The risk gate in `machine.ts` has the last word
on every order: money caps, order rate, loss stop, trailing protection, sync requirements. Halts are
sticky and persist across restarts as a latch file.

**Maker (`src/mm`).** `state.ts` tracks order identity (our intent id versus the venue's order id),
`plan.ts` builds a make-before-break plan from the quote levels of `src/engine/quote.ts`, `group.ts`
shares caps across mutually exclusive markets, `machine.ts` gates and emits. It handles the hard cases
of a real venue: placements whose outcome is unknown, fills that arrive before the placement reply,
REST snapshots that lag the stream.

A machine factory in `src/core/machines/` builds the right machine from a `boot` event, so replay
needs only the log.

## 3. Executors

`src/core/exec.ts`: an executor carries out logged actions and never decides anything.

| Kind | Behaviour |
|---|---|
| `none` | Actions are logged only. This is shadow mode. |
| `paper` | Fills are simulated in-process against the live book (`src/core/paper.ts`); the synthetic venue traffic is logged, so a paper session replays exactly. |
| `live` | Real orders through the authenticated edge, with its own refusals (kill file, endpoint allowlist, one order in flight). |

## 4. Processes

| Process | File | What it does |
|---|---|---|
| Capture | `src/core/capture.ts`, `src/core/loop.ts` | The capture CLI: the venue adapter's recorder (`recording.start`) on the shared loop (`loop.ts`) connects public feeds, logs everything, runs a machine with the `none` executor. |
| Trader | `src/core/trader.ts` | Capture loop plus the taker machine and an executor; journal, ledger, latch, kill file. |
| Maker | `src/mm/run.ts` | The maker's edge: logs, runs the maker machine, executes through `src/mm/exec.ts`. |
| Replay | `src/core/replay.ts` | Feeds a log to a machine and counts mismatches against the logged actions. |
| Simulator | `src/sim/run.ts`, `src/mm/sim.ts` | Runs the machine on recorded data with simulated fills. |
| Dashboard | `src/dashboard/serve.ts` | Reads a log directory and shows feeds, orders, fills, P&L, latency, replay check. |

## 5. The venue boundary

The venue supplies: connections and recording, a decoder from raw frames to `Update`s, order entry
(build, authenticate, send, classify replies), account reads, and the facts the simulator needs (tick,
fees, taker hold, settlement rule). `src/venue-api/` states this as the venue contract: a capability
table and an adapter interface, with one adapter registered, Agara's. The adapter wraps the Agara code
in `src/exchange`, `src/venue` and `src/core/net`.

The trader (config `venue`, default `agara`), the capture CLI (`CAPTURE_VENUE`), the simulator runner
(`--venue`) and the paper executor select the venue through this contract, and `TradingMachine` reads
the venue back from the boot event on replay. They take decoder, State / risk defaults, recorder,
credentials, executors, simulator defaults and fee from the adapter. This keeps Agara wire details in
one place. Feed slots keep their string values (`agara`, `pyth`, `bybit`) behind role constants
(`SLOT.venue`, `SLOT.settlement`, `SLOT.lead`). The maker does not use the contract yet; it decodes
Agara frames itself (`docs/AGARA.md`, `ROADMAP.md`).

## 6. Simulation and its limits

The taker simulator (`src/sim/sim.ts`) runs the real machine with seeded latency, fills only against
displayed size, removes liquidity it took, and models the venue's hold on crossing orders. It has no
queue model and the recorded counterparty cannot react. `src/sim/score.ts` compares a live log with a
simulation of the same log. The maker simulator (`src/mm/sim.ts`, `src/mm/simlib`) has a first-in
first-out queue per price level and removes our own recorded orders from the book.

A simulated latency edge is an upper bound until a small live run reproduces it: the simulator can
predict fills that the venue's hold or a reacting counterparty would refuse.

## 7. Operations

`src/ops/pnl.ts` keeps a P&L ledger against a write-once baseline with a sticky loss latch.
`src/ops/heartbeat.ts` writes the maker's liveness file and pings a systemd watchdog;
`src/ops/statefile.ts` has atomic file writes and a PID lock. `src/ops/makerlog.ts` reads the maker's
operator log, `src/ops/coverage.ts` checks that quotes are two-sided and inside reward bands, and
`src/ops/apply-fairs.ts` applies reviewed fair values to `config/fairs.json`. Exit codes map to
restart policy: a loss stop or an unconfirmed shutdown must not restart by itself. `infra/README.md`
has generic service examples.


---

📡 daily picks: [https://194-242-56-10.sslip.io/m/gh](https://194-242-56-10.sslip.io/m/gh)
