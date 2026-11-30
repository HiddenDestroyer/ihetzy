# test/sim: tests for the offline simulator

Pins `src/sim`: how orders fill against the recorded book, how consumed liquidity comes back, resting orders, the
venue's taker hold and the optional pull model, determinism under a seed, the transport-delay options, the runner's
CLI options and its venue wiring. Most tests build tiny synthetic update streams; two can use real recordings.

```bash
node --test "test/sim/*.test.ts"                      # whole folder
node --test test/sim/sim.test.ts                      # one file
node --test --test-name-pattern "taker hold" test/sim/sim.test.ts
# optional: the two real-data tests in sim.test.ts skip unless pointed at data
SIM_TEST_RECORDING=<one hour .jsonl.gz> SIM_TEST_CAPTURE=<capture dir> node --test test/sim/sim.test.ts
```

## Files

| File | What it pins |
|---|---|
| `sim.test.ts` | Fills use the recorded book at arrival time, displayed size only, never worse than the limit; consumed liquidity stays gone until the level changes (`change`) or disappears (`episode`); resting orders fill when the recorded book crosses them, no look-ahead; same seed, data and config give the same result and another seed changes arrival times; determinism on a real recording hour (`SIM_TEST_RECORDING`, skips without it); raw capture events through `machine.update` replay to the same actions (`SIM_TEST_CAPTURE`, skips without it); the stock taker hold matches only after the hold against the book then; an order arriving while that side is pulled is refused at once. |
| `run-options.test.ts` | The `run.ts` CLI exits 2 naming an invalid `--to`, `--latency` or `--seed`; `parseTimeOpt` / `parseNumberOpt` never turn bad input into NaN; `buildSimulator` uses an injected strategy factory (the examples' simulator shares it). |
| `run-venue.test.ts` | Without a venue the runner keeps its default wiring; a named venue brings its sim defaults and fee under the config; a venue registered under another name with only an adapter is simulated from its own event log. |
| `transport.test.ts` | `arrivalDelayMs`: a fixed outbound delay changes the arrival book (zero and fractional work), applies to cancels and the cancel/fill race, preserves seeded draw positions on the account path, keeps the stock hold and return delay separate; omitted or undefined keeps seeded defaults; the transport is snapshotted at construction and validated before any input is read; `simulate` and the `run.ts` CLI forward the setting with `RunOpts` taking precedence over config. |

## What is not tested

- `src/sim/score.ts` has no test of its own; only its `byPrefix` helper is used in `test/sm/multi.test.ts`. Its
  simulator pass ignores `takerDelayMs`, `pullMs`, fees and `arrivalDelayMs`; a test that reconciles a log from a
  venue that holds crossing orders would expose that.

## Test patterns used here

- A `TradingMachine` with a tiny inline strategy that wants one order at a known time, wrapped in
  `new Simulator(machine, { latencyMs, jitterMs, seed, consume, fee, ... })`, then `sim.run(updates)` over a short list
  of hand-written `Update`s (`cycle`, `book` snapshots and deltas, `result`, `timer`).
- Assertions read `sim.orders` (decision time `tDec`, arrival time `tArr`, `end` state) and `sim.fills` (price, size,
  fee, `bookArr`, settlement and P&L). Arrival time is what proves the delay model; `bookArr` proves which book was used.
- Determinism tests run the same input twice and compare JSON of orders and fills; another seed must change `tArr`.
- `transport.test.ts` also runs the `src/sim/run.ts` CLI as a child process (`execFileSync(process.execPath, ...)`)
  on a temporary capture file, to prove config keys survive the CLI path.

## What a failure here means

The simulator no longer plays the venue as documented in `src/sim/README.md`: every backtest number produced since
the change is suspect. A determinism failure is the worst case, because then no two runs can be compared.

## Adding a test

- A new `SimConfig` option: one test that it is off by default (same output as before), one that pins its effect on
  a hand-built book, one for determinism under the seed. Use `TradingMachine` with a tiny inline `Strategy` that
  wants one order, and feed `Update`s with explicit times.
- A new fill rule: assert on `sim.fills` (price, size, `tArr`) and on `sim.orders[i].end` (`filled`, `partial`,
  `unfilled`, `book_unknown`, `market_closed`, `resting`, `cancelled`).
- If a test needs a real recording, take its path from an environment variable and skip without it, as
  `sim.test.ts` does, and say in this README which variable it reads.

## Related

- Source: `src/sim/sim.ts`, `src/sim/book.ts`, `src/sim/run.ts` and `src/sim/README.md` (fill model and known gaps).
- The paper executor (`src/core/paper.ts`) shares `FillBook` with the simulator; its end-to-end test is in
  `test/core/trader.test.ts`.
