# examples

An offline tour that needs no network, keys or recorded data. Follow `docs/QUICKSTART.md`.

| File | What it does |
|---|---|
| `synthetic-session.ts` | Writes a deterministic 5-minute BTC Up/Down event log in Agara's frame shapes, with a strategy running in shadow so its actions are logged |
| `strategies/hello-taker.ts` | A minimal, commented taker `Strategy` |
| `hello-machine.ts` | Machine factory that builds the taker machine with `hello-taker` (it is not in the strategy registry). Its `makeExampleStrategy` is the one place to add another unregistered strategy; simulate, synthetic-session and replay all use it |
| `simulate.ts` | Runs the simulator over a log with hold, fees and date splits, then scores. Same builder as `src/sim/run.ts` (every supported `sim` key, `state.lead`, reversal `q90File`); unknown config keys and invalid options are rejected (exit 2) |
| `walkthrough.sh` | Runs the whole tour; fails unless replays have 0 mismatches and the score reconciliation is exactly 5 in both, 0 only logged, 0 only simulated |
| `config/` | Configs for the tour: `hello-taker.json`, and `close-fav-shadow.json` showing the stock tools on a registered strategy |

```bash
bash examples/walkthrough.sh
```
