// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
// node src/sim/run.ts <data path> --strategy stale-quote --latency 15 [--jitter 0] [--seed 1] [--config file.json]
//     [--venue <name>] [--legacy] [--to <ms|ISO>] [--consume change|episode] [--batch-same-ms] [--set key=value ...] [--out fills.jsonl] [--quiet]
// Replays a capture log (or, with --legacy / auto-detected, old recorder rows) through the trading machine and the
// simulated venue; prints a summary and writes every fill with its tag, fair value, books and later marks as JSONL.
// --config: {"strategy": {...}, "risk": {...}, "state": {...}, "sim": {"consume": "change", "feeCentsPerShare": 0}}, or a trader
//     config (config/trader*.json) with strategy {name, cfg} or strategies [{name, cfg}, ...] (all in one machine, as live).
// --venue <name> (or config key "venue"): the venue adapter (src/venue-api/registry.ts; only 'agara' is registered). Its
//     decoder reads the event log, the machine gets its State and risk defaults, and the simulator its sim.simDefaults()
//     (hold, consumption) and sim.fee, each under the config's own `state` / `risk` / `sim` (sim.feeCentsPerShare
//     replaces the fee). Without --venue: Agara's Decoder, no hold unless sim.takerDelayMs, the flat
//     sim.feeCentsPerShare fee.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { LegacyAdapter } from '../sm/legacy.ts';
import { TradingMachine } from '../sm/machine.ts';
import { Decoder, type Update } from '../sm/state.ts';
import { getVenue, hasVenue, venueNames } from '../venue-api/registry.ts';
import type { VenueDecoder } from '../venue-api/types.ts';
import { makeStrategy } from '../sm/strategy/index.ts';
import type { Strategy } from '../sm/strategy/types.ts';
import type { StrategySpec } from '../core/machines/trader.ts';
import { resolveQ90Files } from '../core/trader.ts';
import { isLegacyRow, listFiles, readFile } from './read.ts';
import { Simulator, type SimConfig, type SimFill } from './sim.ts';

/** Updates of an event log (or old recorder rows). `decoder`: a venue's decoder (adapter.newDecoder()); default Agara's. */
export function* updatesOf(path: string, legacy?: boolean, lead?: 'bybit' | 'binance-fut', decoder?: VenueDecoder): Generator<Update> {
  const ad = new LegacyAdapter(), dec = decoder ?? new Decoder({ lead });
  for (const f of listFiles(path)) for (const r of readFile(f)) yield* (legacy ?? isLegacyRow(r)) ? ad.decode(r) : dec.decode(r);
}

export interface RunOpts { strategy: string; strategies?: StrategySpec[]; // several in one machine (overrides strategy + config.strategy)
  latencyMs: number; jitterMs?: number; seed?: number; arrivalDelayMs?: number; legacy?: boolean; from?: number; to?: number; consume?: 'change' | 'episode'; batchSameMs?: boolean; config?: any;
  scoreFrom?: number; // no decisions before this (warm-up)
  strategyFactory?: (name: string, cfg: Record<string, unknown>) => Strategy; // default makeStrategy (registered only); examples/simulate.ts injects its own
  venue?: string; // a registered venue: the machine's venue and the adapter's sim defaults and fee (see the file header)
}

/** Parse a CLI time (ms since epoch or ISO); throws naming the option when it is not a valid time (never NaN = "no limit"). */
export function parseTimeOpt(name: string, v: string | undefined): number | undefined {
  if (v === undefined) return undefined;
  const t = /^\d+(\.\d+)?$/.test(v) ? Number(v) : Date.parse(v);
  if (!Number.isFinite(t)) throw new Error(`--${name}: not a time (ms since epoch or ISO): ${v}`);
  return t;
}

/** Parse a CLI number >= min; throws naming the option otherwise. */
export function parseNumberOpt(name: string, v: string | undefined, min = 0): number | undefined {
  if (v === undefined) return undefined;
  const x = v.trim() === '' ? NaN : Number(v);
  if (!Number.isFinite(x) || x < min) throw new Error(`--${name}: must be a number >= ${min}: ${v}`);
  return x;
}

/**
 * Build the machine + simulated venue from `o` (fee wiring and caps), ready to `run()` updates from any venue. Shared by
 * this CLI, score.ts and examples/simulate.ts (which injects `strategyFactory` for unregistered example strategies).
 */
