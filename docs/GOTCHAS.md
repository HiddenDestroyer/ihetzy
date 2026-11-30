# Gotchas

Concrete traps, for quick lookup. Each row: what you see, why, and the fix or the check. The reasoning
behind most rows is in `docs/LESSONS.md` (entry ids in the last column where there is one). Venue details
are in `docs/AGARA.md`. Venue behaviour here is observed, not official Agara documentation.

## Agara API and venue

| Symptom | Cause | Fix or check | Ref |
|---|---|---|---|
| Order "rested" a second ago, now absent from REST open orders | REST positions and open orders lag the stream, observed up to 30-35 s | Never treat absence in a snapshot younger than `restLagMs` (35,000, `src/sm/state.ts`) as terminal; reconcile with stream tombstones | O7, O8 |
| A fill arrives for an order you have no venue id for yet | The account stream can beat the placement reply | Join by order hash; keep an early-fill queue; never infer execution from reply order | O5 |
| Lookup by hash returns 404 for an order you just sent | The venue has not indexed it yet; 404 is not proof of absence | Treat as unknown; keep the reservation; alarm on age | O4 |
| Cancel returns 404 and the order is booked as gone | `cancelOrder` handling in `src/venue/agara.ts` maps a cancel 404 to gone | Harden before reuse: look the order up; the adapter (`src/venue-api/agara.ts`) already treats lookup 404 as unknown | O4 |
| Retrying a placement created a second order | A new salt or signature is a new EIP-712 hash, hence a new order | Retry only the identical signed body, only when proven unprocessed | O2, O3 |
| `validation_failed` with nothing else wrong | Wrong verifying exchange for the environment, or the GTD timestamp rule (it has changed before) | Pin host, chain and exchange together; `signedTimestamp` in `src/exchange/signing.ts`; check the signing vectors | |
| HTTP 202 `TAKE_ORDER_DELAY` on a crossing order | The venue's taker hold (observed about 100-120 ms on crypto and stock cycles) | The order is invisible and cannot be cancelled (409) during the hold; it matches against the later book. If it appears where it did not before, treat it as a regime change | F10 |
| `post_only_would_cross` with no visible order at that price | Your own stale opposite-outcome quote crosses through YES/NO complement matching | Cancel and confirm before replacing; check crosses in one YES price space | O15 |
| Quotes earn no rewards though the level size meets the minimum | The reward-band size minimum applies per physical order; inventory splits make 9+1 or 5+5 | Check each remaining order against the minimum and the band around the midpoint | |
| Hundreds of failed cancels and 429s | Unpaced cancels; placement and cancel also consume the read allowance, shared across tokens | One account-wide pacer, honour `Retry-After`, reserve cancel capacity | P1 |
| Cancels take seconds though the venue confirms in about 10 ms | Local pacing queue | Measure queue, send and ack separately (`test/mm/edge/cancel-pacer.test.ts`) | P2 |
| A market listed ACTIVE rejects orders | Listings lag closure; recurring cycles reject at `observe_at` | Combine accepting-orders, event end, observe time and resolution | |
| A market has no `closeAt` | Some markets carry the end time on the event, not the market | Merge event and market cutoffs at every discovery | |
| Quoting stopped after the venue extended a deadline | A remembered earlier `quote_until` | Follow current venue dates; keep an operator cutoff only with its own catalyst | |
| A market's result is public but it is still listed and quotable | Venue resolution lags the real-world result | Stop quoting it yourself | K17 |
| Price feed "dead" every 15 s overnight | The Pyth relay sends idle SSE comments about every 15 s; a 15 s timeout races them | Use a 35 s silence timeout (`src/exchange/stream.ts`) | |
| Settlement data quota exhausted | `/api/v1/prices/point` shares the provider quota settlement depends on | Never call it (`src/exchange/prices.ts`) | |
| 65th subscription silently missing | 64 subscriptions per socket | Open another socket (`MAX_SUBSCRIPTIONS_PER_CONNECTION`) | |
| Order with a notional under ten cents or an off-tick price rejected (or, on the old route, accepted) | The new route validates tick and notional; the old one was lenient | Validate locally on integer grids after rounding (`src/exchange/units.ts`) | |
| Batch reply order taken as execution order | Batches return per-item accepted/rejected/unknown under 202; not atomic, not FIFO | Track each item separately | O11 |
| Split or merge "done" but inventory missing | Mint and merge are asynchronous batches (`PENDING`, `batch_in_flight`) | One batch at a time per account; reserve until `SETTLED` | |
| Taker never notices a halted market | `market_halted` and `market_resumed` are decoded but produce no `Update` | Not handled yet (`ROADMAP.md`) | |
| A tie settles the other way from your model | The contract's tie rule and comparison precision | Encode the tie rule in the fair; on Agara stock cycles ties have paid Up | F2 |

## Node, TypeScript and tooling

