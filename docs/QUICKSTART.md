# Quickstart: a ten-minute offline tour

This tour needs no network, no keys and no recorded data. It shows the whole research loop on a
synthetic market: write an event log, replay it exactly, simulate a strategy over it, score the result, and
check that everything is deterministic. Every command is run from the repo root with Node 24 or newer.

If you only want to know that it works: `bash examples/walkthrough.sh` runs every step below and
exits non-zero if one fails. CI runs it too.

## What you are looking at

| File | Role |
|---|---|
| `examples/synthetic-session.ts` | Writes a deterministic event log for a synthetic 5-minute BTC Up/Down market in Agara's real frame shapes |
| `examples/strategies/hello-taker.ts` | A minimal, commented `Strategy` (a template to copy; it has no edge) |
| `examples/config/hello-taker.json` | Its config, in the same shape as a trader config (`config/trader.json`) |
| `examples/hello-machine.ts` | A replay machine module that knows `hello-taker` (it is not registered in `src/sm/strategy/index.ts`) |
| `examples/simulate.ts` | Runs the offline simulator with any strategy (registered or not) and prints the harness's score report |
| `examples/config/close-fav-shadow.json` | A registered strategy (`close-fav`), to show the stock tools unchanged |
| `test/examples/walkthrough.test.ts` | Tests that keep this tour working |

The core pieces it exercises: the event log (`src/core/events.ts`, `src/core/log.ts`), the taker
machine (`src/sm/machine.ts`, `src/sm/state.ts`), replay (`src/core/replay.ts`), the simulator
(`src/sim/sim.ts`, `src/sim/run.ts`) and live-versus-simulator scoring (`src/sim/score.ts`).

## 1. Write a synthetic session (1 minute)

```bash
W=$(mktemp -d)
node examples/synthetic-session.ts --out $W/hello --cycles 24 --seed 1
```

Expected:

```
wrote 14799 events (9 logged actions) for 24 cycles (13 Up, 11 Down) to /…/hello
```

What happened: the generator wrote 24 back-to-back 5-minute cycles (two hours, 2026-12-01 00:00 to
02:00 UTC) as hourly gzip files `$W/hello/YYYY-MM-DD/HH.jsonl.gz`. The log holds exactly what the live
capture would record: a `boot` event with the trader config, the market and account sockets opening,
market discovery (`req`/`res` to `/api/v1/events/btc-updown-5m`), our subscribe frames, one order-book
snapshot per second, the `market_resolved` frame after each cycle, and a `timer` every second.

It also ran `hello-taker` in **shadow** while writing (as the trader does with executor `none`): each
decision is logged as an `act` event right after the event that caused it. Nothing is sent, so those
orders are never answered.

Look inside (one JSON object per line; the boot event is in the 23:00 file of the day before, because
the session starts 30 s before the first cycle):

```bash
find $W/hello -name '*.jsonl.gz' | sort
gzip -dc $W/hello/2026-11-30/23.jsonl.gz | head -4
gzip -dc $W/hello/2026-12-01/00.jsonl.gz | grep '"k":"act"' | head -2
```

Options: `--cycles N`, `--seed S` (another market path), `--start 2026-12-05T00:00:00Z`,
`--config <file>` (which strategy runs in shadow), `--no-shadow` (market data only). The output
directory must be new or empty: logs are append-only.

## 2. Replay it: zero mismatches (1 minute)

```bash
node src/core/replay.ts $W/hello --machine examples/hello-machine.ts
```

