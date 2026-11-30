// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
// The trading machine: decode -> state -> strategies -> reconcile -> risk gate -> actions. Pure, synchronous,
// deterministic; time only from event times. `update(e)` takes raw log events; `step(u)` takes normalized updates
// (the simulator and the legacy adapter use it, through the same state, strategies, reconcile and gate).
//
// The gate is the last word on every order, whatever the strategy wants. Research defaults leave the live-test limits
// off (Infinity / false); config/trader*.json turns them on. Halts are sticky (the trader persists them as a latch
// that only an operator clears): a non-zero fee, an unexpected rejection, an order whose outcome stayed unknown, and
// the own-fill loss stop. While halted or killed the machine only cancels its OWN resting orders.
//
// The venue (cfg.venue, default 'agara') is looked up in the adapter registry (src/venue-api/registry.ts): its decoder,
// its State defaults and its risk defaults come from the adapter, under the config's own `state` / `risk`. For Agara
// these resolve to exactly the old values (DEFAULT_STATE / DEFAULT_RISK are Agara's; its decoder is src/sm/state.ts).
import type { Action, Event, Machine } from '../core/events.ts';
import { composeDecoder } from '../core/paper-frames.ts';
import { getVenue } from '../venue-api/registry.ts';
import type { VenueDecoder } from '../venue-api/types.ts';
import { connSpec } from '../venue-api/util.ts';
import { reconcile, type Planned } from './reconcile.ts';
import { State, type Meta, type StateConfig, type Update } from './state.ts';
import type { Strategy } from './strategy/types.ts';

/** The venue a machine, log or config means when it names none (every log written before venues were selectable). */
export const DEFAULT_VENUE = 'agara';

export interface RiskConfig {
  maxCycleUsd: number; maxSymbolUsd: number; maxTotalUsd: number; // dollars at risk (premium paid, unsettled, plus open BUYs)
  maxActionsPerSec: number;
  haltOnFee: boolean; // any non-zero fee halts (fees are zero today; a fee means our model is wrong)
  expectedRejects: string[]; // any other rejection reason halts
  // live-test limits
  maxSharesPerOrder: number;
  maxOrdersPerMin: number; maxOrdersPerHour: number; // placements
  maxOpenOrders: number; // own orders placed and not yet finished (1 = one order in flight at a time)
  lossStopUsd: number; // own realized + open loss (from our own fills, incl. priorRealizedUsd) that halts
  lossBudget: boolean; // also refuse any BUY that could take the worst case (realized loss + all at risk) past lossStopUsd
  // With lossBudget: realized PROFIT of the ledger also counts as room, so money open at one time may reach
  // lossStopUsd + realized profit (still capped by maxTotalUsd). The worst case (everything open lost) still cannot
  // pass the loss stop. Off (the default): profits never raise what may be open.
  lossBudgetProfit: boolean;
  // Trailing protection, measured from the ledger's HIGH-WATER MARK: the highest realized ledger so far, earlier runs
  // included (priorPeakUsd). All three are off at Infinity (the default).
  //   halfSizeDdUsd / quarterSizeDdUsd: while the realized ledger is at least this far below the mark, strategies size
  //     their orders at 0.5 / 0.25 of maxShares and the share and money caps of this gate shrink by the same factor.
  //     Sizes come back by themselves as the ledger recovers; a new high resets everything.
  //   trailStopUsd: halt (latched, like the loss stop) when the REALIZED ledger is this far below the mark. Marked
  //     open P&L is deliberately not counted: a book that empties for a moment near a cycle's end marks a position
  //     at zero, and a latched halt on such a mark would end a day that in fact finishes ahead.
  //     Also reserve the full possible premium against this trailing distance before every BUY, so a fully tracked,
  //     zero-fee long-only ledger cannot settle below peakUsd - trailStopUsd. Inherited exposure must satisfy that
  //     budget before activation; an already excessive position is blocked from growing, not made safe retroactively.
  halfSizeDdUsd: number; quarterSizeDdUsd: number; trailStopUsd: number;
  // ddHaltUsd: halt (latched) once the REALIZED ledger is this far below its high-water mark. Unlike trailStopUsd it
  // reserves no premium before a BUY, so it may be smaller than one order's premium: it is the "stop at the first
  // loss" switch for a strategy whose single loss is its whole premium (close-fav). What may be open at one time is
  // still bounded by the money caps and the loss budget. Off at Infinity (the default).
  ddHaltUsd: number;
  // maxLosingCycles: halt (latched) once this many cycles of THIS run have settled with a loss of our own, however
  // small (a one-share partial fill that loses counts). 1 = stop at the first losing cycle. A conservative charge
  // for an unexplained order counts as a loss too (fail closed). Off at Infinity (the default).
  maxLosingCycles: number;
  requireSync: boolean; // trade only while the account stream is up and our markets were re-read from REST since
  armAfterMs: number; // ... and for at least this long
  // crypto = the cycle's price symbol has a lead in StateConfig.bybitOf (Agara default: BTC, ETH, SOL; a venue sets its
  // own map in stateDefaults()). No symbol prefix is involved.
  cryptoOnly: boolean; // buy only cycles whose price symbol has a lead feed: no stock cycles
  stocksOnly: boolean; // the mirror image (research): buy only cycles whose price symbol has NO lead feed (stock cycles)
  symbols: string[]; // research: when non-empty, buy only cycles whose Pyth symbol is listed
  knownCyclesOnly: boolean; // trade only Up/Down tokens of a cycle the state follows, before observe_at
  blockedConds: string[]; blockedTokens: string[]; // markets a maker process on the same account manages: never traded
  minNotionalUsd: number; // venue minimum order value
}
export const DEFAULT_RISK: RiskConfig = {
  maxCycleUsd: 100, maxSymbolUsd: 1000, maxTotalUsd: 5000, maxActionsPerSec: 20, haltOnFee: true,
  expectedRejects: ['market_closed', 'market_not_active', 'insufficient_liquidity'],
  maxSharesPerOrder: Infinity, maxOrdersPerMin: Infinity, maxOrdersPerHour: Infinity, maxOpenOrders: Infinity,
  lossStopUsd: Infinity, lossBudget: false, lossBudgetProfit: false, halfSizeDdUsd: Infinity, quarterSizeDdUsd: Infinity, trailStopUsd: Infinity, ddHaltUsd: Infinity, maxLosingCycles: Infinity, requireSync: false, armAfterMs: 0, knownCyclesOnly: false, cryptoOnly: false, stocksOnly: false, symbols: [],
  blockedConds: [], blockedTokens: [], minNotionalUsd: 0,
};

