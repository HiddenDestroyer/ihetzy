# test/cyc — tests for the cycle maker

Unit tests for the cycle maker's pure pricing and quote rules (`src/cyc/model.ts`) and its config validation
(`loadCfg` in `src/cyc/run.ts`). The process loop in `run.ts` (discovery, placement, cancels, accounting, shutdown)
has no automated tests: the cycle maker is not on the event-log core, so there is no replay or simulator for it.

## How to run

```
node --test "test/cyc/*.test.ts"
node --test test/cyc/model.test.ts
npm test                                  # whole repo
```

`node --test test/cyc` (a bare directory) fails with "Cannot find module": unlike `test/ops`, this folder has no
`package.json`/`all.ts` shim. The tests run offline in well under a second.

The file reads the example config `config/cyc.example.json` (relative to the repo root); the `loadCfg` and ladder
tests fail if that file is moved or renamed. Update the paths in `model.test.ts` if it is.

## Files

| File | What it pins |
|---|---|
| `model.test.ts` | `parseCycle`: Up is outcome 0 regardless of row order; refuses rows that are not orderable cycles with a price to beat on a 1-cent grid. `eligible`: stocks always except excluded series, crypto only at the listed cycle lengths. `fair`: 50% at the price to beat, monotone in price, sharper with less time, a tie is Up. `ladder`: the example config's levels a side on its tick grid, at least the half distance from fair, never tighter than the half distance for any fair and time left; lopsided fair quoted one-sided; an expensive side cut to the dollar limit; extreme odds: cheap levels carry the minimum order value and a tail keeps one 1-cent bid. `unsafe`: a level closer to fair than the safe distance, or passed by it. `Vol`: prior before data, realized after enough, never under the floor fraction of the prior. `settle`: Up at or above the price to beat. `trim`: a cycle holding shares rests only what each token may still cost. `loadCfg`: the example config loads; one above the built-in ceilings is refused. |

## Adding tests

- Any change to `model.ts` needs a case here; the "never tighter than the half distance" and `trim` tests are the
  money-safety pins, keep them passing for every fair and time left.
- A new config field or ceiling: extend the `loadCfg` test with an accepted and a refused config.
- Behaviour in `run.ts` (cost reservation for vanished orders, sticky day stop, confirmed shutdown) is covered only
  by code review. Testing it would need a fake REST client and clock injected into `CycleMaker`, which the code does
  not support today.

## What is not covered (known gaps)

| Area in `src/cyc/run.ts` | Status |
|---|---|
| Fetch guard (reads, single DELETE cancels, live placements only; no redirects) | reviewed, not tested |
| Per-token cost cap counting held + resting + unconfirmed + vanished orders (40 s reserve) | reviewed, not tested |
| Sticky UTC-day loss stop and `state_unreadable` / `state_write_failed` halts | reviewed, not tested |
| `KILL` file and the rewards maker's open loss-stop latch stopping this process | reviewed, not tested |
| Renewal before GTD expiry; expiry never past the cutoff | reviewed, not tested |
| Confirmed shutdown (two clean open-order reads, exit 0; else exit 4) | reviewed, not tested |
| Settlement from relay prints (not the venue's payout) | reviewed, not tested; known approximation |
