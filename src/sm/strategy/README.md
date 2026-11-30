# src/sm/strategy: taker strategies (machine 2)

A strategy reads `State` and says which orders it wants to exist right now; `reconcile.ts` turns that into
place / cancel actions and the risk gate in `machine.ts` has the last word. Strategies are pure and
deterministic, so the same object runs live, in replay and in the simulator. The strategies here are example
rules with pinned default configs (`*_FROZEN`, `*_DEFAULTS`, `STALE_QUOTE_CAPPED`, `LEAD_PRESETS`). The defaults
are examples, not recommendations: nothing in this folder claims that a rule makes money. Changing a default
changes the rule, so treat it as a new rule and test it again.

## Contract (`types.ts`)

```ts
interface Wanted { cond; token; side; price /* integer cents on Agara, token's own space */; size /* shares, 0.01 step */; tif; tag /* "<strategy>:<reason>" */; meta? }
interface Strategy {
  name: string;
  before?(st, t): void;          // before an update at time t is applied
  after?(st, u): void;           // after it is applied (including our own {u:'sent'})
  desired(st, now, u): Wanted[]; // orders wanted now
  candidates?(st, now): {...}[]; // likely next orders; the live Agara edge pre-signs them; never logged, never decisions
  finished?(st): boolean;        // true = will never order again (the trader can exit)
}
```
`floor2` rounds sizes down to 0.01 shares. Build any strategy by name with `makeStrategy(name, cfg)` (`index.ts`);
unset keys take the default config.

## Files

| File | Strategy name(s) | What it does |
|---|---|---|
| `stale-quote.ts` | `stale-quote` | Fair = Phi(ln(S/ref)/(sigma sqrt(left))), S from Bybit mid x Pyth/Bybit basis (crypto) or relay / stock perp (stocks). Takes levels `x` cents through fair + a median book-offset anchor. Defaults `STALE_QUOTE_CAPPED`. Options for stocks (phase window of the second, `xNoLead`, `maxSharesNoLead`), `valueMode` (`anchor` or `print`), mid band, flip gap and a per-series fill budget. Exports `fairValue`. |
| `momentum.ts` | `momentum` | Bybit-perp momentum with its own exits (sell back after `holdMs` or at take-profit), ported from an earlier Python taker. `MOMENTUM_DEFAULTS`. Nothing trades in the first hour of a replay (vol warm-up). |
| `place-cancel.ts` | `place-cancel` | Exercises the live order path once with an order that cannot fill (`fak` at 1c, or `rest` then cancel by id), then `finished()`. `PLACE_CANCEL`. A plumbing test for a new account. |
| `btc-lead.ts` | `btc-lead`, `eth-lead`, `sol-lead` | A source coin's Bybit move over `windowMs` with the target quiet: predicted target move = beta x move; buy if the model fair changes by at least `hurdleC`. Optional `sweepC` (take deeper levels). `BTC_LEAD_FROZEN`, `LEAD_PRESETS` (illustrative round betas and thresholds; fit your own). |
| `close-fav.ts` | `close-fav` | Last `minLeftS`-`maxLeftS` seconds of a crypto cycle: buy the favourite at an offer between `minPx` and `maxPx` cents, one fill per cycle, hold to settlement. Optional `zMin` model filter. `CLOSE_FAV_FROZEN` (illustrative defaults); optional `symPrefixes` (default `Crypto.`). Exports `zUp`. Bought at p cents, one loss costs as much as p / (100 - p) wins. |
| `vol-edge.ts` | `vol-edge` | Implied sigma from the book's mid versus a HAR forecast of realised vol; ratio >= `ratio` buys the favourite, <= 1/`ratio` the underdog, if the forecast beats the ask by `edgeCents`. One attempt per cycle. Restart history (`VolEdgeRestart`) is logged in the boot event. |
| `vol-edge-model.ts` | (data) | An illustrative, unfitted HAR model with round coefficients (`VOL_EDGE_MODEL`, identity label `VOL_EDGE_MODEL_SHA256` = sha256 of `JSON.stringify(VOL_EDGE_MODEL)`). It has no predictive value: fit your own and treat a new model as a new rule. |
| `reversal.ts` | `reversal` | Five-minute cycles: fade a start-of-cycle move larger than that day's 90th percentile (`cfg.q90` table, resolved from a file by `src/core/trader.ts` `resolveQ90Files`; example `config/reversal-q90.example.json`). `REVERSAL_FROZEN` (illustrative defaults). |
| `index.ts` | | `makeStrategy(name, cfg)`: the registry. |
| `types.ts` | | `Wanted`, `Strategy`, `floor2`. |

