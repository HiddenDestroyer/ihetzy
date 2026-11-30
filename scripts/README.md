# scripts

| File | What it does |
|---|---|
| `preflight.sh` | Local gates before any deploy: Node version, typecheck, tests, clean git tree, optional replay check (`--replay <log dir> --machine <module>`), optional config validation (`--config <file>`), latch and kill-file report. The replay gate needs at least one event (the machine refuses a bootless input); paths are checked inside Node, so spaces are safe; an option without its value exits 2 |
| `validate-config.ts` | Validates the effective trader config (after the `TRADER_*` path overrides, via `applyEnvOverrides`) with the trader's own `validateConfig`: unknown keys refused, every strategy constructed |

```bash
npm run preflight
bash scripts/preflight.sh --replay <log dir> --machine src/core/machines/trader.ts --config config/trader.json
```

Nothing here touches a server or an account.
