# test/stocks: tests for the stock-perp feeds and stock research options

Pins the stock side of the taker: decoding of real stock-perp frames (`src/stocks/feeds.ts`), how the
`stale-quote` fair value behaves on a stock cycle (`src/sm/strategy/stale-quote.ts`), and the research gate options
that restrict trading to stock or crypto cycles (`src/sm/machine.ts`). No network: socket tests use a fake WebSocket.

```bash
node --test test/stocks/*.test.ts                     # whole folder
node --test test/stocks/feeds.test.ts
```

## Files

| File | What it pins |
|---|---|
| `feeds.test.ts` | Real frames recorded by `src/stocks/probe.ts`: Binance `bookTicker` to best bid/ask in exchange time mapped to the venue symbol; Bybit `orderbook.1` in matching-engine time; Hyperliquid `bbo` and `trades`; control frames, unknown connections and garbage decode to nothing; an unmapped instrument keeps its own name; `stockSockets` opens one connection per source and logs its subscriptions on open. |
| `fair.test.ts` | On a stock cycle (a Pyth symbol with no Bybit mapping) the fair value uses the relay print whatever `useBybit` says and ignores Bybit blindness; a price equal to the reference values exactly 50 although stock ties resolve Up (the model ignores the tie rule). |
| `gate.test.ts` | `risk.stocksOnly` buys only cycles without a Bybit symbol and `cryptoOnly` is its mirror; a non-empty `risk.symbols` allow-list restricts buys to the listed Pyth symbols. |

## What is not covered here

- The stock lead inside the trading `Decoder` (perp frames, relay/perp ratio, rebasing) is tested in
  `test/sm/state.test.ts` ("stock lead" tests).
- The stock taker hold and the maker pulling a side are tested in `test/sim/sim.test.ts`.
- `src/stocks/probe.ts` has no test (it is a thin network wrapper).

## Test patterns used here

- `feeds.test.ts` holds short real frames copied from a `src/stocks/probe.ts` recording, one per
  venue and message type, and decodes them with `decodeStockFeed(conn, raw)`. Expected values (bid, ask, exchange
  timestamp, mapped Pyth symbol) are read off the frame by hand.
- The socket test passes a fake `WebSocket` constructor to `stockSockets({ emit, WebSocket })`, starts the sockets,
  fires `open`, and checks that the subscribe frames were logged as `out` events before being sent.
- `fair.test.ts` and `gate.test.ts` build a `TradingMachine` with `state.bybitOf` lacking the stock symbol (that is
  what makes a cycle a stock cycle) and feed `cycle`, `ref` and `px` updates by hand.

## Why these matter

A stock-cycle taker depends on the perp quote being decoded with the exchange's own timestamp and on the fair value
ignoring Bybit for stocks; a silent change in either would have the taker trade on a stale or wrong price. The research options `stocksOnly` and `symbols` are how studies isolate one
stock; if they leak, a stock study quietly includes crypto fills.

## Adding a test

- A new perp venue or instrument: record a few real frames with `src/stocks/probe.ts`, paste them into
  `feeds.test.ts`, and assert on the decoded `StockQuote` (symbol mapping, bid, ask, exchange timestamp).
- A change to stock pricing in `State` or `stale-quote`: add the case to `fair.test.ts` with a hand-built cycle, a
  relay `px` update and, if used, a perp quote; assert the exact fair value.

## Related

- Sources: `src/stocks/feeds.ts`, `src/sm/strategy/stale-quote.ts` (`fairValue`), `src/sm/machine.ts` (`gate()`:
  `not_stock`, `not_crypto`, `not_listed` refusals).
- The whole repo's tests: `npm test`; type check: `npm run typecheck`.
- When the instrument table in `src/stocks/feeds.ts` changes (a perp listed or delisted), re-record frames for the new
  instrument rather than editing an existing frame by hand.
