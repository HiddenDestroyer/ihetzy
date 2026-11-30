# Run dashboard

A local, read-only measurement view of one run (live, paper, replay or simulation), built from the event log alone.

```
node src/dashboard/serve.ts <log dir or file> [--machine <module>|auto|none] [--port 4400] [--poll 3] [--no-follow] [--gap-ms 5000]
node src/dashboard/summary.ts <log dir or file> [--machine <module>|auto|none] [--json] [--rows N] [--tag <tag>] [--gap-ms N]
```

`serve.ts` listens on 127.0.0.1 only, serves one page (plain HTML/CSS/JS from `page.ts`, no CDN) and JSON:
`/api/summary` (everything), `/api/run`, `/api/feeds`, `/api/orders`, `/api/fills`, `/api/replay`, `/api/risk`
(`?rows=N` limits table rows: a nonnegative integer, fractions round down, 0 returns none; `?tag=T` filters order and fill rows), `/api/health` (loading state). It reads the
directory in slices (the page answers while a large log loads), then polls for new events every `--poll` seconds, so
pointing it at a live run's log directory gives a live view. Only GET is served.

`summary.ts` prints the same snapshot as text, or as JSON with `--json` (for agents). It exits 1 when the replay check
found mismatches, or when the machine failed (`run.machineError` / `replay.error`: it threw on an event, or refused
the input at finish, e.g. the maker on a log without a boot), even with zero mismatches; the output is printed either way.

Nothing is ever sent: the machine's actions are compared with the logged `act` events and dropped.

## Machine

`--machine <module>` is a factory module as for `src/core/replay.ts`. Default `auto`: a boot config with `trader`
gets `src/core/machines/trader.ts`, one with `mm` gets `src/core/machines/maker.ts`, anything else none. `none` gives
the generic statistics only (no replay check, no machine probes). A machine that throws is recorded
(`run.machineError`) and dropped for the rest of the log.

## What each number is

All times are event times (`e.t`, ms) from the log, except "ago" ages, which use the wall clock.

**Run** (`/api/run`)
- `events`, `byKind`, `firstT`/`lastT`/`spanMs`: counted over every event read.
- `boots`: every boot event with its config passed through `redactCfg` (stats.ts): fields named like key, secret,
  token, password, private, sign, auth, cookie, session, seed, wallet, address are replaced (numbers and booleans kept),
  as are 32-byte hex values and long opaque mixed strings under any name; arrays cut to 8 items, depth to 5.
- `gaps`: consecutive events more than `--gap-ms` apart (the timer fires every second, so a gap means the process was
  stopped or stalled). The 250 longest are kept when there are more than 500.
- `seqBreaks`: `n` not equal to the previous `n` + 1 on a non-boot event (lost or reordered lines).
- `http`: requests by `reqKind` (src/sm/acct.ts), responses by status class.

**Feeds** (`/api/feeds`), per connection
- `in`/`out`: message counts; `ratePerSec`: `in` divided by the time from its first to its last message.
- `rate.perSec`: messages per second in buckets of `rate.bucketMs` (one minute, wider for long runs: at most ~240).
- `lastAgeLogMs`: log end minus the last `in`; `lastAgeNowMs`: wall clock minus the last `in` (live staleness).
- `maxSilenceMs`: longest time between two consecutive `in` messages.
- `opens`, `disconnects` (closes), `downMs` (sum of close to next open), `history` (last 100 opens/closes, URLs
  without query strings). A boot closes every open connection ("restart (boot)").

**Orders** (`/api/orders`)
- One row per `act` event. A row is paired with its HTTP request by the request's `cid`; a placement request without
  one takes the oldest unpaired placement (as the taker's decoder does); a cancel/lookup without one by venue id/hash.
- `decideToReqMs` = request `t` minus act `t`. `rttMs` = the response's `ms` (else response `t` minus request `t`).
  `decideToOutcomeMs` = time from the act to the first event that settled its outcome.
- `outcome`: `pending` until something answers; then from the placement reply (`classifyPlace`), lookups
  (`classifyLookup`), cancel replies (`classifyCancel`: CANCELLED = acked), account events attributed to our order
  (accepted = acked, rejected, any fill = `filled`), ctl `refused` (= rejected, reason `refused:<why>`), and the
  maker's ctl results (`placed`, `cancelled`, `cancel_all_done`, `merged`). Other actions (batch placement,
  cancel-all, merge) with a request: 2xx acked, 0/408/425/5xx unknown, else rejected. An outcome never moves down
  (pending < unknown < acked < rejected < filled).
- Latency percentiles (p50/p90/p99/max) come from a log-bucket histogram (1% buckets).
- `closeReasons`: the venue's `order_cancelled` reasons for our orders (e.g. FAK remainder killed).

