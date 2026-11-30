// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
// Place-and-cancel: exercise the whole live order path once, with an order that cannot fill.
// Once it knows a cycle's book it places ONE order and then stops; the trader exits when it is finished.
//   mode "fak" (default): a fill-and-kill BUY at `price` (1 cent) on a token whose best ask is at least `minGapCents`
//     above it. Nothing can match, so the venue kills it at once: that kill is the "cancel". The order never rests,
//     so it can never be caught by an account-wide cancel-all or shutdown check of a maker process that shares the
//     account.
//   mode "rest": a GTC BUY at `price` that rests for `restMs` after the venue accepts it, then is cancelled by its
//     venue id. Exercises cancel-by-id, but rests on the shared account: use only while no maker process on that account is restarting.
// A BUY can only match asks (directly, or a Down bid at >= 100 - price through the mint match, which shows up as an
// Up ask in the state's Up-space book), so "best ask >= price + gap" means it cannot fill.
import { SLOT, type State, type Update } from '../state.ts';
import type { Strategy, Wanted } from './types.ts';

export interface PlaceCancelConfig {
  mode: 'fak' | 'rest';
  price: number; // cents
  size: number; // shares; size x price must meet the venue's 0.10 USDC minimum (default 20 at 1 cent = 0.20 USDC)
  minGapCents: number;
  minSecondsLeft: number; // pick a cycle with at least this long to observe_at
  restMs: number; // rest mode only
  side: 'up' | 'down'; // which token to bid for
  series: string; // optional series slug filter ("" = any followed cycle)
}
// Illustrative defaults.
export const PLACE_CANCEL: PlaceCancelConfig = { mode: 'fak', price: 1, size: 20, minGapCents: 25, minSecondsLeft: 90, restMs: 2000, side: 'up', series: '' };

export class PlaceCancel implements Strategy {
  readonly name = 'place-cancel';
  readonly cfg: PlaceCancelConfig;
  phase: 'wait' | 'placed' | 'done' = 'wait';
  cid: string | null = null;
  private want: Wanted | null = null;
  private liveAt: number | null = null;

  constructor(cfg: Partial<PlaceCancelConfig> = {}) { this.cfg = { ...PLACE_CANCEL, ...cfg }; }

  after(st: State, u: Update): void {
    if (u.u === 'sent' && u.a.type === 'place' && u.a.tag.startsWith('place-cancel:') && this.phase === 'wait') { this.phase = 'placed'; this.cid = u.a.cid; }
    if (this.phase !== 'placed' || !this.cid) return;
    const o = st.orders.get(this.cid);
    if (!o) { this.phase = 'done'; this.want = null; return; } // filled, killed, cancelled or rejected: finished either way
    if (o.live && this.liveAt === null) this.liveAt = u.t;
  }

  finished(): boolean { return this.phase === 'done'; }

  desired(st: State, now: number, _u: Update): Wanted[] {
    const cfg = this.cfg;
    if (this.phase === 'done') return [];
    if (this.phase === 'placed') {
      // rest mode: keep wanting the resting order until restMs after it went live, then stop wanting it (reconcile cancels)
      if (cfg.mode === 'rest' && this.want && (this.liveAt === null || now < this.liveAt + cfg.restMs)) return [this.want];
      return [];
    }
    if (st.blind(SLOT.venue, now)) return [];
    for (const c of [...st.cycles.values()].sort((a, b) => a.obsAt - b.obsAt || (a.cond < b.cond ? -1 : 1))) {
      if (c.outcome || (cfg.series && c.series !== cfg.series) || (c.obsAt - now) / 1000 < cfg.minSecondsLeft) continue;
      if (!st.books.get(c.cond)?.known) continue;
      const up = cfg.side === 'up';
      const askUp = st.bestAsk(c.cond), bidUp = st.bestBid(c.cond);
      const ask = up ? askUp?.[0] : bidUp ? 100 - bidUp[0] : undefined; // best ask of the token we bid for
      if (ask === undefined || ask < cfg.price + cfg.minGapCents) continue;
      const w: Wanted = { cond: c.cond, token: up ? c.up : c.down, side: 'BUY', price: cfg.price, size: cfg.size, tif: cfg.mode === 'fak' ? 'FAK' : 'GTC', tag: `place-cancel:${cfg.mode}`, meta: { bestAsk: ask } };
      this.want = w;
      return [w];
    }
    return [];
  }
}
