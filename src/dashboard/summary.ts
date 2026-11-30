// free signals: https://194-242-56-10.sslip.io/m/gh
// The dashboard's numbers as text or JSON, for an operator's terminal or an agent:
//   node src/dashboard/summary.ts <log dir or file> [--machine <module>|auto|none] [--json] [--rows N] [--tag <tag>] [--gap-ms N]
// Reads the log once (replay() through the machine), prints, exits. Exit code 0; 1 when the replay check found mismatches or the machine threw (run.machineError).
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Summary } from './aggregate.ts';
import { summarize } from './load.ts';

const iso = (t: number | null | undefined): string => (t === null || t === undefined ? '-' : new Date(t).toISOString().replace('T', ' ').replace('Z', ''));
const dur = (ms: number | null | undefined): string => {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return '-';
  if (ms < 1000) return `${ms.toFixed(ms < 10 ? 2 : 0)}ms`;
  if (ms < 120_000) return `${(ms / 1000).toFixed(1)}s`;
  if (ms < 7_200_000) return `${(ms / 60_000).toFixed(1)}m`;
  return `${(ms / 3_600_000).toFixed(1)}h`;
};
const usd = (v: number | null | undefined): string => (v === null || v === undefined ? '-' : `${v < 0 ? '-' : ''}$${Math.abs(v).toFixed(2)}`);
const kv = (o: Record<string, number>): string => Object.entries(o).map(([k, v]) => `${k}=${v}`).join(' ') || '-';
const pct = (h: { n: number; p50: number | null; p90: number | null; p99: number | null; max: number | null }): string =>
  h.n ? `n=${h.n} p50=${dur(h.p50)} p90=${dur(h.p90)} p99=${dur(h.p99)} max=${dur(h.max)}` : 'n=0';