export function buildSimulator(o: RunOpts): Simulator {
  const cfg = o.config ?? {};
  const specs = o.strategies?.length
    ? o.strategies.map((s) => ({ ...s, cfg: { ...s.cfg } }))
    : [{ name: o.strategy, cfg: { ...cfg.strategy } }];
  resolveQ90Files({ strategies: specs }, null);
  const make = o.strategyFactory ?? makeStrategy;
  const strategies = specs.map((s) => make(s.name, s.cfg));
  // A named venue: its State / risk defaults (machine), its sim defaults under the config's sim, its fee unless the
  // config gives one. No venue: exactly the old wiring (Agara machine, config sim only, flat feeCentsPerShare).
  const adapter = o.venue === undefined ? null : getVenue(o.venue);
  const machine = new TradingMachine(strategies, { ...(adapter ? { venue: adapter.name } : {}), risk: cfg.risk, state: cfg.state, cidPrefix: 's' });
  const sim = adapter ? { ...adapter.sim.simDefaults(), ...cfg.sim } : cfg.sim;
  // Fee: the flat feeCentsPerShare when set (or when no venue is named: default 0), else the venue's sim.fee.
  const feeCents = Number(sim?.feeCentsPerShare ?? 0);
  const feeFn: SimConfig['fee'] =
    adapter && (sim?.feeCentsPerShare === undefined || sim?.feeCentsPerShare === null)
      ? adapter.sim.fee
      : (_s, _p, size) => (feeCents * size) / 100;
  return new Simulator(machine, { latencyMs: o.latencyMs, jitterMs: o.jitterMs ?? 0, seed: o.seed ?? 1, arrivalDelayMs: o.arrivalDelayMs !== undefined ? o.arrivalDelayMs : sim?.arrivalDelayMs, consume: o.consume ?? sim?.consume ?? 'change', fee: feeFn, to: o.to, batchSameMs: o.batchSameMs ?? sim?.batchSameMs, pullMs: sim?.pullMs, pullAfterMs: sim?.pullAfterMs, takerDelayMs: sim?.takerDelayMs, takerDelayCrypto: sim?.takerDelayCrypto, scoreFrom: o.scoreFrom });
}

export function simulate(path: string, o: RunOpts): Simulator {
  const cfg = o.config ?? {};
  const sim = buildSimulator(o);
  const from = o.from;
  sim.run(from === undefined ? updatesOf(path, o.legacy, cfg.state?.lead) : (function* () { for (const u of updatesOf(path, o.legacy, cfg.state?.lead)) if (u.t >= from) yield u; })());
  return sim;
}

/** A named venue (the path of --venue): `path` is an event log decoded by `adapter.newDecoder()`. */
export async function simulateVenue(path: string, o: RunOpts & { venue: string }): Promise<Simulator> {
  const adapter = getVenue(o.venue);
  const sim = buildSimulator(o);
  const ups = updatesOf(path, o.legacy, undefined, adapter.newDecoder({ lead: sim.machine.st.cfg.lead }));
  const from = o.from;
  sim.run(from === undefined ? ups : (function* () { for (const u of ups) if (u.t >= from) yield u; })());
  return sim;
}

const r2 = (x: number) => Math.round(x * 100) / 100;
const mark = (f: SimFill, m: number | null) => (m === null ? null : (f.side === 'BUY' ? 1 : -1) * (m - f.price));