**Fills and P&L** (`/api/fills`)
- Fills are account-stream `fill` frames (`agara-acct`, `paper-acct`) attributed to our orders by the order hash in
  our logged placement body (or the paper executor's `paper:<cid>` hash), else the venue id from a reply. Others are
  `foreign` (another user of the account, e.g. the market maker); repeated fill ids are `duplicates`.
- A trader log whose boot event names a venue adapter other than `agara` (`trader.venue`, registered in
  `src/venue-api/registry.ts`) is read through that adapter's decoder behind the core paper decoder (`composeDecoder`):
  acks, accepts, rejects, cancels, fills (with the venue's fee) and results come from its normalized updates. The
  registry holds only the Agara adapter today, so Agara logs always take the default path. Maker logs are always read
  with Agara's frame parser.
- `mid`: the token's mid in cents at the fill. The taker machine's own books (src/sm/state.ts, Up space converted to
  the token's space) when it has the market, else books kept here from the market stream (snapshots and deltas of the
  tokens we subscribed to or placed on; a delta without its snapshot is ignored; a close drops every book of that connection; a `sequence_reset` drops the
named token's book, or every book of its connection when it names no token, until a fresh snapshot).
- `markout[i]` at 1 s, 5 s, 30 s = mid at fill time + horizon minus price (BUY), price minus mid (SELL), in cents per
  share, sampled from the state as of the last event before the horizon. `null` while not yet due or with no book.
  Per tag: size-weighted cents per share, and `usd` = cents x shares / 100.
- `realizedUsd`: per market and tag, cash (sale proceeds minus premium minus fees) plus winning shares at 1 USD when
  the market resolves (`market_resolved` frame, or the taker state's cycle outcome). `ledger` is the taker machine's
  own `pnl()` (it includes earlier runs' `priorRealizedUsd` and reserves); a fill row's `realized` is the ledger when
  there is one, else ours, right after that fill. `pnlSeries` is the settled total at each resolution (the ledger after the machine processed the resolving
event, so a raw `market_resolved` frame and a discovery reply chart the same post-settlement value).

**Replay** (`/api/replay`)
- The same comparison as `replay()` in src/core/replay.ts: each machine action must match the next logged `act`;
  actions still owed when a `boot`/`in`/`timer`/`open`/`close`/`res` arrives are mismatches. `summary.ts` runs the
  log through `replay()` itself and reports its count as `replayMismatches` next to the dashboard's own incremental
  count (`mismatches`; tests check that they agree). In a followed log `pending` holds actions owed at the tail.
  The first 20 mismatches are listed (logged vs machine JSON).

**Risk** (`/api/risk`)
- `halts`: every change of the machine's `halted` to a reason (a latched halt shows at its boot). `latches`: boot
  configs that carried a latch (`latched`, `mm.latched`). `kills`: ctl `kill` inputs and the machine's `killed` flag.
- `refusals`: the machine's gate refusals by reason (its `blocked` map, accumulated across boots and the maker's
  per-heartbeat resets). `edgeRefusals`: ctl `refused` by reason. `rejections`: venue/edge rejections by reason.
- `notes`: the maker's operator notes by level and event (from its output lines), the last 20 warnings listed.

## Adding a panel

1. Aggregate in `Dashboard` (aggregate.ts): add a bounded field, update it in `generic()` (raw events) or `probe()`
   (machine state after each event), and return it from `snapshot()` (add its type to `Summary`).
2. Show it in `page.ts` (a `<section>` and a few lines in `render()`) and in `formatText()` in summary.ts.
3. Extend test/dashboard/dashboard.test.ts with a synthetic event and the expected aggregate.

## Limits

- One pass, in log order: nothing is recomputed when you change `--gap-ms` or the machine; restart for that.
- Bounded memory: the tables keep the last 5000 order and fill rows; cid/hash/venue-id maps evict beyond 200k
  entries (late account events for older orders then count as foreign); per-minute rate buckets grow with the run's
  length (one number per connection per minute). Tested at 1.5M events in about 1.3 s without a machine, under a
  64 MB heap cap with one.
- Following: the newest file is re-read from where it stopped. An older file that receives its last flushed bytes
  after a newer file appeared is still read, but those events then come after newer ones.
- Markouts need books: for the maker (whose books are private) and logs without market-stream frames for the token,
  they come from the books kept here or are missing (`markoutMissing`).
- Realized P&L here counts only fills it can attribute and results it sees; reserves, earlier runs and merges are
  only in the taker machine's `ledger`. Settlements the maker learns from REST only are not seen.
- The live maker's placements go through a batching adapter without per-action requests; their outcomes come from
  the ctl `placed`/`cancelled` results, and request/response latency is then empty (decide-to-outcome is not).
- `node --test test/dashboard/` (a directory argument) is not accepted by Node 25: run `node --test "test/dashboard/*.test.ts"`.
