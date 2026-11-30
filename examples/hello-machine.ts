// A replay machine module for the examples: the trader's machine (src/core/machines/trader.ts), but it also knows
// the example strategy hello-taker, which is NOT registered in src/sm/strategy/index.ts.
//
//   node src/core/replay.ts <log dir> --machine examples/hello-machine.ts
//
// Like TraderMachine, it rebuilds a fresh TradingMachine from every `boot` event's own config (cfg.trader: strategy or
// strategies, risk, state, cidPrefix), so the log alone says which machine ran. A replay machine module's default
// export is a factory `(out: (line) => void) => Machine` (src/core/replay.ts, loadMachine).
//
// Once a strategy is registered in src/sm/strategy/index.ts (see docs/NEW-STRATEGY.md) you do not need a module like
// this: `--machine src/core/machines/trader.ts` rebuilds it the same way.
import type { Action, Event, Machine } from '../src/core/events.ts';
import type { StrategySpec, TraderBootCfg } from '../src/core/machines/trader.ts';
import { TradingMachine } from '../src/sm/machine.ts';
import { makeStrategy } from '../src/sm/strategy/index.ts';
import type { Strategy } from '../src/sm/strategy/types.ts';
import { HelloTaker } from './strategies/hello-taker.ts';

/**
 * makeStrategy plus the example strategies. Registered strategies come from src/sm/strategy/index.ts. This factory is
 * what examples/simulate.ts, examples/synthetic-session.ts and this replay module use, so a new UNREGISTERED strategy
 * (for example one living in examples/strategies/) runs in all three after one import and one line here, e.g.
 *   import { MyRule } from './strategies/my-rule.ts';
 *   if (name === 'my-rule') return new MyRule(cfg);
 * There is no "load any module by config" option: a strategy the factory does not know is an error.
 */
export function makeExampleStrategy(name: string, cfg: Record<string, unknown> = {}): Strategy {
  if (name === 'hello-taker') return new HelloTaker(cfg);
  try { return makeStrategy(name, cfg); }
  catch (e) {
    if ((e as Error).message.startsWith('unknown strategy')) throw new Error(`${(e as Error).message}; an unregistered strategy must be added to makeExampleStrategy in examples/hello-machine.ts`);
    throw e;
  }
}

/** The strategies of a config: `strategies` if given, else the single `strategy`. */
export function specsOf(t: { strategy?: StrategySpec; strategies?: StrategySpec[] }): StrategySpec[] {
  const list = t.strategies ?? (t.strategy ? [t.strategy] : []);
  if (!list.length) throw new Error('config has no strategy');
  return list;
}

/** The TradingMachine a boot event describes (cf. buildMachine in src/core/machines/trader.ts). */
export function buildExampleMachine(boot: Pick<TraderBootCfg, 'trader'>): TradingMachine {
  const t = boot.trader;
  if (!t) throw new Error('boot event has no trader config');
  const strategies = specsOf(t).map((s) => makeExampleStrategy(s.name, s.cfg ?? {}));
  return new TradingMachine(strategies, { risk: t.risk, state: t.state, cidPrefix: t.cidPrefix });
}

export class ExampleTraderMachine implements Machine {
  inner: TradingMachine | null = null;
  readonly #out: (line: string) => void;
  constructor(out: (line: string) => void = () => {}) { this.#out = out; }

  update(e: Event): Action[] {
    if (e.k === 'boot') this.inner = buildExampleMachine(e.cfg as unknown as TraderBootCfg);
    const m = this.inner;
    if (!m) return [];
    const acts = m.update(e);
    for (const a of acts) this.#out(`${e.t.toFixed(3)} ${a.type} ${a.cid}${a.type === 'place' ? ` ${a.side} ${a.size}@${a.price} ${a.tif} ${a.tag}` : ''}`);
    return acts;
  }

  finish(): void {
    if (!this.inner) throw new Error('no boot event: not a trader-style log');
  }
}

export default (out: (line: string) => void): Machine => new ExampleTraderMachine(out);
