// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
// Synthetic session generator: writes a small, fully deterministic event log for a synthetic 5-minute BTC Up/Down market,
// in the same frame shapes the live capture records from Agara (so src/sm/state.ts's Decoder, the replay tool and the
// simulator read it exactly like a real recording). No network, no keys, no recorded data needed.
//
//   node examples/synthetic-session.ts --out <empty dir> [--cycles 24] [--seed 1] [--start 2026-12-01T00:00:00Z]
//                                      [--config examples/config/hello-taker.json] [--no-shadow]
//
// What is in the log (src/core/events.ts), in time order:
//   boot (cfg.trader = the strategy and risk of --config, as the trader writes it), the public market socket
//   agara-mkt-0 and the account socket agara-acct opening; per cycle: market discovery (GET /api/v1/events/<series> and
//   its JSON reply), our subscribe frame, one order-book snapshot of the Up token every second, the result
//   (market_resolved) 2 s after observe_at, the unsubscribe; a timer event every second.
//
// The synthetic market: a hidden BTC price does a seeded Gaussian random walk (1e-4 per second); the maker quotes the Up
// token around the fair probability Phi(ln(S/ref) / (sigma sqrt(left))) with a 1-2 cent half-spread and three levels
// a side. Nothing in it is an edge: it exists to exercise the tools.
//
// Shadow mode (the default): while writing, the generator also runs the machine of --config over every event, the
// way the trader does with executor "none", and logs each decision as an `act` event right after the event that caused
// it. Replaying the log with the same machine (examples/hello-machine.ts) must then give 0 mismatches. Orders are never
// answered (nothing is sent), so each stays unresolved in the machine's state: expected in a shadow log.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import type { Event } from '../src/core/events.ts';
import { EventLog, type EventInput } from '../src/core/log.ts';
import { resolveQ90Files } from '../src/core/trader.ts';
import { Phi } from '../src/sm/math.ts';
import { rng } from '../src/sim/sim.ts';
import { ExampleTraderMachine } from './hello-machine.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_CONFIG = join(HERE, 'config', 'hello-taker.json');
export const DEFAULT_START = Date.UTC(2026, 11, 1, 0, 0, 0); // 2026-12-01T00:00:00Z
export const SERIES = 'btc-updown-5m';
export const SYMBOL = 'Crypto.BTC/USD';
const CYCLE_MS = 300_000;
const SIGMA = 1e-4; // per-second log-return of the hidden price

export interface SessionOptions {
  out: string; // log directory; must not exist or be empty
  cycles?: number; // back-to-back 5-minute cycles
  seed?: number;
  start?: number; // reference time of the first cycle, ms since epoch
  config?: Record<string, any>; // trader-style config {strategy | strategies, risk, state}; default examples/config/hello-taker.json
  shadow?: boolean; // run the machine while writing and log its actions (default true)
}

export interface SessionResult { dir: string; events: number; acts: number; cycles: { cond: string; up: string; down: string; refAt: number; obsAt: number; winner: 'Up' | 'Down' }[] }

/** Condition id and token ids of cycle i (strings, like the venue's). */
export const cycleIds = (i: number) => ({ cond: `0xdemo${String(i).padStart(4, '0')}`, up: String(7_000_000 + 2 * i), down: String(7_000_001 + 2 * i) });

export function loadConfig(path = DEFAULT_CONFIG): Record<string, any> { return JSON.parse(readFileSync(path, 'utf8')); }

/** The boot event's cfg, in the shape the trader writes (src/core/trader.ts): what replay rebuilds the machine from. */
export function bootCfg(config: Record<string, any>, seed: number, cycles: number): Record<string, unknown> {
  const trader: Record<string, unknown> = config.strategies ? { strategies: config.strategies } : { strategy: config.strategy };
  return { example: 'synthetic-session', seed, cycles, executor: 'none', trader: { ...trader, risk: config.risk ?? {}, state: config.state, cidPrefix: 'x.' } };
}

