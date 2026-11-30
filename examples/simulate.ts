// 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
// Simulate a strategy over an event log with the offline simulator (src/sim/sim.ts) and score the result with the
// harness's own report (src/sim/run.ts: summarize + report). Works for the example strategy hello-taker, which is not
// registered in src/sm/strategy/index.ts, and for every registered strategy. The machine and simulated venue come
// from the same builder as `node src/sim/run.ts` (buildSimulator / simulate), with examples/hello-machine.ts's
// strategy factory injected, so every `sim` setting the stock runner honours is honoured here too.
//
//   node examples/simulate.ts <log dir> [--config examples/config/hello-taker.json] [--latency 30] [--jitter 10]
//        [--seed 1] [--hold 0] [--fee-cents 0] [--consume episode|change] [--from ISO] [--to ISO] [--out fills.jsonl] [--json]
//
// The venue model: each order reaches the simulated venue latency + jitter * U(0,1) ms after the decision (seeded), may be
// held another --hold ms before matching (Agara's taker hold; use the venue's measured value), and fills only against
// the recorded book at that time, displayed size only, never worse than the limit. --fee-cents is a flat fee per share.
// Config sim may also set arrivalDelayMs, pullMs, pullAfterMs, takerDelayCrypto (default true here) and batchSameMs; state.lead picks the lead
// feed. Unknown config keys are rejected, not ignored. Invalid options, or --from after --to, exit 2 naming the option.
// For a registered strategy, `node src/sim/run.ts <log> --strategy <name>` does the same (see docs/QUICKSTART.md).
// A new unregistered strategy: add one line for it to makeExampleStrategy in examples/hello-machine.ts (see there).
//
// Scoring: P&L counts settled cycles only. `se` is the standard error of the total, clustered by symbol x close time,
// so the number of independent outcomes is `clusters` (cycles), never `fills`.
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { parseNumberOpt, parseTimeOpt, report, simulate, summarize } from '../src/sim/run.ts';
import type { Simulator } from '../src/sim/sim.ts';
import { makeExampleStrategy, specsOf } from './hello-machine.ts';
import { DEFAULT_CONFIG, loadConfig } from './synthetic-session.ts';

export interface SimOptions {
  config?: Record<string, any>; // {strategy | strategies, risk, state, sim}; default examples/config/hello-taker.json
  latencyMs?: number; jitterMs?: number; seed?: number; holdMs?: number; feeCentsPerShare?: number; consume?: 'change' | 'episode';
  from?: number; to?: number; // only updates with from <= t (decisions) and t <= to
}

const CONFIG_KEYS = new Set(['_doc', 'executor', 'strategy', 'strategies', 'risk', 'state', 'sim']);
const SIM_KEYS = new Set(['_doc', 'latencyMs', 'jitterMs', 'seed', 'consume', 'takerDelayMs', 'takerDelayCrypto', 'feeCentsPerShare', 'arrivalDelayMs', 'pullMs', 'pullAfterMs', 'batchSameMs']);

/** Throw on config keys this runner does not honour (rather than silently ignoring them) and on impossible limits. */
export function checkSimOptions(cfg: Record<string, any>, o: SimOptions): void {
  const bad = Object.keys(cfg).filter((k) => !CONFIG_KEYS.has(k)).concat(Object.keys(cfg.sim ?? {}).filter((k) => !SIM_KEYS.has(k)).map((k) => `sim.${k}`));
  if (bad.length) throw new Error(`examples/simulate.ts does not support config ${bad.join(', ')}`);
  for (const [k, v] of [['from', o.from], ['to', o.to]] as const) if (v !== undefined && !Number.isFinite(v)) throw new Error(`--${k}: not a time`);
  if (o.from !== undefined && o.to !== undefined && o.from > o.to) throw new Error('--from is after --to');
}

/** Build the machine and the simulated venue from a config (src/sim/run.ts's builder), run them over the log, return the simulator. */
export function simulateLog(path: string, o: SimOptions = {}): Simulator {
  const cfg = o.config ?? loadConfig(DEFAULT_CONFIG), s = cfg.sim ?? {};
  checkSimOptions(cfg, o);
  const specs = specsOf(cfg);
  return simulate(path, {
    strategy: specs[0].name, strategies: specs, strategyFactory: makeExampleStrategy,
    latencyMs: o.latencyMs ?? s.latencyMs ?? 30, jitterMs: o.jitterMs ?? s.jitterMs ?? 0, seed: o.seed ?? s.seed ?? 1,
    consume: o.consume ?? s.consume ?? 'episode', from: o.from, to: o.to,
    // the simulator is the venue: account gates that wait for a real account stream are off (as in src/sim/score.ts)
    config: { risk: { ...cfg.risk, requireSync: false, armAfterMs: 0 }, state: cfg.state,
      sim: { ...s, takerDelayMs: o.holdMs ?? s.takerDelayMs ?? 0, takerDelayCrypto: s.takerDelayCrypto ?? true, feeCentsPerShare: o.feeCentsPerShare ?? s.feeCentsPerShare ?? 0 } },
  });
}

async function main(): Promise<void> {
  const { values: a, positionals } = parseArgs({ allowPositionals: true, options: {
    config: { type: 'string' }, latency: { type: 'string' }, jitter: { type: 'string' }, seed: { type: 'string' }, hold: { type: 'string' },
    'fee-cents': { type: 'string' }, consume: { type: 'string' }, from: { type: 'string' }, to: { type: 'string' }, out: { type: 'string' }, json: { type: 'boolean' },
  } });
  if (!positionals[0]) { console.error('usage: node examples/simulate.ts <log dir> [--config file.json] [--latency ms] [--jitter ms] [--seed n] [--hold ms] [--fee-cents c] [--from ISO] [--to ISO] [--out fills.jsonl] [--json]'); process.exit(2); }
  if (a.consume !== undefined && a.consume !== 'change' && a.consume !== 'episode') { console.error('--consume must be change | episode'); process.exit(2); }
  const config = loadConfig(a.config ?? DEFAULT_CONFIG);
  let opts: SimOptions;
  try {
    opts = { config, latencyMs: parseNumberOpt('latency', a.latency), jitterMs: parseNumberOpt('jitter', a.jitter), seed: parseNumberOpt('seed', a.seed), holdMs: parseNumberOpt('hold', a.hold), feeCentsPerShare: parseNumberOpt('fee-cents', a['fee-cents']), consume: a.consume as SimOptions['consume'], from: parseTimeOpt('from', a.from), to: parseTimeOpt('to', a.to) };
    checkSimOptions(config, opts); // before any data is read
  } catch (e) { console.error((e as Error).message); process.exit(2); }
  const sim = simulateLog(positionals[0], opts);
  if (a.out) writeFileSync(a.out, sim.fills.map((f) => JSON.stringify(f)).join('\n') + (sim.fills.length ? '\n' : ''));
  const sum = summarize(sim);
  if (a.json) { console.log(JSON.stringify({ summary: sum, orders: sim.orders.length, fills: sim.fills.length, blocked: Object.fromEntries(sim.machine.blocked), halted: sim.machine.halted })); return; }
  console.log(report(sim));
  const names = specsOf(config).map((x) => x.name).join('+');
  console.log(`\n${names} latency ${sim.cfg.latencyMs} ms jitter ${sim.cfg.jitterMs} ms hold ${sim.cfg.takerDelayMs} ms seed ${sim.cfg.seed} consume ${sim.cfg.consume}: ${JSON.stringify(sum)}`);
  if (a.out) console.log(`fills -> ${a.out}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
