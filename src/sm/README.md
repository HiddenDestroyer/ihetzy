# src/sm: the taker trading machine (decode, state, strategies, reconcile, risk gate)

`sm` is the taker's state machine: raw log events in, `place` / `cancel` actions out. It is pure,
synchronous and deterministic; time comes only from event times. The same `TradingMachine` runs live inside
`src/core/trader.ts`, in replay (`src/core/machines/trader.ts`) and in the offline simulator (`src/sim`), so
a strategy is written once. (The folder name is historical: `sm` = taker machine, `mm` = market maker.)

Background: `docs/ARCHITECTURE.md` (how the machines fit together) and `src/venue-api/README.md` (the venue
boundary: decoder, state and risk defaults come from the `agara` adapter).

## Pipeline

```
Event --Decoder.decode--> Update[] --State.apply--> State
                                     |-- strategies: before(st,t) / after(st,u) / desired(st,now,u) -> Wanted[]
                                     |-- reconcile(wanted, st, cid) -> Planned[] (place / cancel)
                                     `-- gate(a, t): risk limits, halts, kill -> Action[] (each applied back as {u:'sent'})
```

`TradingMachine.update(e)` takes raw events (live, replay). `TradingMachine.step(u, decide?)` takes normalized
updates (simulator, legacy adapter).

## Files

| File | What it does |
|---|---|
| `state.ts` | Machine 1. `Update` union, `Decoder` (Agara raw events to updates), `State` (books in Up space, cycles, Pyth prints with realised vol and Pyth/Bybit basis, exchange tops, own orders, positions, cash, reserves, feed health). `StateConfig` / `DEFAULT_STATE` (Agara's; venue order rules `sizeStep`, `minPrice`, `maxPrice`, `cryptoSymPrefixes`), `SLOT` (feed slots by role), `STOCK_LEADS`, `srcOf`, `FRAME_KEEP_MS`. |
| `machine.ts` | `TradingMachine` (the loop above; venue decoder, State and risk defaults from the adapter registry), `RiskConfig` / `DEFAULT_RISK`, `MachineConfig` (`venue`, `decoder`), `DEFAULT_VENUE`. Halts are sticky; while halted or killed only own resting orders are cancelled. |
| `reconcile.ts` | Machine 3. Wanted versus live orders: keep a resting order that is still wanted, cancel the rest; no new order on a cycle with anything unresolved; at most one new order per cycle per call; deterministic cids (`<prefix><n>`). |
| `acct.ts` | Pure classification of order traffic (`reqKind`, `classifyPlace`, `classifyLookup`, `classifyCancel`, `TERMINAL`), shared by the live edge and the decoder so both read a response identically. Matches on URL path, so `paper:/order/v1/...` classifies like the real thing. |
| `legacy.ts` | `LegacyAdapter`: old recorder rows (`mkt`, `ref`, `res`, `book`, `trade`, `px`, `by`, `conn`, `gap`, `boot`) to the same updates. |
| `math.ts` | `Phi`, `phi`, `invPhi`, `median`, and `deci` / `comp` (exact deci-cent rounding and the 100 - p complement). |
| `strategy/` | Machine 2: strategies (own README). |

## Key types

- `Update`: `cycle`, `ref`, `result`, `book`, `trade`, `px` (settlement relay print), `bybit` (fast exchange top),
  `tick` (frame with unchanged top, liveness only), `conn`, `gap`, own-order lifecycle (`hash`, `ack`, `accepted`,
  `fill`, `cancelled`, `rejected`, `terminal`, `resync`), `ctl` (kill / unresolved), `sent`, `timer`.
- `Src = 'agara' | 'acct' | 'pyth' | 'bybit' | 'stk-bybit' | 'stk-binance'`. Read `'agara'` as "the
  prediction-market book", `'pyth'` as "the settlement price feed" and `'bybit'` as "the fast exchange lead".
- Prices in `State` are cents of the named token, Up books kept in Up space (a Down level at q is an Up level at
  100 - q). `StateConfig.priceTick`: 1 for Agara whole cents; a venue with deci-cent ticks would set 0.1. Sizes are
  shares.
- `StateConfig.refAuthority`: `'first'` (Agara: first of relay print at reference time and venue reference) or
  `'official'` (only the venue's published reference counts).

There is no CLI in this folder. Run it through `src/core/trader.ts`, `src/core/replay.ts` or `src/sim/run.ts`.

## Invariants (never break)

1. **Pure.** No `Date.now()`, no network, no file reads, no unseeded randomness anywhere in `src/sm`. Time is `u.t`.
2. **The gate has the last word** on every order whatever the strategy wants. Research defaults leave the live-test
   limits off (`Infinity` / `false`); trader configs turn them on. JSON `null` means `Infinity` for the numeric limits.
3. **Halts latch.** A non-zero fee (with `haltOnFee`), a rejection not in `expectedRejects`, an INSUFFICIENT_COLLATERAL
   cancel, an unresolved order, the loss stop, trailing stop, `ddHaltUsd`, `maxLosingCycles`: `halted` is set once and
   never cleared inside the machine. The trader persists it as `latch.json`.
4. **Own orders on a shared account are attributed by hash first, then venue id.** Anything the decoder cannot
   attribute (another process's fills and cancels on the same account) is dropped and never touches our positions
   or P&L.
5. **One unresolved order per cycle** (reconcile) and, live, one in flight overall (`maxOpenOrders: 1`).
6. **Deterministic cids** from a counter with a prefix (`m` default, `s` in the simulator).
7. **Same input, same output.** A change that alters decisions on an old log must be deliberate, and replay of logs
   from the current code must still report 0 mismatches.

## How to extend

- **New strategy**: see `strategy/README.md` and `docs/NEW-STRATEGY.md`.
- **New decoder**: write it in the venue adapter (`src/venue-api/`), never as a branch of `Decoder` here.
  `TradingMachine` takes it from the registry by `MachineConfig.venue` (default `'agara'`), with the adapter's
  `stateDefaults()` / `riskDefaults()` under the config; use `SLOT.venue` etc. for feed slots. Rules for any decoder:
  emit the `cycle` at first sight of a market, before its first book; emit a snapshot of both outcomes as ONE `book`
  update with `snap: true` (State clears the whole shared book on any snapshot); emit `gap` on any sequence or
  checksum break.
- **New risk limit**: add it to `RiskConfig` and `DEFAULT_RISK` (off by default), enforce it in `gate()` or `step()`,
  validate it in `src/core/trader.ts` `validateConfig`, and pin it in `test/sm/gate.test.ts`. If it depends on an exact
  realized ledger, add it to the `strictReserves` list in the constructor.
- **New `State` field**: update it only in `apply()`; strategies read it.

## Gotchas and lessons

- Missing executions: with any drawdown-based limit on, `State` reserves the full premium of a pending order and
  charges a terminal order's missing fills at settlement (fail closed). Tests: `test/sm/trail-*.test.ts`,
  `test/sm/close-fav-safety.test.ts`.
- Marked open P&L is not used for the trailing stop: a book that empties near a cycle's end marks a position at zero
  and would latch a day that is in fact ahead (see the `machine.ts` comment).
- Several market sockets: one socket closing loses only its own books; only the last closing takes the feed down
  (`test/sm/health.test.ts`).
- `lead: 'binance-fut'` makes Binance futures drive the fast price and ignores Bybit (observed to move 10-20 ms
  earlier on the same symbols).
- Stock cycles are priced from the relay alone unless `state.stockLead` maps the symbol to a perpetual; a configured
  stock never silently falls back to the relay.

## Agara-specific or unfinished

- `Decoder` is Agara only (frames via `src/exchange/frames.ts`, Pyth payloads, Bybit/Binance tops, Agara REST order
  replies). `TradingMachine` constructs it internally (`this.dec = new Decoder(...)`): there is no decoder injection,
  so `update(e)` consumes only Agara-format events. Other data enters only through `step(u)`.
- `Src` and `bybit` update names are historical. `DEFAULT_STATE.bybitOf` maps `Crypto.BTC/USD` etc. to Bybit symbols.
- `haltOnFee: true` assumes a zero-fee venue; a config for a venue that charges a taker fee must set it false.
