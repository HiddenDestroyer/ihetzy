// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
// close-fav: in the last seconds of a crypto Up/Down cycle, buy the favourite at a high offer on the book (between
// minPx and maxPx cents) and hold the few seconds to settlement. It does not depend on speed: it takes an offer that is
// already resting, so the venue's hold on crossing orders matters less than for a speed rule. The whole risk is the
// cycle where the favourite loses: bought at p cents, one loss costs as much as p / (100 - p) wins (99 wins at 99c).
//
// The rule, per live crypto cycle (price symbol starting with one of `symPrefixes`; Agara: 'Crypto.'), on every book / Bybit / relay / timer update:
//   - between maxLeftS and minLeftS before observe_at, the cycle not resolved, its book known, the venue feed alive;
//   - no position on either side of the cycle yet (one fill a cycle), fewer than maxAttempts orders sent on it and
//     at least gapMs since the last one;
//   - the Up ask is in [minPx, maxPx] -> buy Up there; else 100 - the Up bid is in [minPx, maxPx] -> buy Down there;
//   - optional: only when the Bybit x basis model puts that side at least zMin sigmas in the money (0 = off, the
//     default; the model is then metadata only);
//   - size = the shares displayed at that level, capped by maxShares; fill-and-kill at that price.
// skipAfterTradeMs (default 0 = off): no decision on a cycle within this long after a public trade on it.
// test/sm/close-fav.test.ts pins the rule. CLOSE_FAV_FROZEN holds illustrative defaults (round numbers, not a tested rule).
import { Phi } from '../math.ts';
import { SLOT, type Cycle, type State, type Update } from '../state.ts';
import { floor2, type Strategy, type Wanted } from './types.ts';

export interface CloseFavConfig {
  minLeftS: number; maxLeftS: number; // the window before observe_at, seconds
  minPx: number; maxPx: number; // price of the favourite we accept, cents
  zMin: number; // minimum model distance of the bought side, sigmas; 0 = no filter
  maxShares: number; // cap on the order (the risk gate caps it again)
  maxAttempts: number; gapMs: number; // orders per cycle, and the pause between them
  skipAfterTradeMs: number; // optional: skip a cycle for this long after a public trade on it
  stalePythMs: number; // the model's relay price may be this old (only matters when zMin > 0 or for the metadata)
  // Which cycles it trades: those whose price symbol starts with one of these. Unset = CLOSE_FAV_SYMS (Agara's crypto
  // cycles, 'Crypto.*'); a config may name others (e.g. the adapter's stateDefaults().cryptoSymPrefixes).
  symPrefixes?: string[];
}
export const CLOSE_FAV_FROZEN: CloseFavConfig = {
  minLeftS: 1, maxLeftS: 20, minPx: 95, maxPx: 97, zMin: 0, maxShares: 3, maxAttempts: 2, gapMs: 2000, skipAfterTradeMs: 0, stalePythMs: 3000,
};
/** The cycles close-fav trades when its config names none: Agara's crypto Up/Down cycles. */
export const CLOSE_FAV_SYMS: readonly string[] = ['Crypto.'];

/** Model z of Up: ln(S / ref) / (sigma sqrt(left)), S = Bybit mid x relay/Bybit basis; NaN if an input is missing or stale. */
export function zUp(st: State, c: Cycle, now: number, stalePythMs = 3000): number {
  const left = (c.obsAt - now) / 1000;
  if (!(left > 0) || now < c.refAt || c.ref === null || now < c.refT) return NaN;
  const px = st.pxLast(c.sym);
  if (!px || now - px.t > stalePythMs || st.feeds.pyth.down || !Number.isFinite(px.sig) || !(px.sig > 0)) return NaN;
  const ld = st.leadOf(c.sym);
  if (!ld || ld.stock) return NaN;
  const by = st.bybit.get(ld.key);
  if (!by || st.blind(ld.src, now) || !Number.isFinite(px.basis)) return NaN;
  return Math.log((by.mid * px.basis) / c.ref) / (px.sig * Math.sqrt(left));
}

export class CloseFav implements Strategy {
  readonly name = 'close-fav';
  readonly cfg: CloseFavConfig;
  private readonly syms: readonly string[];
  private live = new Map<string, Cycle>(); // crypto cycles not yet observed
  private lastTrade = new Map<string, number>(); // cond -> time of the last public trade on it
  private attempts = new Map<string, number>(); // cond -> orders we sent on it