/** All events of the session, unordered, each with its time; ties keep insertion order. */
function plan(o: Required<Omit<SessionOptions, 'out' | 'shadow' | 'config'>>, boot: Record<string, unknown>): { t: number; e: EventInput }[] {
  const rand = rng(o.seed);
  const normal = () => { const u = Math.max(rand(), 1e-12), v = rand(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v); };
  const ev: { t: number; e: EventInput }[] = [];
  const add = (t: number, e: EventInput) => ev.push({ t, e });
  const t0 = o.start, tEnd = o.start + o.cycles * CYCLE_MS;
  const firstSec = t0 - 20_000, lastSec = tEnd + 5_000;

  add(t0 - 30_000, { k: 'boot', v: 1, cfg: boot });
  add(t0 - 29_990, { k: 'open', c: 'agara-mkt-0', url: 'wss://app.agara.xyz/trade/v1/market-stream' });
  add(t0 - 29_980, { k: 'open', c: 'agara-acct', url: 'wss://app.agara.xyz/trade/v1/account-stream' });
  add(t0 - 29_970, { k: 'in', c: 'agara-acct', d: JSON.stringify({ op: 'subscribed', channel: 'account_events' }) }); // the account stream is "up" only after this

  // the hidden price, one value per second from firstSec
  const price = new Map<number, number>();
  let s = 100_000;
  for (let t = firstSec; t <= lastSec; t += 1000) { price.set(t, s); s *= Math.exp(SIGMA * normal()); }
  for (let t = firstSec; t <= lastSec; t += 1000) add(t, { k: 'timer' });

  let reqId = 0;
  const seq = new Map<string, number>();
  const next = (k: string) => { const n = (seq.get(k) ?? 0) + 1; seq.set(k, n); return n; };
  for (let i = 0; i < o.cycles; i++) {
    const { cond, up, down } = cycleIds(i);
    const refAt = t0 + i * CYCLE_MS, obsAt = refAt + CYCLE_MS, ref = price.get(refAt)!;
    const iso = (t: number) => new Date(t).toISOString();
    // discovery: the capture polls the series and logs the request and the reply verbatim
    const id = ++reqId, url = `https://app.agara.xyz/api/v1/events/${SERIES}`;
    add(refAt - 15_000 + 500, { k: 'req', id, m: 'GET', u: url });
    add(refAt - 15_000 + 620, { k: 'res', id, s: 200, ms: 120, d: JSON.stringify({ markets: [{
      condition_id: cond, slug: `${SERIES}-${i}`, state: 'ACTIVE',
      display: { reference_at: iso(refAt), observe_at: iso(obsAt), pyth_pro_symbol: SYMBOL, reference_price: ref.toFixed(2) },
      outcomes: [{ index: 0, token_id: up }, { index: 1, token_id: down }],
    }] }) });
    const sub = (op: string) => JSON.stringify({ op, channels: [{ name: 'orderbook', token_id: up }, { name: 'trades', condition_id: cond }] });
    add(refAt - 15_000 + 700, { k: 'out', c: 'agara-mkt-0', d: sub('subscribe') });
    // the maker's Up book, one snapshot a second from 10 s before reference_at until observe_at
    for (let t = refAt - 10_000; t < obsAt; t += 1000) {
      const left = Math.max(1, (obsAt - t) / 1000);
      const fair = 100 * Phi(Math.log(price.get(t)! / ref) / (SIGMA * Math.sqrt(left)));
      const half = rand() < 0.5 ? 1 : 2;
      const mid = Math.min(98, Math.max(2, Math.round(fair)));
      const bid = Math.max(1, mid - half), ask = Math.min(99, mid + half);
      const lv = (p0: number, dir: number) => [0, 1, 2].map((k) => p0 + dir * k).filter((p) => p >= 1 && p <= 99).map((p) => [p * 10, (5 + Math.floor(rand() * 46)) * 1000]); // wire: price x10 (scale 1000), size x1000
      add(t + 250, { k: 'in', c: 'agara-mkt-0', d: JSON.stringify({ op: 'update', channel: 'orderbook', token_id: up, sequence: next(up), data: { kind: 'snapshot', bids: lv(bid, -1), asks: lv(ask, 1), tick_size: 10, price_scale: 1000, size_scale: 1000 } }) });
    }
    const winner = price.get(obsAt)! >= ref ? up : down; // ties go to Up
    add(obsAt + 2_000 + 800, { k: 'in', c: 'agara-mkt-0', d: JSON.stringify({ op: 'update', channel: 'market_status', condition_id: cond, sequence: next(cond), data: { kind: 'market_resolved', winning_token_id: winner } }) });
    add(obsAt + 2_000 + 900, { k: 'out', c: 'agara-mkt-0', d: sub('unsubscribe') });
  }
  return ev.map((x, i) => ({ ...x, i })).sort((a, b) => a.t - b.t || a.i - b.i).map(({ t, e }) => ({ t, e }));
}

