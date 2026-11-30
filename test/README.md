# test

Mirrors `src/`. Built-in `node:test` and `node:assert/strict`, no framework.

```bash
npm test                                   # everything (a few minutes)
node --test "test/sm/*.test.ts"            # one folder (quote the glob; Node 25 rejects a bare directory)
node --test test/core/replay.test.ts       # one file
```

Tests never touch the network or a real venue account: REST goes to injected `fetch` stubs, sockets to fake
WebSocket classes, and credentials are fake values or publicly known test keys. The only sockets opened are local
(`test/core/h2.test.ts` starts an HTTP/2 server on 127.0.0.1; some process tests spawn child processes against
fakes). Several tests read files in `config/` and `infra/` as fixtures, and the code-version test reads the git
commit when it runs inside a git checkout.

Rule: a bug fix adds a test named after what it pins. Regression tests pin real failures; do not delete them when
refactoring.

| Folder | What it covers |
|---|---|
| `core/` | Event log, capture loop, replay, the trader process, the live order edge and HTTP/2 client (`src/core`) |
| `cyc/` | The cycle maker's model (`src/cyc`) |
| `dashboard/` | The dashboard aggregator and text summary (`src/dashboard`) |
| `engine/` | The quote builder and the legacy first engine (`src/engine`) |
| `examples/` | The runnable examples in `examples/` |
| `exchange/` | The Agara exchange client: signing vectors, REST, streams, parsers (`src/exchange`) |
| `mm/` | The market maker: machine, plan, identity, groups, simulator, live edge and process (`src/mm`, `src/venue`) |
| `ops/` | P&L ledger and loss latch, fair-value apply tool, ops account reads (`src/ops`) |
| `scripts/` | `scripts/preflight.sh` (spaced state/kill paths, `TRADER_*` overrides, empty replay logs, missing option values) and `scripts/validate-config.ts` (strategies constructed, unknown keys refused, env overrides) |
| `sim/` | The taker simulator and its runner (`src/sim`) |
| `sm/` | The taker state machine, decoder, risk gate and strategies (`src/sm`) |
| `stocks/` | Stock-perp feeds and the stock gate (`src/stocks`) |
| `venue-api/` | The conformance suite for the venue boundary (`src/venue-api`) |

Each folder has a README saying what its files pin.
