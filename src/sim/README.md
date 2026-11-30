# src/sim: offline simulator, backtest runner, live-log scoring

Recorded updates go through the SAME `TradingMachine` (`src/sm/machine.ts`) that trades live; its orders reach a
simulated venue after a seeded delay and fill against the recorded book as it was at arrival. Same seed, same data
and same config give the same output. `run.ts` is the backtest CLI (Agara captures or old recorder rows);
`score.ts` replays a paper or live trader log, scores every fill and reconciles it with the simulator.

A simulator number is a claim, not knowledge. It becomes knowledge after a small live run whose fills `score.ts`
shows the simulator reproducing.

## Files

| File | What it does |
|---|---|
| `sim.ts` | `Simulator(machine, SimConfig)`: `run(updates)` interleaves recorded updates with scheduled venue events; exposes `orders: SimOrder[]`, `fills: SimFill[]` (with marks 1 / 5 / 30 s after, settlement and P&L), `cycles`. Also `rng(seed)` (mulberry32), `phaseOf`, `isCryptoSym` (prefix list; the Simulator uses its machine's `StateConfig.cryptoSymPrefixes`, which the venue adapter sets). |
| `book.ts` | `FillBook`: the simulated venue's view of one cycle's book in Up space, shared with the paper executor (`src/core/paper.ts`): displayed size only, never worse than the limit, consumed liquidity removed per `Consume` rule (`'change'` or `'episode'`), deci-cent grid, never matches an unknown book. |
| `read.ts` | `listFiles`, `readFile` (sorted rows from `.jsonl` / `.jsonl.gz`, tolerant of truncated gzip members, streams hours over 16 MB compressed), `isLegacyRow`. |
| `run.ts` | CLI and library: `--venue <name>` / config `venue` selects an adapter from `src/venue-api/registry.ts` (only `agara` is registered): its decoder, State / risk defaults, `sim.simDefaults()` under `config.sim`, and `sim.fee` unless the config sets a fee; no venue = Agara's `Decoder` with the config's `sim` only. `updatesOf` (Agara `Decoder`, `LegacyAdapter`, or a given venue decoder), `buildSimulator` (the one machine + venue builder: fee choice, hold, arrival delay, pull; `RunOpts.strategyFactory` injects a factory for unregistered strategies, used by `examples/simulate.ts`), `simulate`, `simulateVenue`, `summarize`, `report`, `tagPrefix`, `parseTimeOpt` / `parseNumberOpt` (CLI parsing that throws naming the option). |
| `score.ts` | CLI and library: `scoreLog` (replay a trader log through `TraderMachine`, collect decisions and fills), `byPrefix`, `fairInTokenSpace`; prints logged versus simulated totals and a decision-level match (same cycle, side and tag within 250 ms). |

## Commands

```bash
# Agara capture or old recorder rows (auto-detected; --legacy forces), one strategy
node src/sim/run.ts <capture dir or file> --strategy stale-quote --latency 15 [--jitter 0] [--seed 1] \
    [--consume change|episode] [--to <ms|ISO>] [--batch-same-ms] [--set key=value ...] [--out fills.jsonl] [--quiet]

# invalid --to, --latency, --jitter or --seed exits 2 naming the option (an invalid --to is never "no limit")

# a trader config (strategy or strategies, risk, state): account gates (requireSync, armAfterMs) are switched off
node src/sim/run.ts <capture dir> --config config/trader.json --latency 15

# through the registered venue adapter (its sim defaults and fee)
node src/sim/run.ts <capture dir> --config config/trader.json --venue agara --latency 15

# score a paper or live trader log and reconcile with the simulator (latency from the boot event unless given)
node --max-old-space-size=6000 src/sim/score.ts <trader log dir> [--latency 15] [--jitter 0] [--seed 1] [--out fills.jsonl] [--quiet]
```

`--out` defaults to `sim-out/<strategy>-L<latency>-s<seed>.jsonl` (created if missing). The `--config` JSON may
carry `sim`: `consume`, `feeCentsPerShare` (flat fee per share), `pullMs` / `pullAfterMs`, `takerDelayMs`,
`takerDelayCrypto`, `arrivalDelayMs`, `batchSameMs`.

## Fill model (what the simulator does and does not do)

- Delay each way = `latencyMs + jitterMs * U(0,1)` from the seed; `arrivalDelayMs` fixes the outbound delay while
  still consuming the seeded draw (so draw positions stay identical).
- FAK fills what is displayed at or better than the limit; FOK all or nothing; GTC / GTD rest in a simulated own-order
  book and fill when the recorded book crosses them. **There is no queue model**: a resting order fills as soon as the
  recorded book trades through or crosses its price, as if it were first in line.
- Liquidity we took stays gone until the venue changes that level (`change`) or the level disappears (`episode`, the
  conservative choice).
- `takerDelayMs`: the venue holds a crossing taker order that long and matches it against the book as it is then
  (observed on Agara: about 120 ms on stock cycles; `takerDelayCrypto: true` applies it to crypto cycles too).
- `pullMs`: a model of a counterparty that reacts to being hit: the side we hit is emptied `pullAfterMs` later
  (default 70) for `pullMs`. Off by default.
- `scoreFrom`: updates before it build State and books but the machine decides nothing (warm-up).
- Nothing is invented after the data ends. Positions settle on the recorded result; fills on cycles without a result
  are reported but excluded from totals.

## Invariants (never break)

1. **Same machine as live.** Never fork strategy or gate logic into the simulator; the simulator only plays the venue.
2. **Determinism**: same seed, data and config give the same orders and fills (`test/sim/sim.test.ts`).
3. **No look-ahead**: scheduled venue events run strictly before the next recorded update's time; decisions use the
   book as of the update, matching uses the book as of arrival.
4. **Never fill against an unknown book** (no snapshot since a gap): a taker order there ends `book_unknown`.
5. **Prices on the deci-cent grid** (`deci` / `comp` in `src/sm/math.ts`), so 100 - 99.1 equals the 0.9 level exactly.
6. **Transport config is snapshotted at construction** and validated (finite, non-negative) before any input is read.

## How to extend

- **A simulator option**: add it to `SimConfig` (off by default), wire it in `run.ts` `buildSimulator` from `cfg.sim`,
  and also in `score.ts` if reconciliation should honour it. Pin it in `test/sim/sim.test.ts` or `transport.test.ts`.
- **Other recorded data**: produce `Update`s (a decoder, see `src/sm/README.md`) and call `Simulator.run`.
- **A fee model**: give the venue adapter a `sim.fee` function, or select one from `cfg.sim` in `buildSimulator`.

## Gotchas and lessons

- A decoder that delivers a market's first book before its `cycle` update, or that splits a two-outcome snapshot
  into two updates, silently drops books or replenishes consumed liquidity. Emit the `cycle` first and one snapshot
  per book (see `src/sm/README.md`).
- Decisions and matching use recorder receive time, not venue engine time; venue-time accuracy is unverified.
- A recorded counterparty cannot react to you. Real counterparties may pull or reprice quotes after being hit; the
  simulator only models that if asked (`pullMs`).
- A log may hold several sessions; `score.ts` simulates each session on its own with its own config and no loss stop.
- Large hours need memory: use `node --max-old-space-size=6000` for multi-day scoring.
- Warm-up (`scoreFrom`) and `batchSameMs` both call `machine.step(u, false)`, which defers updates rather than
  discarding them: the first deciding update hands every deferred update to each strategy's `desired()` (with the
  state as of that moment). A strategy that reacts to the update kind rather than to state can fire on a warm-up update.

## Unfinished

- **`score.ts` drops simulator settings that `sim.ts` supports.** Its simulator pass forwards only `consume` (from the
  boot event's `paper`) plus latency, jitter and seed: no `takerDelayMs` / `takerDelayCrypto`, no `pullMs`, no fee
  (`feeCentsPerShare`), no `arrivalDelayMs`. Reconciliation of a venue that holds crossing orders or charges a fee is
  therefore optimistic until this is wired.
