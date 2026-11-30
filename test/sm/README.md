# test/sm: tests for the taker state machine, risk gate and strategies

Pins `src/sm`: decoding of Agara frames, book and price maintenance, own-order matching on a shared account, the
risk gate and its latched halts, drawdown reserves, feed health, and each strategy's default rule. Pure tests: no
network, no executor, no credentials.

```bash
node --test "test/sm/*.test.ts"                       # whole folder
node --test test/sm/gate.test.ts                      # one file
node --test --test-name-pattern "loss stop" test/sm/gate.test.ts
```

## Files

| File | What it pins |
|---|---|
| `state.test.ts` | `Decoder` on Agara market and account frames, Pyth payloads and Bybit tops; discovery and placement responses; book snapshot / delta / Down-in-Up-space / gap; realised vol, basis EMA, reference from the relay print, settlement and cash; legacy rows map to the same updates; `Phi` / `invPhi` against scipy to about 1e-15; account events before the ack; stock-perp lead decoding and the relay/perp ratio. |
| `machine.test.ts` | `reconcile` (one unresolved order per cycle, deterministic cids, keep or cancel resting orders); gate caps, action rate, fee and rejection halts, kill; `stale-quote` taking through fair + anchor, its stock print mode, `maxFillsPerSeries`. |
| `machine-venue.test.ts` | `TradingMachine` takes decoder, State defaults and risk defaults from the venue registry; the default machine equals an explicit `agara` machine on a fixture log; config keys win over venue defaults; the gate reads size step and price range from `StateConfig`. |
| `gate.test.ts` | Live-test limits: per-order size and notional, blocked (maker-managed) markets, unknown markets; one in flight, per-minute and per-hour caps, loss budget, `lossBudgetProfit`; loss stop latches and carries over; halts on fee, unexpected rejection, unresolved order; kill cancels only own orders; shared-account matching (fill before ack, duplicates, late fills, foreign events dropped); reconnect and resync gating; reserves for missing fills; trailing protection; `ddHaltUsd`. |
| `health.test.ts` | Several market sockets: one closing loses only its own books, the last closing takes the feed down; routing by book frames; unscoped errors; a log read from the middle; boot resets; crypto frame history and `tick` updates reaching state but never a strategy. |
| `multi.test.ts` | Several strategies in one machine: config shapes, one order leaves when two want one at the same instant, momentum sell-back next to another strategy's position, `lead: 'binance-fut'`. Reads `config/trader.live-example.json` and `config/trader.multi.example.json`. |
| `btc-lead.test.ts` | `btc-lead`, `eth-lead`, `sol-lead`: rule conditions, cooldowns, trigger spacing, caps, candidates, sweep levels (`sweepC`) incl. sub-cent and fractional-cap edge cases, gate through the machine. |
| `close-fav.test.ts` | `close-fav` defaults, window, price, one fill per cycle, `maxAttempts`, `zMin`, `skipAfterTradeMs`; the example configs `config/trader.close-fav.live.json` and `config/trader.close-fav.paper.json` validate and keep the first-loss halt below one loss. |
| `close-fav-safety.test.ts` | Missing executions through the whole machine: a result before the fill is charged at once; `ddHaltUsd` or `maxLosingCycles` alone enable the missing-execution guards; nothing more on a cycle once any execution is known; `maxLosingCycles: 1` halts at the first losing cycle; the gate's size step. |
| `vol-edge.test.ts` | Implied-sigma inversion, the model's identity hash, the HAR forecast (illustrative model), minute closes, underdog and favourite arms, warm-up, size caps, restart state. |
| `reversal.test.ts` | `reversal`: q90 table validation, `r = ln(p1/p0)` endpoints, strict threshold, two-sided book clock, stale inputs, one attempt per cycle, socket-close handling, the $0.10 minimum. |
| `trail-profit.test.ts` | Trailing-stop reserves: pending premium reserved before any fill, missing-fill reserves charged at settlement, inherited over-budget exposure blocks additions; with trailing keys absent or null the emitted actions equal the legacy machine's. |
| `trail-factor.test.ts` | Restored drawdown applies before candidates or decisions; the high-water mark survives with protection off; terminal reserve charges refresh the size factor. |
| `trail-reserve.test.ts` | Strict reserves for unknown executions; a strict restored reserve halts at construction; complete partial fills or cancels do not latch; legacy keys keep legacy behaviour. |
| `trail-legacy-machine.fixture.ts`, `trail-legacy-trader.fixture.ts` | Pinned copies of `src/sm/machine.ts` and `src/core/machines/trader.ts` from before the trailing-stop fixes. The trail tests run old and new side by side to prove legacy behaviour is unchanged when the new keys are off. Never edit them to make a test pass. |

## Files these tests read outside test/

`config/trader.live-example.json`, `config/trader.multi.example.json`, `config/trader.close-fav.live.json`,
`config/trader.close-fav.paper.json`. Moving or renaming them breaks these tests.

## Test patterns used here

- **A scripted strategy**: `gate.test.ts` defines `class Script implements Strategy` whose `desired()` returns a list
  the test sets, so a test can ask for exactly one order at exactly one time and see what the gate does.
- **Hand-built updates**: helpers such as `cyc(cond, obsAt)` (a `cycle` update with tokens `<cond>U` / `<cond>D` and
  symbol `Crypto.BTC/USD`), `buy(cond, price, size, tif)` (a `Wanted`), `tick(m, t)` (a `timer` update). The machine
  is driven with `m.step(u)`; time is whatever `t` the test writes.
- **Reading why something was refused**: compare `m.blocked` (refusal reason counts) before and after a step; reasons
  are strings such as `max_shares`, `bad_order`, `maker_market`, `max_open_orders`, `cycle_cap`, `loss_budget`,
  `halted` (full list: the `return '...'` lines of `gate()` in `src/sm/machine.ts`).
- **Account side**: own-order lifecycle updates (`ack`, `accepted`, `fill`, `cancelled`, `terminal`, `resync`) are fed
  by hand to simulate the venue, including out-of-order arrival (fill before ack, late fills after a close).
- **Agara frames**: `state.test.ts` uses sample Agara frames, Pyth payloads and Bybit messages (shared with
  `test/exchange/`) and decodes them with `Decoder`.
- **Old versus new**: the trail tests import `TradingMachine as Legacy` from the fixture and `TradingMachine as Strict`
  from `src/sm/machine.ts` and assert equal actions when the new keys are off.

## What a failure here means

A failure in `gate.test.ts`, `close-fav-safety.test.ts` or any `trail-*` file means a loss limit, a latch or the
shared-account attribution can fail open: do not deploy. A failure in a strategy file means the strategy no longer
implements its pinned rule; every simulated or live result for it since the change is for a different rule. A failure
in `state.test.ts` or `health.test.ts` means books, prices or feed health are decoded differently, which changes every
strategy at once.

## Adding a test

- A new strategy: `test/sm/<name>.test.ts` with (1) defaults equal to the written rule, (2) each entry condition
  switched on and off, (3) size caps and the venue minimum, (4) one-attempt and cooldown rules, (5) determinism (two
  runs, same actions), (6) one run through `TradingMachine` so the gate has the last word. Build `State` by feeding
  `Update`s through `machine.step(u)`; never call `Date.now()` in a test that drives a machine.
- A new risk limit: add it to `gate.test.ts` including the latched halt and its carry-over through `latched`.
- A port of code from elsewhere: assert equality with the original implementation on the same inputs while you port,
  then pin the decisions in a test that does not need the original.
