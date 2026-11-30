// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
// The venue boundary: everything the shared core (event log, state machines, replay, simulator, trader) needs from
// the venue, in one interface. Read src/venue-api/README.md first.
//
// The taker core selects everything venue-specific through this interface (src/venue-api/registry.ts getVenue):
//   TradingMachine (src/sm/machine.ts)      newDecoder(), stateDefaults(), riskDefaults()  (config `venue`, default 'agara')
//   simulator runner (src/sim/run.ts)       recording.ingest or newDecoder(), sim.simDefaults(), sim.fee   (--venue)
//   trader (src/core/trader.ts)             recording.start, live.loadEnv(), orders.createPaperExecutor, secretEnvVars
//   capture CLI (src/core/capture.ts)       recording.start, recording.defaultBase   (CAPTURE_VENUE)
// The one implementation is src/venue-api/agara.ts, which wraps the Agara code (decoder, order edge, paper executor,
// units). Keeping the Agara wire details behind this interface puts them in one place, and the conformance suite in
// test/venue-api pins them. Where existing code cannot yet be reached through this interface, the adapter says so in
// `todo` and in a TODO comment.
//
// Units used everywhere in the core (do not change them per venue; convert in the adapter):
//   price  cents of a $1 payout, in the named token's own price space (an Up token at 47 = $0.47);
//   size   shares (contracts) of that token;
//   money  USD;
//   time   ms since the epoch, taken from Event.t only (never the wall clock inside a machine).
//
// The capability table (`VenueCapabilities`) is ONE table per venue that live validation (the risk gate), order
// management (executors) and the simulator can all read, so a number such as the price tick or the taker hold is
// written down once. Today the core does not read it directly: the gate reads `StateConfig.priceTick`, the simulator
// reads `SimConfig.takerDelayMs`, and so on. `stateDefaults()` / `simDefaults()` on the adapter derive those existing
// configs from the table; docs/AGARA.md ("What the harness still assumes about Agara") lists places that still
// hard-code values.

import type { Action, Event, Machine, Tif } from '../core/events.ts';
import type { ExecCtx, Executor } from '../core/exec.ts';
import type { EventInput } from '../core/log.ts';
import type { WsCtor } from '../core/net/ws.ts';
import type { Consume } from '../sim/book.ts';
import type { SimConfig } from '../sim/sim.ts';
import type { RiskConfig } from '../sm/machine.ts';
import type { Side, Src, StateConfig, Update } from '../sm/state.ts';
import type { MakerVenue } from './maker.ts';

export type Place = Extract<Action, { type: 'place' }>;

// ── provenance: how do we know a capability value? ─────────────────────────────────────────────

/**
 * measured   timed or observed on the live venue (say where in `note`);
 * documented the venue's own documentation says so;
 * code       what our existing code does (the venue may allow more, or less);
 * assumed    a working guess, used until someone measures it;
 * unknown    nobody knows; the value given is a placeholder that keeps the type complete.
 */
export type How = 'measured' | 'documented' | 'code' | 'assumed' | 'unknown';
export interface Provenance { how: How; note?: string }

// ── the capability table ───────────────────────────────────────────────────────────────────────

export interface PriceSpace {
  unit: 'cents'; // always cents of a $1 payout; an adapter converts wire prices (micro-USDC, dollar strings) to this
  min: number; // lowest order price, cents, inclusive
  max: number; // highest order price, cents, inclusive
  orderTick: number; // grid an ORDER price must sit on, cents (1 = whole cents)
  bookTick: number; // finest grid a BOOK level can show, cents (may be finer than orderTick)
  binaryComplement: boolean; // Up + Down pay $1 together: a Down level at q is an Up level at 100 - q
}

export interface SizeRules {
  step: number; // share increment of an order
  minShares: number | null; // null = no venue minimum in shares
  minNotionalUsd: number | null; // price * size floor; null = none known
  maxNotionalUsd: number | null; // per-order ceiling; null = none known
}

/** Fee in USD for one fill of `shares` at `priceCents` on `side`. Must be finite, >= 0 and below the notional. */
export type FeeFn = (side: Side, priceCents: number, shares: number) => number;

