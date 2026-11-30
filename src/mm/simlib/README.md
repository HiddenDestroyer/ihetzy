# src/mm/simlib: parts of the maker simulator

The maker simulator (`src/mm/sim.ts`) runs the real `MakerMachine` on a recorded event log, replacing the recorded
process's own orders with simulated ones. This folder holds its parts: the recorded world (books, trades, the
recorded account's orders, a queue model), the simulated venue for our orders, a tool that reconciles a simulated
run with what really happened on a live log, and small YES-space helpers shared with `src/mm/parity.ts`.
Everything here is pure and deterministic: same log + config + seed gives byte-identical output.

## Files

| File | What it does |
|---|---|
| `books.ts` | `RecordedBooks`: per managed market, the recorded YES book (snapshots and deltas), the recorded market trades, and the recorded account's resting orders (account frames + REST rows) over engine sequences. Gives the *foreign* book = recorded book minus the recorded account's orders. Foreign queue model: each level is a FIFO of `Chunk`s. |
| `venue.ts` | `SimVenue`: our orders at a simulated venue. Seeded latency + jitter per action, post-only reject on crossing (foreign top or our own opposite order), queue position behind displayed size, fills from recorded trades or the book moving through us, GTD expiry, merges. Answers with the same ctl events and `paper-acct` frames the live edge would log. `VenueWorld`, `VenueCfg`, `VFill`, `HORIZONS` (mid after 5 s / 60 s / 600 s for markouts). |
| `reconcile.ts` | CLI and `reconcile()`: run the simulator over a LIVE maker log and compare per second with the recorded process: resting sets, best prices, fills, positions, cash, churn, placement results, venue cancels, modelled vs heartbeat reward. |
| `yes.ts` | `yesSet` (orders -> YES-space levels), `setKey` / `setText`, `rewardShare` (the venue's LP score, using `lpWeight` / `lpCombine` from `src/engine/quote.ts`), `midOf`, `meanSe`, plain-text `table`, `parseTime`, formatting helpers. |

## Entry points

```
node src/mm/sim.ts <event-log dir> [--config config/mm.shadow.json] [--latency 20] [--jitter 20] [--seed 1] \
     [--from ISO] [--to ISO] [--set key=value ...] [--out fills.jsonl] [--quiet]
node src/mm/simlib/reconcile.ts <live event-log dir> [--latency 20] [--jitter 20] [--seed 1] [--heartbeats <replay output>]
```

`--set` takes dotted paths into the maker document (`--set quote.targetShare=0`). A log directory is the event
log layout of `src/core/log.ts` (`YYYY-MM-DD/HH.jsonl.gz`); a single `.jsonl` file also works (`readEvents`).
Recorded logs are not in this repo: record your own with
the maker in paper or shadow mode (`src/mm/run.ts`).

## What the simulator keeps and drops (from `src/mm/sim.ts` header)

- Kept from the log: market-stream frames, config documents (`--config` / `--set` replace the maker document),
  discovery results, the 1 s timer, operator kills, price feeds, and positions/cash of the first recorded REST
  resync (or the last one before `--from`).
- Dropped and replaced by `SimVenue`: the recorded `act` events, their ctl results, all account-stream frames,
  later resyncs, P&L checkpoints, all HTTP / WebSocket traffic.
- Same-sequence frames are reordered account -> trade -> book (`bySequence`, 500 ms window), because the venue gives
  a trade, its book and the account's own frame the same `sequence` but arrival order varies.

## Invariants

- Deterministic: one seeded random stream (`rng` from `src/sim/sim.ts`), one ordered queue of venue events, one
  draw per action in action order. Do not add `Math.random`, `Date.now` or iteration over unordered input.
- Each recorded trade's volume is used once (our orders take it best price first, then by arrival).
- A cancel that arrives after a fill does not undo it. Orders are post-only and resting only.
- A paper log's orders never were in the venue book, so they are NOT subtracted; shadow and live logs' are.
- Trade `price` is in the TAKER token's space; for MINT (both buy) and MERGE (both sell) trades the maker order is on
  the other token at `scale - price`. Size and price scales travel in every frame (100 / 100 observed on Agara).

## How to extend

- **Different fill model:** change `SimVenue` in `venue.ts`; keep the outputs (ctl events, `paper-acct` frames) the
  same shape so the machine cannot tell. Pin the new rule in `test/mm/sim/sim.test.ts` ("fill model" tests), and check
  it against frames you recorded yourself.
- **Different queue model:** `RecordedBooks` chunk logic in `books.ts` (decrease explained by: a trade not hitting
  the recorded account, then one chunk of exactly that size, oldest first, then from the back).
- **New metric in the report:** `MakerSim` / `report()` in `src/mm/sim.ts`, helpers in `yes.ts`.
- **Venue boundary:** nothing here decodes frames itself. `RecordedBooks` reads recorded frames and `SimVenue`
  writes its answers through the venue's maker section (`src/venue-api/maker.ts`: `decodeMarket`, `decodeAccount`,
  `encodeAccount`, `encodeBook`, `sequenceOf`, connection names), picked by `MakerSimOpts.venue` or the log's boot
  `cfg.mm.venue` (default Agara). The queue model assumes one engine sequence shared by book, trade and account
  frames (absent `sequenceOf`: log order). `test/mm/venue-neutral.test.ts` checks this boundary with a text-format
  venue defined in the test.

## Gotchas and limits

- No fees and no collateral checks in `SimVenue`; cash is tracked but never refuses an order.
- Without a chunk model (unit tests) the older queue rule applies: `ahead` only shrinks and never exceeds what is
  displayed. Results differ from the chunk model; do not compare runs across the two.
- An unexplained level decrease is taken from the back of the queue: a pessimistic default for our queue position.
- The frame semantics described in `books.ts` were derived from recorded venue frames, which are not shipped here.
- Trust level: checked with `reconcile.ts` against live logs, the simulator tracks placements, churn, two-sided time
  and modelled reward closely. Fills, queue position and P&L are much less certain: live fills are rare, so a few
  fills cannot validate the fill model. Treat simulated reward gains from pricing tricks as hypotheses and confirm
  them live. Bugs found by reconciling and fixed: trade price space on mint/merge trades, a trade and
  its book frame counted twice, own orders subtracted at the wrong moment, a stale machine view, and a queue model
  that never let a replaced foreign order fall behind ours.
- `reconcile.ts --heartbeats` exists because heartbeat `rewardPerDay` must come from the code that ran; re-deriving
  it by replay with newer code can differ.
