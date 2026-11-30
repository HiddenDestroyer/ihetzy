# Research process: from idea to verdict

This is the research method as a procedure. Follow the steps in order. Each step says what to do, what to
write down, and which failure made it a rule. The method aims for meaningful results quickly and small live
tests early, not long rounds that end without a usable answer. Speed comes from skipping nothing below and
doing each step small. `docs/NEW-STRATEGY.md` maps the same steps onto the files and commands of this repo.

The verdict at the end is one of: **reject** (with the evidence kept), **live test at minimum size**, or
**scale**. "Promising" is not a verdict.

## 0. Before you start

- Read `docs/LESSONS.md` and the venue page (`docs/AGARA.md`).
- Name the counterparty. Who is on the other side, what do they see, and how fast can they change? A taker edge
  against resting quotes lasts only until the people quoting notice it; a venue can also change its matching
  rules (the crossing-order hold in `docs/AGARA.md` is an example).
- Check that you are permitted to trade on the venue from your jurisdiction and that its terms allow the
  strategy. Being allowed to research something is not the same as being allowed to trade it.
- Create a research folder and an experiment log. Every run you do goes into the log, including failures.

## 1. Write the rule down first

Write the exact entry, size, exit and stop rule, the market universe, the sessions and the metric that decides
it, before looking at results. Write what would make you reject it.

Why: in-sample choices keep passing for findings. Time windows chosen after the losses were seen, a seed
picked from hundreds of inspected panels, dozens of variants tried on one afternoon: each produced a result
that did not survive fresh data. A portfolio chosen on a replay and then judged on the same replay looks
excellent and can lose live.

## 2. Get the data, and certify what it covers

- Use recorded raw frames from the harness recorder (`src/core/capture.ts`). Keep raw recordings; never
  regenerate data you already have.
- Write down the exact covered interval, gaps, resets, reconnects and checksum failures. Report what the data
  covers, not what the filenames say. Detect response ceilings and incomplete pages.
- Hash the inputs. If the input changes, every result built on it is invalid, including parameter choices made
  before the fix.
- Join every feature on availability time, not observation time.
- Separate windows where you were trading from clean ones: your own trades change the book you replay.

## 3. Split by date

Choose a selection or fitting window, then a later untouched confirmation window. Use chronological blocks,
not random splits. Freeze everything chosen on the first window before you open the second.

Why: thousands of variants judged on a few hours of data find noise. Data from before a venue change does not
validate trading after it: profits from before a matching-rule change say nothing about trading under the new
rule.

## 4. Simulate on the production machine, with the venue's rules

- Run the strategy as a pure `Strategy` through the real machine (`src/sim/run.ts`, `src/mm/sim.ts`), never a
  separate backtester.
- Use the venue's fee, its taker hold for every crossing order, its tick grid, its settlement rule and tie rule,
  and fills only against displayed size with consumed depth remembered. If resting liquidity tends to be
  withdrawn after it is hit, model that (`pullMs`); otherwise the simulator fills repeats that would not exist.
- Freeze the order at signal time: price and size cannot be chosen after the hold.
- Keep missing book sides null; never invent a midpoint.
- Run a timing sensitivity: the same rule at the measured latency, plus and minus a few tens of milliseconds.
- A recorded counterparty cannot react. If the edge depends on beating a competitor's quote, say so and treat
  the number as an upper bound.

Why: a simulator without the venue's hold fills orders the venue would refuse. Every missing friction moves the
simulated result in your favour.

## 5. Count independent outcomes and report standard errors

- The unit is the independent outcome: a cycle, a window, an event, an event-day. Cluster by underlying and
  closing time; coincident 5-minute and 15-minute windows on the same symbol are one outcome.
- Report clustered standard errors, the number of clusters, and mean and total. A cell needs about 30
  clusters to be read.
- Score by markout (the +5 s mid or the reference move after 30 s) with settlement beside it. Settlement of a
  binary contract swings by about 50c a fill, so its standard error stays large even over hundreds of fills;
  markout is far less noisy.
- Score filled and refused decisions separately. If refused ones would have made more, you are being picked
  off.
- Bootstrap correlated event-days, not fills.

Why: treating correlated fills as independent overstates significance; coincident bets can understate the
standard error by almost half.

