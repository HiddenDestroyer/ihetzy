// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
// Shadow-mode parity report: does the new machine want the same orders the live bot actually has resting?
//   node src/mm/parity.ts <shadow event-log dir> [--every 10] [--from ISO] [--to ISO] [--json out.json]
// The log is replayed through a fresh machine built from each `boot` event exactly as src/core/machines/maker.ts
// builds it (buildMaker: profile, shadow flag, cid prefix). In shadow mode the machine adopts the account's orders,
// so for every managed market two order sets exist at any time:
//   machine = machine.wanted.get(market): what the quoter wanted at its last tick;
//   live    = the account's resting orders in the machine's state (adopted: the live bot's, as the account stream
//             and REST resyncs show them; placements still waiting for a reply are left out).
// Both are compared in YES space per side (yesView): best price, total size, number of levels, missing sides.
//   - every second (timer events) the two sets are compared for the time-based figures (one-sided / dark seconds) and
//     for difference EPISODES: an episode is a run of seconds in which the sets differ; one shorter than 5 s is
//     "transient" (a live replacement or a refresh caught half way);
//   - every --every seconds (from the machine's first quote on) a sample is taken for the shares and the worst lists.
// Expected differences are named per differing sample (first that applies), never hidden:
//   transient       the difference episode ended within 5 s;
//   book_unknown    the machine's book of the market was unknown (gap): its wanted set is stale;
//   machine_halted  the machine quotes nothing on purpose: halted, account blind, P&L guard hold or loss stop;
//   live_replacing  the live set changed within the last 5 s and has more levels on a side than the machine wants
//                   (old and new orders resting together while the live bot replaces: make-before-break);
//   refresh_timing  one side is one step behind the other: the machine's wanted equals the live set as it was before
//                   its last change, or the live set equals the machine's previous wanted (refresh clocks differ:
//                   both refresh every refreshMs but not in phase);
//   size_only       same prices, different sizes (growth throttle, cash view, other makers' score at a different instant);
//   size_policy     same best bid and best ask on both sides, but a different ladder or size (a different sizing rule:
//                   e.g. a live bot that rests the minimum where the machine sizes for reward share);
//   unexplained     anything else.
// It also counts what the machine would have sent if it were live: at each of its ticks the plan (src/mm/plan.ts)
// of wanted against resting orders; in a perfect match every plan is empty. Shadow mode itself emits no place /
// cancel (only resyncs, which the process routes to its REST reads); any it did emit is listed as dropped.
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import type { Event } from '../core/events.ts';
import { readEvents } from '../core/log.ts';
import { buildMaker } from '../core/machines/maker.ts';
import type { MakerBootCfg } from '../core/machines/maker.ts';
import type { NewOrder } from '../engine/types.ts';
import type { MakerMachine } from './machine.ts';
import { planMarket } from './plan.ts';
import { fx, iso, parseTime, pct, setKey, setText, table, total, yesSet } from './simlib/yes.ts';
import type { YesSet } from './simlib/yes.ts';
import type { MmMarket } from './types.ts';

export interface ParityOpts { everySec?: number; from?: number; to?: number; transientMs?: number }

export type Cause = 'transient' | 'book_unknown' | 'machine_halted' | 'live_replacing' | 'refresh_timing' | 'size_only' | 'size_policy' | 'unexplained';
export const CAUSES: Cause[] = ['transient', 'book_unknown', 'machine_halted', 'live_replacing', 'refresh_timing', 'size_only', 'size_policy', 'unexplained'];

export interface Sample {
  t: number;
  identical: boolean;
  close: boolean; // both sides on both, best within 1 tick, total size within 30 %
  missing: string[]; // 'machine:bid' = the machine wants no bid but the live bot rests one; 'live:ask' = the reverse
  d: { bid: number | null; ask: number | null }; // best price, machine minus live, YES ticks
  rel: { bid: number | null; ask: number | null }; // total size, (machine - live) / live
  levels: { machine: [number, number]; live: [number, number] }; // [bid, ask] level counts
  machine: string;
  live: string;
  cause: Cause | null;
  episode: number;
  flags: { bookUnknown: boolean; halted: boolean; liveReplacing: boolean; refreshTiming: boolean; sizeOnly: boolean; bestSame: boolean };
}