/** Totals over settled cycles (a cycle counts once it has a recorded book and result, filled or not). */
export function summarize(sim: Simulator, keep: (f: SimFill) => boolean = () => true, cyc?: string[]) {
  const cycles = cyc ?? [...sim.cycles.values()].filter((c) => c.booked && c.outcome).map((c) => c.cond);
  const set = new Set(cycles);
  const F = sim.fills.filter((f) => set.has(f.cond) && f.pnl !== null && keep(f));
  const per = new Map(cycles.map((c) => [c, 0]));
  for (const f of F) per.set(f.cond, per.get(f.cond)! + f.pnl!);
  const v = [...per.values()], pnl = v.reduce((a, b) => a + b, 0), mean = pnl / Math.max(1, v.length);
  // SE of the total, CLUSTERED by underlying × closing time: a 5- and a 15-minute window that close together on the
  // same symbol settle on the same average, so they are one independent observation, not two.
  const clusters = new Map<string, number>();
  for (const [cond, x] of per) { const c = sim.cycles.get(cond); const k = c ? `${c.sym}|${c.obsAt}` : cond; clusters.set(k, (clusters.get(k) ?? 0) + x); }
  const cv = [...clusters.values()], cm = pnl / Math.max(1, cv.length);
  const se = cv.length > 1 ? Math.sqrt(cv.reduce((a, b) => a + (b - cm) ** 2, 0) / (cv.length - 1)) * Math.sqrt(cv.length) : NaN;
  const top3 = [...v].sort((a, b) => b - a).slice(0, 3).reduce((a, b) => a + b, 0);
  const m5 = F.map((f) => mark(f, f.mid5)).filter((x): x is number => x !== null);
  return {
    cycles: cycles.length, takes: new Set(F.map((f) => f.cid)).size, fills: F.length, shares: r2(F.reduce((a, f) => a + f.size, 0)),
    atRisk: r2(F.filter((f) => f.side === 'BUY').reduce((a, f) => a + (f.price * f.size) / 100, 0)), pnl: r2(pnl), se: r2(se),
    perCycle: r2(mean), best3: pnl > 0 ? `${Math.round((100 * top3) / pnl)}%` : '-', good5s: m5.length ? `${Math.round((100 * m5.filter((x) => x > 0).length) / m5.length)}%` : '-',
    mark5c: m5.length ? r2(m5.reduce((a, b) => a + b, 0) / m5.length) : null,
    clusters: cv.length, // independent observations behind `se` (cycles includes zero-trade booked/settled cycles)
  };
}

/** The strategy part of an order tag ("momentum:exit" -> "momentum"). */
export const tagPrefix = (tag: string): string => tag.split(':')[0] || '(untagged)';

function table(rows: Record<string, unknown>[], first: string): string {
  if (!rows.length) return '';
  const keys = Object.keys(rows[0]);
  return [`| ${keys.join(' | ')} |`, `|${keys.map(() => '---').join('|')}|`, ...rows.map((r) => `| ${keys.map((k) => String(r[k])).join(' | ')} |`)].join('\n').replace(/^\| key/, `| ${first}`);
}

export function report(sim: Simulator): string {
  const by = (key: (f: SimFill) => string, cycKey: (cond: string) => string) => {
    const groups = new Map<string, string[]>();
    for (const c of sim.cycles.values()) if (c.booked && c.outcome) { const g = cycKey(c.cond); groups.set(g, [...(groups.get(g) ?? []), c.cond]); }
    return [...groups.keys()].sort().map((g) => ({ key: g, ...summarize(sim, (f) => key(f) === g, groups.get(g)) }));
  };
  const cyc = (cond: string) => sim.cycles.get(cond)!;
  const short = (s: string) => s.replace(/-?(price-)?up-or-down-?/, '-').replace('-event', '').replace('bitcoin', 'btc').replace('ethereum', 'eth').replace('solana', 'sol').replace('-minutes', 'm').replace('--', '-');
  const block = (t: number) => { const d = new Date(t); return `${d.toISOString().slice(0, 10)} ${String(Math.floor(d.getUTCHours() / 6) * 6).padStart(2, '0')}h`; };
  const all = summarize(sim);
  const phases = ['pre', 'early', 'mid', 'last60', 'last10'].map((p) => ({ key: p, ...summarize(sim, (f) => f.phase === p) }));
  const orders = sim.orders.length, unsettled = sim.fills.filter((f) => f.pnl === null).length;
  return [
    `orders sent ${orders}, fills ${sim.fills.length} (${unsettled} on cycles without a recorded result, excluded below); gate blocks ${JSON.stringify(Object.fromEntries(sim.machine.blocked))}; halted ${sim.machine.halted ?? 'no'}`,
    '', table([{ key: 'all', ...all }], 'slice'),
    '', table(by((f) => short(f.series), (c) => short(cyc(c).series)), 'series'),
    '', table(phases, 'time left'),
    '', table(by((f) => block(cyc(f.cond).obsAt), (c) => block(cyc(c).obsAt)), 'block (UTC, by observe_at)'),
    '', table([...new Set(sim.fills.map((f) => f.tag))].sort().map((t) => ({ key: t, ...summarize(sim, (f) => f.tag === t) })), 'tag'),
    '', table([...new Set(sim.orders.map((o) => tagPrefix(o.tag)))].sort().map((p) => ({ key: p, orders: sim.orders.filter((o) => tagPrefix(o.tag) === p).length, ...summarize(sim, (f) => tagPrefix(f.tag) === p) })), 'strategy'),
  ].join('\n');
}

