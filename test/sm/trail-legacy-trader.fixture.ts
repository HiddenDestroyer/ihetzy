// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
// Pinned copy of the trader machine from before the trailing-stop reserve fixes (control for the trail tests).
// The trader's machine for live use AND replay: on every boot event it builds a fresh TradingMachine from the boot
// event's own config (strategy, risk limits incl. blocked markets, a latched halt carried over,
// prior realized P&L), so `node src/core/replay.ts <trader log> --machine src/core/machines/trader.ts` rebuilds
// exactly the machine that ran, from the log alone.
import type { Action, Event, Machine } from '../../src/core/events.ts';
import { TradingMachine, type MachineConfig, type RiskConfig } from './trail-legacy-machine.fixture.ts';
import type { StateConfig } from '../../src/sm/state.ts';
import { makeStrategy } from '../../src/sm/strategy/index.ts';
import { VolEdge, type VolEdgeRestart } from '../../src/sm/strategy/vol-edge.ts';

export interface StrategySpec { name: string; cfg?: Record<string, unknown> }

export interface TraderBootCfg {
  // `strategy` (one) or `strategies` (several): within one update, list order breaks ties; deferred updates keep update order.
  trader: { strategy?: StrategySpec; strategies?: StrategySpec[]; risk?: Partial<RiskConfig>; state?: Partial<StateConfig>; cidPrefix: string };
  latched?: string | null;
  priorRealizedUsd?: number;
  priorPeakUsd?: number; // highest realized ledger of earlier runs (trailing protection); absent in older logs
  restore?: MachineConfig['restore']; // own open positions left by an earlier run
  volEdge?: VolEdgeRestart; // relay history and spent attempts; also logged for exact replay
}

/** The strategies of a trader config or boot event: `strategies` if given, else the single `strategy`. */
export function strategiesOf(t: { strategy?: StrategySpec; strategies?: StrategySpec[] } | undefined): StrategySpec[] {
  const list = t?.strategies ?? (t?.strategy ? [t.strategy] : []);
  if (!list.length || list.some((s) => !s?.name)) throw new Error('trader config has no strategy');
  return list;
}

export function buildMachine(cfg: TraderBootCfg, now = Infinity): TradingMachine {
  const t = cfg.trader;
  if (!t) throw new Error('boot event has no trader config');
  const strategies = strategiesOf(t).map((s) => makeStrategy(s.name, s.cfg ?? {}));
  if (cfg.volEdge !== undefined) {
    if (!Number.isFinite(now)) throw new Error('vol-edge restart needs the boot time');
    const vol = strategies.find((s) => s.name === 'vol-edge') as VolEdge | undefined;
    if (vol) {
      // history is a cache: a state that does not restore means cold history, never a machine that fails to boot
      try { vol.restoreRestart(cfg.volEdge, Infinity); } catch { /* cold history */ }
      vol.skipCyclesBefore(now); // actual boot, after capture preload; the exclusion never depends on the cache
    }
  }
  return new TradingMachine(strategies, { risk: t.risk, state: t.state, cidPrefix: t.cidPrefix, latched: cfg.latched ?? null, priorRealizedUsd: cfg.priorRealizedUsd ?? 0, priorPeakUsd: cfg.priorPeakUsd, restore: cfg.restore ?? [] });
}

export class TraderMachine implements Machine {
  inner: TradingMachine | null = null;
  readonly #out: (line: string) => void;
  #halted: string | null = null;
  constructor(out: (line: string) => void = () => {}) { this.#out = out; }

  update(e: Event): Action[] {
    if (e.k === 'boot') { this.inner = buildMachine(e.cfg as unknown as TraderBootCfg, e.t); this.#halted = this.inner.halted; }
    const m = this.inner;
    if (!m) return [];
    const acts = m.update(e);
    if (m.halted !== this.#halted) { this.#halted = m.halted; this.#out(`${e.t.toFixed(3)} halted ${m.halted}`); }
    for (const a of acts) this.#out(`${e.t.toFixed(3)} ${a.type} ${a.cid}${a.type === 'place' ? ` ${a.side} ${a.size}@${a.price} ${a.tif} ${a.tag}` : ''}`);
    return acts;
  }
}

export default (out: (line: string) => void): Machine => new TraderMachine(out);
