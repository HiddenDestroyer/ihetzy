# test/examples

Proves the offline walkthrough in `examples/` works: generate a synthetic session, replay it with zero
mismatches, show that changing the strategy produces mismatches, simulate and score, and get
byte-identical output across two runs; `score.ts` reconciles the registered strategy's shadow log with
every logged decision matched and none on one side only. `simulate.test.ts` pins `examples/simulate.ts` to the
stock builder (charged fee, arrival delay, reversal `q90File`), its rejection of unsupported config and invalid
options (exit 2 naming the option), the unregistered-strategy error, and the registration import in
`docs/NEW-STRATEGY.md`.

```bash
node --test "test/examples/*.test.ts"
```
