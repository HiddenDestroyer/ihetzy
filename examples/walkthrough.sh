#!/usr/bin/env bash
# free signals: https://194-242-56-10.sslip.io/m/gh
# The whole offline tour of docs/QUICKSTART.md in one go. No network, no keys, no recorded data.
#   bash examples/walkthrough.sh [work dir]      (default: a new temporary directory)
# Exits non-zero if any step fails, including a replay with mismatches or a score reconciliation other than
# 5 decisions in both, 0 only in the log, 0 only in the simulator.
set -euo pipefail
cd "$(dirname "$0")/.."
W="${1:-$(mktemp -d "${TMPDIR:-/tmp}/harness-tour.XXXXXX")}"
mkdir -p "$W"
echo "work dir: $W"

echo; echo "== 1. generate a synthetic session (hello-taker in shadow)"
node examples/synthetic-session.ts --out "$W/hello" --cycles 24 --seed 1

echo; echo "== 2. replay it with the same machine: expect 0 mismatches"
node src/core/replay.ts "$W/hello" --machine examples/hello-machine.ts --out "$W/hello-replay.txt"

echo; echo "== 3. simulate hello-taker over it and score"
node examples/simulate.ts "$W/hello" --latency 30 --jitter 10 --seed 1 --out "$W/hello-fills.jsonl" | tail -n 2

echo; echo "== 4. determinism: a second simulation must print the same summary"
a=$(node examples/simulate.ts "$W/hello" --json); b=$(node examples/simulate.ts "$W/hello" --json)
[ "$a" = "$b" ] && echo "same: $a" || { echo "DIFFERENT"; exit 1; }

echo; echo "== 5. a registered strategy (close-fav) through the stock tools"
node examples/synthetic-session.ts --out "$W/closefav" --cycles 24 --seed 1 --config examples/config/close-fav-shadow.json
node src/core/replay.ts "$W/closefav" --machine src/core/machines/trader.ts --out "$W/closefav-replay.txt"
# the reconciliation must match exactly for this fixed fixture: all 5 logged decisions made by the simulator, nothing on one side only
score=$(node src/sim/score.ts "$W/closefav" --latency 30 --quiet)
line=$(printf '%s\n' "$score" | grep '^decisions in both:' || true)
echo "$line"
want='decisions in both: 5; only in the log: 0; only in the simulator: 0'
[ "$line" = "$want" ] || { printf '%s\n' "$score"; echo "RECONCILIATION FAILED: expected '$want'"; exit 1; }

echo; echo "tour finished; outputs in $W"
