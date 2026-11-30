// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
// Reference machine for capture/replay determinism: keeps the order books it is told about and,
// on every timer event, prints one line per followed token: "<event time> <token> <bid> <ask> <mid>"
// (prices in the venue's unit, "-" when a side is empty). It emits no actions.
// A token is followed from our `out` subscribe frame until the matching unsubscribe or until its
// connection closes (a reconnect replays the subscribe frame, then a fresh snapshot arrives); a book
// is also dropped on a sequence reset.
// Frames are read through the venue's maker section (src/venue-api/maker.ts): Agara unless the boot event names
// another venue in `cfg.mm.venue` (or the constructor is given one).
import { bootVenueName, makerVenue } from '../../venue-api/maker.ts';
import type { MakerVenue } from '../../venue-api/maker.ts';
import type { Action, Event, Machine } from '../events.ts';

interface Book { bids: Map<number, number>; asks: Map<number, number>; scale: number }

export class MidPrinter implements Machine {
  readonly #out: (line: string) => void;
  #followed = new Map<string, string>(); // token -> connection
  #books = new Map<string, Book>();
  #venue: MakerVenue;
  readonly #default: string;

  constructor(out: (line: string) => void, venue = 'agara') {
    this.#out = out;
    this.#default = venue;
    this.#venue = makerVenue(venue);
  }

  update(e: Event): Action[] {
    if (e.k === 'boot') {
      this.#followed.clear();
      this.#books.clear();
      this.#venue = makerVenue(bootVenueName(e.cfg) ?? this.#default); // each boot starts afresh, as the books do
    } else if (e.k === 'out' && this.#venue.conns.market(e.c)) {
      const f = this.#venue.decodeSubscription(e.d);
      for (const token of f?.tokens ?? []) {
        if (f!.op === 'subscribe') this.#followed.set(token, e.c);
        else { this.#followed.delete(token); this.#books.delete(token); }
      }
    } else if (e.k === 'close') {
      for (const [token, c] of this.#followed) if (c === e.c) { this.#followed.delete(token); this.#books.delete(token); }
    } else if (e.k === 'in' && this.#venue.conns.market(e.c)) {
      this.#frame(e.d);
    } else if (e.k === 'timer') {
      for (const token of [...this.#followed.keys()].sort()) {
        const b = this.#books.get(token);
        const bid = b && b.bids.size ? Math.max(...b.bids.keys()) : null;
        const ask = b && b.asks.size ? Math.min(...b.asks.keys()) : null;
        const px = (p: number | null) => (p === null ? '-' : String(p / b!.scale));
        const mid = bid !== null && ask !== null ? String((bid + ask) / (2 * b!.scale)) : '-';
        this.#out(`${e.t.toFixed(3)} ${token} ${px(bid)} ${px(ask)} ${mid}`);
      }
    }
    return [];
  }

  #frame(d: string): void {
    const f = this.#venue.decodeMarket(d);
    if (f.k === 'book') {
      if (!this.#followed.has(f.token)) return;
      let b = this.#books.get(f.token);
      if (f.snapshot || !b) this.#books.set(f.token, (b = { bids: new Map(), asks: new Map(), scale: f.priceScale }));
      for (const [side, levels] of [[b.bids, f.bids], [b.asks, f.asks]] as const) {
        for (const l of levels) { if (l.size <= 0) side.delete(l.price); else side.set(l.price, l.size); }
      }
    } else if (f.k === 'reset' && f.cause === 'sequence_reset' && f.token) {
      this.#books.delete(f.token);
    }
  }
}

export default (out: (line: string) => void): Machine => new MidPrinter(out);