export interface FeeModel {
  kind: 'zero' | 'flat-per-share' | 'rate*p*(1-p)' | 'other';
  taker: FeeFn;
  maker: FeeFn;
  reportedOnFill: boolean; // the venue puts the fee on its fill message (the decoder copies it to {u:'fill'}.fee)
}

export interface BookModel {
  granularity: 'levels' | 'order-by-order'; // aggregated price levels, or every resting order
  sides: 'bids-and-asks' | 'bids-only-per-outcome'; // 'bids-only-per-outcome': one bid list per outcome token, no asks
  sequence: 'per-token' | 'per-market' | 'per-subscription' | 'none'; // what a sequence number counts
  checksum: boolean; // the venue sends a book checksum the decoder can verify
  snapshotOnSubscribe: boolean; // a subscription starts with a full snapshot
  queuePosition: boolean; // can we learn our place in the queue at a level (no venue today: the sim cannot model queues)
}

export interface OrderEntry {
  tifs: readonly Tif[]; // time-in-force values the venue accepts (an executor may refuse more; say so in provenance)
  postOnly: 'any-tif' | 'gtc-only' | 'none';
  clientOrderId: boolean; // the venue stores our own id (Action.cid) on the order
  idempotentClientId: boolean; // the same client id twice gives the same order, never a second one
  lookupBy: 'order-hash' | 'client-id' | 'venue-id'; // how an uncertain placement is resolved (never by resending)
  cancelByClientId: boolean; // cancel with our id, without learning the venue id first
  batchPlaceMax: number; // orders per placement request the VENUE accepts (our executors may still send one)
  batchCancelMax: number;
  ordersPerSec: number | null; // new-order rate limit per key/account
  cancelsRateLimited: boolean;
  oneRequestAtATime: boolean; // the venue refuses a second concurrent request per account (e.g. 409 ACCOUNT_BUSY)
  gtdMinLeadS: number | null; // GTD expiries closer than this are rejected; null = no GTD
}

export interface Timing {
  takerHoldMs: number; // the venue holds a crossing order this long before matching it (0 = none)
  takerHoldAppliesTo: 'none' | 'all' | 'stocks-only' | 'crossing-non-post-only';
  restLagMs: number; // REST reads (positions, open orders) can lag the stream by this much
  fillVsReply: 'reply-first' | 'either' | 'unknown'; // can an account-stream fill arrive before the placement reply?
}

export interface Settlement {
  kind: 'binary-up-down'; // the only kind the core understands today (cycles with an Up and a Down token)
  payoutUsd: number; // what one winning share pays
  reference: StateConfig['refAuthority']; // 'first' (first relay print or published line) | 'official' (venue's line only)
  observation: 'single-print' | 'twap'; // how the closing value is formed
  twapWindowS: number | null;
  resultSource: string; // which message carries the result (free text, name the frame)
  settleDelayMs: number | null; // close -> result, typical
}

export interface Auth {
  style: 'bearer' | 'bearer+per-order-signature' | 'hmac' | 'none';
  perOrderSignature: boolean; // e.g. EIP-712: the order body carries a signature computed before sending
  envVars: readonly string[]; // names only, never values
}

export interface AccountReads {
  openOrders: boolean; // a REST list of our resting orders the machine can resync from ({u:'resync', what:'orders'})
  positions: boolean; // a REST list of positions ({u:'resync', what:'positions'})
  cash: boolean;
  sharedAccountAttribution: 'order-hash' | 'client-id' | 'none'; // how our events are told apart from another bot's on one account
}

export interface VenueCapabilities {
  venue: string;
  price: PriceSpace;
  size: SizeRules;
  fee: FeeModel;
  book: BookModel;
  orders: OrderEntry;
  timing: Timing;
  settlement: Settlement;
  auth: Auth;
  account: AccountReads;
}

/** The capability groups (every one needs a provenance entry). */
export type CapGroup = Exclude<keyof VenueCapabilities, 'venue'>;
export const CAP_GROUPS = ['price', 'size', 'fee', 'book', 'orders', 'timing', 'settlement', 'auth', 'account'] as const satisfies readonly CapGroup[];
// compile-time check that CAP_GROUPS lists every group: this line fails to type-check when a group is added above but not here
type _AllGroups = CapGroup extends (typeof CAP_GROUPS)[number] ? true : never;
export const _allGroups: _AllGroups = true;