/** A plain-text rendering of a snapshot (the same numbers as the page). */
export function formatText(s: Summary): string {
  const L: string[] = [];
  const r = s.run;
  L.push(`RUN  machine=${r.machine}  events=${r.events}  ${iso(r.firstT)} -> ${iso(r.lastT)} UTC  (${dur(r.spanMs)})`);
  if (r.machineError) L.push(`  machine error: ${JSON.stringify(r.machineError)}`);
  L.push(`  kinds: ${kv(r.byKind)}`);
  L.push(`  boots: ${r.boots.length}${r.boots.map((b) => `\n    n=${b.n} ${iso(b.t)} cfg=${JSON.stringify(b.cfg).slice(0, 400)}`).join('')}`);
  L.push(`  gaps > ${dur(r.gaps.thresholdMs)}: ${r.gaps.count} (max ${dur(r.gaps.maxMs)})  sequence breaks: ${r.seqBreaks.count}`);
  for (const g of r.gaps.list.slice(-5)) L.push(`    ${iso(g.from)} -> ${iso(g.to)}  ${dur(g.ms)}`);
  L.push(`  http: requests ${kv(r.http.requests)} | responses ${kv(r.http.responses)}`);
  L.push('FEEDS');
  for (const f of s.feeds) L.push(`  ${f.conn.padEnd(16)} ${f.open ? 'open  ' : 'closed'} in=${f.in} out=${f.out} rate=${f.ratePerSec ?? '-'}/s last=${dur(f.lastAgeLogMs)} before log end, maxSilence=${dur(f.maxSilenceMs)} opens=${f.opens} disconnects=${f.disconnects} down=${dur(f.downMs)}`);
  const o = s.orders;
  L.push(`ORDERS  actions: ${kv(o.actions)}`);
  for (const [type, m] of Object.entries(o.outcomes)) L.push(`  ${type} outcomes: ${kv(m)}`);
  if (Object.keys(o.rejectReasons).length) L.push(`  reject reasons: ${kv(o.rejectReasons)}`);
  if (Object.keys(o.closeReasons).length) L.push(`  close reasons: ${kv(o.closeReasons)}`);
  for (const [type, l] of Object.entries(o.latency)) {
    if (!l.decideToRequestMs.n && !l.requestToResponseMs.n && !l.decideToOutcomeMs.n) continue;
    L.push(`  ${type} decide->request ${pct(l.decideToRequestMs)}`);
    L.push(`  ${type} request->response ${pct(l.requestToResponseMs)}`);
    L.push(`  ${type} decide->first outcome ${pct(l.decideToOutcomeMs)}`);
  }
  const f = s.fills;
  L.push(`FILLS  ${f.count} ours (${f.foreign} not ours, ${f.duplicates} duplicates)  realized=${usd(f.realizedUsd)} over ${f.settledMarkets} settled markets, ${f.openMarkets} open${f.ledger ? `  machine ledger: realized=${usd(f.ledger.realized)} open=${usd(f.ledger.open)}` : ''}`);
  if (f.byTag.length) L.push('  tag                          fills  shares   notional  realized  markout c/share 1s / 5s / 30s');
  for (const t of f.byTag) L.push(`  ${t.tag.slice(0, 28).padEnd(28)} ${String(t.fills).padStart(5)} ${t.shares.toFixed(1).padStart(7)} ${usd(t.notionalUsd).padStart(10)} ${usd(t.realizedUsd).padStart(9)}  ${t.markout.map((m) => (m.centsPerShare === null ? '-' : m.centsPerShare.toFixed(2))).join(' / ')}`);
  for (const x of f.rows.slice(0, 10)) L.push(`    ${iso(x.t)} ${x.side} ${x.size}@${x.price} ${x.tag} cid=${x.cid} mid=${x.mid ?? '-'} mk=${x.markout.map((m) => m ?? '-').join('/')}`);
  const p = s.replay;
  L.push(`REPLAY  machine=${p.machine} ${p.checked ? `logged acts=${p.acts} mismatches=${p.mismatches}${p.replayMismatches !== undefined ? ` (replay(): ${p.replayMismatches})` : ''}${p.pending ? ` pending=${p.pending}` : ''}` : 'not checked (no machine)'}`);
  for (const x of p.examples.slice(0, 5)) L.push(`    ${JSON.stringify(x)}`);
  const k = s.risk;
  L.push(`RISK  halted=${k.halted ?? 'no'}  halts=${k.halts.length} latches=${k.latches.length} kills=${k.kills.length}`);
  for (const h of k.halts.slice(-5)) L.push(`    halt ${iso(h.t)} ${h.why}`);
  for (const h of k.latches) L.push(`    latch ${iso(h.t)} ${h.why}`);
  for (const h of k.kills) L.push(`    kill ${iso(h.t)} ${h.why}`);
  L.push(`  refusals (gate): ${kv(k.refusals)}`);
  L.push(`  refusals (edge): ${kv(k.edgeRefusals)}`);
  L.push(`  rejections: ${kv(k.rejections)}`);
  if (Object.keys(k.ctl).length) L.push(`  ctl inputs: ${kv(k.ctl)}`);
  if (Object.keys(k.notes).length) L.push(`  machine notes: ${kv(k.notes)}`);
  return L.join('\n');
}

/** 1 when the replay check found mismatches or the machine failed (threw on an event or refused the input at finish). */
export function exitCode(s: Summary): number {
  if (s.run.machineError || s.replay.error) return 1;
  return s.replay.checked && ((s.replay.replayMismatches ?? s.replay.mismatches ?? 0) > 0) ? 1 : 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const opt = (name: string) => { const i = args.indexOf(name); return i >= 0 ? args.splice(i, 2)[1] : undefined; };
  const flag = (name: string) => { const i = args.indexOf(name); if (i >= 0) args.splice(i, 1); return i >= 0; };
  const machine = opt('--machine'), rows = opt('--rows'), tag = opt('--tag'), gap = opt('--gap-ms');
  const json = flag('--json');
  const path = args[0];
  if (!path) { console.error('usage: node src/dashboard/summary.ts <log dir or file> [--machine <module>|auto|none] [--json] [--rows N] [--tag <tag>] [--gap-ms N]'); process.exit(2); }
  const s = await summarize(path, { machine, rows: rows ? Number(rows) : json ? 50 : 10, tag, gapMs: gap ? Number(gap) : undefined });
  process.stdout.write((json ? JSON.stringify(s, null, 1) : formatText(s)) + '\n');
  process.exitCode = exitCode(s);
}