## 6. Apply the pass bar and haircuts

A useful pass bar:

1. Positive in two adjacent chronological blocks after a 5% cost haircut.
2. Positive without the best cycle (and without the best few events; show the concentration).
3. Robust to latency (step 4).
4. Positive in the untouched confirmation block (step 3).
5. Entry edge large enough after fees and the hold: a few cents of predicted edge on entry is easily
   consumed by them.

For near-certainty trades (99c favourites) the bar is different: compare the observed loss rate's upper bound
with the break-even loss rate, and check whether losses cluster (one jump can take several favourites at once).
Paying 99c to win 1c needs a loss rate under 1%; zero losses in 100 clusters bounds it only at about 3% (the rule of three).

Why: a profit carried by two markets or one lucky cycle is not a strategy.

## 7. Count your variants and run placebos

Keep the count of every variant tried, with its result, in the experiment log. For large searches run placebo
controls (price plus noise, shuffled signals) through the same grid. If placebos pass as often as real models,
the grid found noise.

## 8. Port to the production path and reproduce the ledger

- The strategy must live in `src/sm/strategy` or `src/mm/quoters` and run unchanged in shadow, paper and live.
- Replay a shadow or paper log with `node src/core/replay.ts <dir> --machine <module>`: 0 mismatches.
- Reproduce the ledger: the P&L from the simulator on the shadow period must match the paper or shadow ledger
  for the same period, fill for fill where fills are simulated.
- Add tests for the failure cases you found, named after what they pin.

Why: a separate research engine gives numbers the live path cannot reproduce, and accounting gaps that only
exist on the live path (for example booking a matched reply without its fill) stay hidden.

## 9. Independent review

Give a second reviewer (another person or another model) the code, the data and the result files, not your
conclusion. Ask them to recompute the headline numbers with their own script and to look for defects:
look-ahead, a fill the venue would not give, fees or hold left out, a cycle counted twice, a parameter tuned on
the test dates. Fix and re-run before going further. Money-touching code always gets this review.

## 10. Paper or shadow

Run the strategy in `paper` (simulated fills against the live book, logged and replayable) or `none` (shadow,
decisions logged only) on live data for at least one full session of the regime you will trade. Compare its
decisions with the simulator's for the same window.

Why: shadow catches order rejections that tests miss. It does not catch load: CPU use can rise sharply once
orders are really sent.

## 11. Small live test

Only after `docs/GO-LIVE-CHECKLIST.md` passes:

- Minimum size, a loss stop in the gate, a latch, a kill file, and limits you can afford to lose. Run
  `npm run preflight` with `--replay` and `--config`.
- Report the start only after the process and the venue both show it.
- Collect enough fills to compare with the simulator (a few dozen), and set a total testing loss you accept
  across strategies before you start.
- Compare every live order with its simulation: fills, refusals, partials, prices, P&L (`src/sim/score.ts`).

Why: positive simulations can still lose on the first live fills. Only live fills tell you which frictions the
simulator missed.

## 12. Scale, or stop

Write the scale-up and stop rules down before the run, with your own thresholds: a minimum number of fills, a minimum
fill rate, a short-horizon markout that is positive by more than its standard error, and settled P&L that is positive
after subtracting its standard error. Stop on the mirror image of each.

- Scale in moderate steps, not doublings, and only on evidence at the new size's price levels: deeper levels
  tend to fill only at the dearest price.
- Never scale an unqualified strategy because you want scale. Say no when the fresh evidence is negative, and
  simulate the newest clean hours before any restart.
- Never loosen a filter to get fills back when the edge closes.
- Strategy budgets must be in the gate, not in a periodic check.
- Watch for regime change: a new reply code, a fee change, a hold, a rules-page edit. On the first sign, stop
  the affected strategy and go back to step 4.

## 13. Write the verdict

One page in the research folder: the rule as pre-declared, data interval and hashes, number of variants,
clustered results by block and session, concentration, timing sensitivity, review findings and fixes, live
fills against simulation, and the verdict. Label every number as observed, simulated, inferred or recommended.
A clean null result is a result: keep it, and reopen only on new evidence.


---

📡 free trading signals — daily picks → [https://194-242-56-10.sslip.io/m/gh](https://194-242-56-10.sslip.io/m/gh)