export interface MarketParity {
  id: string;
  slug: string;
  samples: number;
  identical: number;
  close: number; // includes identical
  transient: number;
  closeOrTransient: number; // each sample once
  causes: Record<Cause, number>;
  side: Record<'bid' | 'ask', { n: number; meanAbs: number; meanSigned: number; worst: number | null; relMean: number | null }>;
  missing: Record<string, number>;
  seconds: { checked: number; machineOneSided: number; machineDark: number; liveOneSided: number; liveDark: number };
  episodes: { count: number; transient: number; longestMs: number; open: number };
  worst: Sample[];
  verdict: string;
}

export interface DropRow { hour: string; market: string; ticks: number; changed: number; wouldPlace: number; wouldCancel: number; shadowDiff: number; emitted: Record<string, number> }

export interface ParityResult {
  boots: number;
  shadow: boolean[];
  profile: string[];
  first: number | null;
  last: number | null;
  everySec: number;
  markets: MarketParity[];
  drops: DropRow[];
}

interface Track {
  wantObj: NewOrder[] | undefined;
  wantKey: string | null; prevWantKey: string | null; wantT: number;
  liveKey: string | null; prevLiveKey: string | null; liveT: number;
  ep: { id: number; start: number } | null;
}

const sideOf = (s: YesSet, side: 'bid' | 'ask') => (side === 'bid' ? s.bid : s.ask);

/** Compare one machine set with one live set (YES space). */
export function compareSets(W: YesSet, L: YesSet): Pick<Sample, 'identical' | 'close' | 'missing' | 'd' | 'rel' | 'levels'> & { sizeOnly: boolean } {
  const missing: string[] = [];
  const d: Sample['d'] = { bid: null, ask: null };
  const rel: Sample['rel'] = { bid: null, ask: null };
  let close = true;
  let samePrices = true;
  for (const side of ['bid', 'ask'] as const) {
    const w = sideOf(W, side), l = sideOf(L, side);
    if (w.length && !l.length) missing.push(`live:${side}`);
    if (!w.length && l.length) missing.push(`machine:${side}`);
    if (w.length !== l.length || w.some((x, i) => x.price !== l[i]!.price)) samePrices = false;
    if (w.length && l.length) {
      d[side] = w[0]!.price - l[0]!.price;
      rel[side] = (total(w) - total(l)) / total(l);
      if (Math.abs(d[side]!) > 1 || Math.abs(rel[side]!) > 0.3) close = false;
    } else if (w.length || l.length) close = false;
  }
  const identical = setKey(W) === setKey(L);
  return { identical, close: identical || close, missing, d, rel, levels: { machine: [W.bid.length, W.ask.length], live: [L.bid.length, L.ask.length] }, sizeOnly: !identical && samePrices };
}

const hourOf = (t: number) => `${new Date(t).toISOString().slice(0, 13).replace('T', ' ')}h`;

