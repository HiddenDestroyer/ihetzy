#!/usr/bin/env bash
# 📡 Signals → https://194-242-56-10.sslip.io/m/gh
# Preflight gates before any deploy, paper run or live test (docs/GO-LIVE-CHECKLIST.md). Local only: no network
# (apart from what `npm test` itself does, which is nothing), no live systems, no secrets.
#
#   bash scripts/preflight.sh [--replay <log dir> --machine <module>] [--config <trader config>]... [--allow-dirty] [--skip-tests]
#
# Gates, in order (every gate runs; the exit code is 1 if any failed):
#   node     Node >= 24 (native type stripping)
#   types    npx tsc --noEmit
#   tests    npm test (the whole suite: node --test over test/ and src/)
#   git      a clean working tree with at least one commit (what you deploy is exactly a commit)
#   replay   (with --replay) node src/core/replay.ts <dir> --machine <module>: exit 0, at least one event and
#            "0 mismatches" (the machine itself refuses an input without its boot event)
#   config   (with --config) node scripts/validate-config.ts <file>: the trader's own validateConfig on the effective
#            config (TRADER_* path overrides applied, unknown keys refused, every strategy constructed)
#   state    (with --config) no latch.json in the config's stateDir (a latched halt needs an operator's review);
#            reports whether the kill file exists (present = the trader starts killed and sends nothing)
set -uo pipefail
cd "$(dirname "$0")/.."

REPLAY="" MACHINE="" CONFIGS=() ALLOW_DIRTY=0 SKIP_TESTS=0
# a two-argument option without its (non-empty, non-option) value is a usage error, never a silent loop
need() { if [ $# -lt 2 ] || [ -z "$2" ] || [ "${2#--}" != "$2" ]; then echo "$1 needs a value" >&2; exit 2; fi; }
while [ $# -gt 0 ]; do
  case "$1" in
    --replay) need "$@"; REPLAY="$2"; shift 2 ;;
    --machine) need "$@"; MACHINE="$2"; shift 2 ;;
    --config) need "$@"; CONFIGS+=("$2"); shift 2 ;;
    --allow-dirty) ALLOW_DIRTY=1; shift ;;
    --skip-tests) SKIP_TESTS=1; shift ;;
    -h|--help) sed -n '2,16p' "$0"; exit 0 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done
if [ -n "$MACHINE" ] && [ -z "$REPLAY" ]; then echo "--machine needs --replay <log dir>" >&2; exit 2; fi
if [ -n "$REPLAY" ] && [ -z "$MACHINE" ]; then echo "--replay needs --machine <module> (e.g. src/core/machines/trader.ts)" >&2; exit 2; fi

RESULTS=() FAILED=0
pass() { RESULTS+=("PASS  $1  $2"); }
fail() { RESULTS+=("FAIL  $1  $2"); FAILED=1; }
skip() { RESULTS+=("skip  $1  $2"); }
TMP="$(mktemp -d "${TMPDIR:-/tmp}/preflight.XXXXXX")"; trap 'rm -rf "$TMP"' EXIT

# node
major="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
if [ "$major" -ge 24 ]; then pass node "v$(node -p process.versions.node)"; else fail node "need Node >= 24, have $(node --version 2>/dev/null || echo none)"; fi

# types
echo "== types: npx tsc --noEmit"
if npx tsc --noEmit > "$TMP/tsc.txt" 2>&1; then pass types "tsc --noEmit clean"; else cat "$TMP/tsc.txt" | head -40; fail types "$(grep -c 'error TS' "$TMP/tsc.txt") type errors"; fi

# tests
if [ "$SKIP_TESTS" = 1 ]; then skip tests "--skip-tests given (NOT acceptable before a live deploy)"
else
  echo "== tests: npm test"
  if npm test > "$TMP/test.txt" 2>&1; then pass tests "$(grep -E '^# (pass|fail) ' "$TMP/test.txt" | tr '\n' ' ')"
  else grep -E '^not ok|^# (pass|fail)' "$TMP/test.txt" | head -40; fail tests "$(grep -E '^# fail ' "$TMP/test.txt" || echo 'npm test failed') (full output: rerun npm test)"; fi