| Symptom | Cause | Fix or check | Ref |
|---|---|---|---|
| `ENOENT` on a path starting with `~` | Node does not expand a literal `~` | Pass absolute paths; use `os.homedir()` | |
| `SyntaxError` on an `enum` or parameter property | Native type stripping supports erasable syntax only | No `enum`, `namespace` or constructor parameter properties; `import type` for types; `.ts` in relative imports | |
| Complement off by a hair; tail prices missed | Floating complements (`1 - 0.919`) | `deci` and `comp` from `src/sm/math.ts` | M5 |
| Order sent at `0.30000000000000004` | A float price reached the wire | Integer ticks and micro units; convert once at the edge (`AGENTS.md` rule 6) | |
| Event loop stalls for most of a second | Synchronous file lock or journal write on the hot path | Atomic writes off the hot path; no disk I/O in the order path | R10 |
| CLI hangs with "unsettled top-level await" and exit code 13 | An import cycle through the venue registry reaches a module with a top-level `await` | Keep the registry's import graph acyclic; no top-level `await` in modules it reaches | S10, S11 |
| Replay of a log slice reports 0 mismatches but did nothing | The slice has no `boot` event | Replay a run directory from its start; the maker machine refuses (`src/core/machines/maker.ts`) | R4 |
| Event numbers `n` collide across files | `n` restarts at 1 every process | Identify runs by their boot event | R3 |
| Reading a log stops early without error | A truncated gzip tail is tolerated silently (`src/core/log.ts`) | Check coverage; treat it as a gap | R5 |
| Cached backtest returns old data | Cache keyed by request content only | Persist request hash, retrieval time and the actual interval returned | R7 |
| An API rejects a percentage of 10 | The API expects a fraction (0.10 = 10%) | Put units in parameter names; fixture-test serialized requests | |

## Deploys and processes

| Symptom | Cause | Fix or check | Ref |
|---|---|---|---|
| Deploy "succeeded" but the service fails | Missing infra path, config or leftover fixture; gates that end in `\|\| true` | `npm run preflight` on the exact commit (`infra/deploy.example.sh` runs it before copying) | P10 |
| Bot down for hours after an OS update | Unattended upgrades restart services; a one-use start token blocks the restart | Restart lineage from the persistent baseline (`src/ops/pnl.ts`) | P5 |
| Service restarts in a loop after a loss stop | Wrong exit-code policy | List the refusal and loss-stop exit codes in `RestartPreventExitStatus` | P4 |
| Service restarts every couple of minutes | Watchdog not pinged | Call `pingSystemdWatchdog()` from `src/ops/heartbeat.ts` in the main loop | |
| Cannot reach the server, yet health looks fine | A VPN or network change blocks the management path; dashboards show the last local pull | Check reachability and data age first | P3, P13 |
| Shadow CPU fine, live CPU saturated | Shadow did not exercise the full market mix and order traffic | Benchmark the full mix; set rollback thresholds before cutover | P9 |
| Capture delay jumps in 100 ms slices | A systemd `CPUQuota` on the recorder | Measure feed delay under the real quota; keep execution headroom | F8 |
| Fair edited locally, bot still on the old one | Local is not deployed; reload can reject a document without `Z` timestamps | Verify the accepted reload revision on the server | P8 |
| Two bots on one account | Locks are per state directory, not per account | Check for strays before starting; an account lease is not built yet | P12 |
| Preflight passes but checked nothing | A gate that succeeds on empty input or on a word match | Fail closed: require the input exists and was processed; assert counts | P15 |

## Simulators and data files

| Symptom | Cause | Fix or check | Ref |
|---|---|---|---|
| Simulated fills the venue refused | No hold, no pull model, or the recorded book contains your own orders | `takerDelayMs`, `pullMs`; separate clean windows from windows you traded in | M1, M2, M4, M8 |
| `src/sim/score.ts` disagrees with `src/sim/run.ts` | `score.ts` ignores the hold, fee, reaction and transport settings | Pass the same settings by hand until they share one config (`ROADMAP.md`) | M2 |
| Consumed liquidity reappears | Two snapshot updates for one message | One atomic book update per snapshot | M6 |
| Size 10 then 11 lets you take 21 | `consume: 'change'` treats a size change as a new lot | `consume: 'episode'`; report `change` only as a sensitivity | M5 |
| "200% fill rate" | Fill rows counted, not orders | Report orders, shares and levels separately | |
| A rarely active strategy loses badly on a few days | It trades a calendar (a sport season, a release schedule) | Check category schedules and the worst event day | Q7 |
| Weekend or overnight sample empty | Session boundaries (the US stock overnight session starts Sunday evening ET) | One half-open session calendar for every report | |
| Midpoint edge in thin markets | A missing bid replaced by a guess | Keep absent sides null | M9 |
| Settlement P&L for windows after the data cutoff | Results not yet in range | Label unresolved P&L; exclude it consistently | |
| Duplicate trades across two recorders | Overlapping recorders | Deduplicate by trade id | R8 |

## Process

| Symptom | Cause | Fix or check | Ref |
|---|---|---|---|
| A safety stop is said to exist; it does not | Claimed from a plan or a periodic check | Ask for the file, the line and the fault test | A1 |
| Review "passed" on a summary | The reviewer got the conclusion, not the code | Give the reviewer code, data or the diff only | A2 |
| Two people's commits land on one branch | Shared checkout | One worktree per task | P14 |
| A scheduled job ran for days doing nothing | Every run stopped at a permission prompt | Check completed runs and their outputs, not the schedule | P7 |
| Background job never finishes | It waits on stdin | Run it with `< /dev/null`; bound every wait with a timeout; write incremental output | A4 |
| Work resumed from a stale runbook | Runbooks without effective dates | Date every runbook and read the newest | A5 |


---

[📡 free trading signals — daily picks](https://194-242-56-10.sslip.io/m/gh)