/** Run the parity analysis over an event stream. */
export function parity(events: Iterable<Event>, o: ParityOpts = {}): ParityResult {
  const every = (o.everySec ?? 10) * 1000;
  const TR = o.transientMs ?? 5000;
  const from = o.from ?? -Infinity;
  let m: MakerMachine | null = null;
  let tracks = new Map<string, Track>();
  let eid = 0;
  let nextSample: number | null = null;
  const samples = new Map<string, Sample[]>();
  const episodes = new Map<number, { ms: number; done: boolean }>();
  const epMarket = new Map<number, string>();
  const secs = new Map<string, MarketParity['seconds']>();
  const slugs = new Map<string, string>();
  const drops = new Map<string, DropRow>();
  const res: ParityResult = { boots: 0, shadow: [], profile: [], first: null, last: null, everySec: every / 1000, markets: [], drops: [] };

  const drop = (t: number, market: string): DropRow => {
    const k = `${hourOf(t)}|${market}`;
    let r = drops.get(k);
    if (!r) drops.set(k, (r = { hour: hourOf(t), market, ticks: 0, changed: 0, wouldPlace: 0, wouldCancel: 0, shadowDiff: 0, emitted: {} }));
    return r;
  };
  const closeEpisodes = (t: number, done: boolean) => {
    for (const tr of tracks.values()) if (tr.ep) (episodes.set(tr.ep.id, { ms: t - tr.ep.start, done }), (tr.ep = null));
  };

  const live = (mm: MakerMachine, id: string, scale: number) => yesSet(mm.st.orders(id).filter((x) => x.state !== 'pending'), scale);

  const check = (mm: MakerMachine, mk: MmMarket, t: number, sampling: boolean) => {
    const want = mm.wanted.get(mk.id);
    if (!want) return; // not ticked yet
    const tr = tracks.get(mk.id)!;
    const W = yesSet(want, mk.priceScale);
    const L = live(mm, mk.id, mk.priceScale);
    const wk = setKey(W), lk = setKey(L);
    // A change is a change from an earlier observation (the first one is not).
    if (wk !== tr.wantKey) (tr.wantT = tr.wantKey === null ? -Infinity : t), (tr.prevWantKey = tr.wantKey), (tr.wantKey = wk);
    if (lk !== tr.liveKey) (tr.liveT = tr.liveKey === null ? -Infinity : t), (tr.prevLiveKey = tr.liveKey), (tr.liveKey = lk);
    const diff = wk !== lk;
    if (diff && !tr.ep) (tr.ep = { id: ++eid, start: t }), epMarket.set(eid, mk.id);
    if (!diff && tr.ep) (episodes.set(tr.ep.id, { ms: t - tr.ep.start, done: true }), (tr.ep = null));
    if (t < from) return;
    const s = secs.get(mk.id) ?? { checked: 0, machineOneSided: 0, machineDark: 0, liveOneSided: 0, liveDark: 0 };
    secs.set(mk.id, s);
    s.checked++;
    const n = (x: YesSet) => (x.bid.length ? 1 : 0) + (x.ask.length ? 1 : 0);
    if (n(W) === 1) s.machineOneSided++;
    if (n(W) === 0) s.machineDark++;
    if (n(L) === 1) s.liveOneSided++;
    if (n(L) === 0) s.liveDark++;
    if (!sampling) return;
    const c = compareSets(W, L);
    const recent = Math.max(TR, 2 * (mm.st.cfg?.refreshMs ?? 2000));
    const flags = {
      bookUnknown: mm.st.book(mk.id) === null,
      halted: mm.halted !== null || mm.blind || mm.guard === 'hold' || mm.st.mode === 'stopped',
      liveReplacing: t - tr.liveT < TR && (L.bid.length > W.bid.length || L.ask.length > W.ask.length),
      refreshTiming: t - Math.max(tr.wantT, tr.liveT) < recent && (wk === tr.prevLiveKey || tr.prevWantKey === lk),
      sizeOnly: c.sizeOnly,
      bestSame: !c.identical && c.d.bid === 0 && c.d.ask === 0,
    };
    const list = samples.get(mk.id) ?? [];
    samples.set(mk.id, list);
    list.push({ t, ...c, machine: setText(W), live: setText(L), cause: null, episode: diff ? tr.ep!.id : 0, flags });
  };

  for (const e of events) {
    if (o.to !== undefined && e.t >= o.to) break;
    res.first ??= e.t;
    res.last = e.t;
    if (e.k === 'boot') {
      if (m) closeEpisodes(e.t, false);
      const cfg = e.cfg as unknown as MakerBootCfg;
      m = buildMaker(cfg);
      res.boots++;
      res.shadow.push(m.shadow);
      res.profile.push(m.profile.name);
      tracks = new Map();
      nextSample = null;
    }
    if (!m) continue;
    const acts = m.update(e);
    for (const a of acts) {
      if (a.type === 'resync') continue; // routed to the REST reads, not to the executor
      const id = a.type === 'place' ? a.market : a.type === 'cancel' ? m.st.own.get(a.cid)?.marketId ?? '(unknown)' : '(account)';
      const r = drop(e.t, slugs.get(id) ?? m.st.market(id)?.slug ?? id);
      r.emitted[a.type] = (r.emitted[a.type] ?? 0) + 1;
    }
    for (const n of m.drainNotes()) {
      if (n.event === 'shadow_diff') drop(e.t, String(n.fields.market)).shadowDiff++;
      else if (n.event === 'shadow_cancel_all') { const r = drop(e.t, '(account)'); r.emitted.cancel_all = (r.emitted.cancel_all ?? 0) + 1; }
    }
    // A new wanted array = the machine ticked this market: what would it send if it were live?
    for (const mk of m.st.mkts.values()) {
      slugs.set(mk.id, mk.slug);
      let tr = tracks.get(mk.id);
      if (!tr) tracks.set(mk.id, (tr = { wantObj: undefined, wantKey: null, prevWantKey: null, wantT: -Infinity, liveKey: null, prevLiveKey: null, liveT: -Infinity, ep: null }));
      const w = m.wanted.get(mk.id);
      if (w === tr.wantObj) continue;
      tr.wantObj = w;
      if (!w || !m.st.cfg || e.t < from) continue;
      const c = m.st.cfg;
      const p = planMarket(mk, w, m.st.orders(mk.id), { sideCap: c.quote.marketCap, minShares: Math.max(10, mk.lp?.minShares ?? c.quote.fallbackShares) }, (k) => m!.st.rejected.get(k) ?? 0, e.t);
      const r = drop(e.t, mk.slug);
      const np = p.placeFirst.length + p.placeAfter.length;
      r.ticks++;
      if (np || p.cancel.length) r.changed++;
      r.wouldPlace += np;
      r.wouldCancel += p.cancel.length;
    }
    if (e.k !== 'timer' || !m.running) continue;
    let sampling = false;
    if (e.t >= from) {
      nextSample ??= e.t;
      if (e.t >= nextSample) (sampling = true), (nextSample += every * (Math.floor((e.t - nextSample) / every) + 1));
    }
    for (const mk of m.st.mkts.values()) check(m, mk, e.t, sampling);
  }
  if (m && res.last !== null) closeEpisodes(res.last, false);

  // ---- classify and summarize ----
  for (const [id, list] of samples) {
    const slug = slugs.get(id) ?? id;
    const causes = Object.fromEntries(CAUSES.map((c) => [c, 0])) as Record<Cause, number>;
    for (const s of list) {
      if (s.identical) continue;
      const ep = episodes.get(s.episode);
      s.cause = ep && ep.done && ep.ms < TR ? 'transient' : s.flags.bookUnknown ? 'book_unknown' : s.flags.halted ? 'machine_halted' : s.flags.liveReplacing ? 'live_replacing' : s.flags.refreshTiming ? 'refresh_timing' : s.flags.sizeOnly ? 'size_only' : s.flags.bestSame ? 'size_policy' : 'unexplained';
      causes[s.cause]++;
    }
    const side = (k: 'bid' | 'ask') => {
      const ds = list.map((s) => s.d[k]).filter((x): x is number => x !== null);
      const rs = list.map((s) => s.rel[k]).filter((x): x is number => x !== null);
      const worst = ds.length ? ds.reduce((a, b) => (Math.abs(b) > Math.abs(a) ? b : a), 0) : null;
      return { n: ds.length, meanAbs: ds.length ? ds.reduce((a, b) => a + Math.abs(b), 0) / ds.length : NaN, meanSigned: ds.length ? ds.reduce((a, b) => a + b, 0) / ds.length : NaN, worst, relMean: rs.length ? rs.reduce((a, b) => a + b, 0) / rs.length : null };
    };
    const missing: Record<string, number> = {};
    for (const s of list) for (const x of s.missing) missing[x] = (missing[x] ?? 0) + 1;
    const eps = [...epMarket].filter(([, mid]) => mid === id).map(([e]) => episodes.get(e)).filter((x): x is { ms: number; done: boolean } => !!x);
    const sev = (s: Sample) => s.missing.length * 1000 + Math.max(Math.abs(s.d.bid ?? 0), Math.abs(s.d.ask ?? 0)) * 10 + Math.max(Math.abs(s.rel.bid ?? 0), Math.abs(s.rel.ask ?? 0)) + (s.cause === 'transient' ? -1e6 : 0);
    const mp: MarketParity = {
      id, slug, samples: list.length,
      identical: list.filter((s) => s.identical).length,
      close: list.filter((s) => s.close).length,
      transient: causes.transient,
      closeOrTransient: list.filter((s) => s.close || s.cause === 'transient').length,
      causes, side: { bid: side('bid'), ask: side('ask') }, missing,
      seconds: secs.get(id) ?? { checked: 0, machineOneSided: 0, machineDark: 0, liveOneSided: 0, liveDark: 0 },
      episodes: { count: eps.length, transient: eps.filter((x) => x.done && x.ms < TR).length, longestMs: eps.reduce((a, x) => Math.max(a, x.ms), 0), open: eps.filter((x) => !x.done).length },
      worst: list.filter((s) => !s.identical).sort((a, b) => sev(b) - sev(a) || a.t - b.t).slice(0, 5),
      verdict: '',
    };
    mp.verdict = verdict(mp);
    res.markets.push(mp);
  }
  res.markets.sort((a, b) => a.slug.localeCompare(b.slug));
  res.drops = [...drops.values()].sort((a, b) => a.hour.localeCompare(b.hour) || a.market.localeCompare(b.market));
  return res;
}

