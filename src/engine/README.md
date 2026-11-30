# src/engine

The maker's quoting domain: YES-space types, the pure quoting function, order planning and risk arithmetic, plus an
older timer-driven `Engine` loop and an in-memory paper venue. Half of this folder is load-bearing: the maker on the
state-machine core (`src/mm`) imports `quote.ts`, `orders.ts`, `risk.ts` and `types.ts` unchanged. The other half
(`engine.ts`, `paper.ts`) is the legacy loop that `src/mm/machine.ts` was ported from, kept only as a reference:
the engine tests and the differential test in `test/mm/differential.test.ts` compare against it. It has no CLI and
cannot reach a venue in this repository (its process wrapper was removed).

## Files

| File | Status | What it does |
|---|---|---|
| `types.ts` | used by `src/mm`, `src/venue`, `src/strategy` | Domain model: `Market` (ticks, `priceScale`, `minTick`/`maxTick`, `sizeStep`, `minNotional`, `groupId`, `closeAt`, `lp` terms), `Level` (YES-space bid/ask), `NewOrder`/`LiveOrder`, `Position` (`unknownCost` flag), `Book`, `AccountEvent`, `PlaceResult` (`uncertain`), the `Venue` interface and `Fair`/`FairSource`. |
| `quote.ts` | used by `src/mm/quoters/v2.ts`, `src/mm/simlib/yes.ts` | `buildLevels(market, fair, foreignBook, position, ctx, params)`: two-sided reward-band quotes (minimum pair, growth sized to a target LP share, held-exposure graduation and pinning, optional ladder). Also `lpWeight`, `lpCombine` (the venue's LP scoring formulas). |
| `orders.ts` | used by `src/mm/plan.ts`, `src/mm/machine.ts` | `levelsToOrders` (YES levels to wire orders; sells held inventory first, bumps cheap buys to min notional), `yesView` (which YES side/price an order rests on), `plan` (diff desired vs live by `(token, side, price)`, keep-band 0.7x-1.3x, bounded make-before-break). |
| `risk.ts` | used by `src/mm/machine.ts`, `src/mm/types.ts` | `heldExposure` (worst-case settlement loss), `netYes`, `markToFair`, `Limits`, `Mode` (`normal`/`minimum_only`/`stopped`), `sampleMode`. |
| `engine.ts` | legacy | `Engine`: the older maker loop (timers for refresh, REST resync, discovery, heartbeat; portfolio throttle; fill cooldowns; blind-account cancel; realized stop). Only tests run it; `src/mm/docs.ts` imports its `EngineConfig` type because the maker document (`maker.json`) still has that shape. |
| `paper.ts` | legacy (tests only) | `PaperVenue`: in-memory `Venue` that enforces post-only against an injected foreign book. Used by the engine and differential tests. |

## Entry points

There is no CLI in this folder. Build new work on `src/mm` (see `src/mm/README.md`).

Library use (what a new quoter does):

```ts
import { buildLevels } from '../engine/quote.ts';
import { levelsToOrders, plan } from '../engine/orders.ts';
const q = buildLevels(market, fair, foreignBook, pos, ctx, params); // q.levels, q.worst, q.need, q.info
const desired = levelsToOrders(market, q.levels, pos);
const { placeFirst, cancel, placeAfter } = plan(market, desired, liveOrders, { sideCap, minShares });
```

Tests: `node --test "test/engine/*.test.ts"` (`engine`, `anchor`, `ladder`, `group-sides`).

## Invariants (do not break)

- Prices are integer ticks in the token's own price space (`priceScale` ticks = $1), sizes are shares. YES-space:
  a bid is "get longer YES", served as SELL NO (held NO first) then BUY YES; an ask as SELL YES then BUY NO at
  `priceScale - p`.
- Both sides are always quoted. A side that must not grow shrinks to the minimum, then is pinned at `minTick`/`maxTick`;
  it is never withdrawn (`buildLevels` rule 2). Only `mode === "stopped"` returns no levels.
- The minimum pair is `max(10, lp.minShares)` and may sit at most `minPairMaxThroughTicks` through fair; growth never
  goes beyond `relaxTicks` through a fresh fair and gets no relax on a stale fair.
- Quotes never cross the foreign top (post-only); `foreign` must be the book WITHOUT our own orders.
- Only foreign levels of at least the minimum size anchor our price: a few shares far from fair must not drag the
  quote (`test/engine/anchor.test.ts`).
- Without a fair, quote only when the foreign book is two-sided with at least minimum size on both tops.
- The ladder (`ladderLevels > 0`) never changes the pair; with it unset the output is byte-identical (`ladder.test.ts`).
- `plan`: a new order that crosses one of our dying orders, or a SELL whose shares an old SELL still locks, waits for
  the cancel; otherwise make-before-break only while old + new fit `sideCap`.
- `sampleMode`: the realized-loss stop wins over everything. In `engine.ts` it is sticky for the process
  (`onStopped` fires once); the debounce (3 samples) applies only to normal <-> minimum_only.
- Unknown-cost positions are left out of `markToFair` but counted at $1/share in held exposure.

## How to extend

- Change quoting for the maker: edit `quote.ts` (and `QuoteParams` there), then run `test/engine` and `test/mm`
  (the v2 quoter in `src/mm/quoters/v2.ts` and the simulator in `src/mm/simlib/yes.ts` depend on it). Add a case to
  `test/engine/engine.test.ts` or a new `test/engine/<topic>.test.ts`. Any new parameter must be optional with a
  default that gives byte-identical output, as the ladder and per-side group room did (`group-sides.test.ts`).
- Add a market family: `Market.family` is a free string; family-specific behaviour lives in config and the quoter
  (`src/mm`), not here. Nothing in this folder switches on family.
- New risk rule: add it to `risk.ts` as a pure function and wire it in `src/mm/machine.ts`, not in `engine.ts`.
- Do not add features to `engine.ts`.

## Gotchas

- Bugs fixed in the legacy loop, each with a regression test in `engine.test.ts`: over-commit on the first tick
  (`growthScale` starts at 0), duplicate placements from REST lag (an order is forgotten only after two mature absent
  snapshots), inventory invisible at boot, an unbounded minimum pair, a stop confirmed while a placement was still in
  flight, phantom orders from a fill that arrived before the placement reply.
- `levelsToOrders` silently drops a rung under the venue minimum notional ($0.10) unless the size bump covers it.
- `engine.ts` cancels all on start and stop, account-wide: on an account shared with another bot it also cancels
  that bot's orders.

## Agara-specific and legacy

- `lpWeight`/`lpCombine` encode Agara's reward formula: quadratic weight inside `maxSpreadTicks`,
  two-sided min or a third of the larger side inside 10c-90c. Another venue needs its own scorer.
- `engine.ts` and `paper.ts` are the legacy loop. They are not on the event-log core and cannot be
  replayed. Restart recovery there is cancel-all and rebuild.
- `Venue` in `types.ts` is the legacy loop's interface; `src/mm` talks to the venue through `src/mm/exec.ts`.
