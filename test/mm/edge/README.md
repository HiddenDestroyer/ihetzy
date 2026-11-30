# test/mm/edge: tests of the maker's live process and the example service files

Tests for the non-deterministic edge of the maker: `src/mm/run.ts`, `src/mm/exec.ts`, `src/mm/edge/*`, the venue
adapter's cancel pacer, and the example start wrapper and unit under `infra/`. All run against fakes: a fake venue
behind a fake `fetch`, fake WebSockets, a fake or real `MakerMachine`, temporary state/log/config directories, and for
the start wrapper a stand-in `node` in a temporary directory. Nothing leaves the machine.

## How to run

```
node --test "test/mm/edge/*.test.ts"               # this folder
node --test test/mm/edge/parts.test.ts             # one file
```

The `persistent-unit` and `live-rehearsal` tests need `bash`, and spawn real child processes; they are
the slow ones.

**Known failure outside a git checkout:**
- `edge-regressions.test.ts` "code version: git checkout, else VERSION ..." calls `git rev-parse --short HEAD` on the repo
  root. Without a commit (an extracted copy, not a clone) `git` fails or `codeVersion()` returns `unknown`. It passes
  in a git checkout with at least one commit. Do not "fix" it by changing `codeVersion()`.

## Files

| File | What it pins |
|---|---|
| `helpers.ts` | Not a test. Fake WebSocket constructor, fake venue behind fake `fetch`, fake machine with the `MakerMachine` shape, temp config/state/log layout. |
| `exit-helpers.ts` | Not a test. Small helpers for `process-exits.test.ts`. |
| `parts.test.ts` | Each edge piece: `classify` and the write guard, `loggedFetch` (req before, redacted, res after, refused never leaves), resync coalescing and `reqT`, 64 books per socket and resubscribe, doc watcher pushes only parsed changes, live executor mapping and refusals (unknown market, after inhibit, kill file), confirmed shutdown (cancel-all, REST lag, two empty reads a gap apart, final cancel-all), shadow sends nothing, paper fill model. |
| `process.test.ts` | `run.ts` end to end with fakes: boot order, shadow sends nothing, live switches, ctl results, kill file, config changes, confirmed shutdown, a log without secrets, replay of the recorded log. |
| `live-rehearsal.test.ts` | Supervised live run with the REAL machine and v2 profile against the fake venue: start with both switches via `main()`, quote two-sided, SIGTERM -> book empty and exit 0; restart continues the P&L ledger (no second baseline); the kill file empties the book while the process runs; after a tripped loss stop a restart is refused until the latch is dealt with (`rebaseline` / `clearTrip` from `src/ops/pnl.ts`). |
| `persistent-unit.test.ts` | `infra/systemd/maker@.service` and `infra/maker-run.sh`: wrapper refuses with exit 2 on KILL / open latch / bad arguments, fresh event-log dir per start, `exec` with `--live`; restart on crash only, never after 2 / 3 / 5, bounded crash loops, limits and sandbox; the `mm.lock` state-directory lock. |
| `merge.test.ts` | Merges at the edge: merge is its own request kind, refused by shadow and paper and by live unless the merge guard allows; live executor through the real adapter (accepted then settled from batch status; 4xx failed, 5xx uncertain, FAILED batch with `unwound_at` failed); paper and simulator venue merges; a simulated run merges and stays two-sided. |
| `cancel-pacer.test.ts` | The venue adapter's pacer as a token bucket: burst then refill rate, order kept, clock read at each release, a 429 stops starts for Retry-After then removes the burst and doubles the gap. |
| `exec-safety.test.ts` | Flat confirmation at shutdown (no confirmation while a placement is unresolved), the last HTTP guard during hold / blindness, bounded executor id tables. |
| `secrets.test.ts` | No redirects followed, operator log scrubbed, config documents redacted by key, signature shapes scrubbed from every logged string. Synthetic canaries. |
| `edge-regressions.test.ts` | A queued placement is re-checked per market before leaving (GTD never becomes GTC); a signature glued to a label is scrubbed; a document nested too deep is cut; paper executor tables are bounded; the boot event carries the code version. |
| `lifecycle.test.ts` | On the real executor, adapter, fetch guard and process: placement deadlines, HTTP refusals after a restriction reach the machine, the loss-stop latch at restart, `--cancel-only`, the process lock under syscall interleavings, event-end discovery. |
| `exec-identity.test.ts` | A cancel targets the machine's binding of cid to venue id; a key-matched order closing does not erase a distinct unanswered placement. |
| `startup-recovery.test.ts` | Orders inherited from a dead process are swept with the confirmation gap and before the P&L checkpoint retries; replay refuses events before boot; `eventEnds` indexes zoned aliases. |
| `capacity.test.ts` | An unresolved placement held for hours raises an alarm and is not confirmed coverage (dollars still held); a slow healthy venue (5 s replies) gets the whole 240-order start-up wave handed over. |
| `process-exits.test.ts` | Temporary P&L outage at start exits 5; the loss-stop latch keeps 3; a cancel-all with unknown outcome is a failure. |
| `ops-edge-cases.test.ts` | Discovery coalescing and version fence, earlier `quote_until` bounds placements at once; corrupt ledger exits 3; `placements_unresolved_long` while reads fail. |

## Invariants guarded here

- Live needs both switches (`"executor": "live"` and `--live`); in the example unit only `infra/maker-run.sh` passes `--live`.
- Shadow and paper never send a write; cancels always pass the guard; placements are refused at the last moment
  when the machine is halted, stopped, blind or on hold, or the kill file exists.
- Secrets (PAT, private key, signatures) never appear in the event log or operator log.
- Shutdown is "confirmed flat" only after the REST lag and two empty reads a gap apart, with no placement unresolved.
- Exit codes 2, 3 and 5 are never restarted by the example unit.

## How to add a test

- Edge behaviour with fakes: start from `helpers.ts` (`parts.test.ts` for one piece, `process.test.ts` for the
  whole process). A new endpoint needs a `classify` case and a refusal case.
- A change to `infra/maker-run.sh` or `infra/systemd/maker@.service`: extend `persistent-unit.test.ts`.
