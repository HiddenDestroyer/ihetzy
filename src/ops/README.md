# src/ops — P&L ledger, loss stop, liveness and operator helpers

Operator tooling that runs beside a maker: the realized-loss stop (a write-once P&L baseline plus an append-only
ledger with a sticky loss latch), the heartbeat file, durable-file helpers, a reader for the maker's operator log, the
tool that applies reviewed fair values to `fairs.json`, and read-only helpers for quote coverage. Everything here is
read-only against the venue; `pnl.ts` and `apply-fairs.ts` only write local files. The maker on the state-machine core
(`src/mm/run.ts`) imports `heartbeat.ts`, `pnl.ts` (`PnlBook`) and `statefile.ts` from here.

## Files

| File | What it does |
|---|---|
| `types.ts` | `OpsSource` and the read-only shapes ops needs (`OpsMarket`, `OpsOrder`, `OpsBook`, `OpsFair`, `OpsTrade`, `GuardMode`, `Heartbeat`). Nothing in it can place or cancel. |
| `source.ts` | `loadOpsSource()` builds a read-only source from env (default module `src/exchange/ops-source.ts`, override `OPS_SOURCE_MODULE`); reads the process environment only (no `.env` file). `opsDirs()` resolves `OPS_STATE_DIR`/`OPS_LOG_DIR`/`OPS_ALERT_DIR`/`OPS_MAKER_LOG`. |
| `venue-fetch.ts` | Wraps `globalThis.fetch` for ops CLIs: only reads may reach a venue origin (classified by `src/mm/edge/fetch.ts`), redirects refused, requests paced (~1/s, so a read token shared with a maker is not starved). |
| `pnl.ts` | P&L model and realized-loss stop: `parseCheckpoint`, `PnlBook` (used by the maker), baseline/ledger helpers, `markToFair`, `pnlStatus`; CLI `status` / `clear-trip` / `rebaseline`. |
| `heartbeat.ts` | `writeHeartbeat`/`readHeartbeat` (`state/heartbeat.json`, ~15 s) and `pingSystemdWatchdog` (spawns `systemd-notify`, needs `NotifyAccess=all`). |
| `statefile.ts` | Atomic JSON replace, create-once write, fsync'd JSONL append, torn-line-tolerant JSONL read, crash-safe PID lock. |
| `makerlog.ts` | Reads the tail (2 MB) of the core maker's operator log `logs/maker.jsonl`: last heartbeat, boot, start refusals, fills, rejections, venue cancels in a window. Drops the modelled reward on purpose. |
| `apply-fairs.ts` | Applies reviewed fair refreshes (bucket events or single markets) to `<dir>/fairs.json`; validates sums, moves (>0.25 needs `--allow-large-move`), deadline ≤ 7 days and ≤ `quote_until`. |
| `coverage.ts` | Maps orders to economic YES-space sides, two-sided/one-sided/no-quote coverage, LP-band eligibility (`lpCheck`). |

## Entry points

```
node src/ops/pnl.ts status | clear-trip --reason R | rebaseline --reason R --confirmed
node src/ops/apply-fairs.ts refresh.json [more.json] [--dry-run] [--allow-large-move] [--dir=config]
```

`pnl.ts status` and `clear-trip` are local. `pnl.ts rebaseline` reads one fresh checkpoint from the venue through the
ops source; a first baseline also needs `--account` and `--venue`. `--operator <name>` (default `$USER`) is recorded
in the ledger. `apply-fairs.ts` is local; the running maker re-reads `fairs.json` within seconds.

Environment (names only): `OPS_STATE_DIR`, `OPS_LOG_DIR`, `OPS_ALERT_DIR`, `OPS_MAKER_LOG`, `OPS_SOURCE_MODULE`,
plus the venue read credentials read by `src/exchange/ops-source.ts`.

## Invariants

- Ops code never places, cancels, splits, merges or redeems. `venue-fetch.ts` enforces this at the fetch layer: a
  non-read request to a venue origin throws before it is sent. Give ops tools read-only credentials.
- Realized P&L comes only from the venue's server-FIFO checkpoint (`/trade/v1/portfolio/pnl/realized`), never from a
  local fill ledger. Amounts are integer pico-USDC (`bigint`, scale 12); `parseCheckpoint` rejects anything else.
- `state/pnl-baseline.json` is written once (create-exclusive) and changes only by `rebaseline --confirmed`, which
  keeps the old baseline beside it and records both in the ledger.
- The loss-stop latch is sticky: a `trip` row stays open across restarts until an explicit `clear-trip`; a rebaseline
  does not clear it; a breach found in history without its trip row still latches (tested in `test/ops/pnl.test.ts`).
- Checkpoint progress is monotonic: identity (`coverageStartedAt|reportingStartedAt|shardId`) change, regression, or a
  changed total at the same event sequence is invalid and pauses the maker.
- A source that throws means "evidence unavailable", never "healthy".
- Reward income is not carried by `makerlog.ts` (the modelled reward is stripped from heartbeats).
- Secrets come only from the environment. An ops tool's own state (`OPS_ALERT_DIR`) is kept apart from the maker's
  live state.
- `apply-fairs.ts` replaces `fairs.json` atomically (temp + rename).

## How to extend

- **Add a P&L rule:** `pnl.ts` (`PnlBook.observe` / `open`), with a restart and crash case in `test/ops/pnl.test.ts`:
  the latch must survive both.
- **Add a fair source:** write rows in the `fairs.json` shape and apply them with `applyRefresh` (`apply-fairs.ts`);
  test the pure part like `test/ops/apply-fairs.test.ts`.
- **Another data source:** implement `OpsSource` in a new module and point `OPS_SOURCE_MODULE` at it; if it talks to a
  new origin, update the origin list used by `venue-fetch.ts`/`src/mm/edge/fetch.ts`.

## Gotchas

- Ops tools may share a maker's read token; unpaced reads compete with the maker, hence the 1 req/s pacer.
- The checkpoint is cumulative for the account; a different `coverageStartedAt|reportingStartedAt|shardId` means the
  venue restarted its P&L coverage, and the only recovery is an explicit `rebaseline --confirmed`.

## Agara-specific

The realized-P&L endpoint and checkpoint format, `src/exchange/ops-source.ts`, and the LP-band rules in
`coverage.ts`.
