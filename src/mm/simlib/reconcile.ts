// free signals: https://194-242-56-10.sslip.io/m/gh
// Reconcile the maker simulator with what really happened: run src/mm/sim.ts over a LIVE maker log (same documents
// as logged) and compare, second by second and in total, with the recorded process in the same window.
//   node src/mm/simlib/reconcile.ts <live event-log dir> [--latency 20] [--jitter 20] [--seed 1] [--heartbeats <replay output>]
// Compared:
//   - resting orders per market (YES space): the simulated venue's resting set versus the recorded account's (account
//     stream + REST rows, as RecordedBooks keeps them), once a second: identical sets, same best bid and ask, best-price
//     difference, total-size difference;
//   - fills (real account-stream fills versus simulated fills), positions and cash at the end;
//   - churn: placements and cancels (real `act` events versus the simulated machine's), placement results
//     (accepted / rejected by reason), venue-initiated cancels;
//   - reward: the live machine's own heartbeat `rewardPerDay` (re-derived by replaying the log with the current code, or
//     read from a replay output of the code that ran: --heartbeats), the simulator's modelled reward, and the same model
//     applied to the REAL resting orders.
// Pure apart from reading the log and printing.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import type { Event } from '../../core/events.ts';
import { readEvents } from '../../core/log.ts';
import { MakerReplay } from '../../core/machines/maker.ts';
import { MakerSim } from '../sim.ts';
import type { MakerSimOpts } from '../sim.ts';
import type { MmMarket } from '../types.ts';
import { fx, iso, pct, rewardShare, setKey, table } from './yes.ts';
import type { SideOrders, YesSet } from './yes.ts';

interface LpRead { t: number; score: number; total: number }
interface Cmp { series: { t: number; real: number | null; sim: number | null }[]; secs: number; identical: number; sameBest: number; bothTwo: number; dBid: number; dAsk: number; nD: number; relSize: number; nRel: number; realReward: number; realScored: number; realTwo: number; simTwo: number; realPlaces: number }
const newCmp = (): Cmp => ({ realTwo: 0, simTwo: 0, realPlaces: 0, series: [], secs: 0, identical: 0, sameBest: 0, bothTwo: 0, dBid: 0, dAsk: 0, nD: 0, relSize: 0, nRel: 0, realReward: 0, realScored: 0 });

const toSet = (os: { side: 'bid' | 'ask'; price: number; size: number }[]): { set: YesSet; orders: SideOrders } => {
  const agg = (side: 'bid' | 'ask', dir: number) => {
    const m = new Map<number, number>();
    for (const o of os) if (o.side === side && o.size > 1e-9) m.set(o.price, (m.get(o.price) ?? 0) + o.size);
    return [...m].map(([price, size]) => ({ price, size })).sort((p, q) => dir * (p.price - q.price));
  };
  return {
    set: { bid: agg('bid', -1), ask: agg('ask', 1) },
    orders: { bid: os.filter((o) => o.side === 'bid').map((o) => ({ price: o.price, size: o.size })), ask: os.filter((o) => o.side === 'ask').map((o) => ({ price: o.price, size: o.size })) },
  };
};

export interface Recon {
  window: [number, number];
  markets: Map<string, Cmp>;
  /** The venue's own reward score per market (yes token): GET /trade/v1/lp-incentives as logged. */
  lp: Map<string, LpRead[]>;
  real: { places: number; cancels: number; cancelAll: number; accepted: number; rejected: Record<string, number>; venueCancels: Record<string, number>; fills: { t: number; market: string; side: string; outcome: string; price: number; size: number }[]; positions: unknown[]; cash: number | null; firstCash: number | null; heartbeats: { t: number; rewardPerDay: number }[] };
  sim: MakerSim;
}