/** same / close / differs: <what>. Transient differences count as agreement. */
export function verdict(p: MarketParity): string {
  const n = p.samples;
  if (!n) return 'no samples';
  if ((p.identical + p.transient) / n >= 0.99) return 'same';
  if (p.closeOrTransient / n >= 0.95) return 'close';
  const what: string[] = [];
  for (const [k, c] of Object.entries(p.missing).sort((a, b) => b[1] - a[1])) {
    if (c / n < 0.05) continue;
    const [who, side] = k.split(':');
    what.push(`${who === 'machine' ? 'machine wants no' : 'live rests no'} ${side} in ${pct(c / n)}`);
  }
  for (const k of ['bid', 'ask'] as const) {
    const s = p.side[k];
    if (s.n && s.meanAbs > 1) what.push(`${k} ${s.meanSigned >= 0 ? '+' : ''}${fx(s.meanSigned, 1)} ticks (machine - live, mean)`);
    if (s.relMean !== null && Math.abs(s.relMean) > 0.3) what.push(`${k} size ${s.relMean >= 0 ? '+' : ''}${Math.round(100 * s.relMean)}%`);
  }
  const top = (Object.entries(p.causes) as [Cause, number][]).filter(([c]) => c !== 'transient').sort((a, b) => b[1] - a[1])[0];
  if (top && top[1]) what.push(`mostly ${top[0]}`);
  return `differs: ${what.join('; ') || 'level structure'}`;
}

