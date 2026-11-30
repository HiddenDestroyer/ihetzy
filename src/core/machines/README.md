# src/core/machines: machine factories for capture, trading and replay

Each module here is a thin `Machine` (`src/core/events.ts`) that the capture loop, the trader and
`src/core/replay.ts` can load by path. The two trading wrappers rebuild their inner machine from the
`boot` event's own config, so a log alone is enough to reproduce exactly the machine that ran. Each also
prints one text line per decision so two runs can be compared byte for byte.

## Files

| File | What it does |
|---|---|
| `mid-printer.ts` | `MidPrinter`: the reference machine for capture/replay determinism. Keeps the Agara books it subscribed to and, on every `timer`, prints `<event time> <token> <bid> <ask> <mid>` per followed token. Emits no actions. Default machine of `capture.ts` and `replay.ts`. |
| `trader.ts` | `TraderMachine`: on each `boot` builds a fresh `TradingMachine` (`src/sm/machine.ts`) from `cfg.trader` (strategy or strategies, risk, state, cid prefix), the latched halt, prior realized P&L and high-water mark, restored positions and vol-edge restart history. Prints `place` / `cancel` / `halted` lines. Exports `StrategySpec`, `TraderBootCfg`, `strategiesOf`, `buildMachine`. |
| `maker.ts` | `MakerReplay`: on each `boot` builds a `MakerMachine` (`src/mm/machine.ts`) from `cfg.mm` (profile name, cid prefix, shadow flag, latched halt). `PROFILES` maps profile names to `MakerProfile` objects (`v2` only). Prints actions, operator notes and halts. Exports `buildMaker`, `actionLine`, `MakerBootCfg`. |

Every module's default export is the factory `(out: (line: string) => void) => Machine` that `loadMachine`
in `src/core/replay.ts` expects.

## Entry points

```bash
# a trader log (paper or live) through the trader's own machine; non-zero exit on any mismatch
node src/core/replay.ts <trader log dir> --machine src/core/machines/trader.ts --out /tmp/replay.txt

# a maker log through the maker's machine
node src/core/replay.ts <maker log dir> --machine src/core/machines/maker.ts

# capture with the default MidPrinter, or with any of these
CAPTURE_MACHINE=src/core/machines/trader.ts node src/core/capture.ts   # only meaningful with a trader boot cfg
```

`src/sim/score.ts` also drives `TraderMachine` directly (it imports `strategiesOf` and `TraderBootCfg`).

## Invariants (never break)

1. **Everything the machine needs is in the boot event.** Do not read config files, the clock or the environment
   in a factory. `buildMachine` takes the boot time `e.t` as `now` (vol-edge uses it to skip cycles that started
   before the boot).
2. **A new boot starts a new machine.** One log directory can hold several sessions; each boot resets state.
3. **The printed line format is a test fixture.** `test/core/replay.test.ts` compares live output with replay
   output byte for byte; changing the format is fine only if both sides change together.
4. **Vol-edge history is a cache.** A saved history that does not restore means a cold vol-edge, never a machine that
   fails to boot (`test/core/trader-warm.test.ts`).

## How to extend

- **A machine for a new strategy family** (not a `TradingMachine` strategy): add a module here with a boot config
  key of its own (`cfg.<name>`), build the inner machine in `update` on `boot`, and print one line per action. Add a
  capture/replay round trip to `test/core/replay.test.ts`.
- **A new maker profile**: add it to `PROFILES` in `maker.ts`, once. The profile itself lives in `src/mm/quoters/`
  (documented by `src/mm/README.md`).
- **A new trading strategy**: nothing to do here. Register it in `src/sm/strategy/index.ts`; `buildMachine` builds
  any registered name.

## Gotchas

- `TraderMachine` returns no actions for events before the first `boot` (it does not throw there, because the live
  trader drives the same class), but its `finish()` throws when the input had no boot or had events before it, so a
  replay of an empty directory or a bootless `--from` slice fails instead of reporting 0 mismatches (`MakerReplay`
  throws at the first such event). Replay a run directory from its start.
- Older logs lack `priorPeakUsd`; `buildMachine` then uses `priorRealizedUsd` as the high-water mark.
- `vol-edge` restart history in the boot event is what makes a warm restart replay exactly; it is logged for that
  reason, not for the live machine.

## Agara-specific or unfinished

- `MidPrinter` reads frames through the venue's maker section (`makerVenue`), chosen by the boot event's `cfg.mm.venue`
  (default Agara). It follows only tokens named in our own `out` subscribe frames, and the capture CLI's boot event
  names the venue as `cfg.venue`, not `cfg.mm.venue`: on a capture of another registered venue whose recorder sends
  no subscribe frames it prints nothing.
- `TraderMachine` builds a `TradingMachine` for the boot event's `trader.venue` (absent: Agara), so a trader log of
  any registered venue replays. A capture with no trader boot event goes through `src/sim/run.ts` instead.
- `maker.ts` knows only the `v2` profile.
