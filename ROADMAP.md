# Roadmap

Known gaps, ordered by value. None of them is hidden: the code works as described in the READMEs, and these are
the places where it is weaker than it should be. Contributions are welcome; open an issue first for anything large.

## Venue boundary

- [ ] Put the cycle maker (`src/cyc`) on the venue registry. The maker (`src/mm`) reads frames through
      `VenueAdapter.maker` but chooses GTD from the market's close time whatever the venue's `tifs`
      (`src/mm/machine.ts` `placeAction`); `mid-printer` takes its venue from `cfg.mm.venue` only.
- [ ] Strategies hard-code Agara details: `vol-edge`, `reversal`, the lead strategies (Pyth and Agara symbols),
      0.01-share size flooring; the trader runs only strategies in `makeStrategy` / `STRATEGY_DEFAULTS`.
- [ ] `src/sim/run.ts`: a trader-shaped `--config` sets `sim.consume: undefined`, which overrides the venue's
      `simDefaults().consume`. `examples/simulate.ts` has no venue option.
- [ ] Rename the feed slots in the `Update` union (`agara`, `pyth`, `bybit`) to roles (`venue`, `settlement`,
      `lead`) and remove the special case for slot `agara` (`src/sm/state.ts`, `src/sim/sim.ts`).
- [ ] Move the remaining Agara wire details out of shared files: order hash, `AGARA` filters, URL classification
      (`src/sm/state.ts`, `src/sm/acct.ts`).
- [ ] Agara market halt and resume frames produce no update; the taker never learns of a halt.

## Simulator honesty

- [ ] `src/sim/score.ts` drops the hold, fee, reaction and transport settings that `src/sim/sim.ts` supports. One
      shared simulator config, read by both.
- [ ] Taker simulator: subtract our own live fills from the recorded book (it is short on windows where we traded),
      and add a queue model for resting orders.
- [ ] Calibration as a tool: one command that takes a live log, simulates it, and reports fill agreement per market
      family.
- [ ] A reacting-counterparty option for the maker simulator. A recorded counterparty cannot react to your quotes;
      a live one can (for example by copying your price).
- [ ] Record every simulation run with its config hash, date range and result, so the number of trials behind a
      "winning" variant is known.

## Recording and feeds

- [ ] Fixed-window segment files with an index, where a file never claims time it does not cover.
- [ ] Record the venue's own timestamp next to our receive time wherever the venue sends one.
- [ ] Sequence-continuity check in the decoders; a jump is a gap.
- [ ] Explicit feed validity (seeded, stale, gapped, crossed) with a stated order policy for each.
- [ ] Durable storage for recordings that does not depend on copying from a small rolling buffer.

## Live engine

- [ ] Put the cycle maker (`src/cyc`) on the event-log core so it can be replayed and share risk.
- [ ] Restart recovery without cancel-all: carry order state across a restart (each restart leaves the book
      without quotes for tens of seconds).
- [ ] A durable fill ledger of our own; today cost basis comes from the venue's blended average.
- [ ] Reject policy by kind (hold an identical order, block a side, stop on a run of unexpected rejects).
- [ ] Seeded fault-injection tests of the live loops (drops, delays, duplicated fills, restarts).
- [ ] Split `src/mm/machine.ts` and `src/mm/state.ts` (about 900 lines each) along the order-identity state
      machine, and write that state machine down as a table.

## Operations

- [ ] Health checks and alerting for a running maker (two-sided quotes, reward-band coverage, stale fairs). The
      harness ships the building blocks (`src/ops`, the dashboard, heartbeat files) but no alerting.
- [ ] Fair-value supply: reviewed fairs expire after 7 days by design; a scheduled refresh with an alert on expiry.
- [ ] Dashboard: queue position view, per-market reward-band view, alerts.
- [ ] Remove the legacy maker loop (`src/engine/engine.ts`, `src/engine/paper.ts`) once the differential tests no longer need it as a reference.
- [ ] Rename the maker profile `v2` (`src/mm/quoters/v2.ts`) to a descriptive name.