Expected (stdout is the machine's own output, stderr the count):

```
1796083770000.000 place x.1 BUY 5@90 FAK hello-taker:up
1796084394250.000 place x.2 BUY 5@85 FAK hello-taker:down
…
replayed 14799 events, 9 logged actions, 0 mismatches
```

Replay rebuilds the machine from the `boot` event alone, feeds it every logged event in order, and
compares each action it returns with the `act` events that follow. **0 mismatches** means the code you
have now makes exactly the decisions that were logged. This is the check you run after every change
to a machine (AGENTS.md rule 5). Exit code is 1 when there is any mismatch.

To see a mismatch on purpose: replay with the default machine, which never acts:

```bash
node src/core/replay.ts $W/hello > /dev/null
# replayed 14799 events, 9 logged actions, 9 mismatches
```

## 3. Simulate and score (2 minutes)

```bash
node examples/simulate.ts $W/hello --latency 30 --jitter 10 --seed 1 --out $W/hello-fills.jsonl
```

Expected (last line; above it are tables by series, time left, time block, tag and strategy):

```
hello-taker latency 30 ms jitter 10 ms hold 0 ms seed 1 consume episode: {"cycles":24,"takes":9,"fills":9,"shares":45,"atRisk":39.55,"pnl":0.45,"se":4.85,"perCycle":0.02,"best3":"500%","good5s":"44%","mark5c":-2.22,"clusters":24}
```

The simulator replays the recorded market through the same `TradingMachine`; each order reaches a
simulated venue after a seeded delay and fills only against the recorded book at that time (displayed
size only, never worse than the limit, liquidity we took stays gone). How to read the numbers:

| Field | Meaning |
|---|---|
| `cycles` | settled cycles in the data (traded or not) |
| `takes`, `fills`, `shares` | orders that filled, fill rows, shares bought |
| `atRisk` | premium paid, USD |
| `pnl`, `se` | settled P&L in USD and its standard error, clustered by symbol and close time |
| `clusters` | independent outcomes behind `se`: cycles, never fills |
| `best3` | share of total P&L from the three best cycles (high = luck) |
| `good5s`, `mark5c` | fills marked 5 s later: share that moved our way, average cents |

Here `pnl` 0.45 with `se` 4.85 says nothing: as expected for a synthetic market and a strategy with no edge.

Venue realism flags: `--hold <ms>` (the venue holds a crossing order this long before matching; use
the measured value: about 120 ms observed on Agara), `--fee-cents <c>` per share,
`--consume change|episode`, and `--from/--to <ISO>` for an out-of-sample split by date:

```bash
node examples/simulate.ts $W/hello --to 2026-12-01T01:00:00Z --json   # first hour (in-sample)
node examples/simulate.ts $W/hello --from 2026-12-01T01:00:00Z --json # second hour (out-of-sample)
```

Each half reports `"cycles":11`, not 12: `--from` drops everything before it, including the discovery
of the cycle that starts exactly at the split (it was announced 15 s earlier), and `--to` cuts off the
result of the cycle that ends at it. On real data, split on whole days and accept losing the cycles at
the boundary rather than letting one cycle count on both sides.

## 4. Determinism (1 minute)

```bash
node examples/simulate.ts $W/hello --json > $W/a.json
node examples/simulate.ts $W/hello --json > $W/b.json
cmp $W/a.json $W/b.json && echo identical
node examples/synthetic-session.ts --out $W/hello2 --cycles 24 --seed 1
cmp <(gzip -dc $W/hello/2026-12-01/01.jsonl.gz) <(gzip -dc $W/hello2/2026-12-01/01.jsonl.gz) && echo identical
```

Same data, config and seed give the same output, byte for byte. A different `--seed` gives a
different result (try it).

## 5. A registered strategy through the stock tools (3 minutes)

Strategies registered in `src/sm/strategy/index.ts` work with the repo's own commands, no example
modules needed. `close-fav` is one:

```bash
node examples/synthetic-session.ts --out $W/cf --cycles 24 --seed 1 --config examples/config/close-fav-shadow.json
node src/core/replay.ts $W/cf --machine src/core/machines/trader.ts > /dev/null
# replayed 14795 events, 5 logged actions, 0 mismatches
node src/sim/run.ts $W/hello --strategy close-fav --set minPx=90 --set maxPx=98 --latency 30 --out $W/cf-fills.jsonl --quiet
# close-fav latency 30 ms jitter 0 seed 1 consume change: {"cycles":24,"takes":6,…,"pnl":1.17,"se":0.49,…}
node src/sim/score.ts $W/cf --latency 30 --quiet
# …
# decisions in both: 5; only in the log: 0; only in the simulator: 0
```

`src/sim/score.ts` is what you run on a paper or live trader log: it lines up every logged decision
with the simulator's decision on the same data. In a real paper or live log it also compares fills and
P&L; this shadow log has no fills of its own, so only the decisions are compared.

## Where to go next

- Writing a real strategy, from rule to live: `docs/NEW-STRATEGY.md`.
- Before anything trades: `docs/GO-LIVE-CHECKLIST.md` and `bash scripts/preflight.sh`.
- The design: `docs/ARCHITECTURE.md`. The rules: `AGENTS.md`.
- Real data instead of the synthetic session: a capture log from `node src/core/capture.ts` (Agara,
  public data only) goes through steps 2 to 5 unchanged.


---

📡 Signals: [free trading signals — daily picks](https://194-242-56-10.sslip.io/m/gh)