/** Group-level provenance is required; a dotted leaf key ('timing.takerHoldMs') overrides it for one field. */
export type CapProvenance = Record<CapGroup, Provenance> & Record<string, Provenance>;

// ── connections: what the recorder logs and which core feed slot each one drives ─────────────

export type ConnRole = 'market' | 'account' | 'reference' | 'lead' | 'rest' | 'control';

export interface ConnSpec {
  name: string; // the Event.c value ('agara-mkt-0', 'agara-acct', ...)
  match: 'exact' | 'prefix'; // 'prefix': agara-mkt-0, agara-mkt-1, ... share one spec
  role: ConnRole;
  // The core `Src` slot this connection's health drives (Update 'conn'/'gap'). Write it with the role constants
  // `SLOT.venue` (book feed), `SLOT.account`, `SLOT.settlement`, `SLOT.lead` from src/sm/state.ts; their string values
  // ('agara', 'acct', 'pyth', 'bybit') are historical names kept for old logs, not a statement about the venue.
  slot: Src | null;
  decoded: boolean; // false = recorded but the adapter's decoder ignores it today
  note?: string;
}

// ── order replies, normalized ────────────────────────────────────────────────────────────────

export type PlaceOutcome =
  | { kind: 'ack'; oid: string; status: string; terminal: boolean } // the venue has the order (it may already be done)
  | { kind: 'rejected'; reason: string } // certainly not placed
  | { kind: 'unknown' }; // may or may not exist: resolve by lookup, never resend

/** cancelled: gone by our cancel; gone: already terminal / not found; check: read the order; unknown: send the cancel again. */
export type CancelOutcome = 'cancelled' | 'gone' | 'check' | 'unknown';

/** Anything with the Decoder shape: raw log Event -> normalized Updates. Pure and deterministic given the event order. */
export interface VenueDecoder { decode(e: Event): Update[] }

/** Options the core passes to `newDecoder`. A venue ignores what it does not use. */
export interface DecoderOptions {
  lead?: StateConfig['lead']; // the State's configured lead feed (Agara: 'bybit' or 'binance-fut')
}

// ── recording, executors and credentials: what the trader and the capture CLI hand an adapter ─────

/** Options of an in-process recorder (`recording.start`). The loop is: network -> log.append -> machine -> act -> executor.
 * The loop itself is shared: src/core/loop.ts startRecorder(o, openSources); a venue's recording.start only opens its feeds. */
export interface RecordingOptions {
  log: { append(e: EventInput): Event };
  machine: Machine;
  base: string; // the venue's API base (trader config `base`, CAPTURE_BASE_URL, or recording.defaultBase)
  cfg?: Record<string, unknown>; // goes into the boot event: never put secrets here
  WebSocket?: WsCtor;
  fetch?: typeof fetch;
  /** What happens to logged actions (default: nothing, they are only logged). Built after the boot event. */
  executor?: (ctx: ExecCtx) => Executor;
  /** Called after every drain of the machine queue (the trader checks halts, latches and shutdown here). */
  afterDrain?: () => void;
  /** Optional phase of the one-second decision timer, in [0,1000) UTC milliseconds. */
  timerPhaseMs?: number;
  /** Persist accepted placement exposure before the executor can send (must throw on failure). */
  beforePlace?: () => void;
  /** Venue-specific feed switches (Agara: `binance: boolean | 'fut'`, `stocks: boolean`). Unknown keys are ignored. */
  feeds?: Record<string, unknown>;
}

/** A running in-process recorder. `emit` is the only way anything enters the log (operator `ctl` input included). */
export interface Recorder { stop(): Promise<void>; emit(e: EventInput): void; executor: Executor; nextReqId: () => number }

/** Options of a recorder-file ingest (`recording.ingest`). `sources` / `hours` are hints a recorder may ignore. */
export interface IngestOptions { dir: string; from?: number; to?: number; sources?: readonly string[]; hours?: string[]; gaps?: boolean }

/** A position the machine restored from an earlier run: the paper venue holds it too. */
export interface PaperRestore { cond: string; up: string; down: string; obsAt: number; positions: Record<string, number> }