fi

# git
if ! git rev-parse --is-inside-work-tree > /dev/null 2>&1; then fail git "not a git repository"
elif ! git rev-parse --verify -q HEAD > /dev/null; then
  if [ "$ALLOW_DIRTY" = 1 ]; then skip git "no commit yet (--allow-dirty)"; else fail git "no commit yet: commit what you deploy"; fi
else
  dirty="$(git status --porcelain | wc -l | tr -d ' ')"
  head="$(git rev-parse --short HEAD)"
  if [ "$dirty" = 0 ]; then pass git "clean at $head"
  elif [ "$ALLOW_DIRTY" = 1 ]; then skip git "$dirty uncommitted paths at $head (--allow-dirty)"
  else git status --short | head -20; fail git "$dirty uncommitted paths at $head"; fi
fi

# replay
if [ -n "$REPLAY" ]; then
  echo "== replay: $REPLAY with $MACHINE"
  if [ ! -e "$REPLAY" ]; then fail replay "no such log: $REPLAY"
  else
    node src/core/replay.ts "$REPLAY" --machine "$MACHINE" --out "$TMP/replay.txt" 2> "$TMP/replay.err"; rc=$?
    line="$(grep -E '^replayed ' "$TMP/replay.err" | tail -n 1)"
    if [ $rc = 0 ] && echo "$line" | grep -q ' 0 mismatches' && ! echo "$line" | grep -q '^replayed 0 events'; then pass replay "$line"
    else tail -n 20 "$TMP/replay.err"; fail replay "${line:-replay crashed (exit $rc)}"; fi
  fi
else skip replay "no --replay given (required before live: replay a recent log of the running machine)"; fi

# config + state
if [ ${#CONFIGS[@]} -eq 0 ]; then skip config "no --config given"; fi
for c in "${CONFIGS[@]+"${CONFIGS[@]}"}"; do
  echo "== config: $c"
  if node scripts/validate-config.ts "$c" > "$TMP/cfg.txt" 2>&1; then pass config "$c valid"; else cat "$TMP/cfg.txt"; fail config "$c invalid"; continue; fi
  # stateDir / killFile as the trader resolves them (applyEnvOverrides in src/core/trader.ts), checked inside Node:
  # one result per line ("FAIL|PASS|note<TAB>gate<TAB>text"), so paths with spaces are never split by the shell.
  while IFS=$'\t' read -r kind gate text; do
    if [ "$kind" = FAIL ]; then fail "$gate" "$text"; elif [ "$kind" = PASS ]; then pass "$gate" "$text"; else RESULTS+=("note  $gate    $text"); fi
  done < <(node --input-type=module -e '
    import { existsSync, readFileSync } from "node:fs";
    import { join } from "node:path";
    import { pathToFileURL } from "node:url";
    const [file, root] = process.argv.slice(1);
    const { applyEnvOverrides } = await import(pathToFileURL(join(root, "src/core/trader.ts")).href);
    const c = applyEnvOverrides(JSON.parse(readFileSync(file, "utf8")));
    const latch = join(c.stateDir, "latch.json"), kill = c.killFile;
    const out = (...f) => console.log(f.join("\t"));
    if (existsSync(latch)) out("FAIL", "state", `${file}: latched halt in ${latch}: review it; only an operator deletes it`);
    else out("PASS", "state", `${file}: no latch in ${c.stateDir}`);
    if (existsSync(kill)) out("note", "kill", `${kill} EXISTS: the trader will start killed (sends nothing) until it is removed`);
    else out("note", "kill", `${kill} absent; touch it to stop new orders within 200 ms`);
  ' "$c" "$PWD" || echo "FAIL	state	$c: could not resolve stateDir/killFile")
done

echo; echo "== preflight summary"
printf '%s\n' "${RESULTS[@]}"
if [ "$FAILED" = 1 ]; then echo "PREFLIGHT FAILED"; exit 1; fi
echo "PREFLIGHT PASSED"
