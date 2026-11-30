#!/bin/bash
# 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
# EXAMPLE start wrapper for a supervised live maker: the ExecStart of infra/systemd/maker@.service (runs as the service
# user, inside the unit's sandbox). Read infra/README.md before using it. Every start, the first one and every restart
# by systemd, goes through here:
#   1. refuse while <state>/KILL exists or the P&L ledger holds an open loss-stop latch (or cannot be read): exit 2,
#      which the unit lists in RestartPreventExitStatus, so a refusal never turns into a restart loop. Before refusing,
#      a cancellation-only pass (src/mm/run.ts --cancel-only: confirmed cancel-all, nothing placed, latch and KILL left
#      as they are) sweeps orders a dead process may have left; its outcome is in the refusal line;
#   2. create a fresh event-log directory <data root>/<UTC stamp> for this start (MM_LOG_DIR);
#   3. exec the maker with --live (same pid: systemd's main process is the maker itself).
# Refusals are written as one JSON line to stdout, which the unit appends to the operator log (logs/maker.jsonl).
#   maker-run.sh <state dir> <data root> <config dir> <config/<name>.json>
# The paths are ARGUMENTS of the unit's ExecStart, not environment: an EnvironmentFile overrides Environment=, so a
# stray MM_* line in the credentials file could otherwise point the lock, KILL file and loss ledger elsewhere. They are
# exported here, after the environment was loaded, and override anything it said. The credentials come from the unit's
# EnvironmentFile and are never printed here.
set -euo pipefail
umask 077

NODE_BIN=${NODE_BIN:-/usr/bin/node}
refuse() { # why, detail
  printf '{"ts":"%s","level":"error","event":"start_refused","why":"%s","detail":"%s"}\n' \
    "$(date -u +%Y-%m-%dT%H:%M:%S.000Z)" "$1" "$(printf '%s' "$2" | tr -d '"\\' | tr '\n' ' ')"
  exit 2
}
[[ $# -eq 4 ]] || refuse unit_arguments "expected 4 arguments: state dir, data root, config dir, config file"
export MM_STATE_DIR=$1 MM_DATA_ROOT=$2 MM_CONFIG_DIR=$3 MM_CONFIG=$4
for v in MM_STATE_DIR MM_DATA_ROOT MM_CONFIG MM_CONFIG_DIR; do [[ -n ${!v} ]] || refuse unit_arguments "$v is empty"; done
for v in MM_STATE_DIR MM_DATA_ROOT MM_CONFIG_DIR; do [[ ${!v} =~ ^/[A-Za-z0-9._/@+-]+$ ]] || refuse unit_arguments "$v is not a plain absolute path"; done
[[ $MM_CONFIG =~ ^config/[A-Za-z0-9._-]+\.json$ ]] || refuse unit_arguments "the config must be config/<name>.json"
[[ -f src/mm/run.ts ]] || refuse no_code "src/mm/run.ts not found in $(pwd)"

# 1. the operator's stops: the KILL file and the loss-stop latch. A refused start
# may inherit resting orders from a process that died: sweep them first, cancellation only (the maker's own lock decides:
# a running maker holding it means the sweep is refused, exit 2, and nothing is sent). Its output goes to stderr (the
# operator log); the wrapper never retries it.
sweep() { # why -> "confirmed" | "not confirmed (exit N)"
  local rc=0
  "$NODE_BIN" src/mm/run.ts --config "$MM_CONFIG" --live --cancel-only "$1" >&2 || rc=$?
  if [[ $rc -eq 0 ]]; then echo "cancel-only sweep confirmed flat"; else echo "cancel-only sweep NOT confirmed (exit $rc)"; fi
}
[[ -e $MM_STATE_DIR/KILL ]] && refuse kill_file "$MM_STATE_DIR/KILL exists: remove it after review; $(sweep kill_file)"
latch=$("$NODE_BIN" --input-type=module -e '
  import { openTrip, readLedger } from "./src/ops/pnl.ts";
  try { const { rows, torn } = readLedger(process.argv[1]); const t = openTrip(rows);
    console.log(torn ? "ledger torn (last line incomplete)" : t ? `open trip since ${t.at} (${t.reason})` : "none");
  } catch (e) { console.log(`ledger unreadable: ${e.message}`); }' "$MM_STATE_DIR" 2>&1 || echo "latch check failed")
[[ $latch == none ]] || refuse loss_stop_latch "$latch; $(sweep loss_stop_latch)"

# 2. a fresh event-log directory per start (two starts in one second get a suffix; never an existing directory)
stamp=$(date -u +%Y%m%dT%H%M%SZ)
dir=$MM_DATA_ROOT/$stamp
i=0
until mkdir -m 0700 "$dir" 2>/dev/null; do
  i=$((i + 1))
  [[ $i -le 9 ]] || refuse run_dir "cannot create a new directory under $MM_DATA_ROOT"
  dir=$MM_DATA_ROOT/$stamp-$i
done
export MM_LOG_DIR=$dir

# 3. the maker itself
exec "$NODE_BIN" src/mm/run.ts --config "$MM_CONFIG" --live
