# test/engine

Tests for `src/engine`: the pure quoting function (`quote.ts`), order maths (`orders.ts`), risk samples (`risk.ts`)
and the legacy `Engine` loop running against `PaperVenue`. The pure-function tests protect the maker on the core,
because `src/mm` imports `quote.ts`, `orders.ts` and `risk.ts` unchanged. The `Engine` tests pin regressions of the
legacy loop, which `test/mm/differential.test.ts` still uses as a reference.

## Run

```
node --test "test/engine/*.test.ts"          # about 1 s, no network
node --test test/engine/ladder.test.ts       # one file
npm test                                     # whole repo (test/**/*.test.ts and src/**/*.test.ts)
```

Quote the glob: `node --test test/engine/` (a bare directory) fails on Node 25 because it tries to load the directory
as a module.

## Files

| File | What it pins |
|---|---|
| `engine.test.ts` | LP weight table; empty-book pair one tick each side of fair; contested market improves a wide inside and sizes for the target LP share (80 % in the test); growth only on the right side of fair, minimum pair at most `minPairMaxThroughTicks` (4 in the test) through; a 1-share bait cannot drag the pair; group room caps worst case; never crosses the foreign book; dollar cap per side; held exposure shrinks then pins a side, never one-sided; minimum-only and stale fair keep two sides; portfolio throttle scales growth never the minimum; asks sell held YES first then BUY NO at the complement; `plan` keeps unchanged orders, places first only when it fits, sends a minimum piece first for big replacements, holds a SELL while the old SELL locks shares; `sampleMode`. Engine with `PaperVenue`: two-sided on every market, reacts to fills, cancels all on stop; expired fair stays two-sided; first tick never over-commits; lagging REST does not drop live orders or duplicate; positions visible on first tick; fill before place reply leaves no phantom; stop waits for in-flight placement; realized-loss stop cancels all and places nothing more. |
| `ladder.test.ts` | Optional ladder: off gives byte-identical quotes; on never changes the pair and keeps rungs strictly behind it on the grid; rung sizes inside vs outside the reward band; LP share counts in-band rungs; caps drop outermost rungs first; pinned side gets no rungs; none in minimum-only or without fair; `worst`/`need` include rungs; inventory backs best rungs first; a one-tick pair move touches at most two orders per side; engine funds rungs only after every market reports; a sibling's rungs never shrink a pair through group room. |
| `group-sides.test.ts` | Per-side group room (`groupRoomBid`/`groupRoomAsk`, set by `src/mm/group.ts`): unset or equal to `groupRoom` gives today's result exactly; `core` reports loss per resolution; each side capped by its own room; a negative side room is not raised to zero; a cheap bucket's ask side gets more size with its own room. |
| `anchor.test.ts` | A foreign level below the reward minimum size does not anchor the pair (without the rule a 3-share foreign bid far under fair held our bid 11c under fair); a minimum-size level is still joined; a small level still bounds post-only prices; a held NO position with the same book quotes two-sided near fair. |

## Fixtures and conventions

- No shared helper module: each file builds its own `Market` (100 ticks per $1, `minTick` 1, `maxTick` 99, LP terms
  of 10 shares and a few ticks of max spread), `Fair`, foreign `Book` and `QuoteCtx`/`QuoteParams` at the top.
  Copy those when adding a file rather than importing from another test.
- Engine tests drive `Engine` with `PaperVenue` and a config whose timers are effectively off (`refreshMs: 1e9` etc.,
  short `restLagMs`/`stopConfirmGapMs`); they step it through `start`, `requoteAll`, `resync`, `coverage` and `stop`,
  waiting 20 ms (`settle()`) for async work. `log.setSink(() => {})` silences logging.
- Prices in assertions are ticks (cents); sizes are shares; dollar figures are USD.

## What these tests do not cover

- The core maker's planner and state (`src/mm/plan.ts`, `state.ts`, `machine.ts`): see `test/mm`.
- Venue behaviour (REST lag, uncertain placements, pacing): see `test/exchange` and `test/mm/edge`.
- `test/mm/differential.test.ts` runs the old `Engine` and the core maker side by side on the same inputs; if you
  change `quote.ts` or `orders.ts`, run it too.

## Invariants these tests guard

- Both sides always quoted; a constrained side is pinned at 1c/99c, not withdrawn.
- Post-only: our quotes never cross the foreign top; the foreign book excludes our own orders.
- Minimum pair bounded through fair; growth only within `relaxTicks` of a fresh fair.
- New optional parameters (ladder, per-side room) are byte-identical when unset.
- Make-before-break never doubles a side's exposure.
- The realized-loss stop is final for the process.

## Adding tests

- A quoting change: add a case with a hand-built `Market`, `Fair`, foreign `Book` and `QuoteCtx` (copy the fixtures at
  the top of `engine.test.ts` or `anchor.test.ts`). Name the test after the rule it pins.
- A bug seen live: write a dedicated file like `anchor.test.ts` with the book shape that caused it, and name the test
  after the rule, not the date.
- Also run `node --test "test/mm/*.test.ts"`, since the core maker's quoter and simulator use the same functions.
- Do not add new behaviour tests for `Engine`; it is legacy. Put them on `src/mm` in `test/mm`.