async function main(): Promise<void> {
  const { values: a, positionals } = parseArgs({ allowPositionals: true, options: {
    strategy: { type: 'string', default: 'stale-quote' }, latency: { type: 'string', default: '15' }, jitter: { type: 'string', default: '0' }, seed: { type: 'string', default: '1' },
    config: { type: 'string' }, venue: { type: 'string' }, legacy: { type: 'boolean' }, to: { type: 'string' }, consume: { type: 'string' }, set: { type: 'string', multiple: true }, out: { type: 'string' }, quiet: { type: 'boolean' }, 'batch-same-ms': { type: 'boolean' },
  } });
  if (!positionals[0]) { console.error('usage: node src/sim/run.ts <data path> --strategy stale-quote --latency 15 [--seed 1] [--config file.json] [--legacy]'); process.exit(2); }
  let config = a.config ? JSON.parse(readFileSync(a.config, 'utf8')) : {};
  // a trader config (config/trader*.json: strategy {name, cfg}, risk, state) is accepted as well: the simulator is the
  // venue, so the account gates (sync, arming delay) are off, as in src/sim/score.ts
  const tc = config.trader ?? config;
  let strategies: StrategySpec[] | undefined;
  if (Array.isArray(tc.strategies) || (tc.strategy && typeof tc.strategy.name === 'string')) {
    strategies = tc.strategies ?? [tc.strategy];
    a.strategy = strategies!.map((s) => s.name).join('+');
    config = { strategy: strategies!.length === 1 ? strategies![0].cfg ?? {} : {}, risk: { ...tc.risk, requireSync: false, armAfterMs: 0 }, state: tc.state, sim: { consume: config.paper?.consume, ...config.sim } };
    if (strategies!.length === 1) { a.strategy = strategies![0].name; strategies = undefined; }
  }
  if (strategies && a.set?.length) { console.error('--set applies to a single strategy only'); process.exit(2); }
  for (const kv of a.set ?? []) { const [k, v] = kv.split('='); (config.strategy ??= {})[k] = v === 'true' ? true : v === 'false' ? false : Number.isNaN(Number(v)) ? v : Number(v); }
  let to: number | undefined, latencyMs: number, jitterMs: number, seed: number;
  try { to = parseTimeOpt('to', a.to); latencyMs = parseNumberOpt('latency', a.latency)!; jitterMs = parseNumberOpt('jitter', a.jitter)!; seed = parseNumberOpt('seed', a.seed)!; }
  catch (e) { console.error((e as Error).message); process.exit(2); }
  const t0 = Date.now();
  const venue = (a.venue ?? config.venue ?? config.trader?.venue) as string | undefined;
  if (venue !== undefined && !hasVenue(venue)) { console.error(`--venue: unknown venue ${JSON.stringify(venue)} (known: ${venueNames().join(', ')})`); process.exit(2); }
  const runOpts = { strategy: a.strategy!, strategies, latencyMs, jitterMs, seed, legacy: a.legacy, to, consume: a.consume as any, batchSameMs: a['batch-same-ms'], config };
  const sim = venue === undefined ? simulate(positionals[0], runOpts) : await simulateVenue(positionals[0], { ...runOpts, venue });
  const out = a.out ?? `sim-out/${a.strategy}-L${a.latency}-s${a.seed}.jsonl`;
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, sim.fills.map((f) => JSON.stringify(f)).join('\n') + (sim.fills.length ? '\n' : ''));
  if (!a.quiet) console.log(report(sim));
  console.log(`\n${a.strategy} latency ${a.latency} ms jitter ${a.jitter} seed ${a.seed} consume ${sim.cfg.consume}: ${JSON.stringify(summarize(sim))}\nfills -> ${out} (${((Date.now() - t0) / 1000).toFixed(1)} s)`);
}

if (process.argv[1] && import.meta.filename === resolve(process.argv[1])) await main();
