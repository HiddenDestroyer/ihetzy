# examples/strategies

`hello-taker.ts` is the smallest useful taker strategy: read it before writing your own. The
`Strategy` interface is in `src/sm/strategy/types.ts`. To use a strategy in the trader it must be
registered in `src/sm/strategy/index.ts` and given defaults in `STRATEGY_DEFAULTS` in
`src/core/trader.ts`; `docs/NEW-STRATEGY.md` shows the exact lines.