/** What the trader hands a paper executor factory (orders.createPaperExecutor). */
export interface PaperDeps {
  ctx: ExecCtx;
  latencyMs: number; jitterMs: number; seed: number; // each way: latencyMs + jitterMs * U(0,1), seeded
  consume?: Consume;
  blockedTokens?: Set<string>; // tokens never traded (the market maker's)
  restore?: PaperRestore[];
  setTimeout?: (fn: () => void, ms: number) => unknown; // tests
}

/** What the trader hands a live executor factory (LiveEnv.createExecutor). Venue-neutral. */
export interface ExecutorDeps {
  ctx: ExecCtx;
  base: string; // the trader config's `base` (already checked against the credentials by loadEnv)
  killFile: string | null; // no placement may leave while this file exists (check it right before each send)
  blockedTokens: Set<string>; // the market maker's tokens: refuse them
  maxInFlight: number; // placements in flight or unresolved at once
  onSecret: (s: string) => void; // register a secret made at run time (an order signature) with the log scrubber
  journal: string | null; // append-only order journal, fsync'd before every placement / cancel leaves
}

/** Credentials read from the environment for one live run. Holds secrets: never log or put it in a boot event. */
export interface LiveEnv {
  identity: string; // the ledger / latch identity: one executor, venue and account ('live:<venue env>:<wallet>')
  label: string | null; // a non-secret name of the venue environment, written to the boot event as `venue`
  secrets: readonly string[]; // derived secret VALUES to scrub from every log line (in addition to secretEnvVars)
  createExecutor(d: ExecutorDeps): Executor;
}

/** A configuration problem found while loading credentials: the trader prints the message and exits 2 (no restart). */
export class VenueConfigError extends Error {}

/** A parsed market id, for venues whose market ids encode the cycle's series and times. */
export interface ParsedMarketId { series: string; openMs: number; closeMs: number }

// ── conformance fixtures: what the test suite in test/venue-api runs against every adapter ─────

export interface ReplyFixture<K extends string> { status: number; body: string; expect: K; cid?: string }

export interface Conformance {
  /** A short recorded sequence (verbatim frames as logged Events) covering market data, discovery and our own order. */
  sampleEvents: Event[];
  /** Update kinds the sample must produce. */
  expectKinds: readonly Update['u'][];
  place: ReplyFixture<PlaceOutcome['kind']>[];
  lookup: ReplyFixture<PlaceOutcome['kind']>[];
  cancel: ReplyFixture<CancelOutcome>[];
  /** A place action the venue would accept (it must pass `orders.check`). */
  goodPlace: Place;
}

// ── the adapter ──────────────────────────────────────────────────────────────────────────────

export interface VenueAdapter<LiveOpts = unknown, PaperOpts = PaperDeps> {
  readonly name: string;
  readonly caps: VenueCapabilities;
  readonly provenance: CapProvenance;
  readonly conns: readonly ConnSpec[];

  /** (a) Recording: how raw traffic gets into the event log, verbatim, before anything decodes it. */
  readonly recording: {
    mode: 'in-process' | 'external-recorder'; // in-process: a capture loop writes EventLog directly; external: a recorder's files are ingested
    entry: string; // where the recorder lives (file and function), for a reader
    /** External recorders: turn the recorder's files into the engine Event stream (same Events a live log would hold).
     * The simulator runner (src/sim/run.ts --venue) reads a capture through this when it exists. */
    ingest?: (o: IngestOptions) => AsyncIterable<Event>;
    /** In-process recorder: open the venue's feeds and run the log -> machine -> executor loop. Absent = the trader and
     * the capture CLI refuse this venue (record externally and simulate / replay instead). */
    start?(o: RecordingOptions): Recorder;
    /** The public API base the capture CLI uses when CAPTURE_BASE_URL is not set. */
    defaultBase?: string;
  };

