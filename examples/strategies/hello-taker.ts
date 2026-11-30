// hello-taker: the smallest useful taker Strategy, written as a template to copy. It is a teaching example: it has no edge and is
// here only to show the shape of a strategy and how the harness drives it. Copy this file to
// src/sm/strategy/<your-name>.ts when you start a real one (see docs/NEW-STRATEGY.md).
//
// The rule, written down before any test (docs/RESEARCH-PROCESS.md asks for that):
//   For every Up/Down cycle the state follows, between `maxLeftS` and `minLeftS` seconds before observe_at,
//   while the cycle is unresolved, its book is known and the venue feed is alive:
//     - if the Up ask is in [minPx, maxPx] cents, buy Up at that ask;
//     - else if the Down ask (100 - the Up bid) is in [minPx, maxPx], buy Down there;
//     - size = min(displayed size at that price, maxShares), fill-and-kill;
//     - at most `maxAttempts` orders per cycle, and never once we hold a position on the cycle.
//
// How the harness calls a Strategy (src/sm/machine.ts, TradingMachine.step):
//   for each normalized Update u (book, timer, cycle, fill, ...):
//     before?(st, u.t)   -> st.apply(u)   -> after?(st, u)   -> desired(st, u.t, u)
//   desired() returns the orders the strategy WANTS to exist right now. It does not send anything: reconcile
//   (src/sm/reconcile.ts) turns wants into place/cancel actions, and the risk gate (TradingMachine.gate) may still
//   refuse any of them. Your own orders come back to you as `sent` updates through after().
//
// Rules every strategy must keep (they make replay and simulation exact):
//   - pure and deterministic: no Date.now(), no Math.random(), no network, no files; time comes only from `now` / `u.t`;
//   - prices are integer cents in the bought token's own price space (Down price = 100 - Up price);
//   - sizes are shares in 0.01 steps (use floor2);
//   - the tag is "<strategy name>:<reason>"; the part before ':' is how reports split results by strategy.
import { SLOT, type Cycle, type State, type Update } from '../../src/sm/state.ts';
import { floor2, type Strategy, type Wanted } from '../../src/sm/strategy/types.ts';

export interface HelloTakerConfig {
  minLeftS: number; maxLeftS: number; // decision window, seconds before observe_at
  minPx: number; maxPx: number; // accepted price of the side we buy, cents
  maxShares: number; // cap on one order (the risk gate caps it again)
  maxAttempts: number; // orders per cycle
}

/** Defaults ("frozen" config). Every key a config may set must exist here: unknown keys are refused. */
export const HELLO_TAKER_DEFAULTS: HelloTakerConfig = { minLeftS: 5, maxLeftS: 30, minPx: 85, maxPx: 95, maxShares: 5, maxAttempts: 1 };

export class HelloTaker implements Strategy {
  readonly name = 'hello-taker';
  readonly cfg: HelloTakerConfig;
  private live = new Map<string, Cycle>(); // cycles we may still trade, by condition id
  private attempts = new Map<string, number>(); // cond -> orders sent on it

  constructor(cfg: Partial<HelloTakerConfig> = {}) {
    for (const k of Object.keys(cfg)) if (!Object.hasOwn(HELLO_TAKER_DEFAULTS, k)) throw new Error(`hello-taker: unknown config key ${k}`);
    this.cfg = { ...HELLO_TAKER_DEFAULTS, ...cfg };
    const c = this.cfg;
    for (const [k, v] of Object.entries(c)) if (typeof v !== 'number' || !Number.isFinite(v)) throw new Error(`hello-taker: ${k} must be a finite number`);
    if (!(c.minLeftS >= 0 && c.maxLeftS > c.minLeftS)) throw new Error('hello-taker: need 0 <= minLeftS < maxLeftS');
    if (!(c.minPx >= 1 && c.maxPx <= 99 && c.minPx <= c.maxPx)) throw new Error('hello-taker: need 1 <= minPx <= maxPx <= 99');
    if (!(c.maxShares >= 1) || !(Number.isInteger(c.maxAttempts) && c.maxAttempts >= 1)) throw new Error('hello-taker: need maxShares >= 1 and a whole maxAttempts >= 1');
  }

  /** Bookkeeping after each update is applied to the state (including our own `sent` updates). */
  after(st: State, u: Update): void {
    if (u.u === 'cycle') { const c = st.cycles.get(u.cond); if (c) this.live.set(c.cond, c); }
    else if (u.u === 'sent' && u.a.type === 'place' && u.a.tag.startsWith(`${this.name}:`)) {
      const cond = st.tokenCond.get(u.a.token) ?? u.a.market;
      this.attempts.set(cond, (this.attempts.get(cond) ?? 0) + 1);
    } else if (u.u === 'timer') {
      for (const [cond, c] of this.live) if (u.t >= c.obsAt + 5000) { this.live.delete(cond); this.attempts.delete(cond); } // forget old cycles
    }
  }

  desired(st: State, now: number, u: Update): Wanted[] {
    // Only a book change or the 1 s timer can change the decision; skip everything else cheaply.
    let conds: string[];
    if (u.u === 'book') { const k = st.tokenCond.get(u.token); conds = k && this.live.has(k) ? [k] : []; }
    else if (u.u === 'timer') conds = [...this.live.keys()];
    else return [];
    const k = this.cfg, out: Wanted[] = [];
    for (const cond of conds) {
      const c = this.live.get(cond)!;
      if (c.outcome || now >= c.obsAt || !st.books.get(cond)?.known || st.blind(SLOT.venue, now)) continue; // SLOT.venue: the venue's book feed, on any venue
      const left = (c.obsAt - now) / 1000;
      if (left < k.minLeftS || left > k.maxLeftS) continue;
      if ((this.attempts.get(cond) ?? 0) >= k.maxAttempts) continue;
      if ((st.positions.get(c.up) ?? 0) > 0 || (st.positions.get(c.down) ?? 0) > 0) continue;
      const ask = st.bestAsk(cond), bid = st.bestBid(cond); // the state keeps ONE book per cycle, in Up's price space
      let up: boolean, px: number, sz: number;
      if (ask && ask[0] >= k.minPx && ask[0] <= k.maxPx) { up = true; px = ask[0]; sz = ask[1]; }
      else if (bid && 100 - bid[0] >= k.minPx && 100 - bid[0] <= k.maxPx) { up = false; px = 100 - bid[0]; sz = bid[1]; } // a Down ask is an Up bid seen from the other side
      else continue;
      const size = floor2(Math.min(sz, k.maxShares * st.sizeScale)); // sizeScale: the gate's drawdown size steps (1 when off)
      if (!(size >= 1)) continue;
      out.push({ cond, token: up ? c.up : c.down, side: 'BUY', price: px, size, tif: 'FAK', tag: `${this.name}:${up ? 'up' : 'down'}`, meta: { left } });
    }
    return out;
  }
}
