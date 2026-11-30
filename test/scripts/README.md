# test/scripts

Tests of `scripts/`: `preflight.test.ts` runs `scripts/preflight.sh` against temporary git repos and configs (gate
results, refusals, options without values), `validate-config.test.ts` runs `scripts/validate-config.ts` on valid and
invalid trader configs. No network, no real account.

```bash
node --test test/scripts/*.test.ts
```