const sgn = (x: number | null) => (x === null ? '-' : `${x > 0 ? '+' : ''}${fx(x, 0)}`);
const relTxt = (x: number | null) => (x === null ? '-' : `${x >= 0 ? '+' : ''}${Math.round(100 * x)}%`);

/** The parity report as text (markdown tables). */
export function parityReport(r: ParityResult, source = ''): string {
  const out: string[] = [];
  out.push(`# Shadow parity${source ? `: ${source}` : ''}`, '');
  out.push(`log ${r.first !== null ? iso(r.first) : '-'} .. ${r.last !== null ? iso(r.last) : '-'} UTC; boots ${r.boots} (profile ${[...new Set(r.profile)].join(', ') || '-'}, shadow ${r.shadow.every((x) => x) && r.shadow.length ? 'yes' : r.shadow.some((x) => x) ? 'partly' : 'NO: "live" is then the machine\'s own orders'}); a sample every ${r.everySec} s from the machine's first quote; per-second checks for time and episodes.`);
  out.push('machine = what the quoter wanted at its last tick; live = orders resting on the account (adopted). YES space; Δ = machine minus live, ticks; size Δ = (machine - live) / live, total per side.');
  out.push('close = both sides on both, best within 1 tick and size within 30 %; transient = the difference episode ended within 5 s.', '');
  out.push('## Overall', '');
  out.push(table(r.markets.map((p) => ({
    market: p.slug, samples: p.samples, identical: pct(p.identical / p.samples), close: pct(p.close / p.samples), transient: pct(p.transient / p.samples),
    'bid Δ mean/worst': p.side.bid.n ? `${fx(p.side.bid.meanAbs, 2)} / ${sgn(p.side.bid.worst)}` : '-', 'ask Δ mean/worst': p.side.ask.n ? `${fx(p.side.ask.meanAbs, 2)} / ${sgn(p.side.ask.worst)}` : '-',
    'size Δ bid/ask': `${relTxt(p.side.bid.relMean)} / ${relTxt(p.side.ask.relMean)}`,
    'machine 1-sided/dark s': `${p.seconds.machineOneSided} / ${p.seconds.machineDark}`, 'live 1-sided/dark s': `${p.seconds.liveOneSided} / ${p.seconds.liveDark}`,
    episodes: `${p.episodes.count} (${p.episodes.transient} transient, longest ${fx(p.episodes.longestMs / 1000, 0)} s${p.episodes.open ? `, ${p.episodes.open} open at the end` : ''})`,
  }))));
  out.push('', '## Differing samples by cause', '');
  out.push(table(r.markets.map((p) => ({ market: p.slug, differing: p.samples - p.identical, ...p.causes, ...Object.fromEntries(['machine:bid', 'machine:ask', 'live:bid', 'live:ask'].map((k) => [`no ${k.replace(':', ' ')}`, p.missing[k] ?? 0])) }))));
  out.push('', '## Largest disagreements (five per market)', '');
  for (const p of r.markets) {
    if (!p.worst.length) continue;
    out.push(`### ${p.slug}`, '');
    out.push(table(p.worst.map((s) => ({ t: iso(s.t), cause: s.cause ?? '-', 'Δbid': sgn(s.d.bid), 'Δask': sgn(s.d.ask), missing: s.missing.join(' ') || '-', machine: s.machine, live: s.live }))), '');
  }
  out.push('## What the machine would have sent if live (per market per hour; repeats every tick while a difference lasts)', '');
  out.push(table(r.drops.map((d) => ({ hour: d.hour, market: d.market, ticks: d.ticks, 'ticks with a change': d.changed, 'would place': d.wouldPlace, 'would cancel': d.wouldCancel, 'shadow_diff notes': d.shadowDiff, 'emitted and dropped': Object.entries(d.emitted).map(([k, v]) => `${k} ${v}`).join(', ') || '-' }))));
  out.push('', '## Verdicts', '');
  for (const p of r.markets) out.push(`${p.slug}: ${p.verdict}`);
  return out.join('\n') + '\n';
}

function main(): void {
  const { values: a, positionals } = parseArgs({ allowPositionals: true, options: { every: { type: 'string', default: '10' }, from: { type: 'string' }, to: { type: 'string' }, json: { type: 'string' } } });
  const path = positionals[0];
  if (!path) { console.error('usage: node src/mm/parity.ts <shadow event-log dir> [--every 10] [--from ISO] [--to ISO] [--json out.json]'); process.exit(2); }
  const everySec = Number(a.every);
  if (!(everySec > 0)) { console.error('--every must be a positive number of seconds'); process.exit(2); }
  const r = parity(readEvents(path, { to: parseTime(a.to) }), { everySec, from: parseTime(a.from), to: parseTime(a.to) });
  if (a.json) writeFileSync(a.json, JSON.stringify(r, null, 1) + '\n');
  process.stdout.write(parityReport(r, path));
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) main();
