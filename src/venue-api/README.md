# src/venue-api: the venue boundary

This folder is the boundary between the Agara harness and the Agara venue. It states, in one interface
(`VenueAdapter` in `types.ts`), everything the shared core needs from the venue: how traffic is recorded, how raw
frames decode into normalized updates, how orders are checked, sent and classified, how the account is reconciled,
what the simulator should assume, and what the market maker reads. The core is the event log, the state machines,
replay, the simulator and the trader.

There is one adapter, `agara` (`agara.ts`). The seam exists for two reasons:

- **Agara wire details live in one place.** Decoders, reply classification, the endpoint allowlist, the capability
  table (tick, size step, notional limits, taker hold, settlement) and the credential checks are reached through the
  adapter, so the machines and the simulator do not hard-code them.
- **The conformance suite pins them.** `test/venue-api/conformance.test.ts` runs against every registered adapter: a
  change to how Agara frames decode, how replies classify or what the table says shows up as a failing test, not as
  a quiet behaviour change in a live run.

## Who reads what

| Core part | What it takes from the adapter |
|---|---|
| `TradingMachine` (`src/sm/machine.ts`, `MachineConfig.venue`, default `'agara'`) | `newDecoder({lead})` behind the core paper decoder; `stateDefaults()` under `cfg.state`; `riskDefaults()` under `cfg.risk`; `'ctl'` decoded by the core when the adapter's `ctl` ConnSpec says `decoded: false` |
| Trader replay (`src/core/machines/trader.ts`) | the boot event's `trader.venue` (absent = Agara: every older log) |
| Simulator runner (`src/sim/run.ts --venue`) | `recording.ingest` (external recorder) or `newDecoder()` over the log; `sim.simDefaults()` under `config.sim`; `sim.fee` unless the config gives `feeCentsPerShare` / `takerFeeRate` |
| Trader (`src/core/trader.ts`, config `venue`) | `recording.start` (the recorder loop), `live.loadEnv()` (credentials, identity, `createExecutor(deps)`), `secretEnvVars` (scrubbed), `orders.createPaperExecutor` |
| Capture CLI (`src/core/capture.ts`, `CAPTURE_VENUE`) | `recording.start`, `recording.defaultBase` |
| Recorder loop (`src/core/loop.ts` `startRecorder`) | nothing: `recording.start` calls it with the venue's own sources |
| Dashboard (`src/dashboard/aggregate.ts`) | for a trader log whose boot names a venue other than the default: `newDecoder()` |
| Market maker (`src/mm`, maker replay, maker simulator) | `maker` (see "Maker section" below) |

Without a named venue every command line uses Agara's decoder, `DEFAULT_STATE` / `DEFAULT_RISK`, no simulator hold
unless configured, and a flat `feeCentsPerShare`. Naming `--venue agara` applies the adapter's observed taker hold.

## Files

| File | What it holds |
|---|---|
| `types.ts` | `VenueAdapter` (the interface), `VenueCapabilities` (the capability table), `CapProvenance`, `ConnSpec`, normalized `PlaceOutcome` / `CancelOutcome`, `Conformance` fixtures |
| `util.ts` | Venue-neutral helpers: `roundToTick`, `checkPlace` (a pre-trade check driven by the table), `validateUpdate` (structural check of a decoded `Update`), `connSpec`, `SRC_SLOTS`, `SLOT` (feed slots by role), `stateFromCaps` / `riskFromCaps` (derive StateConfig / RiskConfig fields from the table) |
| `registry.ts` | `getVenue(name)`, `hasVenue`, `venueNames()`, `allVenues()`, `registerVenue(adapter)`; registers `agara` |
| `agara.ts` | The Agara adapter, built by wrapping `src/sm/state.ts` `Decoder`, `src/sm/acct.ts`, `src/core/net/orders.ts`, `src/core/paper.ts`, `src/exchange/units.ts`, `src/exchange/config.ts`; also the capability table `AGARA_CAPS`, its provenance and the conformance sample |
| `agara-recorder.ts` | `startCapture`, Agara's in-process recorder (the adapter's `recording.start`): Agara's feeds on the shared loop of `src/core/loop.ts`. Re-exported by `src/core/capture.ts`; kept out of that CLI entry so the registry's import graph has no async module |
| `maker.ts` | `MakerVenue`: the maker's side of the contract (normalized market and account messages, synthetic frame encoders) and `makerVenue(name)` |
| `agara-maker.ts` | `AGARA_MAKER`: Agara's `MakerVenue` (decodes `agara-mkt-*` / `agara-acct` / `paper-acct` frames, encodes the paper and simulator frames) |

## The adapter, by job