  constructor(cfg: Partial<CloseFavConfig> = {}) {
    this.cfg = { ...CLOSE_FAV_FROZEN, ...cfg };
    const k = this.cfg;
    const { symPrefixes = CLOSE_FAV_SYMS, ...nums } = k;
    this.syms = symPrefixes;
    if (!Array.isArray(symPrefixes) || !symPrefixes.length || !symPrefixes.every((p) => typeof p === 'string' && p.length > 0)) throw new Error('close-fav: symPrefixes must be a non-empty list of non-empty strings');
    for (const [name, v] of Object.entries(nums)) if (typeof v !== 'number' || Number.isNaN(v)) throw new Error(`close-fav: ${name} must be a number`);
    if (!(k.minLeftS >= 0) || !(k.maxLeftS > k.minLeftS)) throw new Error('close-fav: need 0 <= minLeftS < maxLeftS');
    if (!(k.minPx >= 51) || !(k.maxPx <= 99) || k.minPx > k.maxPx) throw new Error('close-fav: need 51 <= minPx <= maxPx <= 99 (the favourite)');
    if (!(k.maxShares >= 1) || !(k.maxAttempts >= 1) || !Number.isInteger(k.maxAttempts) || !(k.gapMs >= 0)) throw new Error('close-fav: need maxShares >= 1, a whole maxAttempts >= 1, gapMs >= 0');
    if (!Object.values(nums).every(Number.isFinite) || !(k.zMin >= 0) || !(k.skipAfterTradeMs >= 0) || !(k.stalePythMs > 0)) throw new Error('close-fav: every setting must be finite; zMin, skipAfterTradeMs >= 0; stalePythMs > 0');
  }

  after(st: State, u: Update): void {
    if (u.u === 'cycle') { const c = st.cycles.get(u.cond); if (c && this.syms.some((p) => c.sym.startsWith(p))) this.live.set(c.cond, c); }
    else if (u.u === 'trade') this.lastTrade.set(u.cond, u.t);
    else if (u.u === 'sent' && u.a.type === 'place') { const k = st.tokenCond.get(u.a.token) ?? u.a.market; this.attempts.set(k, (this.attempts.get(k) ?? 0) + 1); }
    if (u.u === 'timer' || u.u === 'px') for (const [k, c] of this.live) if (u.t >= c.obsAt + 5000) { this.live.delete(k); this.attempts.delete(k); this.lastTrade.delete(k); }
  }

  /** The cycles an update can change the decision for. */
  private conds(st: State, u: Update): string[] {
    if (u.u === 'book') { const k = st.tokenCond.get(u.token); return k && this.live.has(k) ? [k] : []; }
    if (u.u === 'bybit' || u.u === 'px' || u.u === 'timer') return [...this.live.keys()];
    return [];
  }

  desired(st: State, now: number, u: Update): Wanted[] {
    const k = this.cfg, out: Wanted[] = [];
    for (const cond of this.conds(st, u)) {
      const c = this.live.get(cond)!;
      if (c.outcome || now >= c.obsAt || !st.books.get(c.cond)?.known || st.blind(SLOT.venue, now)) continue;
      if (k.skipAfterTradeMs > 0 && now - (this.lastTrade.get(c.cond) ?? -Infinity) < k.skipAfterTradeMs) continue;
      const left = (c.obsAt - now) / 1000;
      if (left < k.minLeftS || left > k.maxLeftS) continue;
      if ((st.positions.get(c.up) ?? 0) > 0 || (st.positions.get(c.down) ?? 0) > 0) continue; // one fill a cycle
      // ... also when the execution is known but its fill has not been shown yet (a cancel that leaves fewer shares
      // than were unfilled, a REST "filled" with fills missing, a position carried over a restart): money is at risk
      if ((st.cost.get(cond) ?? 0) > 1e-9 || (st.reserve.get(cond) ?? 0) > 1e-9) continue;
      if ((this.attempts.get(cond) ?? 0) >= k.maxAttempts || now - (st.lastSent.get(cond) ?? -Infinity) < k.gapMs) continue;
      const ask = st.bestAsk(cond), bid = st.bestBid(cond);
      let up: boolean, px: number, sz: number;
      if (ask && ask[0] >= k.minPx && ask[0] <= k.maxPx) { up = true; px = ask[0]; sz = ask[1]; }
      else if (bid && 100 - bid[0] >= k.minPx && 100 - bid[0] <= k.maxPx) { up = false; px = 100 - bid[0]; sz = bid[1]; }
      else continue;
      const zu = zUp(st, c, now, k.stalePythMs), z = up ? zu : -zu;
      if (k.zMin > 0 && !(z >= k.zMin)) continue;
      const size = floor2(Math.min(sz, k.maxShares * st.sizeScale)); // sizeScale: the gate's trailing size steps (1 when off)
      if (!(size >= 1) || (size * px) / 100 < 0.1) continue;
      out.push({ cond, token: up ? c.up : c.down, side: 'BUY', price: px, size, tif: 'FAK', tag: `close-fav:${up ? 'up' : 'down'}`, meta: { fair: Number.isFinite(z) ? 100 * Phi(z) : NaN, z, left } });
    }
    return out;
  }
}
