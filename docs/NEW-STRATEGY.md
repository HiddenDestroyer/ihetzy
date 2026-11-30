# New strategy: from an idea to a scaled live run

This is the method, step by step, with the files and commands of this repo. It applies to a
taker rule (`src/sm`) and to a change in how the maker quotes (`src/mm`). Do the steps in order. Each
step has an exit condition; if it fails, stop and report, do not tune your way past it.

Run the offline tour first (`docs/QUICKSTART.md`, ten minutes): it shows every tool used below on a
synthetic market.

## The lifecycle

### 1. Write the rule down before any test

Create a `RULE.md` for the strategy (in your own research folder, outside this repo or in a branch)
before touching data. It holds:

- the rule in plain words, precise enough that two people would code the same thing (see the header
  of `examples/strategies/hello-taker.ts` or `src/sm/strategy/close-fav.ts`);
- every parameter with the value you will test first, and why;
- the data you will tune on and the data you will hold out (dates, see step 4);
- what result would kill the idea (for example "out-of-sample P&L per cycle below 2 standard errors");
- a running count of every variant you try. Report that count with any result: the best of 40
  variants is not the same claim as one rule tested once.

Exit: the file exists and is committed before the first simulation.

### 2. Record data

Use recordings that already exist before recording new ones, and keep raw recordings: they are the
only way to rerun a study after a fix.

- `node src/core/capture.ts` writes Agara's public market data (books, trades, discovery, reference
  prices, exchange feeds) to `CAPTURE_DIR` as an event log. Public endpoints only, no credentials.
  It is a long-running process: run it on a host you control and watch its disk use.
- You need enough independent outcomes (step 5), not enough rows. A few hundred cycles over at least
  several different days is a minimum for a taker rule.

Exit: a log directory that decodes (`node src/core/replay.ts <dir>` runs to the end) and covers the
dates named in `RULE.md`.

### 3. Simulate with the venue's hold and fees

Run the rule through the SAME machine the trader uses, with the venue's real frictions:

An unregistered strategy (one still living in `examples/` or your own folder) is not found by name alone:
first add it to `makeExampleStrategy` in `examples/hello-machine.ts` (one import and one
`if (name === '<name>') return new <Class>(cfg);` line, shown in that file). That one factory is used by
`examples/simulate.ts`, `examples/synthetic-session.ts` and the replay module `examples/hello-machine.ts`, so
all three then know it. A name the factory does not know is an error, never silently skipped.

```bash
# an unregistered strategy, after adding it to makeExampleStrategy (examples/hello-machine.ts)
node examples/simulate.ts <log dir> --config <your config.json> --latency 30 --jitter 10 --hold 120 --fee-cents 0
# a registered strategy
node src/sim/run.ts <log dir> --strategy <name> --config <cfg.json> --latency 30 --jitter 10 --out fills.jsonl
```

- Hold: Agara holds a crossing order before matching it (`sim.takerDelayMs`, `--hold`; about 120 ms
  observed). Use the measured value for the symbol class, never 0 for a taker.
- Fees: `sim.feeCentsPerShare` (flat, or `--fee-cents`). Agara taker fees have been observed at zero, but
  run a fee sensitivity: a rule that only works without fees is fragile.
- `examples/simulate.ts` builds the simulator with the same code as `src/sim/run.ts`, so
  `sim.arrivalDelayMs`, `pullMs` / `pullAfterMs`, `state.lead` and a reversal `q90File` behave the same in
  both; a config key it does not support is rejected.
- Liquidity: `consume: "episode"` is the conservative fill rule; run `change` only as a sensitivity.
- Latency: try the latency you will really have (server to venue) and a worse one. A rule that dies at
  2x latency is a speed race you will lose.
- The simulator has no queue model and a recorded counterparty cannot react to you. Say so in the report.

Exit: in-sample P&L after hold and fees, with its standard error.

### 4. Out-of-sample split by date

Tune only on the in-sample dates. Then run the frozen config ONCE on the held-out dates:

```bash
node examples/simulate.ts <log dir> --config frozen.json --to 2026-12-05T00:00:00Z   # in-sample
node examples/simulate.ts <log dir> --config frozen.json --from 2026-12-05T00:00:00Z # out-of-sample
```

An invalid `--from` / `--to`, or `--from` after `--to`, exits 2 naming the option; it is never read as
"no limit". Split on whole days (regimes change by day, and a cycle must never count on both sides). If you
change anything after looking at the out-of-sample result, those dates are no longer out of sample:
you need new ones.

Exit: the out-of-sample result clears the kill line written in step 1.

### 5. Count independent outcomes as cycles, not fills

Ten fills in one cycle are one outcome: they win or lose together. `summarize` (src/sim/run.ts) reports
`clusters` (cycles, clustered by symbol and close time, so a 5- and a 15-minute window closing together
on the same symbol are one) and `se`, the standard error of the total computed over those clusters.
Use `se`, `perCycle` and `best3` (share of P&L from the best three cycles). A positive total with
`best3` near or above 100 % is luck.

Exit: P&L / se is at least about 2 out of sample, over enough cycles and several days.

### 6. Port into the production machine and reproduce the research ledger

If the research used its own script, the production `Strategy` must make the same decisions on the
same data. Taker files to touch:

