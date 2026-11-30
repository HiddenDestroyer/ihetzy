# src/stocks: fast stock-perp feeds for stock Up/Down cycles

Agara's stock Up/Down cycles settle on the venue's Pyth relay, which prints once a second. Public stock perpetuals
on Binance, Bybit and Hyperliquid trade continuously and can move before the next relay print, so they play the role
for stock cycles that Bybit plays for crypto cycles. This folder maps the venue's stock symbols to those perps, opens
the logged sockets, decodes their frames, and has a probe that records the relay next to them so you can measure the
relationship yourself.

## Files

| File | What it does |
|---|---|
| `feeds.ts` | `STOCK_INSTRUMENTS` (venue Pyth symbol to Binance / Bybit / Hyperliquid instrument, `proxy` for an ADR of another listing), `STOCK_CONN` (`stk-binance`, `stk-bybit`, `stk-hl`), `stockSockets(opts)` (one `LoggedSocket` per source, not started), `decodeStockFeed(conn, raw)` (pure: Binance `bookTicker`, Bybit `orderbook.1`, Hyperliquid `bbo` and `trades` to `StockQuote`). |
| `probe.ts` | Records the Pyth relay (SSE on connection `pyth`) for stock symbols next to the perp feeds for N minutes into an ordinary event log. `RELAY_ONLY` lists stocks with no perp anywhere. |

`src/core/capture.ts` opens these sockets when `stocks: true` (trader config `stockFeeds: true`, or
`CAPTURE_STOCKS=1` for the capture service). `src/sm/state.ts` decodes `stk-bybit` and `stk-binance` frames itself
and uses them only for symbols listed in `state.stockLead` (`STOCK_LEADS` is an example map).

## Commands

```bash
# record relay + perps for 10 minutes (public endpoints; opens network connections)
node src/stocks/probe.ts --minutes 10 --dir /tmp/stocks-probe [--syms Equity.US.NVDA/USD,Equity.HK.2513/HKD] \
    [--venues binance,bybit,hl] [--base https://app.agara.xyz]
# replay or inspect the result like any event log
node src/core/replay.ts /tmp/stocks-probe
node --test test/stocks/*.test.ts
```

Default `--dir` is `data/stocks-probe/run-<stamp>` (created; `/data/` is git-ignored).

## Invariants (never break)

1. Perp prices are USD(T) per share, not the relay's currency. Use them for CHANGES through a running relay/perp
   ratio, never as levels (`state.stockBasisAlpha`, `stockRebaseBp`).
2. A configured stock is priced only while its perp quote is valid and the ratio is fresh; it never falls back to the
   relay silently (`src/sm/state.ts` `StateConfig.stockLead`).
3. Frames are logged verbatim by `LoggedSocket` before `decodeStockFeed` sees them; the decoder is pure.
4. Connection names `stk-binance`, `stk-bybit`, `stk-hl` are part of the log format; never rename them.

## How to extend

- **A new stock**: add its Pyth symbol and instruments to `STOCK_INSTRUMENTS` (check each venue's instrument list;
  mark ADRs `proxy: true`). To trade on it, add it to `STOCK_LEADS` in `src/sm/state.ts` only after measuring the lead,
  and to the trader config's `state.stockLead`. Test: a recorded frame in `test/stocks/feeds.test.ts`.
- **A new perp venue**: add a `StockVenue`, a connection name, a branch in `stockSockets` and `decodeStockFeed`, a
  `Src` in `src/sm/state.ts` and its decoding in `Decoder`.

## Gotchas and lessons

- The venue has been observed to hold a crossing (taker) order on a stock cycle for roughly a tenth of a second
  before matching; an order must leave inside the right part of the wall-clock second (`stale-quote` `phaseFromMs` /
  `phaseToMs`).
- Quiet perps off-hours: the Binance socket uses a 90 s silence limit; Hyperliquid drops a socket silent for 60 s.
- The capture only follows `ACTIVE` series, so a session can start recording a few minutes late.
- Stock ties resolve Up but the stale-quote fair value returns exactly 50 at the reference (`test/stocks/fair.test.ts`).

## Agara-specific or unfinished

- Symbols are Agara's Pyth names (`Equity.HK.2513/HKD`); instrument availability was checked once when the table was
  built. Perps get listed and delisted: re-check before relying on an entry.
- `stk-hl` is recorded but not decoded by the trading `Decoder` (the `Src` type has no `stk-hl`).
- No analysis tools for probe recordings ship here; read them with `src/core/replay.ts` or your own log reader.