| Job | Members | Agara |
|---|---|---|
| (a) recording | `recording` (`mode`, `start`, `defaultBase`, `ingest`), `conns` | in-process: `startCapture` (on `src/core/loop.ts`) |
| (a') trader | `trader.makerMarkets` | `'required'`: a taker may share the account with a market maker, so its config names the maker's markets and never trades them |
| (b) decoding | `newDecoder(o?)`, `stateDefaults()`, `riskDefaults?()` | `Decoder` (`src/sm/state.ts`) |
| (c) order entry | `orders.allowedEndpoint`, `classifyPlace/Lookup/Cancel`, `roundPrice`, `check`, `createLiveExecutor`, `createPaperExecutor`; `live.loadEnv()`, `secretEnvVars` | `LiveExecutor` (EIP-712 signed orders, lookup by order hash) via `live.loadEnv`; `PaperExecutor` |
| (d) account | `account.stream`, `account.resyncRequests`, `caps.account` | account stream `agara-acct` + REST open-orders / positions resync |
| (e) simulation | `sim.fee`, `sim.simDefaults()`, `caps.timing`, `caps.book`, `caps.settlement` | zero fee, observed taker hold on crossing orders |
| (f) markets | `markets.discovery`, `lifecycle`, `parseMarketId?` | REST event listing per series slug; condition ids are opaque, so no `parseMarketId` |
| (g) maker | `maker` | `AGARA_MAKER` |

A member that is absent means the core refuses that use: no `recording.start` = no trader or capture on the venue,
no `live` = `executor: "live"` refused, no `createPaperExecutor` = `executor: "paper"` refused (trader config
validation names the reason).

Every capability group has a **provenance** saying how the value is known: `measured` (observed on the live venue),
`documented`, `code` (what this code does), `assumed` or `unknown`. A dotted key such as `'timing.takerHoldMs'`
overrides one field. Keep these honest: the simulator is only as good as the hold, fee and settlement values it is
given, and an observed value can change without notice.

## Feed slots

Write slots by role: `SLOT.venue` (book feed), `SLOT.account`, `SLOT.settlement`, `SLOT.lead` (`src/sm/state.ts`,
re-exported from `util.ts`). The string values (`'agara'`, `'acct'`, `'pyth'`, `'bybit'`) are historical and stay
because logs and tests use them.

## Paper frames

`src/core/paper-frames.ts` defines a venue-neutral paper frame format on connection `paper-venue` and
`composeDecoder`, which `TradingMachine` and the dashboard put in front of the venue decoder. Agara's paper executor
does not use that format: it logs `paper-acct` frames in Agara's own shapes, which Agara's `Decoder` reads.

## What is still Agara-shaped in the core

- `State` (`src/sm/state.ts`) assumes binary Up/Down cycles with a $1 payout, parses Pyth payloads, and keeps Agara
  order hashes / `AGARA` resync filters inside the Agara `Decoder`.
- `vol-edge`, `reversal` and the lead strategies use Agara symbols and Pyth (`close-fav` takes its symbol prefixes
  from config `symPrefixes`).
- The maker's live process (`src/mm/run.ts`) still builds `AgaraVenue` (`src/venue/agara.ts`) and the Agara sockets
  directly; the adapter's `todo` list names the remaining gaps.

`docs/AGARA.md` ("What the harness still assumes about Agara") has the same list from the venue side.

## Fee roles

A normalized `{u:'fill'}` may carry `liq: 'maker' | 'taker'`, the liquidity role the venue reported (the Agara decoder
does not set it yet). The conformance fee check compares each sample fill with the formula of its own role, and a
fill without `liq` passes only when the maker and taker formulas agree. The role is never inferred from the side or
from a zero fee.

## Tests

`test/venue-api/conformance.test.ts` runs the suite against every registered adapter: a complete and sane capability
table, connections, fee bounds, rounding to the order tick, the pre-trade check, the endpoint allowlist, decoding of
the recorded sample into valid `Update`s, determinism, reply classification, derived defaults, and that the core can
build a machine, a paper executor and (refusing) live credentials from the adapter. The registry test checks that
`agara` is present; it is not an exhaustive list. `test/venue-api/renamed-venue.test.ts` registers a renamed copy of
the Agara adapter and runs the whole suite against it too, which keeps the suite independent of the adapter's name.
No network and no files: the adapter carries a short verbatim sample in `conformance`.

```bash
node --test "test/venue-api/*.test.ts"
```

## Maker section

`VenueAdapter.maker` (`maker.ts`, Agara's in `agara-maker.ts`) is what the market maker in `src/mm` needs: connection
names (market data, account stream, the paper/simulator account stream), `decodeMarket` / `decodeAccount` from a raw
frame to a normalized message in wire integers with their scales, `encodeAccount` / `encodeBook` / `encodeSubscribed`
for the paper executor's and simulator's synthetic frames, and optionally `sequenceOf` (simulator ordering) and `edge`
(the live process's side: declared, not yet wired into `src/mm/run.ts`). The maker machine, the replay factory, the
maker simulator, `RecordedBooks`, the paper executor and `src/core/machines/mid-printer.ts` pick it with
`makerVenue(name)`; the name comes from `MakerMachineCfg.venue`, `MakerSimOpts.venue` / `--venue`, or the boot event's
`cfg.mm.venue`, default `'agara'`. `test/mm/venue-neutral.test.ts` defines a second wire format in the test and shows
that the machine, simulator and paper executor give the same results on it as on the Agara frames it was translated
from.

## How to change it

- **A venue fact changes** (tick, notional limit, hold, a new reply shape): change `AGARA_CAPS` / `AGARA_PROVENANCE`
  or the wrapped code, add the new reply to `conformance` in `agara.ts`, and run the suite.
- **The core needs something new from the venue**: add a member to `VenueAdapter`, implement it in `agara.ts`, and
  add a check to `conformance.test.ts` so the requirement is pinned.
