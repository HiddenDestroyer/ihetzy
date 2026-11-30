# src/strategy

Reviewed fair values for the maker, read from a JSON file on disk. `ReviewedFairs` implements the engine's
`FairSource` interface (`src/engine/types.ts`): given a market it returns the reviewed YES probability and its
deadline, or null. It is the fair source of the legacy engine loop (`src/engine/engine.ts`, tests only) and of the read-only
ops data source; the core maker (`src/mm`) reads the same file format through its own document path.

## Files

| File | What it does |
|---|---|
| `fairs.ts` | `ReviewedFairs(file)`: loads `{ fairs: { <condition id>: { probability, effective_deadline?, validUntil?, asOf? } } }`, re-reads the file when its mtime changes (checked at most every 5 s), keeps the previous good copy on a bad edit, `fair(market, now)`, `expiring(now, withinMs)` for health checks. |

## Who uses it

| Caller | How |
|---|---|
| `src/exchange/ops-source.ts` | `listFairs()` for the ops CLIs, from `$OPS_CONFIG_DIR/fairs.json` |
| `test/mm/differential.test.ts` | compares the core maker against the engine |

The core maker (`src/mm`) does NOT use this class. `src/mm/docs.ts` `parseFairs` and `src/mm/quoters/v2.ts` read the
same document "exactly as ReviewedFairs reads them", with a stricter whole-document check on acceptance. If you change
the format, change both and run `node --test "test/mm/*.test.ts"` (includes `fairs-file.test.ts`).

## Entry point

```ts
import { ReviewedFairs } from '../strategy/fairs.ts';
const fairs = new ReviewedFairs('config/fairs.json'); // throws on the first load if the file is bad
const f = fairs.fair(market, Date.now());              // { p, halfBand: 0, expiresAt, source: 'reviewed:<asOf>' } | null
```

Fairs are written by operators and scripts, not here: `node src/ops/apply-fairs.ts <file> --dir=<config dir>`
validates and merges a fairs update into that directory's `fairs.json`.

## Invariants

- Keys are condition ids, compared lower-case.
- `probability` must be strictly inside (0, 1); one bad row rejects the whole reload, and the previous copy stays in
  force (first load throws instead).
- `expiresAt` comes from `effective_deadline`, else `validUntil`; a missing or unparsable deadline means no expiry.
- A fair past its deadline is still returned. Callers treat it as stale (smaller cap, no growth through fair) and keep
  quoting; a stale fair must never darken a book (see the tick comment in `src/engine/engine.ts`).
- `halfBand` is always 0: reviewed fairs carry no model uncertainty.

## How to extend

- A model fair source (for example index ladders priced from a feed): implement `FairSource` in a new file here, or
  for the core maker implement `FairModel` in `src/mm/types.ts`. Add a test that pins stale and missing behaviour.
- New fields in the fairs file: add to `FairRow`, to `src/mm/docs.ts` `parseFairs`, and to the fairs-file tests.

## Gotchas

- Fair deadlines (`effective_deadline`) are the main operational chore: expired fairs push markets to the stale cap.
  Refresh them before they expire.
- The mtime check means an editor that writes the file in two steps can be read half-written; the bad parse is
  logged (`fairs_reload_failed`) and the old copy kept, so it heals on the next change.

## Legacy

Belongs to the engine-based maker loop. Kept because `src/exchange/ops-source.ts` still uses it. Agara-specific only
in that keys are Agara condition ids.