export function reconcile(path: string, o: MakerSimOpts & { heartbeats?: string }): Recon {
  const real: Recon['real'] = { places: 0, cancels: 0, cancelAll: 0, accepted: 0, rejected: {}, venueCancels: {}, fills: [], positions: [], cash: null, firstCash: null, heartbeats: [] };
  const markets = new Map<string, Cmp>();
  const lp = new Map<string, LpRead[]>();
  const uuidToYes = new Map<string, string>();
  const reqs = new Map<number, string>();
  const sim = new MakerSim(o);
  const replay = o.heartbeats ? null : new MakerReplay(() => {});
  if (o.heartbeats) {
    for (const l of readFileSync(o.heartbeats, 'utf8').split('\n')) {
      const m = /^(\d+(?:\.\d+)?) note info heartbeat (\{.*\})$/.exec(l);
      if (m) real.heartbeats.push({ t: Number(m[1]), rewardPerDay: JSON.parse(m[2]!).rewardPerDay });
    }
  }
  let t0 = NaN, t1 = NaN;
  const tokenOf = (tok: string) => sim.rec.byToken.get(tok);
  function* tap(events: Iterable<Event>): Generator<Event> {
    for (const e of events) {
      if (Number.isNaN(t0)) t0 = e.t;
      t1 = e.t;
      replay?.update(e);
      if (e.k === 'req') {
        const u = String((e as { u?: string }).u ?? '');
        if (u.includes('/trade/v1/lp-incentives')) reqs.set((e as { id: number }).id, 'lp');
        else if (u.includes('/api/v1/markets')) reqs.set((e as { id: number }).id, 'markets');
      } else if (e.k === 'res' && reqs.has((e as { id: number }).id)) {
        const kind = reqs.get((e as { id: number }).id);
        reqs.delete((e as { id: number }).id);
        try {
          const body = JSON.parse(String((e as { d?: string }).d ?? ''));
          if (kind === 'markets') for (const m of body.markets ?? []) { const y = (m.outcomes ?? []).find((x: { kind?: string }) => x.kind === 'yes'); if (y?.token_id) uuidToYes.set(m.id, y.token_id); }
          else for (const m of body.markets ?? []) {
            const yes = uuidToYes.get(m.market_id);
            if (!yes || !Number.isFinite(m.epoch_score) || !Number.isFinite(m.market_total_score)) continue;
            const a = lp.get(yes) ?? [];
            if (a.length && a.at(-1)!.total > m.market_total_score) a.length = 0; // a new epoch
            a.push({ t: e.t, score: m.epoch_score, total: m.market_total_score });
            lp.set(yes, a);
          }
        } catch { /* not JSON */ }
      }
      if (e.k === 'act') {
        const a = e.a as { type: string; market?: string };
        if (a.type === 'place') {
          real.places++;
          const c = markets.get(a.market!) ?? newCmp();
          markets.set(a.market!, c);
          c.realPlaces++;
        }
        else if (a.type === 'cancel') real.cancels++;
        else if (a.type === 'cancel_all') real.cancelAll++;
      } else if (e.k === 'in' && e.c === 'ctl') {
        const c = JSON.parse(e.d);
        if (c.op === 'placed') for (const r of c.results ?? []) r.ok ? real.accepted++ : (real.rejected[r.reason ?? '?'] = (real.rejected[r.reason ?? '?'] ?? 0) + 1);
        if (c.op === 'account') { real.positions = c.positions; real.cash = c.cash; real.firstCash ??= c.cash; }
      } else if (e.k === 'in' && e.c === sim.mv.conns.account) { // the venue's own account stream (not the paper one)
        const f = sim.mv.decodeAccount(e.d); // an unreadable frame decodes to 'broken' and counts for nothing
        if (f.k === 'fill') { const tk = tokenOf(f.token); real.fills.push({ t: e.t, market: tk?.m.slug ?? f.token, side: f.side, outcome: tk?.outcome ?? '?', price: f.price, size: f.size / f.sizeScale }); }
        if (f.k === 'order_cancelled' && f.reason !== 'USER') real.venueCancels[f.reason] = (real.venueCancels[f.reason] ?? 0) + 1;
      }
      yield e;
    }
  }
  // heartbeats from the replayed machine (current code): drain its notes as we go
  const hbTap = function* (events: Iterable<Event>): Generator<Event> {
    for (const e of events) {
      yield e;
      if (replay?.inner) for (const n of replay.inner.drainNotes()) if (n.event === 'heartbeat') real.heartbeats.push({ t: e.t, rewardPerDay: Number((n.fields as { rewardPerDay?: number }).rewardPerDay) });
    }
  };
  sim.observer = (t: number) => {
    const mm = sim.machine;
    if (!mm?.running) return;
    for (const m of mm.st.mkts.values() as Iterable<MmMarket>) {
      const c = markets.get(m.id) ?? newCmp();
      markets.set(m.id, c);
      const r = toSet(sim.rec.recordedOwn(m.id).map((x) => ({ side: x.side, price: x.price, size: x.remaining })));
      const s = toSet(sim.venue.resting(m.id).map((x) => ({ side: x.yesSide, price: x.yesPrice, size: x.size - x.filled })));
      c.secs++;
      if (setKey(r.set) === setKey(s.set)) c.identical++;
      const two = (y: YesSet) => y.bid.length > 0 && y.ask.length > 0;
      if (two(r.set)) c.realTwo++;
      if (two(s.set)) c.simTwo++;
      if (two(r.set) && two(s.set)) {
        c.bothTwo++;
        const db = s.set.bid[0]!.price - r.set.bid[0]!.price, da = s.set.ask[0]!.price - r.set.ask[0]!.price;
        if (db === 0 && da === 0) c.sameBest++;
        c.dBid += Math.abs(db); c.dAsk += Math.abs(da); c.nD++;
        const tot = (y: YesSet) => y.bid.reduce((a, l) => a + l.size, 0) + y.ask.reduce((a, l) => a + l.size, 0);
        if (tot(r.set) > 0) { c.relSize += (tot(s.set) - tot(r.set)) / tot(r.set); c.nRel++; }
      }
      const f = sim.rec.foreign(m.id);
      if (f) {
        const chunked = (side: 'bid' | 'ask', ls: { price: number; size: number }[]) => ls.flatMap((l) => { const cs = sim.rec.chunksAt(m.id, side, l.price); return cs.length ? cs.map((x) => ({ price: l.price, size: x.size })) : [l]; });
        const fo = { bid: chunked('bid', f.bids), ask: chunked('ask', f.asks) };
        const rr = rewardShare(m, f, r.set, { ours: r.orders, foreign: fo });
        const ss = rewardShare(m, f, s.set, { ours: s.orders, foreign: fo });
        if (rr.scored) { c.realScored++; c.realReward += rr.share * (m.lp?.poolPerDay ?? 0); }
        c.series.push({ t, real: rr.scored ? rr.share : null, sim: ss.scored ? ss.share : null });
      }
    }
  };
  sim.run(hbTap(tap(readEvents(path, { to: o.to }))));
  return { window: [t0, t1], markets, lp, real, sim };
}

