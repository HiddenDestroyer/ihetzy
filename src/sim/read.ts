// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
// File reading for replay and simulation: <dir>/YYYY-MM-DD/HH.jsonl.gz (or one file), one JSON object per line.
// Tolerates a truncated last gzip member and a truncated member followed by a new one (recorder restart).
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { constants, gunzipSync } from 'node:zlib';
import { gzLines } from '../core/log.ts';

export function listFiles(path: string): string[] {
  if (!statSync(path).isDirectory()) return [path];
  const key = (f: string) => f.replace(/\.jsonl(\.gz)?$/, ''); // HH before HH.1 (a rotated or restarted part)
  return readdirSync(path).sort((x, y) => (key(x) < key(y) ? -1 : key(x) > key(y) ? 1 : 0)).flatMap((f) => (statSync(join(path, f)).isDirectory() ? listFiles(join(path, f)) : /\.jsonl(\.gz)?$/.test(f) ? [join(path, f)] : []));
}

function gunzipTolerant(buf: Buffer): string {
  const opt = { finishFlush: constants.Z_SYNC_FLUSH };
  try { return gunzipSync(buf, opt).toString('utf8'); } catch { /* corrupt member: decode member by member below */ }
  const starts: number[] = [];
  for (let i = buf.indexOf(0x1f); i >= 0; i = buf.indexOf(0x1f, i + 1)) if (buf[i + 1] === 0x8b && buf[i + 2] === 0x08) starts.push(i);
  let out = '';
  for (let k = 0; k < starts.length; k++) {
    try { out += gunzipSync(buf.subarray(starts[k], starts[k + 1] ?? buf.length), opt).toString('utf8') + '\n'; } catch { /* spurious header or bad member */ }
  }
  return out;
}

/** Rows of one file in time order (stable), skipping lines that do not parse (a cut-off last line). Capture logs are
 * streamed (an hour with the exchange feeds is larger than one string can hold); old recorder files are read whole and sorted. */
export function* readFile(path: string): Generator<any> {
  if (!path.endsWith('.gz')) return void (yield* sorted(readFileSync(path).toString('utf8')));
  // Small files keep the member-by-member recovery (a recorder restart inside an hour); only an hour too large for
  // one string is streamed.
  // (16 MB compressed is at most ~250 MB of text. A 60-95 MB stock hour inflates past the largest string Node can
  // hold and used to come back empty or cut short without an error.)
  if (statSync(path).size < 16 * 1024 * 1024) return void (yield* sorted(gunzipTolerant(readFileSync(path))));
  let legacy = false, first = true;
  for (const line of gzLines(path)) {
    if (!line) continue;
    let r: any;
    try { r = JSON.parse(line); } catch { continue; }
    if (first) { first = false; if (isLegacyRow(r)) { legacy = true; break; } }
    yield r;
  }
  if (legacy) yield* sorted(gunzipTolerant(readFileSync(path)));
}

function sorted(text: string): any[] {
  const rows: any[] = [];
  for (const line of text.split('\n')) {
    if (!line) continue;
    try { rows.push(JSON.parse(line)); } catch { /* partial line */ }
  }
  if (rows.length && !isLegacyRow(rows[0])) return rows; // capture logs are already in log order
  return rows.map((r, i) => [r, i] as const).sort((a, b) => a[0].t - b[0].t || a[1] - b[1]).map(([r]) => r);
}

/** Old recorder rows have `k` but no sequence number `n`; capture events have both. */
export const isLegacyRow = (r: any): boolean => r && typeof r.k === 'string' && r.n === undefined;
