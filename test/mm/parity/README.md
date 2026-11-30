# test/mm/parity: tests of the shadow parity report

Tests for `src/mm/parity.ts`, the report that answers "does the maker machine want the same orders the live bot
actually rests?" during a shadow run. The tests build synthetic shadow logs in which a pretend live bot rests a
chosen order set, and check the report's verdicts and the YES-space comparison. Offline, no fixtures on disk.

## How to run

```
node --test "test/mm/parity/*.test.ts"      # under a second
node --test test/mm/parity/parity.test.ts
```

## Files

| File | What it is |
|---|---|
| `synth.ts` | Not a test. Builds a synthetic shadow log: a boot event (shadow profile v2), config documents, a timer every second, REST resyncs every 20 s whose open orders are "the live bot's" set (adopted by the machine in shadow mode), optionally replaced at given seconds. |
| `parity.test.ts` | The verdicts: identical books are all `same`; a one-tick bid difference is `close` with the difference measured; a missing side `differs` and names the side; a difference lasting under 5 s is `transient` and still counts as `same`; `compareSets` works in YES space with NO orders mirrored. |

## What the tool does (for context)

```
node src/mm/parity.ts <shadow event-log dir> [--every 10] [--from ISO] [--to ISO] [--json out.json]
```

It replays the shadow log through a fresh machine built from each `boot` event (as
`src/core/machines/maker.ts buildMaker` does). In shadow mode the machine adopts the account's orders, so for each
market it has two sets: what the quoter wanted (`machine.wanted`) and what rests (the live bot's adopted orders).
Every second it compares them for one-sided and dark seconds and difference episodes; every `--every` seconds it
samples sizes and worst lists. Differences get a named cause, first that applies: `transient`, `book_unknown`,
`machine_halted`, `live_replacing`, `refresh_timing`, `size_only`, `size_policy`, `unexplained` (`CAUSES` in
`src/mm/parity.ts`). It also counts the plan the machine would have sent if live; a perfect match is an empty plan.

## Invariants pinned

- Comparisons are in YES space: a SELL NO at `scale - p` equals a BID YES at `p` (`yesView` from
  `src/engine/orders.ts`). Never compare raw token sides.
- A short (< 5 s) difference is reported as `transient`, never hidden and never counted as a real mismatch.
- A missing side is always reported, with which side.

## How to extend

- A new cause: add it to `CAUSES` and the classifier in `src/mm/parity.ts`, then a test here with a `synth.ts`
  schedule that produces exactly that situation. Keep "first that applies" ordering explicit in the test name.
- A new shadow input (e.g. a feed): extend `synth.ts` so the boot event and documents still match what
  `src/mm/run.ts` logs; otherwise the replayed machine differs from the real one.

## When to use it

- Before switching a running bot over to a new maker: run the new one in shadow (executor `none`,
  `config/mm.shadow.json`) on the running one's account and documents (`MM_CONFIG_DIR`), then run this report on the
  shadow log. A perfect match means the switch changes nothing at the venue.
- Shadow needs read credentials of the account (PAT), never the signing key; do not put the key in the shadow
  process's environment. A shadow run against a real account is still an operation on that account: run it only
  when you mean to.

## Gotchas

- `synth.ts` resyncs every 20 s; real shadow runs see stream frames too. A cause that only appears with stream
  frames (e.g. `live_replacing` within a second) needs a hand-built event list, not just `synth.ts`.
- A log slice without its `boot` event cannot be replayed (replay refuses it loudly). Feed whole run
  directories.
- `--from` only limits what is measured: the log is still replayed from its start (the machine needs the boot event
  and the state before the window); `--to` stops reading.
