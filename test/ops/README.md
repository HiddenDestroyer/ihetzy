# test/ops — tests for src/ops

Unit tests for the ops layer: P&L baseline, ledger and loss stop, the maker operator-log reader, the read-only venue
fetch guard and the fair-file writer. Every test runs offline against fakes (`fixtures.ts`); nothing reaches a venue,
and no `.env` file is read (the code never loads one).

## How to run

```
node --test test/ops                      # whole folder (via package.json "main": "all.ts")
node --test "test/ops/*.test.ts"          # same, by glob
node --test test/ops/pnl.test.ts          # one file
npm test                                  # whole repo
```

`node --test <directory>` normally fails ("Cannot find module") because a directory is not a module. This folder has
a `package.json` whose `main` is `all.ts`, which imports every `*.test.ts` only when the folder itself is the entry,
so a repo-wide glob run does not run them twice. Other test folders (for example `test/cyc`) have no such shim: use a
glob there.

## Files

| File | What it pins |
|---|---|
| `package.json`, `all.ts` | Folder-as-module shim described above; no tests of its own. |
| `fixtures.ts` | Shared fakes: `T0` clock, `realized()` venue checkpoint payloads, `market()`, `quotes()`, `book()`, `fakeSource()` (an `OpsSource`), `fakeFetch()` (scripted HTTP replies with call capture). |
| `pnl.test.ts` | Checkpoint parsing (scale, components, identity); progress rules (identity change, regression, same-seq change); baseline written once and kept across restarts; loss stop trips on lineage P&L, latches across restarts and needs explicit `clear-trip`; a breach without its trip row (crash) still latches; rebaseline does not release a latch; retryable vs fatal startup refusals; stale/invalid checkpoints pause; 30-minute change across runs; torn last ledger line tolerated; `markToFair`. |
| `mm-account.test.ts` | Operator-log reader (`makerlog.ts`): last heartbeat without the modelled reward, boot, start refusals after the last boot, window counts, tail of a large file. `venue-fetch.ts`: refuses cancel/place/writes before sending, refuses redirects, paces reads, leaves other hosts untouched. |
| `apply-fairs.test.ts` | Bucket refresh writes every bucket with a 7-day deadline; deadline never past `quote_until`; rejects bad sums, missing buckets, out-of-range values and large moves. |

## Adding tests

- Anything touching money (baseline, ledger, loss stop): `pnl.test.ts`, including the restart/crash path, since the
  latch must survive both.
- Use the injected clocks and `fakeFetch`; never read real `state/`, `logs/` or `.env`, and write only to temp dirs.
- Keep the folder runnable by `node --test test/ops`: a new `*.test.ts` file is picked up by `all.ts` automatically.

## What is not covered

- `src/exchange/ops-source.ts` (the real read-only source) is not exercised here; tests use `fakeSource`.
- `heartbeat.ts` `pingSystemdWatchdog` depends on systemd and is not tested.
- `apply-fairs.ts` CLI (`--dir` check, atomic rename) is untested; `applyRefresh` is.
- `coverage.ts` has no dedicated test here.