  /** (b) Decoding. A fresh decoder per log (decoders keep state across events: requests in flight, sequence numbers).
   * TradingMachine calls it with `{ lead: state.lead }`; it composes the core paper decoder in front of it itself. */
  newDecoder(o?: DecoderOptions): VenueDecoder;
  /** The StateConfig fields this venue needs, merged over DEFAULT_STATE (and under a config's own `state`): priceTick,
   * sizeStep, minPrice / maxPrice (from caps), refAuthority, bybitOf (the lead map; also what risk.cryptoOnly means),
   * cryptoSymPrefixes (what the simulator's hold rule calls crypto). DEFAULT_STATE is Agara's: return {} to keep it. */
  stateDefaults(): Partial<StateConfig>;
  /** RiskConfig fields this venue needs, merged over DEFAULT_RISK (and under a config's own `risk`): `haltOnFee: false`
   * for a venue that charges fees, `minNotionalUsd` from caps.size. Absent = DEFAULT_RISK (Agara's). */
  riskDefaults?(): Partial<RiskConfig>;

  /** Names of environment variables whose VALUES are scrubbed from every log line of a trader on this venue, in every
   * executor mode (names only here; the trader reads the values). */
  readonly secretEnvVars?: readonly string[];

  /** Trader settings of this venue. `makerMarkets: 'required'`: our taker trades on the same account as our market maker
   * here (Agara), so a trader config must name the maker's markets file (`makerMarkets`) and the gate and executor refuse
   * those markets. Absent or 'optional': the file is read only when a config names it. */
  readonly trader?: { makerMarkets: 'required' | 'optional' };

  /** Live trading through the trader. Absent = `executor: "live"` is refused for this venue. */
  readonly live?: {
    /** Read and check the credentials (names only in errors; throw VenueConfigError for a config mismatch such as a
     * base URL that is not the credentials' venue). May normalise values in `env` (Agara: a key without 0x). */
    loadEnv(o: { base: string; env: Record<string, string | undefined> }): LiveEnv;
  };

  /** (c) Order entry. */
  readonly orders: {
    /** The executor's endpoint allowlist (path without host; query string separately, '' when none). */
    allowedEndpoint(method: string, path: string, query: string): boolean;
    classifyPlace(status: number, body: string): PlaceOutcome;
    /** Reply to a lookup of an uncertain placement (by hash, client id or venue id, see caps.orders.lookupBy). */
    classifyLookup(status: number, body: string, cid: string): PlaceOutcome;
    classifyCancel(status: number, body: string): CancelOutcome;
    /** Round a price in cents onto caps.price.orderTick, clamped to [min, max]. */
    roundPrice(priceCents: number, mode: 'down' | 'up' | 'nearest'): number;
    /** Pre-trade check of a place action against the capability table; null = acceptable, else a reason. */
    check(a: Place): string | null;
    /** Build the live executor from the venue's own options (holds credentials; network). The trader goes through
     * `live.loadEnv(...).createExecutor(deps)` instead; this is for tools and tests that build one directly. */
    createLiveExecutor?(o: LiveOpts): Executor;
    /** A venue-specific paper executor that logs synthetic venue traffic in the venue's own shapes. The trader calls it
     * with PaperDeps. Absent = the trader refuses `executor: "paper"` on this venue. */
    createPaperExecutor?(o: PaperOpts): Executor;
  };

  /** (d) Account reads and reconciliation. */
  readonly account: {
    /** Connection whose frames carry our fills / order states (decoded by newDecoder()). */
    stream: string | null;
    /** REST requests whose replies the decoder turns into {u:'resync'} (method + path), empty = no REST reconciliation. */
    resyncRequests: readonly string[];
  };

  /** (e) Simulation. */
  readonly sim: {
    fee: FeeFn; // what the simulator charges a fill we take (SimConfig.fee)
    /** SimConfig fields this venue needs (taker hold, consumption rule), merged over a run's own config. */
    simDefaults(): Partial<SimConfig>;
  };

  /** (f) Market discovery and lifecycle. */
  readonly markets: {
    discovery: string; // how cycles are found (free text: endpoint / frame / function)
    lifecycle: readonly string[]; // the venue's market states or lifecycle events, in order
    parseMarketId?(id: string): ParsedMarketId | null;
  };

  /** (g) The market maker (src/mm): decode boundary, synthetic frames, live edge. Absent = the maker cannot run here. See ./maker.ts. */
  readonly maker?: MakerVenue;

  /** Known gaps: things the existing code does not expose through this interface yet. One line each. */
  readonly todo: readonly string[];

  readonly conformance: Conformance;
}
