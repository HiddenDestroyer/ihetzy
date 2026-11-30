# Go-live checklist

Every gate must pass before a process that can place orders starts with real money: a new strategy,
a changed strategy, a config change, a new host. Nothing here is optional because the change is small.
The order is always the same: shadow, then paper, then live at minimum size with a loss stop, and
scale only after the live fills match the simulator.

## 0. Are you allowed to trade?

Before anything else, check that you are permitted to trade on Agara from your jurisdiction, and read
and follow the venue's terms of use. This harness does not check either for you. If the answer is not
a clear yes, stop here.

## Automated gates (scripts/preflight.sh)

```bash
bash scripts/preflight.sh --replay <recent log dir> --machine <module> --config <the config you will run>
# or: npm run preflight -- --replay … --machine … --config …
```

It prints one PASS / FAIL / skip line per gate and exits 1 if any gate failed. A `skip` is a FAIL for
going live.

| Gate | Check | Fix if it fails |
|---|---|---|
| node | Node 24 or newer | install Node 24 |
| types | `npx tsc --noEmit` is clean | fix the types; never cast them away to pass |
| tests | `npm test` passes (the whole suite) | fix the code or the test; a skipped test needs a written reason |
| git | clean working tree, at least one commit | commit what you deploy: the commit is the version you can replay against later |
| replay | `node src/core/replay.ts <dir> --machine <module>` exits 0 with at least one event and `0 mismatches`; both machines refuse a log without its boot event (empty directory, `--from` slice) | see below |
| config | `node scripts/validate-config.ts <file>`: the trader's own `validateConfig` on the effective config (`TRADER_*` path overrides applied, unknown keys refused, every strategy constructed) | fix the config; a typo must never switch a limit off |
| state | no `latch.json` in the config's `stateDir`; reports whether the kill file exists | a latch is a halt from an earlier run: a person reviews it and deletes it, never a script |

### Replay of a recent log

Take a recent log of the SAME machine (taker: `src/core/machines/trader.ts`; maker:
`src/core/machines/maker.ts`), ideally the last paper or shadow run, produced by the code you are about
to run. It must replay with 0 mismatches. A mismatch means the code now decides differently from what
it logged, so you cannot explain a live session afterwards. For a deliberate behaviour change, replay a
fresh paper or shadow log made with the new code, and note in the commit which older logs stop
replaying exactly.

## Manual gates (write the answers down)

1. **Shadow and paper came first.** The strategy ran in shadow (`executor: "none"`) and in paper
   (`executor: "paper"`, for example `config/trader.json`; for the maker `config/mm.shadow.json` and
   `config/mm.paper.json`) on live data for at least one full session, and replays with 0 mismatches.
2. **Config is the one you validated.** The file you pass to the trader is the file preflight checked;
   `executor` is `live` only in the live config, and the process also needs `--live`.
3. **Live limits are set and small.** `validateConfig` requires for live: `maxSharesPerOrder`,
   `maxCycleUsd`, `maxTotalUsd`, `maxOrdersPerMin`, `maxOrdersPerHour`, `maxOpenOrders`, `lossStopUsd`,
   and `lossBudget`, `requireSync`, `knownCyclesOnly`, `haltOnFee` all true. For a first run use
   `maxOpenOrders: 1`, the venue's minimum order size and a loss stop you can afford to lose.
4. **Kill file works.** Know the path (`killFile`). `touch <killFile>` stops new orders within 200 ms
   and cancels only our own resting orders. Test it once on paper before live.
5. **Loss latch is understood.** Any halt (loss stop, fee, unexpected rejection, unresolved order,
   trailing stop) is written to `<stateDir>/latch.json`; while it exists the trader starts halted.
   The ledger `<stateDir>/ledger.json` carries realized P&L across runs and counts toward the loss stop;
   never delete it to get more room.
6. **One order at minimum size first.** On a new venue account or order path, run the place-and-cancel
   strategy (`place-cancel`: one order that cannot fill) before the strategy itself. Then the strategy
   at minimum size, one order in flight.
7. **The simulator agrees with paper.** `node src/sim/score.ts <paper log dir>` shows the paper
   decisions and the simulator's on the same data: nothing only on one side without an explanation.
   `score.ts` does NOT apply the taker hold, fees, pull/reaction or arrival delay, and uses the first
   boot's paper settings for every session (`src/sim/README.md`, `ROADMAP.md`). Check those frictions by
   hand: rerun `node src/sim/run.ts` on the same data with the venue's hold and fee, and write down how
   far the fills and P&L move. With a hold or fees a clean `score.ts` alone is not agreement.
8. **Nothing else is disturbed.** If you also run a market maker, the strategy's markets are not the
   maker's (the trader blocks `makerMarkets`; check the file is current), and maker and taker use
   separate venue accounts. A running maker is not restarted or stopped for this.
9. **Secrets.** Credentials only from the environment; nothing new in the log
   (`src/core/net/redact.ts`); nothing committed.

## After the first live session

- `node src/core/replay.ts <live log dir> --machine src/core/machines/trader.ts` -> 0 mismatches.
- `node src/sim/score.ts <live log dir>`: every live fill next to the simulator's. Report realized P&L
  from the ledger, not an estimate.
- Scale only after about 25 live fills match the simulator (`docs/NEW-STRATEGY.md` step 10).


---

📡 daily picks: [https://194-242-56-10.sslip.io/m/gh](https://194-242-56-10.sslip.io/m/gh)
