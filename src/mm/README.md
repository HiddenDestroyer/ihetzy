# src/mm: the market maker on the event-log core

A market maker for Agara built as a pure, deterministic state machine (`machine.ts` + `state.ts` + `plan.ts`) driven
by one append-only event log, with a thin non-deterministic edge (`run.ts`, `exec.ts`, `edge/`) that logs every input
before the machine sees it. Replaying the log with the same code reproduces every action byte for byte; the simulator
(`sim.ts`) runs the same machine against a recorded log with simulated resting orders.

## Files

| File | What it does |
|---|---|
| `types.ts` | The contract: `MmMarket`, `MmOrder`, `MakerView`, `FairModel`, `Quoter`, `MakerProfile`, `MmAction`, `CtlIn` (everything the edge writes on connection `ctl`), `MakerMachineLike`. Start here. |
| `state.ts` | Machine 1, `MakerState`: decodes events (venue frames through the venue's maker section, see "Venue") into markets, YES-space books, own orders (pending / live / cancelling / adopted), positions, cash, realized P&L, cooldowns, config documents. Returns `Signal`s. Implements the order-identity rules. |
| `plan.ts` | Machine 3, `planMarket()`: wanted orders vs own orders -> `placeFirst` / `cancel` / `placeAfter` (make-before-break), on top of `plan()` from `src/engine/orders.ts`. `machineSideCap()`. |
| `machine.ts` | `MakerMachine`: decode -> state -> fair model -> quoter -> `levelsToOrders` -> plan -> gate -> actions + operator notes. Account mode, P&L guard, blind rule, realized-loss stop, heartbeat, group caps, merges. |
| `group.ts` | How markets of one event share `limits.groupCap` (`groupScenario`, `groupAlloc` keys). Pure. |
| `docs.ts` | Validation of config documents when accepted: `acceptMaker`, `acceptFairs`/`parseFairs`, `acceptMarkets`, `parseMerge`, `VALIDATORS`. A refused document keeps the previous good copy. |
| `quoters/v2.ts` | The only profile, `V2_PROFILE`: `buildLevels` from `src/engine/quote.ts` + reviewed fairs + reserved (manually held) shares. See `quoters/README.md`. |
| `run.ts` | The live process (CLI). Event log, sockets, REST reads, executor, doc watcher, P&L checkpoint, kill file, lock, heartbeat, confirmed shutdown, `--cancel-only`. |
| `exec.ts` | Executors: `ShadowExecutor` (none), `PaperMmExecutor` (simulated venue in process), `LiveMmExecutor` (through `src/venue/agara.ts`). Placement deadlines, per-order last checks, merges. |
| `edge/` | The edge pieces of `run.ts`: guarded/logged fetch, the loop, market sockets, REST reads, doc watcher, secret scrubbing. See `edge/README.md`. |
| `sim.ts` | Maker simulator CLI (`MakerSim`). Same machine, recorded world, simulated venue for our orders. |
| `simlib/` | Simulator parts: recorded books and queue model, simulated venue, reconcile tool, YES-space helpers. See `simlib/README.md`. |
| `parity.ts` | Shadow parity report: machine's wanted orders vs the resting orders of the bot that actually runs the account, with named causes. |
| `merge-pairs.ts` | One-off CLI for winding down an account: merges every YES+NO pair with the maker stopped. |

## Entry points

All commands run from the repo root with Node >= 24 (TypeScript is run directly, no build).

```
node src/mm/run.ts --config config/mm.paper.json --minutes 5        # paper: public data, no credentials, sends nothing
node src/mm/run.ts --config config/mm.shadow.json                   # shadow (executor none): needs read credentials, sends nothing
node src/mm/run.ts --config <live config> --live                    # LIVE: config "executor":"live" AND --live
node src/mm/run.ts --config <live config> --live --cancel-only <why> # sweep: confirmed cancel-all, nothing placed
node src/core/replay.ts <event-log dir> --machine src/core/machines/maker.ts   # must report 0 mismatches
node src/mm/sim.ts <event-log dir> [--config config/mm.shadow.json] [--seed 1] [--set quote.targetShare=0] [--out fills.jsonl]
node src/mm/parity.ts <shadow event-log dir> [--every 10] [--json out.json]
node src/mm/simlib/reconcile.ts <live event-log dir>
node src/mm/merge-pairs.ts --config <live config>          # lists pairs only; --live merges (real money)
```

`config/mm.live.example.json` is the template for a live config. Paper and shadow open real network connections to
the venue. Run `--live`, `--cancel-only` or `merge-pairs.ts --live` only after the same config has run in paper and
shadow (`docs/GO-LIVE-CHECKLIST.md`). A supervised maker is started through `infra/maker-run.sh` (see
`infra/README.md`). Exit codes of `run.ts`: 0 clean and confirmed flat, 1 crash, 2 config / switches / credentials /
lock held, 3 loss stop or P&L book refused, 4 shutdown not confirmed, 5 P&L book temporarily unopenable.

Environment (names only): `AGARA_PAT`, `AGARA_PRIVATE_KEY` (live only), `AGARA_DEPOSIT_WALLET`, `AGARA_VENUE`
(must equal the config's `venue`), `MM_LOG_DIR`, `MM_STATE_DIR`, `MM_CONFIG_DIR` (directory overrides for a
supervised service). Secrets come only from the environment, never from config files.

Config documents read from `configDir` and pushed on `ctl` as `doc`: `maker.json` (quote params, limits, timers,
`merge`), `fairs.json` (reviewed fairs), `markets.json` (which markets, `quote_until`, `manual_position`,
`held_exempt`, `exclusive_group`). They are re-read every `docEveryMs` without a restart. The numbers in the example
configs are examples, not recommendations.

## Invariants (never break these)

- **Machine is pure.** No clock, network, files or randomness in `state.ts`, `plan.ts`, `machine.ts`, `group.ts`,
  `docs.ts`, `quoters/`. Time is the event's `t`. Anything from outside enters as a logged event. Replay must give
  0 mismatches; `test/mm/determinism.test.ts` checks it.
- **Log before act.** Every input is appended to the event log before the machine sees it; every action is logged
  as `act` before the executor gets it (`edge/loop.ts`).
- **Order identity.** A `cid` (intent) gets a venue `oid` only from its own placement reply. Never bind by
  (token, side, price) or by an account row (fills can arrive before the placement reply; see `state.ts`).
- **An unanswered placement stays reserved** (counted as resting, dollars held) until its reply, a certain refusal,
  a row proving it, or its GTD expiry plus the REST lag. No time limit proves it absent.
- **Only a stream cancel, or two absent REST reads (the second requested at least `restLagMs` after placement), close
  an order.** A closed `oid` is tombstoned so a stale row or accept never resurrects it. A fill is applied once per
  (`oid`, fill id).
- **Both sides quoted.** Replacement is make-before-break; a side is never left dark on purpose (one minimum piece is
  allowed within a fixed spare even when group room is used up). A fair past its deadline still quotes, smaller.
- **The realized-loss stop is sticky.** `limits.realizedStop` is fixed by the first accepted maker document; reloads
  cannot change it (`acceptMaker`). A trip halts the machine (`halted`), cancels all, and leaves a latch in the P&L
  ledger that blocks the next start until an operator rebaselines.
- **Two live switches.** `"executor": "live"` in the config and `--live` on the command line; either alone is exit 2.
- **Wire values are integers.** Prices and sizes go to the venue as integer micro-units (`BigInt`, `*_micro`) via
  `src/exchange/units.ts`; ticks in the machine are integers in the market's `priceScale`.
- **Secrets never logged.** PAT, private key and 65-byte signature shapes are scrubbed from every event and operator
  line (`edge/secrets.ts`); credential-named document keys are redacted (`edge/docs.ts`); headers never logged.
- **Clean slate on start.** A non-shadow machine's first action is `cancel_all('boot')`. Restart recovery is
  cancel-all and rebuild; there is no state carried across processes except the P&L ledger and its latch.
- One process per state directory (`<stateDir>/mm.lock`); the kill file `<stateDir>/KILL` stops placements for good.

## How to extend

- **New quoting / new maker:** write a `MakerProfile` (quoters, fair model, optional `ownPosition`, `validators`,
  `docs`, `feeds`) next to `quoters/v2.ts`, register it once in `PROFILES` in `src/core/machines/maker.ts` (and in
  `PROFILES` in `run.ts`), set `"profile"` in the mm config. Add scenario tests in `test/mm/` using
  `test/mm/helpers.ts`, and run the simulator on a recorded log to compare fills and reward.
- **New market family:** markets come from `markets.json` crossed with venue discovery (`src/venue/agara.ts
  listMarkets`). If the family needs a different fair, add a `FairModel`; if it needs extra feeds, set
  `profile.feeds` (the live process then opens and logs them). Rolling Up/Down cycles use `MmMarket.cycle` and
  `profile.cycleSeries` (the cycle maker in `src/cyc` does NOT use this core).
- **New config key:** add it to `MakerConfig` / `acceptMaker` in `docs.ts` (decide if it is reloadable), read it in
  `machine.ts`, test that a bad edit keeps the old copy (`test/mm/state.test.ts` pattern).
- **New action kind:** extend `MmAction` and `CtlIn` in `types.ts`, the executors in `exec.ts`, the write policy in
  `edge/fetch.ts`, the simulator venue in `simlib/venue.ts`, and `actionLine` in `src/core/machines/maker.ts`.
  Merges are the worked example (`test/mm/merge.test.ts`, `test/mm/edge/merge.test.ts`).
- Run `node --test "test/mm/**/*.test.ts"` and `npm run typecheck`; replay a recorded log with 0 mismatches.

## Gotchas

- `quote_until` in `markets.json` must only mark an early known outcome. An entry that shadows the venue's end date
  darkens the market when the venue moves its end later.
- Cancel pacing: one cancel per 125 ms queued a requote's cancels for seconds. Now `VENUE_CANCEL_MS = 50` with a
  burst of 40 in `run.ts`, sized against the venue's observed cancel and read rate limits (comment there).
- REST lags the matching engine: account reads carry `reqT` (start time) and are compared with stream events seen
  since; a read requested before an applied one is ignored (`account_stale`).
- After a split replacement the machine tops up the first piece instead of re-splitting forever (`topUp` in
  `plan.ts`, comment in `machine.ts`).
- A merge settles only on `tokens_merged` or the batch poll; a lost reply stops merging for the run. Merge is OFF
  unless `merge.enabled` is in the maker document.
- Every replay needs the code version that ran; `codeVersion()` reads `git rev-parse` or a `VERSION` file, else the
  boot event says `unknown`.

## Venue

The machine, replay, simulator (`sim.ts`, `simlib/`) and the paper executor read and write venue frames only through
the venue adapter's maker section (`src/venue-api/maker.ts`, Agara's in `src/venue-api/agara-maker.ts`), looked up in
the adapter registry by name: `MakerMachineCfg.venue`, `MakerSimOpts.venue` (`--venue`), or the boot event's
`cfg.mm.venue`; default `'agara'`. `state.ts` consumes the normalized `MakerMarketMsg` / `MakerAccountMsg`; everything
on `ctl` (CtlIn) is venue-neutral. `test/mm/venue-neutral.test.ts` checks that boundary with a text-format venue
defined inside the test: machine, replay, simulator and paper executor run on it with no change here.