export interface MachineConfig {
  venue?: string; // registered venue adapter name (default DEFAULT_VENUE): decoder, State and risk defaults
  decoder?: VenueDecoder; // use this decoder as is (tests, tools); default: the venue's, behind the core paper decoder
  state?: Partial<StateConfig>; risk?: Partial<RiskConfig>; cidPrefix?: string; killed?: boolean;
  latched?: string | null; // a halt carried over from an earlier run (the trader's latch file)
  priorRealizedUsd?: number; // own realized P&L of earlier runs (counts toward the loss stop)
  priorPeakUsd?: number; // the highest realized ledger of earlier runs (trailing protection); default: priorRealizedUsd
  restore?: Parameters<State['restore']>[0]; // own open positions of earlier runs (still at risk until they settle)
  restoreT?: number;
}

export class TradingMachine implements Machine {
  readonly st: State;
  readonly risk: RiskConfig;
  readonly strategies: Strategy[];
  readonly meta = new Map<string, Meta>(); // cid -> strategy meta at decision (fair value, edge)
  readonly blocked = new Map<string, number>(); // risk-gate refusals by reason
  readonly priorRealizedUsd: number;
  /** High-water mark of the realized ledger (earlier runs included). */
  peakUsd: number;
  halted: string | null = null;
  killed: boolean;
  readonly venue: string;
  private dec: VenueDecoder;
  private n = 0;
  private prefix: string;
  private actTimes: number[] = [];
  private placeTimes: number[] = [];
  private deferred: Update[] = [];
  private blockedConds: Set<string>;
  private blockedTokens: Set<string>;

