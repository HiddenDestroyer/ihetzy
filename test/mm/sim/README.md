# test/mm/sim: tests of the maker simulator

Tests for `src/mm/sim.ts` and `src/mm/simlib/` (recorded books, queue model, simulated venue, reward score). Unit
tests of the fill model and whole simulated runs on synthetic recorded logs (`sim.test.ts`). Offline. Recorded venue
frames are not shipped in this repo: record your own and add regressions for the frame semantics you observe.

## How to run

```
node --test "test/mm/sim/*.test.ts"          # about a second
node --test test/mm/sim/sim.test.ts
```

The simulator CLI (`node src/mm/sim.ts <run dir> --config ...`) needs a full recorded run directory (none is shipped in this repo).

## Files

| File | What it is / pins |
|---|---|
| `synth.ts` | Not a test. Builds synthetic recorded maker logs as a live process would have logged them (boot with executor `live`, documents, discovery, a book, the account stream, the first REST read) INCLUDING the recorded process's own decisions and results, which the simulator must strip. |
| `sim.test.ts` | Fill model: an order behind a queue does not fill until the queue is consumed; the queue ahead never exceeds what is displayed and later size stands behind; a trade through our price or the book moving through it fills; trade volume is not used twice; a cancel after a fill does not undo it; a crossing post-only is rejected (own orders count). Reward share equals a hand-computed number. Whole runs: the recorded process is stripped and the machine quotes, fills and is scored; same log + config + seed = byte-identical output, another seed changes timing only; `--set` and a replacement maker document reach the machine; `--from` starts fresh from the state recorded before it; recorded orders are subtracted for shadow and live logs, not for paper logs. |

## Invariants pinned

- Determinism of the simulator (same inputs and seed, byte-identical report).
- Venue frame semantics on Agara (observed): one engine `sequence` shared by trade, book and account frames with no
  fixed arrival order; trade price in the taker token's space; MINT/MERGE trades put the maker on the other token.
- Our orders are post-only; queue position respected; each trade's volume used once.
- The recorded process's actions and their results never reach the simulated machine.

## How to extend

- **A fill-model change:** first add a failing case to `sim.test.ts` ("fill model: ..."), then change
  `src/mm/simlib/venue.ts`. If it is meant to match reality better, add or extend a real-frame case.
- **New real fixture:** cut a short window from a recorded log (`in` frames of `agara-mkt-*`, `agara-acct`, plus the
  boot and documents needed). Check it holds no PAT, private key or order signature before committing (the event
  log is scrubbed at write time, but check anyway), and replace account-specific ids if the repo is public. Name it
  after what it shows (`<what>.jsonl`) and describe it in the header of the test that reads it. Sizes, prices and
  timing fingerprint real trading: keep such fixtures out of a public repo unless they are your own to publish.
- **New report metric:** test it on a `synth.ts` log with a hand-computed expected value, like the reward share test.

## Related tests elsewhere

- `test/mm/edge/merge.test.ts` runs the simulator venue's merge and a whole simulated run with merging on.
- `test/mm/edge/parts.test.ts` covers the in-process paper venue of `src/mm/exec.ts`, a separate (simpler) fill
  model used by executor `paper`; do not confuse it with `src/mm/simlib/venue.ts`.

## Known limits (do not over-read green tests)

- These tests pin the fill model's rules, not its accuracy. Placements, churn and two-sided time are the easy part
  to match against a live run; fills, queue position and P&L need many real fills before a simulator number is
  more than a claim (`docs/LESSONS.md`).
- No fees, no collateral checks in the simulated venue.
- Fixtures are Agara frames with price and size scales 100/100.
