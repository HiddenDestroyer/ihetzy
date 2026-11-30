# infra/

Example files for running the harness's bots as supervised services on a Linux host with systemd. They are
**examples**: every path, user and host in them is a placeholder. Read each file before you use it, adapt it to your
host, and run nothing here against a live account until you have run the same config in paper and shadow mode
(docs/GO-LIVE-CHECKLIST.md).

| File | What it is |
|---|---|
| `systemd/maker@.service` | A live maker (`src/mm/run.ts`), one instance per state directory, restarted after a crash only |
| `maker-run.sh` | The maker unit's start wrapper: refuses unsafe starts, makes a fresh event-log directory, runs the maker |
| `systemd/trader.service` | The taker trader (`src/core/trader.ts`), never restarted by itself |
| `systemd/capture.service` | Public data capture (`src/core/capture.ts`), no credentials |
| `deploy.example.sh` | A short deploy: gates, copy, install the unit. Prints what it would do unless given `--yes` |
| `.env.example` | Names of every environment variable the code reads (no values) |

Placeholders: `/opt/agara-harness/<instance>` (the service's directory tree), `/etc/agara-harness/<instance>.env`
(its credentials file), `<service user>` (an unprivileged user that owns only the writable directories), `<host>`
and `<remote dir>` (arguments of the deploy script). `%i` in a template unit is the instance name.

## How a supervised maker runs

```
/opt/agara-harness/<instance>/
  app/            code (owned by root; read-only for the service)
  config/         maker.json, fairs.json, markets.json (the documents the maker follows)
  live/state/     mm.lock, KILL, P&L ledger and baseline
  live/data/      one event-log directory per start: <UTC stamp>/
  live/logs/      maker.jsonl (the operator log: stdout and stderr of the unit)
```

1. systemd reads the credentials file (`EnvironmentFile=`) as root, drops to `<service user>` and runs
   `infra/maker-run.sh <state dir> <data root> <config dir> config/<name>.json`.
2. The wrapper refuses with exit 2 while `live/state/KILL` exists, while the P&L ledger holds an open loss-stop latch
   or cannot be read, or when its arguments are missing or odd. Before refusing for KILL or the latch it runs a
   cancellation-only sweep (`src/mm/run.ts --cancel-only`) so orders left by a dead process do not rest unmanaged.
3. Otherwise it creates a fresh `live/data/<UTC stamp>/` and execs `node src/mm/run.ts --config ... --live`. Live
   needs two switches: `"executor": "live"` in the config and `--live` on the command line.
4. The maker takes `live/state/mm.lock` (one process per state directory, so two makers never share an account),
   cancels everything on the account, then quotes. It pings the systemd watchdog every 15 s.
5. `systemctl stop` sends SIGTERM: the maker stops placing, cancels everything, waits out the REST lag, confirms an
   empty book with two reads and exits 0. Anything else is a failed stop: read the log before starting again.

## Exit codes and the restart policy

| Exit | Meaning | Restarted? |
|---|---|---|
| 0 | clean stop, confirmed flat | no |
| 1 | crash, signal, OOM, watchdog timeout | yes, after 15 s; the new start cancels everything first |
| 2 | start refused (config, switches, credentials, lock held, KILL, loss-stop latch) | **no** |
| 3 | loss stop, or the P&L book refused to open for good (latch, identity, corrupt local file) | **no** |
| 4 | shutdown not confirmed | yes (bounded); the restart's boot cancel-all pulls what was left |
| 5 | the P&L book could not be opened for a temporary reason | **no** (conservative) |

The unit says this with `Restart=on-failure` and `RestartPreventExitStatus=2 3 5`, and bounds crash loops with
`StartLimitBurst=4` in `StartLimitIntervalSec=900`. A loss stop or a refusal must never turn into a restart loop: a
person looks at it first.

## Kill file and loss-stop latch

- `touch <state dir>/KILL`: the running maker stops placing and cancels everything within about 200 ms, and keeps
  running with an empty book. A start refuses while the file exists. Remove it only after you know why it was set.
- The loss stop writes a `trip` row to the P&L ledger and exits 3. Every later start refuses until an operator clears
  it after review: `node src/ops/pnl.ts clear-trip --reason "<why>"` (see the usage at the end of `src/ops/pnl.ts`).

## Logs and state

- Event logs (`live/data/<stamp>/`) are the input of exact replay (`npm run replay`). Keep them; they are small
  compared with what they let you debug.
- The operator log (`live/logs/maker.jsonl`) is appended by systemd. Rotate it with copy-and-truncate or by size; the
  maker keeps it open.
- `live/state/` is the only state carried across a restart (P&L baseline and ledger, latch, KILL). Orders are never
  adopted by a new start: it cancels and rebuilds.

## Credentials

Credentials come only from the environment, through a file **outside the repo**, owned by root, mode 0600, read by
systemd (`EnvironmentFile=`). Nothing in the repo reads, copies or prints it. The signing key belongs only in the
file of a live unit; read-only tools need the access token alone. The paths that decide the lock, KILL file and loss
ledger are unit arguments, not environment, so a stray line in the credentials file cannot move them.

## Deploying

`bash infra/deploy.example.sh <host> <remote dir>` prints the steps: refuse a dirty git tree, `npm ci`,
`npm run typecheck`, `npm test`, `bash scripts/preflight.sh`, copy the tree without `.git`, `node_modules`, `state`
and `logs`, install the unit. Add `--yes` to run them. It never starts, stops or enables a unit.
