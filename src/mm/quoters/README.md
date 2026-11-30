# src/mm/quoters: maker profiles (what makes one maker different)

A maker on the core differs from another only in its `MakerProfile` (`src/mm/types.ts`): its quoters, its fair
model, optional extra feeds and documents, and which part of a position is its own. Everything else (state, plan,
gate, live process, replay, simulator) is shared. This folder holds the one profile that exists, `v2`.

## Files

| File | What it does |
|---|---|
| `v2.ts` | `V2_PROFILE` = `{ name: 'v2', quoters: [v2Quoter], fairs: reviewedFairs, ownPosition, marketsDocRequired: true }`. `v2Quoter.quote()` calls `buildLevels` from `src/engine/quote.ts` unchanged with the maker document's `quote` params. `reviewedFairs` reads the `fairs` document (parsed once per accepted copy). `ownPosition()` removes reserved (manually held) shares (`manual_position`, `held_exempt` on a row of the `markets` document). `QuoteInputX` adds `ladderScale` and per-side group room. |

## Entry points and how a profile is used

- Registered by name in `PROFILES` in `src/core/machines/maker.ts` (`{ v2: V2_PROFILE }`).
- Selected by `"profile": "v2"` in an mm config (for example `config/mm.shadow.json`, `config/mm.paper.json`).
- `src/mm/run.ts` loads it by name at start; replay rebuilds it from the `boot` event:
  `node src/core/replay.ts <event-log dir> --machine src/core/machines/maker.ts`.
- The simulator uses the same registry: `node src/mm/sim.ts <event-log dir> --config config/mm.shadow.json`.

## Profile hooks (from `MakerProfile` in `src/mm/types.ts`)

| Hook | Purpose |
|---|---|
| `name` | Profile name; also the cid prefix of its orders. |
| `quoters` | `Quoter[]`; each `owns(market, view)` and `quote(QuoteInput) -> QuoteOutput` (levels per side). `v2Quoter` owns every static market and no Up/Down cycle. |
| `fairs` | `FairModel.fair(market, now, view)` -> `Fair` or null. |
| `feeds` | `{ pyth, bybit, stocks }`: extra connections the live process opens and logs (then readable via `view.px()` / `view.quote()`). |
| `docs` | Extra config file names pushed on `ctl` besides maker / fairs / markets. |
| `cycleSeries` | Rolling Up/Down series to follow as markets (`MmMarket.cycle`). |
| `ownPosition` | The maker's own part of a position (what it sizes, caps, marks and may sell); the rest is reserved for the operator. |
| `validators` | Per-document validation at acceptance; throw to refuse the whole document. |
| `marketsDocRequired` | Quote nothing until a `markets` document is accepted. `v2` sets it. |

## Invariants

- A quoter is pure: it reads only its `QuoteInput` and `view` (no clock, files, network). Its config arrives through
  `view.doc(...)` documents that were logged on `ctl`.
- A quoter prices against `foreign` (the book without our own orders): never chase our own quotes.
- Reserved shares are never sold and never count against a cap. A reservation cannot shrink or vanish by
  a reload; a removed row keeps it for the life of the process (`acceptMarkets` in `src/mm/docs.ts`).
- Fair rows with dates must carry an offset (`Z` or `+hh:mm`); a dated review is valid for at most 7 days
  (`FAIR_MAX_VALIDITY_MS`), fixed-policy rows longer. A fair past its deadline still quotes (smaller), never darkens.
- Quoting must produce both sides; the machine's gate and plan keep a side from going dark, but a quoter that
  returns one side on purpose loses LP rewards (they need two-sided quotes).

## How to extend

1. **Change the v2 quoting:** the maths is in `src/engine/quote.ts` (`buildLevels`, `lpWeight`, `lpCombine`) and
   `src/engine/orders.ts` (`levelsToOrders`, `plan`). Changing them also changes the legacy engine. Pin the change in
   `test/engine/ladder.test.ts` / `test/engine/anchor.test.ts` and in `test/mm/machine.test.ts`; then run the simulator
   on a recorded log with and without the change (`--set quote.<key>=<value>`) to compare reward and fills.
2. **New profile:** create `src/mm/quoters/<name>.ts` exporting a `MakerProfile`; add it to `PROFILES` in
   `src/core/machines/maker.ts` (and `PROFILES` in `src/mm/run.ts`); add `config/mm.<name>.json` with `"profile": "<name>"`; add scenario tests modelled
   on `test/mm/machine.test.ts` and a determinism test like `test/mm/determinism.test.ts`.
3. **New fair source:** implement `FairModel`; if it needs a document, add it to `docs` and a validator; if it needs
   a live feed, set `feeds` so the data is in the log (otherwise replay breaks).
4. **New market family with its own pricing:** a second quoter whose `owns()` claims those markets; keep `v2Quoter`
   from also claiming them.

## Gotchas

- `v2Quoter.owns()` cannot read the markets document (no view at that call site), so it simply refuses cycles; see
  the note in `v2.ts` and `types.ts`.
- `ownPosition` falls back to a strict parse of the raw `markets` document when the view has no accepted copy
  (tests only); an unusable document means no reservation.
- Cost basis: when a row states `cost_yes` / `cost_no`, the maker's cost is the position's cost minus the reserved
  shares' cost; otherwise pro-rata. Known limitation: an account read's aggregate average cost can replace the
  maker-only basis.

## Agara-specific / legacy / unfinished

- The reward model inside `buildLevels` is Agara's LP scoring; the reviewed-fair workflow (`config/fairs.json`,
  refreshed by `src/ops/apply-fairs.ts`) is a manual process: a person reviews and dates each fair.
- `v2` is the only profile.
- The quoting maths lives in `src/engine/`; it was never moved under `src/mm/`.