  constructor(strategies: Strategy[], cfg: MachineConfig = {}) {
    this.strategies = strategies;
    const adapter = getVenue(cfg.venue ?? DEFAULT_VENUE);
    this.venue = adapter.name;
    this.st = new State({ ...adapter.stateDefaults(), ...cfg.state });
    // the venue's decoder behind the core one (generic paper frames; 'ctl' when the venue's decoder does not read it)
    this.dec = cfg.decoder ?? composeDecoder(adapter.newDecoder({ lead: this.st.cfg.lead }), { ctl: connSpec(adapter.conns, 'ctl')?.decoded !== true });
    this.risk = { ...DEFAULT_RISK, ...adapter.riskDefaults?.(), ...cfg.risk };
    for (const k of ['maxSharesPerOrder', 'maxOrdersPerMin', 'maxOrdersPerHour', 'maxOpenOrders', 'lossStopUsd', 'halfSizeDdUsd', 'quarterSizeDdUsd', 'trailStopUsd', 'ddHaltUsd', 'maxLosingCycles'] as const) if (this.risk[k] === null || this.risk[k] === undefined) this.risk[k] = Infinity; // JSON has no Infinity
    // every limit that depends on an exact realized ledger turns the missing-execution guards on
    this.st.strictReserves = [this.risk.halfSizeDdUsd, this.risk.quarterSizeDdUsd, this.risk.trailStopUsd, this.risk.ddHaltUsd, this.risk.maxLosingCycles].some(Number.isFinite);
    this.blockedConds = new Set(this.risk.blockedConds.map((c) => c.toLowerCase()));
    this.blockedTokens = new Set(this.risk.blockedTokens);
    this.prefix = cfg.cidPrefix ?? 'm';
    this.killed = cfg.killed ?? false;
    this.halted = cfg.latched ?? null;
    this.priorRealizedUsd = cfg.priorRealizedUsd ?? 0;
    this.peakUsd = Math.max(this.priorRealizedUsd, typeof cfg.priorPeakUsd === 'number' && Number.isFinite(cfg.priorPeakUsd) ? cfg.priorPeakUsd : -Infinity);
    if (cfg.restore?.length) this.st.restore(cfg.restore, cfg.restoreT ?? 0);
    if (this.st.strictReserves && this.st.unresolved) this.halted ??= `unresolved:${this.st.unresolved}`;
    this.st.sizeScale = this.sizeScale(); // restored drawdown applies before candidates or the first decision
  }

  /** Stop placing orders and cancel resting ones (sticky). */
  kill(): void { this.killed = true; }

  /** Own P&L including earlier runs: realized (settled) and open (marked to the book). */
  pnl(): { realized: number; open: number; total: number } {
    const p = this.st.ownPnl(), realized = this.priorRealizedUsd + p.realized;
    return { realized, open: p.open, total: realized + p.open };
  }

  /** 1, 0.5 or 0.25: the size factor for the realized ledger's present distance below its high-water mark. */
  sizeScale(realized = this.pnl().realized): number {
    const r = this.risk;
    if (!Number.isFinite(r.halfSizeDdUsd) && !Number.isFinite(r.quarterSizeDdUsd)) return 1;
    const dd = this.peakUsd - realized;
    return dd >= r.quarterSizeDdUsd - 1e-9 ? 0.25 : dd >= r.halfSizeDdUsd - 1e-9 ? 0.5 : 1;
  }

  /** Orders the strategies are likely to send next (for signing ahead of time; never a decision). */
  candidates(now: number): { token: string; side: 'BUY' | 'SELL'; price: number; size: number; tif: string }[] { return this.halted || this.killed ? [] : this.strategies.flatMap((s) => s.candidates?.(this.st, now) ?? []); }
  /** The strategies want nothing more and no order of ours is unfinished. */
  finished(): boolean { return this.strategies.every((s) => s.finished?.(this.st) ?? false) && this.st.orders.size === 0; }

  update(e: Event): Action[] {
    const out: Action[] = [];
    for (const u of this.dec.decode(e)) out.push(...this.step(u));
    return out;
  }

