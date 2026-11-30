# Rules for contributors and AI coding agents

This file is for anyone changing this repo: people and AI coding agents alike. Read it before your first change.

## What this repo is

A trading harness for the Agara prediction-market venue: event log, pure state machines, exact replay, simulators,
executors (shadow, paper, live), P&L ledger and dashboard. Read `README.md`, then `docs/ARCHITECTURE.md`, then the
README of the folder you are about to change. `docs/LESSONS.md` and `docs/GOTCHAS.md` record mistakes that are
expensive to repeat; check them before designing anything.

## Hard rules

1. **Never trade live from tests, examples or CI.** Tests use fakes and recorded or synthetic data; they never open
   a connection to the venue or read real credentials. Anything that can send orders needs `"executor": "live"` in
   its config AND `--live` on the command line; do not weaken either switch. An AI agent must never run a live
   command, a deploy, or anything in `infra/` unless the human it works for asked for that exact action.
2. **Secrets come only from the environment.** Never print, log, commit or paste a key, token or private key. The
   event log must never contain one (`src/core/net/redact.ts`, tested). Test keys must be well-known public test
   keys, marked as such.
3. **Machines are pure.** A state machine reads time and data only from events. No `Date.now()`, no network, no file
   reads, no randomness without a logged seed, inside `src/sm`, `src/mm` machine code or any strategy.
4. **Log before acting.** An incoming message is logged verbatim before it is decoded; an outgoing request is logged
   before it is sent; an action is logged before it is executed.
5. **Replay must stay exact.** After any change to a machine, replay a log produced by the same code version:
   `node src/core/replay.ts <log dir> --machine <module>` must report 0 mismatches. `bash examples/walkthrough.sh`
   does this on a synthetic session.
6. **Wire values are integers.** Prices in ticks, sizes in shares or micro units. Never float-round a value that goes
   to the venue.
7. **A simulator number is a claim, not knowledge.** It becomes knowledge after a small live run whose fills the
   simulator reproduces. Say which of the two you are reporting.
8. **Research discipline.** Write the rule down before testing it. Split by date. Count independent outcomes (cycles
   or events), not fills. Report standard errors. Keep a count of every variant tried. Include the venue's fees and
   its hold on crossing orders. A recorded counterparty cannot react to you; say so when it matters.
9. **Small first.** A new live strategy starts at minimum size with a loss stop, and scales only after its live
   fills match the simulator (`docs/GO-LIVE-CHECKLIST.md`).

## Code conventions

- TypeScript, ESM, Node 24 or newer, run directly with native type stripping. Erasable syntax only: no `enum`, no
  `namespace`, no constructor parameter properties; `import type` for types; relative imports carry the `.ts`
  extension.
- Dependencies stay minimal (`viem` for signing). No frameworks.
- Tests use `node:test` and `node:assert/strict` and live under `test/`, mirroring `src/`. Every bug fix adds a test
  named after what it pins.
- One JSON object per line for process logs (`src/log.ts`).
- Folder names: `sm` is the taker state machine, `mm` the market maker, `cyc` the cycle maker.

## Before you say a change is done

```bash
npm run typecheck
npm test
npm run preflight        # adds clean-tree and optional replay checks
```

Then update the README of every folder you changed, and add a lesson to `docs/LESSONS.md` if you learned something
the next person would otherwise relearn.

## Adding things

| Task | Guide |
|---|---|
| New strategy | `docs/NEW-STRATEGY.md` |
| Research a strategy idea | `docs/RESEARCH-PROCESS.md` |
| Going live | `docs/GO-LIVE-CHECKLIST.md` |
| Venue behaviour | `docs/AGARA.md` |

## Reporting

Report plainly: what was done, what was verified, what was not. Quote numbers from logs and ledgers, not estimates.
Ask before anything that spends money, places orders, deploys, or cannot be undone.
