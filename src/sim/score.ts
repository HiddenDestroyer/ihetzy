// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
// Fill scoring and simulator reconciliation for a trader log (paper or live).
//   node src/sim/score.ts <trader log dir> [--latency <ms>] [--jitter <ms>] [--seed <n>] [--out fills.jsonl] [--quiet]
// 1. Replays the log through the trader's own machine (src/core/machines/trader.ts, rebuilt from the boot event) and
//    prints every fill the machine counted as ours: tag, price, fair value and book at the decision, the mid 1 / 5 /
//    30 s after the fill, settlement and P&L (all in the bought token's own price space, cents).
// 2. Runs the offline simulator (src/sim/sim.ts) over the SAME log with the same strategy and risk config (account
//    gates off: the simulator is the venue) and the paper latency from the boot event unless overridden, and lines
//    its orders and fills up with the logged ones: which decisions both made, which only one made, and how the fills
//    and P&L differ.
// 3. Splits the logged orders and fills by strategy (the tag's prefix before ':'): orders, fills, cost, settled P&L.
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { readEvents } from '../core/log.ts';
import { TraderMachine, strategiesOf, type TraderBootCfg } from '../core/machines/trader.ts';
import type { TradingMachine } from '../sm/machine.ts';
import { simulate, tagPrefix } from './run.ts';
import type { SimOrder } from './sim.ts';

export interface Scored {
  cid: string; tag: string; cond: string; series: string; up: boolean; side: 'BUY' | 'SELL'; price: number; size: number; fee: number;
  tDec: number; tFill: number; fair: number | null; bookDec: { bid: number | null; ask: number | null };
  mid1: number | null; mid5: number | null; mid30: number | null; settle: number | null; pnl: number | null;
}
export interface Decision { cid: string; tag: string; cond: string; up: boolean; side: 'BUY' | 'SELL'; price: number; size: number; tDec: number; fair: number | null; bookDec: { bid: number | null; ask: number | null }; filled: number }

const r2 = (x: number) => Math.round(x * 100) / 100;

/** Replay a trader log and score every fill of ours. */
export function scoreLog(path: string): { boot: TraderBootCfg | null; lastBoot: TraderBootCfg | null; sessions: { t: number; cfg: TraderBootCfg }[]; decisions: Decision[]; fills: Scored[]; halted: string | null; blocked: Record<string, number> } {
  const tm = new TraderMachine();
  const decisions = new Map<string, Decision>();
  const fills: Scored[] = [];
  const marks: { f: Scored; at: number; key: 'mid1' | 'mid5' | 'mid30' }[] = [];
  let boot: TraderBootCfg | null = null, lastBoot: TraderBootCfg | null = null; const sessions: { t: number; cfg: TraderBootCfg }[] = []; let inner: TradingMachine | null = null, seen = 0;
  const tokMid = (m: TradingMachine, cond: string, up: boolean): number | null => { const x = m.st.mid(cond); return Number.isFinite(x) ? (up ? x : 100 - x) : null; };
  for (const e of readEvents(path)) {
    if (e.k === 'boot') { lastBoot = e.cfg as unknown as TraderBootCfg; boot ??= lastBoot; sessions.push({ t: e.t, cfg: lastBoot }); }
    const acts = tm.update(e);
    const m = tm.inner;
    if (!m) continue;
    if (m !== inner) { inner = m; seen = 0; }
    for (const a of acts) {
      if (a.type !== 'place') continue;
      const c = m.st.cycles.get(a.market), up = c?.up === a.token, bb = m.st.bestBid(a.market), ba = m.st.bestAsk(a.market);
      // book at decision in the bought token's space: its bid and ask
      const bookDec = up ? { bid: bb?.[0] ?? null, ask: ba?.[0] ?? null } : { bid: ba ? 100 - ba[0] : null, ask: bb ? 100 - bb[0] : null };
      decisions.set(a.cid, { cid: a.cid, tag: a.tag, cond: a.market, up, side: a.side, price: a.price, size: a.size, tDec: e.t, fair: m.meta.get(a.cid)?.fair ?? null, bookDec, filled: 0 });
    }
    for (; seen < m.st.fills.length; seen++) {
      const f = m.st.fills[seen], d = f.cid ? decisions.get(f.cid) : undefined, c = m.st.cycles.get(f.cond);
      const up = c ? c.up === f.token : d?.up ?? true;
      if (d) d.filled += f.size;
      const s: Scored = { cid: f.cid ?? '', tag: f.tag, cond: f.cond, series: c?.series ?? '', up, side: f.side, price: f.price, size: f.size, fee: f.fee, tDec: d?.tDec ?? NaN, tFill: f.t, fair: d?.fair ?? null, bookDec: d?.bookDec ?? { bid: null, ask: null }, mid1: null, mid5: null, mid30: null, settle: null, pnl: null };
      fills.push(s);
      for (const [h, key] of [[1000, 'mid1'], [5000, 'mid5'], [30_000, 'mid30']] as const) marks.push({ f: s, at: f.t + h, key });
    }
    for (let i = marks.length - 1; i >= 0; i--) if (e.t >= marks[i].at) { const k = marks[i]; k.f[k.key] = tokMid(m, k.f.cond, k.f.up); marks.splice(i, 1); }
    for (const f of fills) {
      if (f.settle !== null) continue;
      const o = m.st.cycles.get(f.cond)?.outcome;
      if (!o) continue;
      f.settle = (o === 'Up') === f.up ? 1 : 0;
      f.pnl = ((f.side === 'BUY' ? 1 : -1) * (100 * f.settle - f.price) * f.size) / 100 - f.fee;
    }
  }
  return { boot, lastBoot, sessions, decisions: [...decisions.values()], fills, halted: tm.inner?.halted ?? null, blocked: Object.fromEntries(tm.inner?.blocked ?? []) };
}