  /** `decide = false` applies the update without asking the strategies (used to batch same-timestamp updates). */
  step(u: Update, decide = true): Action[] {
    const st = this.st;
    if (u.u === 'tick') { st.apply(u); return []; } // feed liveness only: no decision, nothing else changes
    for (const s of this.strategies) s.before?.(st, u.t);
    st.apply(u);
    if (u.u === 'fill' && u.fee !== 0 && this.risk.haltOnFee) this.halt(`fee:${u.fee}`);
    if (u.u === 'rejected' && !this.risk.expectedRejects.includes(u.reason)) this.halt(`reject:${u.reason}`);
    if (u.u === 'cancelled' && /^(INSUFFICIENT_COLLATERAL|INSUFFICIENT_BALANCE)$/i.test(u.reason)) this.halt(`cancel:${u.reason.toLowerCase()}`);
    if (st.ctlKill) this.killed = true;
    if (st.unresolved) this.halt(`unresolved:${st.unresolved}`);
    // State.apply can charge a terminal order's missing fills on ANY non-tick update. Track the peak even when
    // protection is disabled, so enabling it later cannot forget an earlier profit, and refresh before strategies.
    let realized = this.priorRealizedUsd, losing = 0;
    for (const v of st.realized.values()) { realized += v; if (v < -1e-9) losing++; }
    if (realized > this.peakUsd) this.peakUsd = realized;
    const trailing = Number.isFinite(this.risk.trailStopUsd) || Number.isFinite(this.risk.halfSizeDdUsd) || Number.isFinite(this.risk.quarterSizeDdUsd);
    if (trailing) st.sizeScale = this.sizeScale(realized);
    const lossUpdate = u.u === 'fill' || u.u === 'result' || u.u === 'book' || u.u === 'timer';
    if ((Number.isFinite(this.risk.lossStopUsd) && lossUpdate) || Number.isFinite(this.risk.trailStopUsd)) {
      const p = this.pnl();
      // Preserve the old loss-stop event/valuation contract, including exact replays with trailing keys absent/null.
      if (lossUpdate && -p.total >= this.risk.lossStopUsd - 1e-9) this.halt(`loss_stop:${(-p.total).toFixed(2)}`);
      if (Number.isFinite(this.risk.trailStopUsd)) {
        // Realized drawdown is deliberate: books that disappear for a moment must not latch it.
        const dd = this.peakUsd - p.realized;
        if (dd >= this.risk.trailStopUsd - 1e-9) this.halt(`trail_stop:${dd.toFixed(2)}`);
      }
    }
    if (Number.isFinite(this.risk.ddHaltUsd) && this.peakUsd - realized >= this.risk.ddHaltUsd - 1e-9) this.halt(`dd_halt:${(this.peakUsd - realized).toFixed(2)}`);
    if (losing >= this.risk.maxLosingCycles) this.halt(`losing_cycles:${losing}`);
    for (const s of this.strategies) s.after?.(st, u);
    if (u.u === 'sent') return [];
    if (!decide && !this.halted && !this.killed) { this.deferred.push(u); return []; }
    const asked = [...this.deferred, u];
    this.deferred = [];
    let plan: Planned[];
    if (this.halted || this.killed) {
      plan = [...st.orders.values()].filter((o) => o.live && !o.cancelSent).map((o) => ({ a: { type: 'cancel', cid: o.cid } as Action }));
    } else {
      plan = reconcile(asked.flatMap((x) => this.strategies.flatMap((s) => s.desired(st, u.t, x))), st, () => `${this.prefix}${++this.n}`);
    }
    const out: Action[] = [];
    for (const p of plan) {
      const why = this.gate(p.a, u.t);
      if (why) { this.blocked.set(why, (this.blocked.get(why) ?? 0) + 1); continue; }
      out.push(p.a);
      this.actTimes.push(u.t);
      if (p.a.type === 'place') this.placeTimes.push(u.t);
      if (p.meta) this.meta.set(p.a.cid, p.meta);
      const sent: Update = { t: u.t, u: 'sent', a: p.a, meta: p.meta };
      st.apply(sent);
      for (const s of this.strategies) s.after?.(st, sent);
    }
    return out;
  }

  private halt(why: string): void { this.halted ??= why; }

