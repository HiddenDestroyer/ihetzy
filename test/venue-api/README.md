# test/venue-api

The conformance suite for the venue boundary (`src/venue-api`). It runs against every adapter registered in
`src/venue-api/registry.ts` (the harness registers one, `agara`) and pins what the core relies on: a complete and
sane capability table with provenance, connection specs, fee bounds, rounding to the order tick, the pre-trade
check, the endpoint allowlist, decoding of the adapter's recorded sample into valid `Update`s, deterministic
decoding, reply classification, derived State / risk / simulator defaults, and that the core can build a machine, a
paper executor and (refusing) live credentials from the adapter.

| File | What it pins |
|---|---|
| `conformance.test.ts` | The suite above, once per registered adapter, plus the registry (lookup, unknown names, duplicates, name rules) and `roundToTick` on a deci-cent grid. |
| `renamed-venue.test.ts` | Registers a renamed copy of the Agara adapter before loading the suite, so every check also runs on a second adapter and the registry test stays non-exhaustive. |
| `all.ts`, `package.json` | Folder-as-module shim so the folder can also be run as `node --test test/venue-api/`; no tests of their own. |

```bash
node --test "test/venue-api/*.test.ts"
```

No network and no files: the adapter carries a short verbatim sample in its `conformance` section. A change to the
Agara adapter (`src/venue-api/agara.ts`) is not done until this suite passes; a new venue fact or reply shape gets a
fixture in that `conformance` section.
