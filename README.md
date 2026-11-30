> 📡 **free trading signals — daily picks** · [open →](https://194-242-56-10.sslip.io/m/gh)

# Agara Trading Harness

[![ci](https://github.com/r-nikhil/agara-trading-harness/actions/workflows/ci.yml/badge.svg)](https://github.com/r-nikhil/agara-trading-harness/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

An open-source harness for building maker and taker bots on the [Agara](https://app.agara.xyz) prediction-market venue. It records everything to an event log, makes decisions in a pure state machine, replays any session exactly, simulates against recorded data, then runs the same code in shadow, paper or live mode — with a P&L ledger, a loss latch and a local dashboard.

It is written in TypeScript for Node 24 or newer (no build step: Node runs the `.ts` files directly) and has one runtime dependency, `viem`, for order signing.

> [!WARNING]
> **Experimental software. Real money can be lost.** This is not financial advice, and it is not an official Agara SDK. It comes with no warranty of any kind (see [LICENSE](LICENSE)). Nothing here claims any strategy is profitable; the example strategies and configs are teaching material with illustrative numbers. Before you trade, check that your jurisdiction permits trading on the venue and that you are following the venue's terms. Run shadow and paper first, go live at minimum size with a loss stop, and read [docs/GO-LIVE-CHECKLIST.md](docs/GO-LIVE-CHECKLIST.md).

## Who it is for

Developers who want to write and test their own strategies for Agara's binary markets and rolling crypto and stock Up/Down cycles, and who care about being able to explain every decision their bot made. You should be comfortable with TypeScript, with reading logs, and with the idea that a simulator number is just a claim until a small live run confirms it.

## The idea

Every inbound and outbound message, every request, response and timer tick, is appended to a single event log before anything acts on it. A state machine reads only those events (never the clock, never the network) and returns actions. An executor carries the actions out: `none` (shadow), `paper` (simulated fills against the live book) or `live`. Because the machine is pure, replaying a log reproduces every decision exactly, and the simulator runs the same machine against recorded data with a fill model, latency and the venue's hold on crossing orders. A strategy is written once and runs unchanged in replay, simulation, shadow, paper and live.

```mermaid
flowchart LR
  V["Agara streams and REST<br/>+ Pyth, Bybit, Binance feeds"] --> E["network edge<br/>src/core/net"]
  E -->|"log before decoding"| L[("event log<br/>src/core/log.ts")]
  L --> M["pure state machine<br/>taker: src/sm · maker: src/mm"]
  M -->|"actions (logged first)"| X{"executor"}
  X -->|none| S["shadow: log only"]
  X -->|paper| P["simulated venue<br/>src/core/paper.ts"]
  X -->|live| A["signed orders<br/>src/exchange"]
  L --> R["replay<br/>src/core/replay.ts"]
  L --> SIM["simulators<br/>src/sim, src/mm/sim.ts"]
  L --> D["dashboard<br/>src/dashboard"]
  M --> K["risk gate, P&L ledger,<br/>loss latch, kill file"]
```

## Quickstart (offline, about 5 minutes)

No network after `npm ci`, no keys, no recorded data. From a fresh clone:

```bash
git clone https://github.com/r-nikhil/agara-trading-harness.git
cd agara-trading-harness
npm ci

# 1. write a deterministic synthetic session (24 five-minute BTC Up/Down cycles in Agara's frame shapes),
#    with the example strategy hello-taker running in shadow
W=$(mktemp -d)
```
node examples/synthetic-session.ts --out $W/hello --cycles 24 --seed 1
# wrote 14799 events (9 logged actions) for 24 cycles (13 Up, 11 Down) to ...

# 2. replay it: the same code must make exactly the logged decisions
node src/core/replay.ts $W/hello --machine examples/hello-machine.ts > /dev/null
# replayed 14799 events, 9 logged actions, 0 mismatches

# 3. simulate the strategy over the session and score it
node examples/simulate.ts $W/hello --latency 30 --jitter 10 --seed 1 --out $W/fills.jsonl | tail -n 2
# hello-taker latency 30 ms jitter 10 ms hold 0 ms seed 1 consume episode: {"cycles":24,"takes":9,...,"pnl":0.45,"se":4.85,...}

# 4. look at the run: a text summary, then the local dashboard (http://127.0.0.1:4400, Ctrl-C to stop)
node src/dashboard/summary.ts $W/hello --machine examples/hello-machine.ts
npm run dashboard -- $W/hello --machine examples/hello-machine.ts
```

`bash examples/walkthrough.sh` runs the whole tour non-interactively and fails on any mismatch; CI runs it.
[docs/QUICKSTART.md](docs/QUICKSTART.md) explains every step and number. A `pnl` of 0.45 with a standard error of
4.85 says nothing, as expected for a strategy with no edge.

Then check the repo itself:

```bash
npm run typecheck
npm test
```

## Repository map

| Path | What it is |
|---|---|
| `src/core/` | Event and action contract, event log, capture loop, replay, paper executor, trader process, network edge |
| `src/sm/` | Taker machine: market state, strategies (`src/sm/strategy`), reconcile, risk gate |
| `src/mm/` | Maker machine: order identity, make-before-break quoting plan, caps, executors, maker simulator |
| `src/engine/` | Quote builder used by the maker (plus the legacy engine loop, kept as a test reference only) |
| `src/sim/` | Taker simulator and live-versus-simulated scoring |
| `src/venue-api/` | The venue boundary: capability table and adapter contract, with Agara's adapter registered |
| `src/exchange/`, `src/venue/` | Agara protocol: REST, streams, EIP-712 order signing, units, frames |
| `src/ops/` | P&L ledger against a write-once baseline, sticky loss latch, heartbeat, fair-value tooling |
| `src/dashboard/` | Local, read-only dashboard and text summary of any event log |
| `src/cyc/` | Cycle maker for rolling Up/Down cycles (an older imperative loop, not yet on the event-log core) |
| `src/stocks/`, `src/strategy/` | Public stock-perp feeds for stock cycles; reviewed fair values for the maker |
| `test/` | `node:test` suites mirroring `src/`; no network, no real accounts |
| `config/` | Small, fictional example configs ([config/README.md](config/README.md)) |
| `examples/` | The offline tour and a minimal commented strategy |
| `infra/` | Generic systemd and deploy examples with placeholders |
| `docs/` | Architecture, guides, lessons, gotchas, observed venue behaviour |

Every folder has its own `README.md`.

## Writing a strategy

A taker strategy implements `Strategy` (`src/sm/strategy/types.ts`): it reads the machine's `State` and returns the
orders it wants. It must be pure: time only from the state, no I/O, no unseeded randomness. Start from the commented
example `examples/strategies/hello-taker.ts`, run it through the tour above, then follow
[docs/NEW-STRATEGY.md](docs/NEW-STRATEGY.md) to register it, write tests, simulate it on recorded data with
[docs/RESEARCH-PROCESS.md](docs/RESEARCH-PROCESS.md), and take it to paper. Maker quoting changes go through
`src/mm/quoters` and `src/engine/quote.ts` (same guide).

To get real data, `node src/core/capture.ts` records Agara's public feeds into the same event-log format; such a
log goes through replay, simulation and the dashboard unchanged.

## Shadow, paper and live

| Mode | Executor | Sends orders | Credentials | Use it to |
|---|---|---|---|---|
| shadow | `none` | never | none for the taker; the maker's shadow reads the account (no signing key) | see what the machine would do on live data |
| paper | `paper` | never; fills are simulated against the live public book and logged, so a paper session replays exactly | none | check behaviour and the fill model on live data |
| live | `live` | yes | from the environment only (`infra/.env.example`) | trade, after the checklist |

Live needs both `"executor": "live"` in the config and `--live` on the command line; a config alone never trades.
Every command that can place, cancel or merge an order is in this table:

| Entry point | Sends orders, cancels or merges only with |
|---|---|
| `src/core/trader.ts` (taker), `src/mm/run.ts` (maker, including `--cancel-only`), `src/mm/merge-pairs.ts`, `src/cyc/run.ts` | a config with `"executor": "live"` AND `--live` |

These guards are on the command-line programs. The library classes underneath (the REST client in `src/exchange`,
the live executors) can sign and send when you call them directly from your own code with credentials.

**Network.** Only the offline quickstart (synthetic session, replay, simulation, dashboard on a log) needs no
network. Everything that records or trades connects to the venue's public endpoints (`https://app.agara.xyz`
streams and REST) and to the public Pyth, Bybit and Binance feeds when you run it: the capture recorder
(`src/core/capture.ts`), the stock feed probe (`src/stocks/probe.ts`), the taker in every mode including paper and
shadow (`src/core/trader.ts`), the maker (`src/mm/run.ts`) and the cycle maker without `--live`. Shadow and the
account checks also read your account with whatever credentials are set in the environment. Credentials are read
from the process environment only; no `.env` file is ever loaded by the code. Before any live order: [docs/GO-LIVE-CHECKLIST.md](docs/GO-LIVE-CHECKLIST.md) and
`npm run preflight`. Venue behaviour worth knowing (order rules, rate limits, the hold on crossing orders, REST lag
behind the stream): [docs/AGARA.md](docs/AGARA.md), written from observation, not official documentation.

## What is solid and what is not

Solid: the event log and exact replay, the taker machine and risk gate, the maker machine's order identity and caps,
Agara signing (pinned by golden vectors) and streams, the P&L ledger and loss latch, the paper executors.

Weaker, and listed in [ROADMAP.md](ROADMAP.md): the taker simulator has no queue model and a recorded counterparty
cannot react to you, so simulated latency edges are upper bounds; the cycle maker is outside the event-log core;
recordings have no gap-visible segment files; there is no built-in alerting; strategies still hard-code some Agara
details. [docs/LESSONS.md](docs/LESSONS.md) and [docs/GOTCHAS.md](docs/GOTCHAS.md) record mistakes worth not
repeating.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) and [AGENTS.md](AGENTS.md) (the rules for humans and AI coding agents working
in this repo). Report security problems privately: [SECURITY.md](SECURITY.md). Never paste keys in issues.

The package is marked `"private": true` only so that it is never published to npm by accident; the source is open.

## License and attribution

[MIT](LICENSE), Copyright (c) 2026 Nikhil R ([rnikhil.com](https://rnikhil.com), GitHub
[@r-nikhil](https://github.com/r-nikhil)). If you use this, keep the copyright notice; a link back is appreciated.


---

### 📡 Signals & updates

- **free trading signals — daily picks** → https://194-242-56-10.sslip.io/m/gh
- Daily picks, fresh setups. [Open →](https://194-242-56-10.sslip.io/m/gh)