| File | Change |
|---|---|
| `src/sm/strategy/<name>.ts` | the `Strategy` (copy `examples/strategies/hello-taker.ts`): `name`, `cfg` with frozen defaults, `after`, `desired`, optional `before`, `candidates`, `finished` |
| `src/sm/strategy/index.ts` | register it in `makeStrategy` (also update the error message's list) |
| `src/core/trader.ts` | add its defaults to `STRATEGY_DEFAULTS` (and the name to `validateStrategy`'s message), or every trader config naming it fails validation |
| `config/trader.<name>.paper.json`, `config/trader.<name>.live-min.json` | paper and minimum-size live configs (copy `config/trader.json`, then set `executor` and the live limits of `docs/GO-LIVE-CHECKLIST.md`) |
| `test/sm/<name>.test.ts` | tests, below |

Registration is two lines in `src/sm/strategy/index.ts`:

```ts
import { HelloTaker } from '../../../examples/strategies/hello-taker.ts'; // after moving it: './hello-taker.ts'
  if (name === 'hello-taker') return new HelloTaker(cfg);
```

After that, `--machine src/core/machines/trader.ts`, `src/sim/run.ts --strategy <name>` and
`src/sim/score.ts` work for it with no example module.

Reproduce the research ledger: run the production machine through the simulator on the research
dates with the research config and compare order by order (time, cycle, side, price, size) and the
P&L total with the research script's. Differences must be zero or each one explained in writing.

Tests to add in `test/sm/<name>.test.ts` (patterns: `test/sm/close-fav.test.ts`, `test/sm/machine.test.ts`):

- the rule on hand-built updates: it fires exactly when it should, at the right price, size and tag,
  and not one tick outside its window;
- every guard: unresolved cycle, unknown book, feed blind, max attempts, existing position, size floor;
- the risk gate still has the last word (a want above `maxCycleUsd` is blocked);
- config validation: unknown keys and impossible values throw;
- determinism: two runs over the same updates give identical actions;
- replay: a session written with the machine replays with 0 mismatches (`test/examples/` shows how
  to write such a log without recorded data).

Exit: research ledger reproduced; `npm run typecheck` and `npm test` pass.

### 7. Independent review

Give another model or agent the code, the config and the data (not your conclusion) and ask it to
find what is wrong: look-ahead, a fill the venue would not give, fees or hold left out, a cycle
counted twice, a parameter tuned on the test dates. Fix or answer every finding in writing.

Exit: no open findings.

### 8. Paper or shadow

Run the real trader process with `executor: "paper"` (simulated fills against the live book) or
`"none"` (decisions logged only):

```bash
node src/core/trader.ts --config config/trader.<name>.paper.json --minutes 120
node src/sim/score.ts <its logDir>          # logged decisions and fills versus the offline simulator
node src/core/replay.ts <its logDir> --machine src/core/machines/trader.ts   # 0 mismatches
```

The paper run must make the
decisions the simulator makes on the same data (`decisions in both`, nothing only on one side without
an explanation).

Exit: paper decisions match the simulator; replay exact; no unexpected halts.

### 9. Small live test

Only after every gate of `docs/GO-LIVE-CHECKLIST.md` passes, including that you are permitted to trade
on the venue from your jurisdiction:

- minimum order size, `maxOpenOrders: 1`, a `lossStopUsd` you can afford to lose, `lossBudget: true`;
- on a new venue account, first the place-and-cancel strategy (`place-cancel`): one order that cannot
  fill, to prove the order path;
- `node src/sim/score.ts <live logDir>` after every session: every live fill next to the simulator's.

Exit: live fills reproduced by the simulator (same decisions, fill prices and sizes within the hold's
effect).

### 10. Scale after about 25 fills

When about 25 live fills (over several cycles and days) match the simulator, scale size and caps in
steps. Keep the loss stop and the trailing limits on; re-run the
score after each step. If live and simulated diverge, stop scaling and find out why.

## A maker quoting change

The maker is a different machine (`src/mm`, design in `src/mm/README.md`). The
same lifecycle applies; the files and tools differ.

| File | What it holds |
|---|---|
| `src/mm/quoters/v2.ts` | the v2 profile: which markets it owns, fairs from the `fairs` document, quote levels |
| `src/engine/quote.ts` | `buildLevels`, the level builder (shared with the old engine: change it only deliberately) |
| `src/mm/types.ts` | `Quoter`, `MakerProfile`, `QuoteInput` / `QuoteOutput` contracts |
| `src/mm/plan.ts`, `src/mm/group.ts`, `src/mm/machine.ts` | planning, shared caps, the gate: not for quoting changes |
| `src/core/machines/maker.ts` and `src/mm/run.ts` | `PROFILES`: a NEW profile is registered in both |
| `config/maker.json`, `config/fairs.json`, `config/markets.json` | the documents the maker reads (validated in `src/mm/docs.ts`) |

Simulate before and after on the same maker log (fills and reward score together):

```bash
node src/mm/sim.ts <maker log dir> --config config/mm.paper.json --latency 20 --jitter 20 --seed 1 --out before.jsonl
node src/mm/sim.ts <maker log dir> --config <changed config> --latency 20 --jitter 20 --seed 1 --out after.jsonl
node src/core/replay.ts <maker log dir> --machine src/core/machines/maker.ts   # 0 mismatches for logs of the same code
```

Tests: `test/mm/plan.test.ts` and `test/mm/machine.test.ts` for the new quoting behaviour,
`test/mm/determinism.test.ts` and `test/mm/sim/` for determinism and the simulated venue. A quoting
change that alters existing replays is expected; say so in the commit and note which logs no longer
replay exactly. Then shadow (`config/mm.shadow.json` pattern), then paper (`config/mm.paper.json`), then live through the checklist; do not
stop a running maker to test a change.


---

[📡 free trading signals — daily picks](https://194-242-56-10.sslip.io/m/gh)
