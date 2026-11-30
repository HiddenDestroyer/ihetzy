# src/cyc — the cycle maker (Up/Down cycle markets)

A small, standalone market maker for the venue's rolling Up/Down cycle markets (stocks, commodities and crypto
cycles of the configured lengths). It can run as its own process next to the rewards maker (`src/mm`) on the same account and shares
nothing with it but the venue. It is a direct REST + Pyth-relay loop: **it is not built on the event-log core
(`src/core`, `src/sm`) and its decisions cannot be replayed or simulated.**

## Files

| File | What it does |
|---|---|
| `model.ts` | Pure pricing and quote rules, no clock or network: `parseCycle` (venue row → `Cycle`), `eligible` (series rule), `Vol` (realized volatility per sqrt-second blended with a prior), `fair` (P(Up) = Φ(ln(S/ref) / (σ√t))), `ladder` (levels per side on a tick grid, half/safe distances, one-sided at lopsided fairs, 1-cent tail bid), `trim` (fit a cycle's remaining cost cap), `unsafe` (level too close to fair), `settle` (estimated result from the relay close). |
| `run.ts` | The process: `CycCfg` + `loadCfg` (validation and hard ceilings), `CycleMaker` (discovery, relay prices, books, account reads, placement batches, single cancels, renewals, day-loss accounting, state file, confirmed shutdown), `main()` with a fetch guard. |

## Entry points

```
node src/cyc/run.ts --config config/cyc.example.json              # dry: reads only, logs what it would quote
node src/cyc/run.ts --config <your live cyc config> --live        # real orders; needs "executor": "live" in the config too
```

Live needs both `"executor": "live"` in the config and `--live`. Dry mode still reads the venue with whatever
credentials are in the environment. Environment:

- venue credentials (names read via `venueEnv` in `src/mm/run.ts`: `AGARA_VENUE`, `AGARA_PAT`, `AGARA_PRIVATE_KEY`,
  `AGARA_DEPOSIT_WALLET`, `AGARA_ORDER_ROUTE`);
- `CYC_STATE_DIR` (state; falls back to the config's `stateDir`), `CYC_MM_STATE_DIR` (rewards maker state: its `KILL`
  file and open loss-stop latch also stop this process), `CYC_MM_CONFIG_DIR` (rewards maker `markets.json`: those
  conditions are never treated as cycles).

State: `<stateDir>/cyc-state.json` (UTC-day result, latched cycles, last volatility). `touch <stateDir>/KILL`
pulls all quotes while the process keeps running. Exit codes: 0 confirmed flat on shutdown, 2 config/credentials,
4 shutdown not confirmed (orders still expire by themselves within `gtdSeconds`).

## Invariants

- Never cancel-all, merge or anything else: the fetch guard allows only reads, single `DELETE` cancels and (live)
  placements, and no redirects. The rewards maker restarts with cancel-all; this process must never do that to it.
- Every order is a post-only BUY with a GTD expiry (`gtdSeconds`, a few minutes) and is renewed before it expires, so a dead process
  leaves the book on its own. A "bid" is a BUY of Up; an "ask" at `a` is a BUY of Down at `100 - a`.
- Prices are whole cents (ticks) within `quote.minTick..maxTick`; shares are whole numbers.
- A level closer to fair than the safe distance is cancelled immediately; new levels go out at most one batch per
  `batchMs` (≤ 32 orders), leaving most of the shared placement allowance to the rewards maker.
- Per-token cost cap (`limits.cycleSideCap`) counts held cost + resting + orders not confirmed gone + orders that
  vanished without a confirmed cancel (reserved 40 s) + the batch being sent. 0/absent: first fill stops the cycle.
- The day loss stop (`limits.dayLossStop`, UTC day) is sticky for the rest of the day; an unreadable state file
  refuses to quote; a failed state write stops placing.
- `loadCfg` has hard ceilings a config edit cannot raise: side 10 USD, 40 shares a side, day stop 50, open cost 100,
  resting 200, 40 markets, `cycleSideCap` 20, `batchMax` 32, `cutoffMs` ≥ 45 s, `gtdSeconds` ≥ 60.
- Markets where others rest `foreignShares` on both sides are left alone for `foreignHoldMs`; never adopts others' orders.

## How to extend

- Change pricing/ladder: `model.ts` only, then add cases to `test/cyc/model.test.ts` (it pins half/safe distances
  for every fair and time left, one-sided cut-offs, extreme-odds tails, `trim`).
- Add a series or change eligibility: the config `rule` (`cryptoCycleSeconds`, `excludeSeries`) and `eligible()`.
- New config field: add to `CycCfg`, validate in `loadCfg`, document in the config's `_doc`, extend the `loadCfg` test.
- Anything bigger (replay, simulation, shared pacing): port it onto the core as a strategy under `src/sm` rather than
  growing `run.ts`.

## Gotchas

- The per-token cap must count everything that can still become a position, not only the wanted ladder: counting
  only the ladder let one token cost far more than the cap after fills.
- Extreme odds (fair near 0 or 100): a plain price limit leaves no offer on the likely outcome, so the Up bid may go
  up to `maxTick` and a 1-cent Down bid stands as the Up offer (skipped once a token has cost 0.50 USD).
- Known and left: a renewal rests beside the order it replaces for under a second (a side can briefly cost up to 2×);
  request pacing is its own (no shared pacer with the rewards maker); results are estimated from the relay price, not
  the venue's payout; a position read more than 40 s late can still under-count.
- A rewards-maker restart that cancels everything on the account also removes this process's orders; it re-lays its
  levels on the next tick.
- The rewards maker logs `frame_for_unmanaged_token` once per cycle token: expected.

## Agara-specific and unfinished

- Entirely Agara-specific (cycle market rows, `display.series_slug`, the venue's Pyth relay symbols, GTD/post-only).
- Not on the event-log core: no replay, no simulator, no differential tests; only the pure model is unit-tested.
- No alerting exists for this process. Treat it as a working prototype, not a template.