## Agara-specific, legacy, unfinished

- Agara-specific: the live process `run.ts` (it builds `src/venue/agara.ts` `AgaraVenue`, the `agara-mkt-N` sockets of
  `edge/market.ts`, the account stream, `AGARA_*` credentials and the P&L checkpoint itself; `maker.edge` declares the
  shape that will replace this but is not wired), endpoints and read-POST list in `edge/fetch.ts`, `LiveMmExecutor`'s
  signed-body check (`sendCheck`: `token_id` / `price_micro` / `shares_micro`, 32 per batch, 60 s GTD lead), the paper
  executor's synthetic HTTP traffic (`paper:/order/v1/...` URLs and bodies), merge endpoint, LP reward model in
  `src/engine/quote.ts`.
- The quoting maths lives in `src/engine/` (`quote.ts`, `orders.ts`, `risk.ts`); `machine.ts` is a port of the legacy
  loop `src/engine/engine.ts`. To cancel everything, run `src/mm/run.ts --cancel-only <why>` with the live config and `--live` or use the venue's own interface.
- Only profile `v2` exists.
- `merge-pairs.ts` is a one-off wind-down tool, not part of the running maker.
- Known limitations: the maker-only cost basis can be replaced by an account read's aggregate average cost, and a
  removed row's reservation is lost in a fresh process (it is kept only for the life of the process).
- `docEveryMs` reloads are not atomic across documents; the machine validates each on its own.
