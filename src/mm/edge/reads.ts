// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
// REST reads of the maker's live process, emitted as the normalized `ctl` inputs of src/mm/types.ts (CtlIn):
//   discovery  -> { op: 'markets', reqT, markets }           every discoveryMs (and once at start)
//   resync     -> { op: 'account', reqT, orders, positions, cash } or { op: 'account_failed', reqT, why }
// `reqT` is the time the read STARTED (REST lags the matching engine: the machine compares it with what it saw since),
// on the event log's own monotonic clock (src/core/log.ts `now`), so it orders with event times and no wall-clock step
// can make a healthy newer read look older. `gen` numbers the account reads: 1, 2, 3, ... per process.
// One resync at a time; requests made while one runs are coalesced into a single follow-up (Engine.requestResync). The
// same for discovery.
// The first resync waits for the first discovery attempt: the venue adapter maps tokens to markets from its listing.
import { now as monoNow } from '../../core/log.ts';
import type { CtlIn, MmMarket, Position, Side } from '../types.ts';

export interface AccountSnap {
  orders: { oid: string; token: string; side: Side; price: number; remaining: number }[];
  positions: Position[];
  cash: number;
}

export interface ReadSources {
  listMarkets(): Promise<MmMarket[]>;
  readAccount(): Promise<AccountSnap>;
}

/** The account read of the live venue adapter (src/venue/agara.ts): open orders, positions and cash, together. */
export async function venueAccount(v: { listOpenOrders(): Promise<{ id: string; token: string; side: Side; price: number; remaining: number }[]>; listPositions(): Promise<Position[]>; getCash(): Promise<number> }): Promise<AccountSnap> {
  const [orders, positions, cash] = await Promise.all([v.listOpenOrders(), v.listPositions(), v.getCash()]);
  return { orders: orders.map((o) => ({ oid: o.id, token: o.token, side: o.side, price: o.price, remaining: o.remaining })), positions, cash };
}

export class RestReads {
  readonly #src: ReadSources;
  readonly #ctl: (c: CtlIn) => void;
  readonly #now: () => number;
  readonly #warn: (event: string, fields: Record<string, unknown>) => void;
  readonly #rev: (() => number) | undefined;
  #firstDiscovery: Promise<void> | null = null;
  #discovering: Promise<void> | null = null;
  #discoverAgain = false;
  #resyncing: Promise<void> | null = null;
  #again = false;
  #stopped = false;
  #lastStart = -Infinity;
  #gen = 0;
  resyncs = 0; // completed or failed reads, for tests and the heartbeat

  /** `rev`: the state's accepted markets-document revision (MakerState.marketsRev); each discovery result carries the one
   * it started under, so the state refuses a result begun before a newer accepted document. */
  constructor(o: { src: ReadSources; ctl: (c: CtlIn) => void; now?: () => number; warn?: (event: string, fields: Record<string, unknown>) => void; rev?: () => number }) {
    this.#src = o.src;
    this.#rev = o.rev;
    this.#ctl = o.ctl;
    this.#now = o.now ?? monoNow;
    this.#warn = o.warn ?? (() => {});
  }

  stop(): void { this.#stopped = true; }

  /**
   * One discovery. A call while one runs is coalesced into ONE follow-up run that starts when it ends (an accepted
   * markets document asks for discovery and must not wait for the timer); it resolves with the running one.
   * A run that ends under a newer accepted document than it started with also gets a follow-up (its result is refused).
   */
  discover(): Promise<void> {
    if (this.#stopped) return Promise.resolve();
    if (this.#discovering) { this.#discoverAgain = true; return this.#discovering; }
    const reqT = this.#now();
    const rev = this.#rev?.();
    const p = this.#src.listMarkets().then(
      (markets) => {
        if (this.#stopped) return;
        this.#ctl({ op: 'markets', reqT, markets, ...(rev !== undefined ? { rev } : {}) });
        if (rev !== undefined && this.#rev!() !== rev) this.#discoverAgain = true;
      },
      (err) => this.#warn('discover_failed', { err: String((err as Error)?.message ?? err) }),
    ).finally(() => {
      this.#discovering = null;
      if (this.#discoverAgain && !this.#stopped) { this.#discoverAgain = false; void this.discover(); }
    });
    this.#discovering = p;
    this.#firstDiscovery ??= p;
    return p;
  }

  /** Ask for a resync now; coalesced with one already running. Resolves when the read it joined has finished. */
  resync(): Promise<void> {
    if (this.#stopped) return Promise.resolve();
    if (this.#resyncing) { this.#again = true; return this.#resyncing; }
    const run = async (): Promise<void> => {
      await (this.#firstDiscovery ?? this.discover());
      const reqT = this.#now();
      const gen = ++this.#gen;
      this.#lastStart = reqT;
      try {
        const a = await this.#src.readAccount();
        if (!this.#stopped) this.#ctl({ op: 'account', reqT, gen, orders: a.orders, positions: a.positions, cash: a.cash });
      } catch (err) {
        if (!this.#stopped) this.#ctl({ op: 'account_failed', reqT, gen, why: String((err as Error)?.message ?? err).slice(0, 300) });
      }
      this.resyncs++;
    };
    this.#resyncing = run().finally(() => {
      this.#resyncing = null;
      if (this.#again && !this.#stopped) { this.#again = false; void this.resync(); }
    });
    return this.#resyncing;
  }

  /** The edge's own timer: a resync only when none has started for `ms` (the machine asks on its own schedule). */
  resyncIfStale(ms: number): void {
    if (!this.#resyncing && this.#now() - this.#lastStart >= ms) void this.resync();
  }

  /** True while a read is running or queued. */
  get busy(): boolean { return this.#resyncing !== null; }
}