const SETTLE_MS = 120_000;

export function reconReport(x: Recon, source: string): string {
  const r = x.sim.result();
  const sum = (k: Exclude<keyof Cmp, 'series'>) => [...x.markets.values()].reduce((a, c) => a + c[k], 0);
  const hours = (x.window[1] - x.window[0]) / 3_600_000;
  const realReward = [...x.markets.values()].reduce((a, c) => a + (c.realScored ? c.realReward / c.realScored : 0), 0);
  const hb = x.real.heartbeats;
  const hbMean = hb.length ? hb.reduce((a, h) => a + h.rewardPerDay, 0) / hb.length : NaN;
  const simCounts = { places: r.all.placed, cancels: x.sim.actions.get('cancel') ?? 0, cancelAll: x.sim.actions.get('cancel_all') ?? 0 };
  const rows = [...x.markets].map(([id, c]) => ({
    market: (x.sim.rec.markets.get(id)?.slug ?? id).slice(0, 48), secs: c.secs, 'two-sided real': pct(c.realTwo / c.secs), 'two-sided sim': pct(c.simTwo / c.secs),
    'placed real': c.realPlaces, 'placed sim': x.sim.venue.counts.get(id)?.placed ?? 0, identical: pct(c.identical / c.secs), sameBest: pct(c.nD ? c.sameBest / c.nD : NaN),
    'mean|dBid|': fx(c.nD ? c.dBid / c.nD : NaN), 'mean|dAsk|': fx(c.nD ? c.dAsk / c.nD : NaN), 'size sim/real-1': pct(c.nRel ? c.relSize / c.nRel : NaN),
    'real reward$/d (model)': fx(c.realScored ? c.realReward / c.realScored : NaN),
    'sim reward$/d': fx(r.markets.find((m) => m.market === x.sim.rec.markets.get(id)?.slug)?.rewardPerDay ?? NaN),
  }));
  // The venue's realized share between the first and last lp-incentives read of the run, against the model's mean
  // share over the same seconds (on the real orders, and the simulator's own orders).
  const lpRows: Record<string, unknown>[] = [];
  let vS = 0, vR = 0, vM = 0, nLp = 0;
  for (const [id, c] of x.markets) {
    const m = x.sim.rec.markets.get(id);
    const a = m ? x.lp.get(m.yesToken) : undefined;
    if (!m || !a || a.length < 2) continue;
    // skip the first SETTLE_MS of the run: the start (orders still being placed) moves the share within one sample
    const p = a.find((z) => z.t >= x.window[0] + SETTLE_MS), q = a.at(-1)!;
    if (!p || p === q) continue;
    const dT = q.total - p.total;
    if (dT <= 0) continue;
    const venue = (q.score - p.score) / dT;
    const inWin = c.series.filter((z) => z.t >= p.t && z.t <= q.t);
    const mean = (k: 'real' | 'sim') => { const v = inWin.map((z) => z[k]).filter((y): y is number => y !== null); return v.length ? v.reduce((u, w) => u + w, 0) / v.length : NaN; };
    const mr = mean('real'), ms = mean('sim');
    vS += venue; vR += mr; vM += ms; nLp++;
    lpRows.push({ market: m.slug.slice(0, 48), samples: dT, 'venue share': pct(venue), 'model, real orders': pct(mr), 'model, sim orders': pct(ms), 'model - venue (real orders)': fx(100 * (mr - venue), 1) });
  }
  const simPos = [...x.sim.venue.positions.values()].filter((p) => Math.abs(p.yes) + Math.abs(p.no) > 1e-9);
  const lines = [
    `# Simulator vs reality: ${source}`,
    '',
    `window ${iso(x.window[0])} .. ${iso(x.window[1])} UTC (${fx(hours * 60, 1)} min); latency ${x.sim.opts.latencyMs} + ${x.sim.opts.jitterMs} ms, seed ${x.sim.opts.seed}`,
    '',
    '## Totals',
    '',
    table([
      { what: 'placements', real: x.real.places, sim: simCounts.places, 'real/h': fx(x.real.places / hours, 0), 'sim/h': fx(simCounts.places / hours, 0) },
      { what: 'cancels', real: x.real.cancels, sim: simCounts.cancels, 'real/h': fx(x.real.cancels / hours, 0), 'sim/h': fx(simCounts.cancels / hours, 0) },
      { what: 'cancel_all', real: x.real.cancelAll, sim: simCounts.cancelAll, 'real/h': '-', 'sim/h': '-' },
      { what: 'accepted', real: x.real.accepted, sim: r.all.accepted, 'real/h': '-', 'sim/h': '-' },
      { what: 'rejected', real: JSON.stringify(x.real.rejected), sim: r.all.rejected, 'real/h': '-', 'sim/h': '-' },
      { what: 'venue cancels (not USER)', real: JSON.stringify(x.real.venueCancels), sim: 0, 'real/h': '-', 'sim/h': '-' },
      { what: 'fills', real: x.real.fills.length, sim: r.all.fills, 'real/h': '-', 'sim/h': '-' },
      { what: 'filled shares', real: fx(x.real.fills.reduce((a, f) => a + f.size, 0)), sim: fx(r.all.shares), 'real/h': '-', 'sim/h': '-' },
      { what: 'cash at the last read / end', real: fx(x.real.cash), sim: fx(x.sim.venue.cash), 'real/h': '-', 'sim/h': '-' },
      { what: 'reward $/day: live heartbeat (mean)', real: fx(hbMean), sim: fx(r.all.rewardPerDay), 'real/h': `n=${hb.length}`, 'sim/h': '-' },
      { what: 'reward $/day: sim model on the REAL orders', real: fx(realReward), sim: fx(r.all.rewardPerDay), 'real/h': '-', 'sim/h': '-' },
      { what: 'two-sided (market-seconds)', real: pct(sum('realTwo') / sum('secs')), sim: pct(sum('simTwo') / sum('secs')), 'real/h': '-', 'sim/h': '-' },
      { what: 'resting sets identical (market-seconds)', real: '-', sim: pct(sum('identical') / sum('secs')), 'real/h': '-', 'sim/h': '-' },
      { what: 'same best bid and ask (both two-sided)', real: '-', sim: pct(sum('sameBest') / sum('nD')), 'real/h': '-', 'sim/h': '-' },
    ]),
    '',
    '## Fills',
    '',
    'real:',
    table(x.real.fills.map((f) => ({ t: iso(f.t), market: f.market.slice(0, 48), order: `${f.side} ${f.outcome} ${fx(f.size)}@${f.price}` }))),
    '',
    'simulated:',
    table(x.sim.venue.fills.map((f) => ({ t: iso(f.t), market: (x.sim.rec.markets.get(f.marketId)?.slug ?? f.marketId).slice(0, 48), order: `${f.side} ${f.outcome} ${fx(f.size)}@${f.price}`, via: f.via }))),
    '',
    'simulated positions at the end (starting positions included):',
    table(simPos.map((p) => ({ market: (x.sim.rec.markets.get(p.marketId)?.slug ?? p.marketId).slice(0, 48), yes: fx(p.yes), no: fx(p.no) }))),
    'real positions at the last REST read:',
    table((x.real.positions as { marketId: string; yes: number; no: number }[]).filter((p) => Math.abs(p.yes) + Math.abs(p.no) > 1e-9).map((p) => ({ market: (x.sim.rec.markets.get(p.marketId)?.slug ?? p.marketId).slice(0, 48), yes: fx(p.yes), no: fx(p.no) }))),
    '',
    '## Reward share: the venue\'s own score (lp-incentives epoch_score / market_total_score) vs the model',
    '',
    `per market, between the first read 2 min after the run start and the last read; sum over ${nLp} markets x $1/day pool: venue ${fx(vS)} $/day, model on the real orders ${fx(vR)}, model on the simulated orders ${fx(vM)}`,
    '',
    table(lpRows),
    '',
    `queue model: foreign decreases explained ${JSON.stringify(x.sim.rec.explained)}`,
    '',
    '## Per market',
    '',
    table(rows),
  ];
  return lines.join('\n') + '\n';
}

function main(): void {
  const { values: a, positionals } = parseArgs({ allowPositionals: true, options: {
    latency: { type: 'string', default: '20' }, jitter: { type: 'string', default: '20' }, seed: { type: 'string', default: '1' }, heartbeats: { type: 'string' },
  } });
  const path = positionals[0];
  if (!path) { console.error('usage: node src/mm/simlib/reconcile.ts <live event-log dir> [--latency 20] [--jitter 20] [--seed 1] [--heartbeats <replay output>]'); process.exit(2); }
  const x = reconcile(path, { latencyMs: Number(a.latency), jitterMs: Number(a.jitter), seed: Number(a.seed), heartbeats: a.heartbeats });
  process.stdout.write(reconReport(x, path));
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) main();