/** Write the session to `o.out`. Same options = byte-identical decompressed content. */
export async function generateSession(o: SessionOptions): Promise<SessionResult> {
  const cycles = o.cycles ?? 24, seed = o.seed ?? 1, start = o.start ?? DEFAULT_START, shadow = o.shadow ?? true;
  if (!(Number.isInteger(cycles) && cycles >= 1)) throw new Error('cycles must be a whole number >= 1');
  if (!Number.isFinite(start)) throw new Error('start must be a time');
  const dir = resolve(o.out);
  if (existsSync(dir) && readdirSync(dir).length) throw new Error(`${dir} is not empty: pick a new directory (logs are append-only)`);
  const config = structuredClone(o.config ?? loadConfig());
  resolveQ90Files(config, null); // as the trader does: the boot carries the effective reversal table, so replay needs no file
  const boot = bootCfg(config, seed, cycles);
  const events = plan({ cycles, seed, start }, boot);

  const log = new EventLog(dir);
  const machine = shadow ? new ExampleTraderMachine() : null;
  let n = 0, acts = 0, last = -Infinity;
  // a log's times never go backwards (the live clock is monotonic): an event planned at or before the previous
  // logged time (e.g. right behind an action) is stamped 0.001 ms after it instead
  const stamp = (t: number) => (last = Math.max(t, Math.round((last + 0.001) * 1000) / 1000));
  for (const { t, e } of events) {
    // as the trader does: log the event, let the machine see the logged copy, log each action right after it
    const queue: Event[] = [log.append(e, stamp(t))];
    for (let x = queue.shift(); x; x = queue.shift()) {
      n++;
      if (machine) for (const a of machine.update(x)) { queue.push(log.append({ k: 'act', a }, stamp(x.t))); acts++; }
    }
  }
  await log.close();

  const out: SessionResult['cycles'] = [];
  for (const { e } of events) if (e.k === 'in' && e.d.includes('market_resolved')) {
    const f = JSON.parse(e.d), i = Number(String(f.condition_id).slice(6)), ids = cycleIds(i);
    out.push({ ...ids, refAt: start + i * CYCLE_MS, obsAt: start + (i + 1) * CYCLE_MS, winner: f.data.winning_token_id === ids.up ? 'Up' : 'Down' });
  }
  return { dir, events: n, acts, cycles: out };
}

async function main(): Promise<void> {
  const { values: a } = parseArgs({ options: {
    out: { type: 'string' }, cycles: { type: 'string', default: '24' }, seed: { type: 'string', default: '1' },
    start: { type: 'string' }, config: { type: 'string' }, 'no-shadow': { type: 'boolean', default: false },
  } });
  if (!a.out) { console.error('usage: node examples/synthetic-session.ts --out <empty dir> [--cycles 24] [--seed 1] [--start ISO] [--config file.json] [--no-shadow]'); process.exit(2); }
  const r = await generateSession({
    out: a.out, cycles: Number(a.cycles), seed: Number(a.seed), start: a.start ? Date.parse(a.start) : undefined,
    config: a.config ? loadConfig(a.config) : undefined, shadow: !a['no-shadow'],
  });
  const ups = r.cycles.filter((c) => c.winner === 'Up').length;
  console.log(`wrote ${r.events} events (${r.acts} logged actions) for ${r.cycles.length} cycles (${ups} Up, ${r.cycles.length - ups} Down) to ${r.dir}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