  /** Null when the action may go, else the reason. Cancels of our own orders always go (rate limit aside). */
  gate(a: Action, t: number): string | null {
    const r = this.risk, st = this.st;
    while (this.actTimes.length && this.actTimes[0] <= t - 1000) this.actTimes.shift();
    if (this.actTimes.length >= r.maxActionsPerSec) return 'action_rate';
    if (a.type === 'cancel') return st.orders.has(a.cid) ? null : 'not_ours';
    if (this.halted || this.killed) return 'halted';
    if (st.blind('acct', t)) return 'account_blind'; // we would not see our own fills
    const cond = st.tokenCond.get(a.token) ?? a.market, c = st.cycles.get(cond);
    if (r.requireSync) {
      if (!st.condSynced(cond, t)) return 'unsynced'; // this cycle's orders and positions re-read since the stream came up
      if (t < st.feeds.acct.upAt + r.armAfterMs) return 'warmup'; // the stream has been up this long
      if (st.orphans.length) return 'orphan_orders';
    }
    if (this.blockedConds.has(cond.toLowerCase()) || this.blockedConds.has(a.market.toLowerCase()) || this.blockedTokens.has(a.token)) return 'maker_market';
    if (r.knownCyclesOnly && (!c || cond !== a.market || (a.token !== c.up && a.token !== c.down) || c.outcome || t >= c.obsAt)) return 'unknown_market';
    // venue order rules from StateConfig (the adapter fills them from its capability table): price on the priceTick grid
    // inside [minPrice, maxPrice] (default [tick, 100 - tick]), size a positive multiple of sizeStep (default 0.01)
    const tick = st.cfg.priceTick, lo = st.cfg.minPrice ?? tick, hi = st.cfg.maxPrice ?? 100 - tick, perShare = 1 / st.cfg.sizeStep;
    if (!(a.price >= lo - 1e-9) || a.price > hi + 1e-9 || Math.abs(a.price / tick - Math.round(a.price / tick)) > 1e-6 || !(a.size > 0) || Math.abs(a.size * perShare - Math.round(a.size * perShare)) > 1e-6) return 'bad_order';
    if ((a.price * a.size) / 100 < r.minNotionalUsd - 1e-9) return 'bad_order';
    const k = st.sizeScale; // 1 unless the ledger is below its high-water mark by halfSizeDdUsd / quarterSizeDdUsd
    if (a.size > r.maxSharesPerOrder * k + 1e-9) return 'max_shares';
    if (st.orders.size >= r.maxOpenOrders) return 'max_open_orders';
    while (this.placeTimes.length && this.placeTimes[0] <= t - 3_600_000) this.placeTimes.shift();
    if (this.placeTimes.length >= r.maxOrdersPerHour) return 'order_rate_hour';
    if (this.placeTimes.filter((x) => x > t - 60_000).length >= r.maxOrdersPerMin) return 'order_rate_min';
    if (c && (st.posMismatch.has(c.up) || st.posMismatch.has(c.down))) return 'position_mismatch';
    if (a.side === 'SELL') {
      let selling = 0;
      for (const o of st.orders.values()) if (o.token === a.token && o.side === 'SELL') selling += o.size - o.filled;
      return a.size + selling <= (st.positions.get(a.token) ?? 0) + 1e-9 ? null : 'sell_exceeds_position'; // only shares we bought ourselves
    }
    const usd = (a.price * a.size) / 100, sym = c?.sym;
    if (r.cryptoOnly && !(sym && st.hasLead(sym))) return 'not_crypto';
    if (r.stocksOnly && !(sym && !st.hasLead(sym))) return 'not_stock';
    if (r.symbols?.length && !(sym && r.symbols.includes(sym))) return 'not_listed';
    const atRisk = (x: string) => Math.max(0, st.cost.get(x) ?? 0) + st.pendingUsd(x) + (st.reserve.get(x) ?? 0);
    if (atRisk(cond) + usd > r.maxCycleUsd * k + 1e-9) return 'cycle_cap';
    let symUsd = 0, total = 0;
    for (const x of new Set([...st.cost.keys(), ...st.reserve.keys(), ...[...st.orders.values()].map((o) => o.cond)])) {
      const v = atRisk(x);
      total += v;
      if (st.cycles.get(x)?.sym === sym) symUsd += v;
    }
    if (symUsd + usd > r.maxSymbolUsd * k + 1e-9) return 'symbol_cap';
    if (total + usd > r.maxTotalUsd * k + 1e-9) return 'total_cap';
    if (r.lossBudget) {
      const realized = this.pnl().realized; // the ledger: earlier runs plus this one, settled cycles only
      const used = r.lossBudgetProfit ? -realized : Math.max(0, -realized);
      if (used + total + usd > r.lossStopUsd + 1e-9) return 'loss_budget';
    }
    // A bid mark is not a settlement payment. Include all paid premium, pending BUYs and missing-fill reserves;
    // even if every open position pays zero, keep the ledger at or above its realized peak minus trailStopUsd.
    // Infinity (including absent/null JSON options) leaves historical behavior unchanged.
    if (Number.isFinite(r.trailStopUsd) && this.peakUsd - this.pnl().realized + total + usd > r.trailStopUsd + 1e-9) return 'trail_budget';
    return null;
  }
}
