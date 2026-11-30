# Lessons

Rules learned from building and running maker and taker bots on the Agara venue. Each one was learned the
expensive way, in money or in days of work. This file has 120 lessons in nine sections.

How to read an entry: a bold rule, what went wrong or what was observed, then **Harness:** where this repo
enforces the rule, or "not enforced yet" with the `ROADMAP.md` section when there is one. "Synthetic" means the
scenario was built in a test or review to show that a bug could cost money; it did not happen live. Venue
behaviour described here is observed behaviour, not official Agara documentation, and it can change.

Add a lesson when you learn something the next person would otherwise relearn (`AGENTS.md`). Say what
happened in general terms, why the rule exists, and where the code enforces it.

## Contents

- [Read these first](#read-these-first)
- [1. Recording and data custody](#1-recording-and-data-custody) (R1-R10)
- [2. Feeds and reference prices](#2-feeds-and-reference-prices) (F1-F11)
- [3. State machine and determinism](#3-state-machine-and-determinism) (S1-S11)
- [4. Order identity and reconciliation](#4-order-identity-and-reconciliation) (O1-O17)
- [5. Simulator and backtesting](#5-simulator-and-backtesting) (M1-M14)
- [6. Research method and statistics](#6-research-method-and-statistics) (Q1-Q17)
- [7. Risk and money](#7-risk-and-money) (K1-K18)
- [8. Operations and deploys](#8-operations-and-deploys) (P1-P15)
- [9. Process and review](#9-process-and-review) (A1-A7)

---

## Read these first

The fifteen lessons that cost the most when ignored. Each points to its full entry.

| # | Rule | Why | Entry |
|---|---|---|---|
| 1 | Select on one window, judge on a later untouched one. | A selection that looks large on the window it was chosen on can lose money on the next one. | Q1 |
| 2 | A simulator that fills refused orders is an upper bound, not a forecast. | A simulator that ignores the taker hold fills orders the venue refuses, so a positive simulation can still lose live. | M1 |
| 3 | Never run an unqualified strategy live because someone wants scale. | A strategy that skips qualification has no evidence behind its size; losses arrive faster than the review. | Q9 |
| 4 | The venue can change its execution rules without notice; detect it and stop. | A new taker hold on crossing orders can remove the premise of a latency-based rule overnight. | F10 |
| 5 | Scale size only on evidence at the new size's price levels. | Larger orders tend to fill only at the dearest levels, where the edge can be negative. | K10 |
| 6 | A fair value carries its sources, its as-of time and its next catalyst. | A fair left unchanged through a data release can be badly wrong and gets picked off. | Q14 |
| 7 | Timeout means unknown, not failed. | A blind retry duplicates an order the venue already accepted. | O1 |
| 8 | Fills can arrive before the placement reply. | A bot that waits for the reply books a phantom resting order. | O5 |
| 9 | A shared rewrite goes live only after load-tested shadow parity. | Shadow CPU can look fine while live CPU saturates, and a rollback leaves markets without quotes. | P9 |
| 10 | Correlated bets share one budget. | One price jump can lose several positions on overlapping cycles at once. | K6 |
| 11 | A near-certainty trade is judged on the loss rate it needs, not on its win streak. | A long win streak at 99c can still leave the book negative. | Q13 |
| 12 | A missing side has no midpoint. | A guessed mid on a one-sided book fabricates edge. | M9 |
| 13 | Authoritative payout overrides old marks the moment it is known. | Resolved losing inventory marked at its old price hides a real loss. | K12 |
| 14 | Audit the simulator against raw frames before believing any result from it. | A single audit can find many defects at once and invalidate every earlier result. | M5 |
| 15 | Monitoring must come from a path that works when yours does not. | A sleeping laptop or a network lockout can leave bots unwatched for hours. | P3 |

---

## 1. Recording and data custody

**R1. Log every inbound message verbatim before decoding it, every request before sending it, every action before executing it.**
A bot that keeps only decoded data, with a separate backtest engine, cannot be replayed against what actually arrived. Logging raw frames first is what makes long logs replay with zero mismatches.
**Harness:** `src/core/capture.ts`, `src/core/net/` (test `test/core/orders.test.ts`: "hash logged ... before the request leaves"); `AGENTS.md` rule 4.

**R2. Secrets never enter a log, a config artifact or a report.**
Bearer tokens, private keys and API keys sit next to recorded traffic in every bot.
**Harness:** `src/core/net/redact.ts`; tests `test/core/orders.test.ts` ("redaction grep: a real log written with fake credentials contains none of them") and `test/mm/edge/secrets.test.ts`. Load secrets from the environment; do not have a program read a secrets file into `process.env`.

**R3. Record the code version, the full config and a run identity in the boot event.**
Without a code version in the log, replay needs someone to guess the commit.
**Harness:** the maker's boot event carries `code` (`src/mm/run.ts`). Not enforced for the taker trader. Run identity is not enforced anywhere: event numbers restart at 1 every process (`src/core/log.ts`). Not enforced yet (`ROADMAP.md`, Recording and feeds).

**R4. Replay refuses a log without its bootstrap.**
A slice without a boot event replayed "with zero mismatches" without ever constructing a maker.
**Harness:** `src/core/machines/maker.ts` throws on events before `boot` and on input with no boot. The trader machine requires a trader config in `boot` (`src/core/machines/trader.ts`), but slices are not specially refused.

**R5. A truncated file is a gap, not the end of the data.**
The log reader stops quietly at a corrupt gzip tail. Surviving rows are not proof of complete capture.
**Harness:** not enforced yet: `src/core/log.ts` stops silently (`ROADMAP.md`, Recording and feeds: segment files that never claim time they do not cover).

**R6. Verify an archive before retention deletes the original.**
A busy taker log can grow by around a gigabyte a day. A capped rolling buffer deletes the oldest data whether or not it was copied anywhere.
**Harness:** `EventLog` prunes the oldest files above `maxGb` (`src/core/log.ts`) without archiving. Durable storage is not enforced yet (`ROADMAP.md`, Recording and feeds).

**R7. Datasets are immutable generations, and every analysis names the hash it read.**
The same path later held a different number of rows with different columns, so an earlier result could no longer be checked.
**Harness:** not enforced yet (`ROADMAP.md`, Simulator honesty: record every simulation run with its config hash).

**R8. Report the time range the data actually covers, not what the filenames suggest.**
A file named for an hour can begin well into that hour, and a sample described as several hours can cover far less. Overlapping recorders produced duplicate trades.
**Harness:** not enforced yet. Deduplicate trades by id and keep recorder lineage.

**R9. A response ceiling looks like a complete day.**
Requests that hit a per-response row cap returned plausible but incomplete data, and completeness had been judged across all sources instead of per source. Agreement between pages on one window is not an atomic snapshot.
**Harness:** Agara reads fail on a missing cursor (`src/exchange/rest.ts`). General pagination checks are not enforced.

**R10. Durable economic events and buffered telemetry are different stores.**
Simultaneous SQLite start-ups locked the database, partial flushes risked duplicates, and one day of metrics reached gigabytes. A synchronous file lock stalled the event loop for most of a second.
**Harness:** the P&L ledger is append-only and fsync'd (`src/ops/pnl.ts`, `src/ops/statefile.ts`); the event log is buffered gzip and is not a crash-safe execution journal (`src/core/log.ts`).

## 2. Feeds and reference prices

**F1. Settle on the source the contract names, not on the first print you saw.**
When a venue publishes its own reference line, a relay print taken at the same instant can sit on the other side of it and flip the settlement side.
**Harness:** `StateConfig.refAuthority` in `src/sm/state.ts`: `'first'` (Agara: the relay print at the reference time or the published reference, whichever arrives first) or `'official'` (only the venue's published line).

**F2. Model ties, precision and the fixing instant exactly as the contract states.**
On Agara stock cycles, ties paid Up in a noticeable share of sampled cycles while a model priced them at 50%. A collapsed-variance tie priced at 0.5 is the same mistake.
**Harness:** not enforced in a shared place; each strategy's fair must encode the tie rule.

**F3. Check both clocks: when the source stamped a price and when you received it.**
A freshly received print can be seconds old; feeding it into a volatility estimate as new makes the variance far too small. Pyth values for Agara stocks were observed to freeze for 14-20 s.
**Harness:** `stalePublishMs` in `src/sm/strategy/stale-quote.ts` refuses a print published too long ago (off by default).

**F4. A feature is available at the latest availability time of everything it uses.**
An observation received after a listing was joined to that listing, and interpolated forecast hours used model runs published hours later than assumed.
**Harness:** not enforced generally. Machines see only data that has arrived as events, which prevents this in live and replay, not in offline research joins.

**F5. A disconnect invalidates only that connection's instruments.**
One public Agara socket dropping discarded every book, including healthy books on other sockets.
**Harness:** the decoder in `src/sm/state.ts` tracks which socket carries which market; books clear when their own socket drops.

**F6. Blindness has a bounded grace, then quotes come down.**
Quotes could rest indefinitely while account or book reads failed; a DNS failure can last many minutes.
**Harness:** the maker cancels everything after `blindMs` without an account read, and per market after a book outage (`src/mm/machine.ts`); taker feeds are `blind` until `graceMs` after a reconnect (`src/sm/state.ts`).

**F7. Unknown book state means no fills.**
Disconnects, resets and checksum failures that vanish in ingest let simulated orders fill against incomplete books.
**Harness:** the simulator refuses non-resting orders while the book is unknown (`book_unknown` in `src/sim/sim.ts`). Agara decoders do not check sequence continuity: not enforced yet (`ROADMAP.md`, Recording and feeds).

**F8. Measure receiver backlog before concluding one exchange leads another.**
Binance futures bursts of tens of frames per millisecond outran what a small VM could drain, so its measured delay looked much worse than Bybit's. A systemd CPU quota froze capture in 100 ms slices.
**Harness:** not enforced yet. Record backlog and the exchange's own timestamps with every lead feed.

**F9. Validate a fallback source's identity, range and units before it can set a fair.**
A redesigned public data source returned zeros and was correctly rejected for over a day. Comparing an ETF price with index points is the same class of error.
**Harness:** fair documents are dry-validated (`src/ops/apply-fairs.ts`, test `test/ops/apply-fairs.test.ts`); an instrument scale registry is not enforced.

**F10. Detect a changed execution regime and halt the affected strategies.**
Crossing crypto orders on Agara began returning HTTP 202 `TAKE_ORDER_DELAY` and matched about 100-120 ms later (observed; stock cycles showed a similar hold). A strategy that depends on reaching a stale quote first must be re-qualified under the new rule before it trades again.
**Harness:** the taker halts on unexpected rejections and unresolved orders (latched, `src/core/trader.ts`). There is no detector for a new hold or a new fee: not enforced yet.

**F11. Mapping instruments is part of a strategy's coverage.**
An empty fair mapping and a discovery allowlist that matched only part of a market family both silently left markets unquoted or unpriced.
**Harness:** not enforced yet. Compare the expected universe with what is actually decoded and quoted.

## 3. State machine and determinism

**S1. Run every verdict through the same machine that trades.**
Separate backtest engines gave results the live path could not reproduce.
**Harness:** `src/sm/machine.ts` and `src/mm/machine.ts` run live, in replay and in the simulator. `src/cyc` is still outside the core (`ROADMAP.md`, Live engine).

**S2. Machines read time only from events.**
Caches keyed on the exact clock won frozen-clock benchmarks and almost never hit live; coarse time buckets crossed freshness deadlines.
**Harness:** `AGENTS.md` rule 3; replay (`src/core/replay.ts`) catches violations as mismatches.

**S3. Timers, notices and data merge in one monotonic order.**
An ingest that delivered notices ahead of older timers reordered events by seconds, and replay no longer matched what live would have done.
**Harness:** the live edge serializes everything through one `emit` (`src/core/capture.ts`).

**S4. Replay passing is necessary, not sufficient.**
Recorded runs can replay exactly while unsafe late-reply schedules they never exercised still exist. A run that replays perfectly may simply contain no settlement.
**Harness:** adversarial lifecycle tests: `test/mm/property-identity.test.ts`, `test/mm/unresolved-orders.test.ts`, `test/mm/identity-gating.test.ts`, `test/mm/safety-regressions.test.ts`.

**S5. KEEP, CANCEL and a new target are three different answers.**
A fallback's empty target cancelled healthy quote pairs when it meant "no decision".
**Harness:** `src/mm/plan.ts` returns keep, cancel and place sets separately.

**S6. Allocation must not depend on iteration order.**
Identical settings gave one bucket a very different allowance depending on market order.
**Harness:** `src/mm/group.ts`; permutation tests in `test/mm/machine.test.ts` and `test/mm/determinism.test.ts`.

**S7. Bind each decision to the whole accepted input revision, not a timestamp.**
A fence on as-of time alone let a fair move from 50% to 20% under the same timestamp while queued orders kept the old value. Old discovery responses could undo accepted edits.
**Harness:** maker reads carry generations and document revisions (`src/mm/edge/reads.ts`, `src/mm/edge/docs.ts`).

**S8. Recheck eligibility at the moment of sending, not at the moment of deciding.**
A queued resend could outlive its order or its market while waiting for pacing; deferred replacements bypassed current sizing.
**Harness:** the maker replans continuations (`src/mm/run.ts`); the taker edge checks kill, halt and cancel right before sending (`blockedNow` in `src/core/net/orders.ts`).

**S9. Build shared infrastructure once.**
Building several makers, simulators and runners before one event log, pure machines and replay are settled multiplies the work and the disagreements.
**Harness:** this repo. Do not add a second log, simulator or adapter.

**S10. The venue registry sits under the machines, so its import graph must stay acyclic.**
Wiring the trading machine to `src/venue-api/registry.ts` made `replay.ts -> machine -> registry -> Agara adapter -> capture.ts -> replay.ts` a cycle. The replay CLI then deadlocked on its own top-level await; the only symptom was "unsettled top-level await", with no error. Adapters may not import runners (`src/sim/run.ts`, `src/core/replay.ts`), and `capture.ts` imports `replay.ts` lazily inside its CLI block.
**Harness:** `test/core/trader-replay-boot.test.ts` runs the replay CLI and catches it.

**S11. No module the registry reaches may contain a top-level `await`, and no CLI entry with one may sit inside the registry's import cycle.**
The capture CLI exited with code 13 ("unsettled top-level await"): it held the Agara recorder, so it was inside the cycle, and its own dynamic import of the default machine waited for itself. The syntax alone makes a module async, even inside an "if run directly" block; use `.then()` there instead.
**Harness:** the Agara recorder lives in `src/venue-api/agara-recorder.ts`, outside the CLI module.

## 4. Order identity and reconciliation

**O1. Timeout means unknown, not failed.**
A blind retry after a timeout can duplicate an order the venue already accepted.
**Harness:** `src/core/net/orders.ts` resolves timeout, status 0, 202 UNKNOWN and 5xx by looking the order up by hash.

**O2. Re-signing creates a new order.**
On Agara a new salt or signature is a new hash and therefore a new order; an uncertain send followed by a REST resync could produce duplicates.
**Harness:** the taker keeps the exact signed envelope and retries only the identical request (`src/core/net/orders.ts`).

**O3. Retry only what is proven unprocessed.**
An HTTP/2 stream refusal halted the trader for an order that never existed.
**Harness:** one identical retry on `H2Refused` (`src/core/net/orders.ts`, test `test/core/h2.test.ts`).

**O4. A 404 on lookup or cancel does not prove an order is gone.**
Repeated 404s on lookup by hash were once used to retire a submission whose outcome was still unknown.
**Harness:** the adapter treats a lookup 404 as unknown (`src/venue-api/agara.ts`). Not fixed in the maker's venue client: `cancelOrder` handling in `src/venue/agara.ts` still treats a cancel 404 as gone.

**O5. Fills can arrive before the placement reply.**
A full fill that arrived before the reply created a phantom resting bid; coverage reported two sides while the venue had no bid.
**Harness:** taker `State` keeps an early-fill queue (`src/sm/state.ts`); the maker applies fills before replies (`src/mm/state.ts`).

**O6. Apply each fill id exactly once.**
Redelivering one partial fill completed an order early and allowed exposure above the limit (synthetic). Mixing REST cumulative fills with stream increments double-counted.
**Harness:** maker `fillsSeen` by order and fill id (`src/mm/state.ts`). Taker: not verified here.

**O7. Terminal states never reverse; stale snapshots never resurrect.**
A REST snapshot five seconds old erased live orders; orders doubled and resting bid size more than doubled. Stale rows revived cancellations.
**Harness:** `src/mm/state.ts` keeps closed ids and refuses stale or duplicate account generations.

**O8. Absence is proven only by a complete, mature, scoped snapshot.**
Early empty REST reads and reaped pending entries "proved" absence. REST on Agara was observed to lag the stream by up to 30-35 s.
**Harness:** `restLagMs: 35_000` (`src/sm/state.ts`); maker shutdown needs two empty reads a gap apart (`src/mm/exec.ts`).

**O9. Intent identity and venue identity are separate; bind them only through the reply.**
Matching a provisional row at the same price cut an unanswered reservation to a tenth of its size (synthetic).
**Harness:** intent and venue ids in `src/mm/state.ts`; test `test/mm/identity-gating.test.ts`.

**O10. A cancel carries the venue order id it was aimed at.**
Delayed cancel acknowledgements could close a different order after client aliases changed.
**Harness:** per-id cancel results in `src/mm/exec.ts`.

**O11. Batches are independent item lifecycles.**
Agara batches return accepted, rejected or unknown items by index under HTTP 202; response order says nothing about execution order. HTTP 202 means durable queueing, not price-time priority.
**Harness:** not enforced generally; the taker sends one order per request.

**O12. Cancel-all needs a fence.**
Cancel-all finished before pending orders landed, and a "confirmed" stop saw delayed orders land after it. GTD orders can rest for months.
**Harness:** maker stop: cancel-all, wait out REST lag since the latest placement, two empty reads, final cancel-all (`src/mm/exec.ts`; the SIGTERM path is rehearsed in `test/mm/edge/live-rehearsal.test.ts`).

**O13. Cancel per order, with typed outcomes.**
`Promise.all` plus error-message regexes let one failed cancel block replacements and keep orders that had in fact been cancelled.
**Harness:** per-id results in `src/mm/exec.ts`.

**O14. A terminal status does not prove executed quantity.**
HTTP 200 MATCHED replies arrived without fill messages, and restart reserves lacked execution identities. Self-trade-prevented attempts were once booked as executions.
**Harness:** the taker reserves until fills are seen (`src/sm/state.ts`), so its ledger can be too low but never too high.

**O15. Watch for economic self-crosses across YES and NO.**
Quoting on one market wedged for hundreds of ticks when an Up bid crossed the bot's own stale Down bid through complementary matching.
**Harness:** `src/mm/plan.ts` defers a new order that would cross a dying order of ours until the cancel is confirmed.

**O16. Every mutation is scoped to orders you own.**
A maker's account-wide cancel can hit a taker's orders when both run on the same account.
**Harness:** the taker's request allowlist has no cancel-all (`src/core/net/orders.ts`). An account-wide lease is not enforced (`ROADMAP.md`, Live engine).

**O17. Identifiers before reconciliation.**
Positions read before market discovery vanished because the token map was still empty; held shares appeared only later.
**Harness:** not verified in this repo. Check discovery order before relying on a position read at start-up.

## 5. Simulator and backtesting

**M1. A simulated fill is a claim until live fills reproduce it.**
A plain simulator can fill many orders that the venue refuses, and how well it reproduces live fills differs by market family. A rule that gains in simulation can lose by a similar amount live.
**Harness:** `src/sim/score.ts` compares a live log with its simulation; `AGENTS.md` rule 7. A calibration tool is not built yet (`ROADMAP.md`, Simulator honesty).

**M2. Model the venue's hold on every crossing order.**
A simulator that delayed only FAK/FOK orders, not crossing GTC orders, matched far sooner than the venue does.
**Harness:** `src/sim/sim.ts` holds any crossing order except post-only for `takerDelayMs`; set it to the observed hold. `src/sim/score.ts` still ignores hold and fees (`ROADMAP.md`, Simulator honesty).

**M3. A recorded counterparty cannot react to you.**
Stepping a quote one tick inside the best price looks profitable in simulation because the recorded book does not answer. A live competitor that matches the best price can remove the gain.
**Harness:** not enforced yet (`ROADMAP.md`, Simulator honesty: a reacting-counterparty option).

**M4. Remove your own trading from the book you replay.**
When the bot was trading, it changed the books being replayed: signals in windows the bot had already hit survived far less often than clean ones.
**Harness:** the maker simulator removes our recorded orders (`src/mm/simlib/reconcile.ts`); the taker simulator does not (`ROADMAP.md`, Simulator honesty).

**M5. Audit the simulator against raw frames before trusting any result.**
Defects of the kind such an audit finds: the first book of every window dropped, split snapshots refilling consumed liquidity, size changes creating new lots, floating complements missing tail prices. Each one invalidates every result produced before the fix.
**Harness:** frame-semantics tests in `test/mm/sim/sim.test.ts`; each new defect gets its own test.

**M6. A snapshot replaces both sides atomically.**
Applying one snapshot as two updates let a sequence of small buys fill more than the book ever held.
**Harness:** not verified for every decoder. Emit one book update per snapshot message.

**M7. Consume each traded volume once.**
In about a quarter of Agara trades the book arrived before its same-sequence trade frame, and the simulator reduced queue-ahead twice. MINT and MERGE prices are in the taker token's space and must be converted.
**Harness:** `src/mm/simlib/venue.ts`, `src/mm/simlib/yes.ts`; tests in `test/mm/sim/sim.test.ts`.

**M8. Without a pull model, repeat takes are fake.**
Without a pull model, a third of simulated fills repeated a take of liquidity that had already been pulled.
**Harness:** `pullMs` in `src/sim/sim.ts`.

**M9. Keep a missing side null; value exits at executable bids.**
In thin markets most minutes had no bid, and a mid computed as half the ask fabricated large edge. One-sided Agara books have no valid mid; a mark resting on a handful of observations is not a mark.
**Harness:** not enforced yet.

**M10. Price-only tests are not execution tests.**
Results built from historical minute prices with assumed fills were reported as if they were execution results, and a frozen-quote replay showed profits nothing could have captured.
**Harness:** not enforced yet. Label them.

**M11. Freeze the order at signal time.**
A simulated strategy chose its price and size after the taker hold, using information it could not have had when it sent the order, and reused one budget across events.
**Harness:** not enforced yet. Compute price and size from the state at decision time and carry them through the hold.

**M12. Fees apply per fill level.**
Charging a sweep at its worst level, or fees at the average price, overcharged noticeably. Agara charged no trading fee when this was written; a venue fee change must be modelled per level.
**Harness:** the simulator takes a `fee(side, price, size)` function applied per fill (`src/sim/sim.ts`).

**M13. Validate each simulator claim separately: prices, churn, rewards, queue, fills, P&L.**
A maker simulator can match rewards and best prices closely and still get the number of fills wrong; fills are the hard part to reproduce.
**Harness:** not enforced yet (`ROADMAP.md`, Simulator honesty: calibration tool).

**M14. Test timing sensitivity before accepting an edge.**
A control that changed sign when the assumed delay moved by a few percent was never an edge. A survival screen tuned to one latency was too strict for another.
**Harness:** `src/sim/sim.ts` takes seeded latency and jitter; sweeps are manual.

## 6. Research method and statistics

The procedure these lessons produced is in `docs/RESEARCH-PROCESS.md`.

**Q1. Freeze selection and parameters before an untouched chronological window.**
A portfolio selected on its own replay window says nothing about the following live window. Testing thousands of variants on a few hours of data guarantees a winner by chance.
**Harness:** not enforced yet (`ROADMAP.md`, Simulator honesty: record every run).

**Q2. Count independent outcomes, not fills.**
Bets on overlapping 5- and 15-minute cycles of the same underlying are one outcome. Treating them as independent understated the standard error by almost half, and an apparently overwhelming result can shrink to a marginal one once clustered.
**Harness:** not enforced in code. Cluster by underlying and closing time (`docs/RESEARCH-PROCESS.md`).

**Q3. Score by markout; report settlement beside it.**
Settlement moves a binary position by about 50c per share, so even with a few hundred fills the standard error of mean settled P&L is several cents. Short markouts are far less noisy.
**Harness:** `src/sim/score.ts` reports +1/+5/+30 s marks and settlement.

**Q4. Compare filled with refused decisions.**
When filled signals earn much less than missed ones, the difference is the cancel race against other takers, and the simulator must model it.
**Harness:** not enforced yet.

**Q5. A future-survival filter is a diagnostic, never an entry rule.**
Keeping only quotes that were still there a few hundred milliseconds later looked profitable; orders that were actually crossable when they reached the venue lost money.
**Harness:** not enforced.

**Q6. Use placebo controls on large grids.**
On a very large parameter grid, real models and price-plus-noise placebos can succeed at similar rates; then the grid found noise, and requiring a minimum number of test events usually removes the survivors.
**Harness:** not enforced yet.

**Q7. Show concentration: leave the largest events out.**
Two markets can supply nearly all of a trader's profit, and the best few cycles can carry more than the whole total.
**Harness:** not enforced yet.

**Q8. Before/after is not causation.**
One extreme day can dominate a before/after comparison around a rule change; the days after it can tell a different story.
**Harness:** not applicable.

**Q9. Never scale an unqualified strategy because someone asked for scale.**
A strategy that goes live without qualifying has no evidence behind it. Before doubling size or restarting mid-session, simulate the newest clean hours: if they already show few fills, the larger size will not find them either.
**Harness:** `AGENTS.md` rule 9. Not enforced in code.

**Q10. Never loosen a filter to recover trade count.**
When liquidity at the target price disappears earlier than before, lowering the entry threshold to get trades back buys worse trades, not the old edge.
**Harness:** not enforced.

**Q11. Another trader's profit is not a strategy you can copy.**
Much of a profitable wallet's result can come from maker fills and rewards that a copier taking liquidity never receives. Replay a copy at the copier's own prices and fees before believing it.
**Harness:** not applicable.

**Q12. Evaluate on the full universe, not on selected winners.**
A favourite model predicted 98-99% wins where all eligible cycles together won less.
**Harness:** not enforced.

**Q13. Near-certainty trades are judged on their tail.**
Paying 99c to win 1c needs a loss rate under 1%; at 99.9c one loss erases about a thousand wins. Zero losses in n independent clusters bounds the loss rate only near 3/n at 95% confidence (the rule of three), which is far above break-even for small n.
**Harness:** `test/sm/close-fav-safety.test.ts` covers mechanics, not the tail.

**Q14. A fair carries sources, as-of time and next catalyst; refresh on the catalyst.**
A fair left unchanged for weeks is wrong once the outcome moves, and a long-validity fair can miss a data release by tens of cents. Reviewed fairs also expire if nobody refreshes them on schedule.
**Harness:** fairs carry an expiry; stale fairs quote at minimum size (`src/mm/machine.ts`); `src/ops/apply-fairs.ts` validates fair documents. Catalyst tracking is outside the repo (`ROADMAP.md`, Operations).

**Q15. Age lowers confidence; it never widens tolerance.**
A week-old fair allowed inventory growth at a price far from it.
**Harness:** maker stale handling in `src/mm/machine.ts`.

**Q16. Tiny depth must not anchor your price.**
A one-share bait order moved a 50% fair's bid several cents; reproduced fills implied a real expected loss.
**Harness:** `src/engine/quote.ts` (joining needs a foreign level of at least the minimum size, and a bait can pull the minimum pair only a bounded number of ticks).

**Q17. Every recommendation states its evidence stage.**
Backtest-only candidates were listed next to ones with live proof, and a synthetic exposure figure was once reported as holdings.
**Harness:** not applicable; label observed, simulated, inferred and recommended separately.

## 7. Risk and money

**K1. Reserve before I/O; release only on proof.**
Signed but unacknowledged buys were missing from risk; the first fix then leaked reservations for jobs never sent. Unanswered placements could reach about twice the cash (synthetic).
**Harness:** `src/mm/plan.ts` budgets pending and unresolved dollars at every price.

**K2. Venue admission is not solvency.**
Buy admission reused cash per market, so resting buys exceeded cash; a start-up pass reproduced resting buys many times larger than cash (synthetic).
**Harness:** scenario caps in `src/mm/group.ts`; portfolio multiples in the maker config.

**K3. Kept and cancelling SELLs still lock shares.**
Two sells that together exceeded the shares held: the venue rejected the excess and the ask went dark for 30 s.
**Harness:** `src/mm/plan.ts` (a SELL on a token with an unresolved SELL waits).

**K4. A realized stop does not bound a sweep.**
A realized-loss stop cannot undo concurrent fills; a review built a scenario whose downside was several times the stop, with buys resting at several times cash.
**Harness:** report scenario loss separately (not enforced as a cap).

**K5. The loss budget survives every restart.**
One-use restart certificates were replaced by a create-once baseline that migrations carry forward.
**Harness:** write-once baseline and sticky trip latch in `src/ops/pnl.ts` (test `test/ops/pnl.test.ts`); the taker's `latch.json` and persisted peak (`src/core/trader.ts`).

**K6. Correlated positions share one budget.**
One BTC jump can lose both a 5-minute and a 15-minute favourite, and one decision can buy several overlapping cycles in the same millisecond.
**Harness:** taker caps per cycle, symbol and total (`src/sm/machine.ts`). Correlation across expiries is not modelled.

**K7. Strategy budgets live in the shared gate, not in a periodic check.**
A budget checked every few hours lets strategy losses overshoot it between checks.
**Harness:** not enforced yet: the gate has account-level drawdown controls, not per-strategy budgets.

**K8. Persist the peak and pace counters.**
A rolling-hour order counter reset on restart; trailing protection needed an explicit re-peak.
**Harness:** the peak is persisted (`peakUsd` in the `src/core/trader.ts` ledger). Pace counters: not enforced yet.

**K9. Limit pending plus open premium by actual cash.**
After a loss, a few 99c orders together needed more than a cash-fraction rule allowed, and nothing counted them together.
**Harness:** taker money caps (`src/sm/machine.ts`), set per config.

**K10. Size across levels by remaining edge, not by the cap.**
A large size cap does not justify paying worse levels; a size step can fill only the dearest shares.
**Harness:** not enforced; strategies size themselves.

**K11. Minimum-size exceptions must not replenish.**
Repeated minimum-size exceptions let a group exceed its cap (synthetic).
**Harness:** `groupAdmit` in `src/mm/machine.ts`; test `test/mm/group-event-bound.test.ts`.

**K12. Official payout overrides stale marks immediately.**
Losing resolved inventory marked at its old price hid a reachable loss. A stale fixing turned a losing cycle position into a winning one on paper.
**Harness:** not enforced in `src/cyc`; the maker uses the venue's realized checkpoint (`src/ops/pnl.ts`).

**K13. Manually held positions are not strategy inventory.**
Shares held by hand on the same account had to be excluded from selling and from caps.
**Harness:** tests `test/mm/held-exempt.test.ts` and `test/mm/manual-reservation.test.ts`.

**K14. Credit hedges only from proven coexisting holdings.**
Unsequenced YES-only and NO-only snapshots were combined into a pair that never existed, giving hedge credit for nothing. Pending orders were once counted as hedges.
**Harness:** not enforced generally.

**K15. A fill-triggered pause is a policy choice.**
Stop-on-fill left markets dark long after small test fills; pausing has a cost in coverage and should be decided, not defaulted.
**Harness:** policy in `src/cyc` (outside the core).

**K16. Unrewarded coverage still spends risk.**
Quoting many empty markets needs a large total of resting buys, and a per-market cap that excludes ladders does not bound what a sweep can cost.
**Harness:** not enforced; show ladder exposure before expanding.

**K17. Stop quoting a market once its result is known, even if the venue still lists it.**
A market can stay listed and quotable after its outcome is public; any fill there is against someone who knows the answer.
**Harness:** not enforced in code.

**K18. Never reset a loss baseline or clear a latch to resume.**
A latched halt is a record that a limit was hit; clearing it hides the reason.
**Harness:** `src/ops/pnl.ts` (rebaseline is an explicit logged command); `scripts/preflight.sh` refuses a latch.

## 8. Operations and deploys

**P1. Pacing is one account-wide budget.**
An unpaced cancel run produced over a thousand failed cancels and 429s; two bots on one account together asked for more batches per second than the venue allows.
**Harness:** pacers in `src/venue/agara.ts`; budgets are not centralized across processes.

**P2. Measure your own queue before blaming the venue.**
The time from decision to request can be far longer than the network round trip: a local rate pacer can hold cancels in a queue much longer than the venue takes to confirm them. Measure the local queue separately from the network.
**Harness:** `test/mm/edge/cancel-pacer.test.ts`.

**P3. Watch from a path that works when yours does not.**
A sleeping laptop leaves quotes unmanaged; a VPN lockout can hide bots for hours; provider maintenance can block trading while quotes rest.
**Harness:** `pingSystemdWatchdog()` in `src/ops/heartbeat.ts` for a systemd watchdog. Alerting from an independent host is up to you.

**P4. A crash restarts; a loss stop or unconfirmed shutdown does not.**
Units without automatic restart left crashes unquoted; ledger corruption could be misread as a retryable error.
**Harness:** distinct exit codes for refusal and loss stop, listed in the systemd unit's `RestartPreventExitStatus` (`infra/README.md`).

**P5. Include OS maintenance in availability tests.**
An unattended library update restarted services: one bot was back in seconds, another stayed down for hours because its one-use continuation certificate was already spent.
**Harness:** persistent baseline instead of certificates (`src/ops/pnl.ts`).

**P6. Health checks separate "cannot see" from "is down".**
A log permission error produced a false "bot down"; a restart check reported success after the process had died with orders resting.
**Harness:** not in this repo; build it into your monitoring.

**P7. A schedule existing is not a schedule running.**
A scheduled job can stop at an interactive prompt for days without anyone noticing.
**Harness:** not enforced yet. Check completed runs and their outputs.

**P8. Local is not deployed.**
A fair refreshed locally reached the server many hours later.
**Harness:** not enforced yet; verify the accepted reload revision on the server.

**P9. A rewrite goes live after load-tested shadow parity, with rollback thresholds.**
CPU use measured in shadow can grow several-fold live, and each rollback leaves markets without quotes. Work that grows with the square of the number of markets (each market of a ladder rebuilding the whole ladder) is the usual cause.
**Harness:** `docs/GO-LIVE-CHECKLIST.md`.

**P10. Deploy only an exact commit, through gates that fail.**
Missing infra paths and leftover fixtures broke deploys, while gates ending in `tail` or `|| true` restarted the service anyway.
**Harness:** `scripts/preflight.sh` (clean tree, types, tests, replay, config, latch). The example deploy script `infra/deploy.example.sh` runs it before shipping.

**P11. Validate the config keys a process actually reads, against the funded account.**
Limits written for a larger balance ran on a smaller one, and two cap keys were never read.
**Harness:** the maker refuses unknown keys (`src/mm/run.ts`); `scripts/validate-config.ts` for the trader.

**P12. One controller per account.**
A maker and a taker on one account interfered with each other's cash and cancels.
**Harness:** per-directory locks (`trader.lock`, `maker.lock`); an account lease is not enforced (`ROADMAP.md`, Live engine).

**P13. Show source freshness before health.**
Health reviews during a network lockout read only old local copies and looked fine.
**Harness:** not enforced yet.

**P14. Isolate research checkouts.**
A scheduled job committed onto an unrelated research branch in a shared checkout.
**Harness:** not applicable; use one worktree per task.

**P15. A readiness gate that can pass on nothing is not a gate.**
A review found preflight passing an empty replay directory, a latch hidden behind a path with a space (`read -r a b` split it), a dashboard summary exiting 0 after its checker threw, and a walkthrough grepping a heading instead of match counts. Gates must fail closed: require that the thing checked exists and was actually processed, keep paths out of shell word-splitting, and assert counts, not words.
**Harness:** `scripts/preflight.sh`, `finish()` in `src/core/machines/trader.ts`, `src/dashboard/summary.ts`, `examples/walkthrough.sh`.

## 9. Process and review

**A1. A claimed safety rule needs code and a fault test.**
An automatic stop on delayed orders was described as existing; it existed only in a periodic manual check.
**Harness:** every bug fix adds a test (`AGENTS.md`).

**A2. Review money-touching code independently, from the code, not from a summary.**
A change with over a hundred passing tests can still have blocking defects, and a review from a summary misses what a shadow run then shows as rejected orders.
**Harness:** regression tests named after what they pin (for example `test/mm/safety-regressions.test.ts`, `test/mm/deadlines-and-books.test.ts`).

**A3. Report a start only after process and venue evidence.**
A start reported from the command alone can hide a process that hung before it ever reached the venue.
**Harness:** not applicable.

**A4. Bound every wait; write partial results early.**
A probe can hang for many minutes without output, and a background job can wait on stdin for hours. Too many heavy processes at once can crash the machine running them.
**Harness:** not applicable. Use timeouts, close stdin for background jobs, and checkpoint results as you go.

**A5. Runbooks carry an effective date.**
"Final" plans coexisted with newer plans and superseded runbooks, and work resumed from the wrong one.
**Harness:** not applicable.

**A6. Prove the running commit before copying behaviour.**
A port studied an abandoned commit while production ran a different one.
**Harness:** the maker's boot event logs `code`.

**A7. A clean null is a result; preserve it.**
A research line that finds nothing still produced hypotheses, data and code that save the next attempt from repeating it. Archive them with the conclusion.
**Harness:** not applicable.


---

[📡 free trading signals — daily picks](https://194-242-56-10.sslip.io/m/gh)
