// 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
// The trader's machine for live use AND replay: on every boot event it builds a fresh TradingMachine from the boot
// event's own config (strategy, risk limits incl. the market maker's blocked markets, a latched halt carried over,
// prior realized P&L), so `node src/core/replay.ts <trader log> --machine src/core/machines/trader.ts` rebuilds
// exactly the machine that ran, from the log alone. The venue is the boot event's `trader.venue` (absent in every log
// written before venues were selectable: those are Agara, DEFAULT_VENUE).
import type { Action, Event, Machine } from '../events.ts';
import { TradingMachine, type MachineConfig, type RiskConfig } from '../../sm/machine.ts';
import type { StateConfig } from '../../sm/state.ts';
import { makeStrategy } from '../../sm/strategy/index.ts';
import { VolEdge, type VolEdgeRestart } from '../../sm/strategy/vol-edge.ts';

export interface StrategySpec { name: string; cfg?: Record<string, unknown> }

export interface TraderBootCfg {
  // `strategy` (one) or `strategies` (several): within one update, list order breaks ties; deferred updates keep update order.
  trader: { venue?: string; strategy?: StrategySpec; strategies?: StrategySpec[]; risk?: Partial<RiskConfig>; state?: Partial<StateConfig>; cidPrefix: string };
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
  return new TradingMachine(strategies, { ...(t.venue !== undefined ? { venue: t.venue } : {}), risk: t.risk, state: t.state, cidPrefix: t.cidPrefix, latched: cfg.latched ?? null, priorRealizedUsd: cfg.priorRealizedUsd ?? 0, priorPeakUsd: cfg.priorPeakUsd, restore: cfg.restore ?? [] });
}

export class TraderMachine implements Machine {
  inner: TradingMachine | null = null;
  readonly #out: (line: string) => void;
  #halted: string | null = null;
  #preBoot = 0; // events seen before the first boot: decided nothing
  constructor(out: (line: string) => void = () => {}) { this.#out = out; }

  update(e: Event): Action[] {
    if (e.k === 'boot') { this.inner = buildMachine(e.cfg as unknown as TraderBootCfg, e.t); this.#halted = this.inner.halted; }
    const m = this.inner;
    if (!m) {
      // No throw here: the live trader feeds this class too. A replay learns of it in finish().
      if (this.#preBoot++ === 0) this.#out(`${e.t.toFixed(3)} error no_boot_event ${e.k}`);
      return [];
    }
    const acts = m.update(e);
    if (m.halted !== this.#halted) { this.#halted = m.halted; this.#out(`${e.t.toFixed(3)} halted ${m.halted}`); }
    for (const a of acts) this.#out(`${e.t.toFixed(3)} ${a.type} ${a.cid}${a.type === 'place' ? ` ${a.side} ${a.size}@${a.price} ${a.tif} ${a.tag}` : ''}`);
    return acts;
  }

  /** Replay ends: an input with no boot event, or with events before it, replayed (part of) nothing. Refused loudly
   * so an empty directory or a bootless --from slice cannot pass as "0 mismatches". */
  finish(): void {
    if (!this.inner) throw new Error('trader replay: no boot event in the input (empty, or a slice without its start): nothing was replayed');
    if (this.#preBoot) throw new Error(`trader replay: ${this.#preBoot} events before the first boot event were not replayed: replay the run directory from its start`);
  }
}

export default (out: (line: string) => void): Machine => new TraderMachine(out);
