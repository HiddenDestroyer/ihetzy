# test/mm: tests of the maker on the event-log core

Tests for `src/mm/` (machine, state, plan, group rules, documents, merges) at this level, and for the live edge,
the parity report and the simulator in the subfolders. Everything runs offline: synthetic event sequences, an
in-test edge, fake venues, fake fetch and fake WebSockets. No network, no credentials (public test keys only).

## How to run

```
node --test "test/mm/**/*.test.ts"          # everything under test/mm (about 40 s)
node --test "test/mm/*.test.ts"             # this folder only
node --test test/mm/machine.test.ts         # one file
npm test                                    # the whole repo
```

One test in `edge/` compares the boot event's code version with `git rev-parse`; it needs a git checkout with at
least one commit (see `edge/README.md`).

## Files in this folder

| File | What it pins |
|---|---|
| `helpers.ts` | Not a test. Documents (maker, fairs, markets), frame builders, and a minimal in-test edge that plays the venue like `PaperVenue` (orders rest locally, post-only checked against the foreign book) and turns actions into the `ctl` results, book snapshots and account frames the live process would log. Use it for new scenario tests. |
| `machine.test.ts` | Scenario tests of `MakerMachine`: boot cancel-all, quoting two-sided, make-before-break replacement, fills, cooldowns, modes, guard, loss stop. |
| `state.test.ts` | `MakerState` decoder: fill before placement reply, accept with pre-fill size, stale REST never resurrects a stream-closed order, REST-lag absence rule, adoption, book snapshots/deltas/gaps, account stream up/resync, rejections, maker document reload never changes the realized-loss stop, fairs whole-file validation, `paper-acct` read like `agara-acct`. |
| `plan.test.ts` | `planMarket()` and the make-before-break sequence built on it. |
| `determinism.test.ts` | Same events twice, and through the replay factory from the boot event, give identical actions and notes; `src/core/replay.ts` finds no mismatch. |
| `differential.test.ts` | The legacy `Engine` (with `PaperVenue`, fake clock) and `MakerMachine` on the same seeded scenarios end with identical resting orders, ladder on and off. Fails if the machine drifts from `src/engine/engine.ts`. |
| `property-identity.test.ts` | Randomized property test (seeded schedules with delayed, reordered, duplicated replies, frames and reads) of the order-identity invariants I1-I6: one venue id per order, every resting venue order represented once, reserved >= resting, no resting order closed, per-side dollars <= cap + one minimum piece, reserved shares never sold. `MM_PROPERTY_SEEDS` sets the number of schedules. |
| `group.test.ts` | `src/mm/group.ts`: pure parts; machine with keys absent (unchanged), `groupScenario` on an exclusive event, `groupAlloc` stable split independent of quoting order. |
| `group-obligations.test.ts` | With `groupScenario`, an exclusive event's joint obligations stay within `groupCap` + ladder allowances through a reprice. |
| `group-event-bound.test.ts` | Event bound with the never-dark spare (two minimum pieces at 99c per member); a removed member keeps counting while its orders or position remain. |
| `merge.test.ts` | Automatic YES+NO merges: when to merge and not, reserved shares, shares locked by SELLs, both sides quoted throughout, failures and lost replies, P&L-checkpoint grace, determinism, and no `merge` key = byte-identical output. |
| `held-exempt.test.ts` | A `held_exempt` market's position does not pin a side, shrink quotes or switch to minimum-only; `manual_position` shares are never offered. |
| `manual-reservation.test.ts` | A `manual_position` reservation survives malformed, contradictory and removal documents; with `cost_yes` / `cost_no` stated, the maker's cost is not blended with the reserved shares' cost. |
| `markets-document.test.ts` | A stated reserved cost cannot change without an explicit release; a refused row is never managed; a removed row stops quoting at once. The header lists two known gaps. |
| `fairs-file.test.ts` | The repo's own `config/fairs.json` passes the machine's whole-file check (a refused file would start with no fairs); the 7-day limit for reviewed rows. |
| `safety-regressions.test.ts` | Fair dates need an offset (same result in every timezone); trades-channel frames never touch books; REST books; removed markets keep their accounting identity; one identity through a cancel race; operation deadlines; deferred tails re-checked when they go; aggregate side cap in the plan; bounded tables over a long run. |
| `deadlines-and-books.test.ts` | The pending deadline starts recovery but proves nothing; deferred tails under a changed policy; REST books across stream gaps; exempt held markets; deadline settlement; stale account snapshots; token remaps; a replay without its boot event is refused. |
| `unresolved-orders.test.ts` | Unresolved placements against the side cap; an unanswered placement is held until a reply, a refusal or its expiry; same-price rows and replies stay separate orders; account-read request watermarks (duplicate, forward-clock, non-finite). |
| `identity-gating.test.ts` | Identity across delayed cancel results, provisional rows and price matches; no market is eligible without an accepted markets document; a refused replacement document keeps the last accepted one (built as the live process builds the adapter). |
| `execution-identity.test.ts` | One execution (order id, fill id) applied once; an order dropped after two mature absent reads is tombstoned. |
| `venue-neutral.test.ts` | The maker reaches the venue only through the venue boundary (`src/venue-api`): the default and an explicit `agara` give identical output; a test-only plain-text frame format, translated frame by frame from Agara logs, drives the machine, replay, simulator, `RecordedBooks` and paper executor to the same actions, fills and reports. This keeps Agara wire details out of `src/mm`. |

## Subfolders

| Folder | What it covers |
|---|---|
| `edge/` | The live process `src/mm/run.ts`, executors, fetch guard, secrets, sockets, and the example start wrapper and unit in `infra/`, against fakes. |
| `parity/` | `src/mm/parity.ts` on synthetic shadow logs. |
| `sim/` | `src/mm/sim.ts` and `src/mm/simlib/` on synthetic logs and anonymized real venue frames. |

## Invariants these tests guard (do not weaken an assertion to make a change pass)

- Determinism and replay with 0 mismatches.
- Order identity and lifecycle: only a reply binds `cid` to `oid`; an unanswered placement stays reserved; only a
  stream cancel or two mature absent reads close an order.
- Both sides quoted through every replacement; make-before-break.
- Realized-loss stop fixed at first document and sticky.
- Reserved shares (`manual_position`, `held_exempt`) are never sold.

## How to add a test

- New machine behaviour: a scenario in `machine.test.ts` style using `helpers.ts`; if it touches order identity,
  extend the generator in `property-identity.test.ts`.
- New maker document key: acceptance and reload in `state.test.ts`; behaviour in a scenario test; check the key's
  absence leaves output byte-identical (pattern in `merge.test.ts`).
- A bug fix: a test named after what it pins, in the file whose topic fits (or a new descriptively named file).
- Anything the edge does: `test/mm/edge/`.

## Legacy

- `differential.test.ts` keeps the legacy `src/engine/engine.ts` alive as a reference. If the engine is deleted,
  this test goes with it; until then a change to shared maths in `src/engine/` must keep both in step.
