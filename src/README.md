# src

All harness code. Each folder has its own README; start with the one you are changing.

| Folder | Role | Venue-specific? |
|---|---|---|
| `core/` | Event and action contract, event log, capture, replay, paper executor, trader process, network edge | `core/net/agara.ts`, `orders.ts`, `account.ts` are Agara |
| `venue-api/` | The venue boundary: adapter interface, capability table, registry with the Agara adapter, maker decode boundary | Contract is venue-neutral; one adapter (Agara) |
| `sm/` | Taker state machine: decoder, state, strategies, reconcile, risk gate | Up/Down cycle shaped; Agara feed names |
| `mm/` | Maker state machine: order identity, plan, caps, executors, maker simulator | Agara reward pools |
| `engine/` | Quote builder used by `mm/`; the rest is the legacy first maker engine | Agara |
| `sim/` | Taker simulator and scoring against recorded logs | Mostly generic |
| `exchange/`, `venue/` | Agara protocol: REST, streams, signing, frames, units; the maker's venue client and pacer | Agara |
| `ops/` | P&L ledger and loss stop, heartbeat, durable files, fair-value apply tool, coverage helpers | Mostly Agara |
| `dashboard/` | Local dashboard and text summary of any event log | Generic |
| `cyc/` | Cycle maker (older imperative loop, not on the event-log core) | Agara |
| `stocks/` | Stock-perp feeds and a probe for stock Up/Down cycles | Agara symbols |
| `strategy/` | Reviewed fair values file loader | Agara maker |
| `log.ts` | One-JSON-object-per-line process logger | Generic |

Dependency direction to aim for: `core` and `venue-api` at the bottom, machines (`sm`, `mm`) above
them, the Agara protocol code beside them, `sim`, `ops` and `dashboard` on top. Today some arrows point
the wrong way (`core` imports `sm`). `ROADMAP.md` tracks this.