/** Orders, fills, cost (BUY premium) and settled P&L per strategy (tag prefix). */
export function byPrefix(decisions: Pick<Decision, 'tag' | 'filled'>[], fills: Pick<Scored, 'tag' | 'side' | 'price' | 'size' | 'pnl'>[]): Record<string, unknown>[] {
  const keys = [...new Set([...decisions.map((d) => tagPrefix(d.tag)), ...fills.map((f) => tagPrefix(f.tag))])].sort();
  return keys.map((k) => {
    const D = decisions.filter((d) => tagPrefix(d.tag) === k), F = fills.filter((f) => tagPrefix(f.tag) === k), S = F.filter((f) => f.pnl !== null);
    return { strategy: k, orders: D.length, filledOrders: D.filter((d) => d.filled > 0).length, fills: F.length, buys: F.filter((f) => f.side === 'BUY').length, sells: F.filter((f) => f.side === 'SELL').length,
      cost: r2(F.filter((f) => f.side === 'BUY').reduce((s, f) => s + (f.price * f.size) / 100, 0)), settledFills: S.length, pnl: r2(S.reduce((s, f) => s + f.pnl!, 0)) };
  });
}

function table(rows: Record<string, unknown>[]): string {
  if (!rows.length) return '(none)';
  const keys = Object.keys(rows[0]);
  return [`| ${keys.join(' | ')} |`, `|${keys.map(() => '---').join('|')}|`, ...rows.map((r) => `| ${keys.map((k) => String(r[k] ?? '-')).join(' | ')} |`)].join('\n');
}

const iso = (t: number) => (Number.isFinite(t) ? new Date(t).toISOString().slice(11, 23) : '-');
const fmt = (x: number | null | undefined) => (x === null || x === undefined || !Number.isFinite(x) ? '-' : String(r2(x)));

/** Convert entry metadata to the bought token's cents: vol-edge and the lead rules (btc-lead, eth-lead, sol-lead) already store that space. */
export function fairInTokenSpace(tag: string, up: boolean, fair: number | null): number | null {
  if (fair === null) return null;
  const strategy = tagPrefix(tag);
  return up || strategy === 'vol-edge' || strategy.endsWith('-lead') ? fair : 100 - fair;
}

