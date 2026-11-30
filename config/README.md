# config/

Small, **fictional** example configs. Market ids, token ids, slugs and fair values are placeholders; sizes, caps,
rates and timings are illustrative round numbers chosen to show the shape and to keep the examples small. None of it
is a recommendation, a tuned or fitted parameter, or a record of a real account. Venue rules (such as the 0.10 USD
minimum order) are the only real values. Tests parse and validate these files, so keep them valid when you edit them.

No file here holds a secret, and none ever should: credentials come only from environment variables
(`AGARA_PAT`, `AGARA_PRIVATE_KEY`, `AGARA_DEPOSIT_WALLET`, `AGARA_VENUE`; see `infra/.env.example`).
Live needs both `"executor": "live"` in the file AND `--live` on the command line; a file alone never trades.

Units: money in USD, prices in cents (1 tick = 1 cent on Agara), times in ms unless a key says `S` (seconds).

## Files

| File | Read by | What it is |
|---|---|---|
| `trader.json` | `src/core/trader.ts`, `src/sim/run.ts` | taker with the **paper** executor (`stale-quote`); no credentials |
| `trader.place-cancel.json` | trader | first live step: one unfillable fill-and-kill order, then exit |
| `trader.live-example.json` | trader | minimum-size live taker with a small loss stop |
| `trader.multi.example.json` | trader | two strategies in one machine sharing every risk cap |
| `trader.lead.example.json` | trader | the lead strategies (`btc-lead`, `eth-lead`) |
| `trader.close-fav.paper.json`, `trader.close-fav.live.json` | trader | `close-fav` in paper and its live twin, halting at the first losing cycle |
| `reversal-q90.example.json` | `reversal` strategy (`cfg.q90File`) | illustrative threshold table; build your own from public klines |
| `mm.shadow.json` | `src/mm/run.ts`, `src/mm/sim.ts` | maker in **shadow** (executor `none`); every process key explained in `_doc` |
| `mm.paper.json` | `src/mm/run.ts` | maker with the **paper** executor (`paper: { cash, latencyMs }`); no credentials |
| `mm.live.example.json` | `src/mm/run.ts`, `src/mm/merge-pairs.ts`, `infra/systemd/maker@.service` | live maker process config |
| `maker.json`, `fairs.json`, `markets.json` | `src/mm/docs.ts` (via `configDir`), `src/core/trader.ts` (`makerMarkets`) | the maker's three documents, with three fictional markets |
| `cyc.example.json` | `src/cyc/run.ts` | cycle maker (executor `none`: reads and logs only) |

The offline tour uses its own configs in `../examples/config/`.

```bash
node src/core/trader.ts --config config/trader.json --minutes 30      # paper taker on the public venue feed
node src/mm/run.ts --config config/mm.paper.json --minutes 10         # paper maker (replace markets.json first)
```

Both read the public venue. The maker documents describe fictional markets: replace `markets.json` and `fairs.json`
with real rows (from the venue's public market API and your own reviewed fair values) before a paper or shadow run
can quote anything.

## The maker documents

The maker re-reads them every `docEveryMs` without a restart; a document that fails `acceptMaker` / `acceptFairs` /
`acceptMarkets` in `src/mm/docs.ts` is refused whole and the previous one stays. `limits.realizedStop` is fixed at
the first document of a start. A fairs document in which any `asOf` goes backwards is refused.

**`markets.json`** (what to quote): `markets[]` with `condition_id`, `market_id`, `slug`, `event_slug`, `question`,
`family` (`economics_binary` | `economics_bucket` | `geopolitics`), `group_id` (the event slug; buckets of one event
share it), `exclusive_group` (exactly one bucket resolves YES), `yes_token_id` / `no_token_id` (decimal uint256
strings), `observation_at`, `quote_until` (never quote at or after it), `fair_max_age_seconds`, `contested_lp_flag`,
`policy_conflict` (minimum pair only), `engine` (`tick_size`, `price_scale`, `size_scale`, `min_price`, `max_price`),
`venue_min_order_size_micro`, `lp` (`pool_usdc_per_day`, `max_spread`, `min_shares`: reward terms at the time of the
snapshot; they change, so the running maker refreshes them). Optional per row: `held_exempt`, `manual_position`
(shares you hold by hand, which the maker must not sell), `manual_position_release`. `series[]` lists rolling
Up/Down events (`crypto_updown`, `stock_updown_interval`, `stock_updown_daily`).

**`fairs.json`** (fair values): `fairs.<condition_id>` = `probability` (P(YES), 0 < p < 1), `asOf`, `validUntil`,
`refreshPolicy` (`reviewed`: validUntil at most 7 days after asOf; `fixed`: up to 366 days), `effective_deadline`,
`rationale`, `sourceUrls`, `provenance`; `exclusive_group_sums` (bucket events sum to 1). All times are RFC 3339 with
`Z` or an offset. Apply reviewed changes with `node src/ops/apply-fairs.ts <file> --dir=config`.

**`maker.json`** (tuning and risk): `refreshMs`, `resyncMs`, `discoveryMs`, `heartbeatMs`, `quoteCutoffMs`,
`portfolioBuyMultiple`, `fillCooldown`, `quote` (`targetShare`, `relaxTicks`, `maxShares`, `marketCap`,
`marketCapNoLp`, `staleCap`, `heldCap`, `cashBuffer`, fallback width) and `limits` (`totalHeldCap`, `realizedStop`,
`markSoft`, `groupCap`, optional `groupScenario`, `groupAlloc`). Optional ladder (`ladderLevels` 0 or absent = off):

| Key | Meaning |
|---|---|
| `ladderLevels` | extra rungs per side behind the pair |
| `ladderStepTicks` | ticks between rungs; rung k sits k x step below the pair's bid / above its ask |
| `ladderShares` | rung size; a rung inside the reward band is raised to the reward minimum so it scores |
| `ladderCap` | USD of worst-case loss per side the rungs may add on top of the pair's cap |
| `ladderBuyMultiple` | extra resting-buy budget for rungs, x cash, on top of `portfolioBuyMultiple` |

Ladder rules (`src/engine/quote.ts`, end of `buildLevels`): the pair is computed exactly as without the ladder and
rungs never shrink it. Rungs only with a fair, in normal mode, never on a pinned side; the count shrinks with held
exposure. What does not fit the caps, the market's cash and the portfolio ladder budget is dropped from the outside in.

## Adding a config

- A taker: copy `trader.json`, change the strategy and limits, and check it with
  `node scripts/validate-config.ts <file>` (the trader's own `validateConfig`).
- A maker: a config folder with the three documents plus a process config (`mm.*.json`) whose `configDir` points at
  it.
- After changing any file a test reads, run `npm test`.
