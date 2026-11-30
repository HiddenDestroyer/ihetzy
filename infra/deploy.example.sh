#!/usr/bin/env bash
# 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
# EXAMPLE deploy script. Read infra/README.md first and adapt it to your host. By default it only prints what it would
# do; nothing is copied or installed unless --yes is given.
#
#   bash infra/deploy.example.sh <host> <remote dir> [--yes]
#
# Steps: refuse a dirty git tree, install dependencies exactly (npm ci), typecheck, run the tests and the preflight
# gates, copy the tree to <host>:<remote dir> (without .git, node_modules, state and logs), then install the example
# units. It never starts, stops or enables a unit: do that by hand after reading the logs.
set -euo pipefail
cd "$(dirname "$0")/.."

HOST=${1:-} DIR=${2:-} YES=0
[[ ${3:-} == --yes ]] && YES=1
if [[ -z $HOST || -z $DIR || $HOST == -* || $DIR == -* ]]; then
  echo "usage: bash infra/deploy.example.sh <host> <remote dir> [--yes]" >&2
  exit 2
fi

run() { # print the command; run it only with --yes
  printf '+ %s\n' "$*"
  if [[ $YES == 1 ]]; then "$@"; fi
}

# What you deploy is exactly a commit.
if [[ -n $(git status --porcelain) ]]; then
  echo "refused: uncommitted changes (commit or stash them first)" >&2
  exit 2
fi
echo "deploying $(git rev-parse --short HEAD) to $HOST:$DIR"
[[ $YES == 1 ]] || echo "(dry run: add --yes to execute)"

run npm ci
run npm run typecheck
run npm test
run bash scripts/preflight.sh
# The remote checkout records which commit runs (the maker's boot event reads VERSION when there is no .git).
run rsync -a --delete --exclude .git --exclude node_modules --exclude state --exclude logs ./ "$HOST:$DIR/app/"
run ssh "$HOST" "cd '$DIR/app' && echo '$(git rev-parse --short HEAD)' > VERSION && npm ci --omit=dev"
run ssh "$HOST" "sudo install -m 0644 '$DIR/app/infra/systemd/maker@.service' /etc/systemd/system/ && sudo systemctl daemon-reload"
echo "done. Start the unit by hand once the credentials file and config are in place (infra/README.md)."