function main(): void {
  const { values: a, positionals } = parseArgs({ allowPositionals: true, options: { latency: { type: 'string' }, jitter: { type: 'string' }, seed: { type: 'string' }, out: { type: 'string' }, quiet: { type: 'boolean' } } });
  const path = positionals[0];
  if (!path) { console.error('usage: node src/sim/score.ts <trader log dir> [--latency ms] [--jitter ms] [--seed n] [--out fills.jsonl]'); process.exit(2); }
  const r = scoreLog(path);
  if (!r.boot) { console.error('no boot event'); process.exit(2); }
  const paper = (r.boot as any).paper ?? {};
  const latencyMs = Number(a.latency ?? paper.latencyMs ?? 15), jitterMs = Number(a.jitter ?? paper.jitterMs ?? 0), seed = Number(a.seed ?? paper.seed ?? 1);
  console.log(`log ${path}: executor ${(r.boot as any).executor}, strategy ${strategiesOf(r.boot.trader).map((x) => x.name).join(' + ')}; ${r.decisions.length} orders, ${r.fills.length} fills; halted ${r.halted ?? 'no'}; gate blocks ${JSON.stringify(r.blocked)}\n`);
  if (!a.quiet) {
    console.log('## Fills (cents, bought token\'s space; P&L in USD)\n');
    console.log(table(r.fills.map((f) => ({ cid: f.cid, tag: f.tag, dec: iso(f.tDec), fill: iso(f.tFill), side: f.side, px: f.price, size: f.size, fair: fmt(fairInTokenSpace(f.tag, f.up, f.fair)), bidDec: f.bookDec.bid, askDec: f.bookDec.ask, mid1: fmt(f.mid1), mid5: fmt(f.mid5), mid30: fmt(f.mid30), settle: f.settle ?? '-', pnl: fmt(f.pnl) }))));
  }
  const settled = r.fills.filter((f) => f.pnl !== null);
  const m5 = r.fills.filter((f) => f.mid5 !== null).map((f) => (f.side === 'BUY' ? 1 : -1) * (f.mid5! - f.price));
  const logged = { orders: r.decisions.length, filledOrders: r.decisions.filter((d) => d.filled > 0).length, fills: r.fills.length, shares: r2(r.fills.reduce((s, f) => s + f.size, 0)), cost: r2(r.fills.filter((f) => f.side === 'BUY').reduce((s, f) => s + (f.price * f.size) / 100, 0)), settledFills: settled.length, pnl: r2(settled.reduce((s, f) => s + f.pnl!, 0)), mark5c: m5.length ? r2(m5.reduce((x, y) => x + y, 0) / m5.length) : null };

  // the offline simulator over the same log
  // A log may hold several sessions (one per boot). Between them nothing is recorded, so cycles open at the end of
  // one never settle in the data and would hold the at-risk caps for ever: each session is simulated on its own, with
  // its own strategy and caps and with no loss stop (the live budget is cumulative across sessions).
  const sim = { orders: [] as SimOrder[], fills: [] as ReturnType<typeof simulate>['fills'] };
  const m5s: number[] = [];
  r.sessions.forEach((s, i) => {
    const t = s.cfg.trader;
    const specs = strategiesOf(t);
    const one = simulate(path, { strategy: specs[0].name, strategies: specs, latencyMs, jitterMs, seed, from: s.t, to: i + 1 < r.sessions.length ? r.sessions[i + 1].t - 1e-3 : undefined, config: { strategy: specs[0].cfg ?? {}, risk: { ...t.risk, requireSync: false, armAfterMs: 0, lossStopUsd: null, lossBudget: false }, state: t.state, sim: { consume: paper.consume ?? 'change' } } });
    sim.orders.push(...one.orders); sim.fills.push(...one.fills);
    for (const f of one.fills) if (f.mid5 !== null && f.mid5 !== undefined) m5s.push((f.side === 'BUY' ? 1 : -1) * (f.mid5 - f.price));
  });
  const simTotals = { orders: sim.orders.length, filledOrders: sim.orders.filter((o) => o.filled > 0).length, fills: sim.fills.length, shares: r2(sim.fills.reduce((s, f) => s + f.size, 0)), cost: r2(sim.fills.filter((f) => f.side === 'BUY').reduce((s, f) => s + (f.price * f.size) / 100, 0)), settledFills: sim.fills.filter((f) => f.pnl !== null).length, pnl: r2(sim.fills.filter((f) => f.pnl !== null).reduce((s, f) => s + f.pnl!, 0)), mark5c: m5s.length ? r2(m5s.reduce((x, y) => x + y, 0) / m5s.length) : null };
  console.log(`\n## Logged (${(r.boot as any).executor}) versus offline simulator (latency ${latencyMs} ms + ${jitterMs} ms jitter, seed ${seed})\n`);
  console.log(table([{ run: (r.boot as any).executor, ...logged }, { run: 'simulator', ...simTotals }]));
  console.log(`\n## Logged ${(r.boot as any).executor} orders and fills by strategy (tag prefix)\n`);
  console.log(table(byPrefix(r.decisions, r.fills)));

  // decision-level match: same cycle, token side and tag, decided within 250 ms of each other
  const used = new Set<SimOrder>();
  const rows: Record<string, unknown>[] = [];
  let both = 0, onlyLogged = 0;
  for (const d of r.decisions) {
    const so = sim.orders.find((o) => !used.has(o) && o.cond === d.cond && o.tag === d.tag && o.up === d.up && Math.abs(o.tDec - d.tDec) <= 250);
    if (so) { used.add(so); both++; } else onlyLogged++;
    rows.push({ cid: d.cid, tag: d.tag, dec: iso(d.tDec), px: d.price, size: d.size, filled: r2(d.filled), sim: so ? `${iso(so.tDec)} ${so.price}x${so.size} filled ${r2(so.filled)} (${so.end})` : 'not taken' });
  }
  const onlySim = sim.orders.filter((o) => !used.has(o));
  console.log(`\ndecisions in both: ${both}; only in the log: ${onlyLogged}; only in the simulator: ${onlySim.length}\n`);
  if (!a.quiet) {
    console.log(table(rows));
    if (onlySim.length) console.log('\nonly in the simulator:\n\n' + table(onlySim.map((o) => ({ tag: o.tag, dec: iso(o.tDec), px: o.price, size: o.size, filled: r2(o.filled), end: o.end }))));
  }
  if (a.out) writeFileSync(a.out, r.fills.map((f) => JSON.stringify(f)).join('\n') + (r.fills.length ? '\n' : ''));
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) main();