## How to run a strategy

```bash
# offline on an Agara capture
node src/sim/run.ts <capture dir> --strategy close-fav --latency 15 --set maxShares=3 --out /tmp/fills.jsonl
# with a trader config (strategy or strategies + risk + state), as it would run live
node src/sim/run.ts <capture dir> --config config/trader.json --latency 15
# paper trading against the live Agara book (sends nothing)
node src/core/trader.ts --config config/trader.json --minutes 60
```

## Invariants (never break)

1. **Read only `State` and the update.** No clock, no files, no network, no randomness. `cfg.q90` arrives as data.
2. **Decide on the state as of the update.** `before(st, t)` sees only updates at or before `t`; no look-ahead.
3. **Prices are on the tick grid** (`State.cfg.priceTick`), integer cents on Agara; sizes are floored to 0.01.
4. **Every order has a tag** `<strategy>:<reason>`; `src/sim/score.ts` and the reports split by its prefix.
5. **One strategy of each name per machine.** Several strategies share one gate; list order breaks ties.
6. **Pinned defaults stay pinned.** The tests in `test/sm/close-fav.test.ts`, `test/sm/reversal.test.ts`,
   `test/sm/vol-edge.test.ts` and `test/sm/btc-lead.test.ts` fix each rule's defaults and decisions.

## How to add a strategy

1. Write the rule down first (thresholds, window, size, exit), with the date, before looking at results
   (`docs/RESEARCH-PROCESS.md`).
2. Create `src/sm/strategy/<name>.ts` exporting a config interface, a default config constant and a class
   implementing `Strategy`. Parse `cfg` strictly: unknown or non-finite values should throw, as `reversal.ts` and
   `btc-lead.ts` do.
3. Register it in `index.ts` and add it to the error message list there.
4. If it has config keys the trader must check, add them to `src/core/trader.ts` `validateStrategy`.
5. Tests in `test/sm/<name>.test.ts`: defaults, each entry condition on and off, sizing caps, one-attempt
   rules, determinism; and one run through the whole `TradingMachine` (see `test/sm/close-fav-safety.test.ts`).
6. Simulate with the venue's fee and taker hold, split by date, count independent cycles, report standard errors.
   See also `docs/NEW-STRATEGY.md`.

## Gotchas and lessons

- Symbols are Agara's: `close-fav` follows only cycles whose symbol starts with one of its config `symPrefixes`
  (default `CLOSE_FAV_SYMS`, `Crypto.`); `vol-edge` and `reversal` accept only `Crypto.BTC/USD`, `Crypto.ETH/USD`,
  `Crypto.SOL/USD`; `btc-lead` uses Bybit symbols (`BTCUSDT`).
- `close-fav`'s constructor caps `maxPx` at 99 (Agara's whole-cent grid).
- A 99c favourite cannot pass a 5 % premium haircut; its whole risk is the rare losing cycle, and losing cycles
  can come close together, so judge it on many independent cycles.
- A recorded book cannot react to you. Other participants may pull or reprice the side you hit after your fills;
  model that with `sim.pullMs` (see `src/sim/README.md`) or assume the result shrinks once live.

## Agara-specific or unfinished

- Strategies and the gate assume Up/Down binary cycles (`cond`, `up`, `down` tokens). Other market shapes need a new
  `State` model, not just a strategy.
- `candidates()` pre-signing only matters for the Agara signed-order edge.
