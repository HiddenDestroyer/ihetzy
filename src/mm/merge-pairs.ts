// 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
// Merge every YES+NO pair the account holds back into cash, with the maker STOPPED (a one-off tool for winding down an
// account; not part of the running maker).
//
//   node src/mm/merge-pairs.ts --config config/mm.live.example.json     lists what it would merge, sends nothing
//   node src/mm/merge-pairs.ts --config config/mm.live.example.json --live  merges, one market at a time
//
// A merge turns n YES + n NO of one market into n dollars: the account's net position in the market does not change.
// Rules: the maker's state lock is taken first (a running maker refuses it); nothing is merged while any order rests
// (resting SELLs hold shares); the fetch guard lets out reads and exactly the merge being carried out, nothing else;
// one merge at a time, the next only after the venue reports the batch SETTLED (the wallet runs one batch at a time).
// Credentials come from the environment (the unit's EnvironmentFile) and are never printed.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { counter } from '../core/net/http.ts';
import { AgaraRestClient } from '../exchange/rest.ts';
import { log as rootLog } from '../log.ts';
import { installFetch, loggedFetch, writePolicy } from './edge/fetch.ts';
import { credentialSecrets, operatorLog, scrubLine } from './edge/secrets.ts';
import { takeLock, venueEnv } from './run.ts';

const MICRO = 1_000_000;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const big = (v: unknown): bigint => (typeof v === 'string' && /^\d+$/.test(v) ? BigInt(v) : 0n);
const min = (a: bigint, b: bigint): bigint => (a < b ? a : b);

export interface Pair { conditionId: string; pairsMicro: bigint; held: bigint[] }

/** Per market with exactly two outcome rows: the pairs that can be merged now (shares not held by an order). */
export function pairsOf(positions: { conditionId: string | null; sharesMicro: bigint; raw: Record<string, unknown> }[]): Pair[] {
  const by = new Map<string, typeof positions>();
  for (const p of positions) {
    if (!p.conditionId || p.sharesMicro <= 0n) continue;
    by.set(p.conditionId, [...(by.get(p.conditionId) ?? []), p]);
  }
  const out: Pair[] = [];
  for (const [conditionId, rows] of by) {
    if (rows.length !== 2) continue;
    const free = rows.map((r) => (r.raw.available_shares_micro === undefined || r.raw.available_shares_micro === null ? r.sharesMicro : min(r.sharesMicro, big(r.raw.available_shares_micro))));
    const pairsMicro = min(free[0], free[1]);
    if (pairsMicro > 0n) out.push({ conditionId, pairsMicro, held: rows.map((r) => r.sharesMicro) });
  }
  return out;
}

async function main(): Promise<number> {
  const env = process.env;
  const log = operatorLog(credentialSecrets(env));
  const a = parseArgs({ options: { config: { type: 'string' }, live: { type: 'boolean', default: false } } }).values;
  if (!a.config) { log.error('usage', { err: '--config config/<name>.json' }); return 2; }
  const cfg = JSON.parse(readFileSync(a.config, 'utf8'));
  if (cfg.executor !== 'live') { log.error('config_invalid', { err: 'the live config is needed' }); return 2; }
  const stateDir: string = env.MM_STATE_DIR || cfg.stateDir;
  const v = venueEnv('live', cfg.venue, env);
  const unlock = takeLock(stateDir);
  let current: string | null = null; // the one merge body that may leave now
  const restore = installFetch(loggedFetch({ emit: () => {}, nextReqId: counter(), inner: globalThis.fetch,
    guard: writePolicy('live', () => 'merge_only', (body) => {
      let b: { condition_id?: unknown; shares_micro?: unknown } | null = null;
      try { b = JSON.parse(body ?? ''); } catch { return 'unreadable_merge'; }
      return a.live && current !== null && b && `${String(b.condition_id)}|${String(b.shares_micro)}` === current ? null : 'unknown_merge';
    }) }));
  try {
    const rest = new AgaraRestClient({ baseUrl: v.venue.baseUrl, apiUrl: v.venue.apiUrl, token: v.pat, orderRoute: v.orderRoute });
    const open = await rest.listOpenOrders();
    if (open.length > 0) { log.error('orders_rest', { open: open.length }); return 4; }
    const cash0 = Number((await rest.getCash()).cashBalanceMicro) / MICRO;
    const todo = pairsOf(await rest.listPositions());
    const total = todo.reduce((s, p) => s + Number(p.pairsMicro), 0) / MICRO;
    log.info('merge_plan', { live: a.live, cash: cash0, markets: todo.length, pairs: total, list: todo.map((p) => ({ market: p.conditionId, pairs: Number(p.pairsMicro) / MICRO, held: p.held.map((h) => Number(h) / MICRO) })) });
    if (!a.live) return 0;
    let failed = 0;
    for (const p of todo) {
      const pairs = Number(p.pairsMicro) / MICRO;
      current = `${p.conditionId}|${p.pairsMicro.toString()}`;
      let hash: unknown;
      try { hash = (await rest.mergePosition(p.conditionId, p.pairsMicro)).batch_hash; } catch (err) {
        current = null; failed++;
        const e = err as { status?: number; code?: string; definitelyUnsubmitted?: boolean; message?: string };
        log.error('merge_refused', { market: p.conditionId, pairs, status: e.status, code: e.code, err: String(e.message ?? err).slice(0, 300) });
        if (e.definitelyUnsubmitted !== true && !(typeof e.status === 'number' && e.status >= 400 && e.status < 500)) { log.error('merge_stopped', { why: 'the outcome of the last merge is not known' }); return 4; }
        continue;
      }
      current = null;
      if (typeof hash !== 'string' || !hash) { log.error('merge_stopped', { market: p.conditionId, why: 'no batch hash' }); return 4; }
      log.info('merge_accepted', { market: p.conditionId, pairs, batch: hash });
      let status = 'PENDING';
      for (const until = Date.now() + 600_000; Date.now() < until;) {
        await sleep(3_000);
        try { const b = await rest.getBatch(hash); status = String(b.status); if (status === 'SETTLED' || (status === 'FAILED' && b.unwound_at)) break; } catch { /* read again */ }
      }
      if (status === 'SETTLED') { log.info('merge_settled', { market: p.conditionId, pairs }); continue; }
      failed++;
      log.error('merge_not_settled', { market: p.conditionId, pairs, status });
      if (status !== 'FAILED') return 4; // still pending after ten minutes: never start another batch beside it
    }
    const left = pairsOf(await rest.listPositions());
    log.info('merge_done', { failed, cashBefore: cash0, cashAfter: Number((await rest.getCash()).cashBalanceMicro) / MICRO, pairsLeft: left.reduce((s, p) => s + Number(p.pairsMicro), 0) / MICRO });
    return failed ? 4 : 0;
  } finally { restore(); unlock(); }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const secrets = credentialSecrets(process.env);
  rootLog.setSink((line) => void process.stdout.write(scrubLine(line, secrets) + '\n'));
  main().then((code) => process.exit(code), (err) => { process.stdout.write(scrubLine(JSON.stringify({ level: 'error', event: 'fatal', err: String((err as Error)?.message ?? err) }), secrets) + '\n'); process.exit(1); });
}
