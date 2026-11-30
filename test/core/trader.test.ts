// free signals: https://194-242-56-10.sslip.io/m/gh
// The trader loop end to end with a fake public venue: paper executor, trader machine, kill, graceful stop; then
// the replay of the written log must reproduce every logged action. Plus: no account-wide endpoint is reachable
// from the trader's code, and the kill file is seen within a second.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startCapture } from '../../src/core/capture.ts';
import { EventLog, readEvents } from '../../src/core/log.ts';
import { TraderMachine } from '../../src/core/machines/trader.ts';
import { PaperExecutor } from '../../src/core/paper.ts';
import { replay } from '../../src/core/replay.ts';
import { watchKillFile } from '../../src/core/trader.ts';

const sockets: FakeWs[] = [];
class FakeWs {
  readyState = 0;
  url: string;
  sent: string[] = [];
  #l: Record<string, ((ev: any) => void)[]> = {};
  constructor(url: string) { this.url = url; sockets.push(this); setTimeout(() => { this.readyState = 1; this.#fire('open', {}); }, 2); }
  addEventListener(type: string, fn: (ev: any) => void) { (this.#l[type] ??= []).push(fn); }
  send(d: string) { this.sent.push(d); }
  close() { this.readyState = 3; }
  receive(d: string) { this.#fire('message', { data: d }); }
  #fire(type: string, ev: any) { for (const fn of this.#l[type] ?? []) fn(ev); }
}
const until = async (cond: () => boolean, ms = 5000) => { for (const end = Date.now() + ms; !cond(); await new Promise((r) => setTimeout(r, 5))) if (Date.now() > end) throw new Error('timed out'); };

test('paper session through the real loop: rest, partial fill by a crossing book, kill, cancel; replay reproduces every action', async () => {
  const now = Date.now();
  const iso = (ms: number) => new Date(now + ms).toISOString();
  const routes: Record<string, unknown> = {
    '/api/v1/events?limit=100': { events: [{ slug: 'btc-5m', event_type: 'RECURRING_PROPOSITION', state: 'ACTIVE', primary_category: { slug: 'crypto' } }] },
    '/api/v1/events/btc-5m': { markets: [{ condition_id: '0xc', state: 'ACTIVE', display: { reference_at: iso(-60_000), observe_at: iso(240_000), pyth_pro_symbol: 'Crypto.BTC/USD' }, outcomes: [{ index: 0, token_id: '7' }, { index: 1, token_id: '8' }] }] },
  };
  const fakeFetch = (async (u: string | URL, init?: RequestInit) => {
    const url = new URL(String(u));
    if (url.pathname === '/api/v1/prices/stream') {
      const body = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(': hi\n\n')); init?.signal?.addEventListener('abort', () => c.error(new Error('aborted'))); } });
      return new Response(body, { status: 200 });
    }
    const r = routes[url.pathname + url.search];
    return new Response(JSON.stringify(r ?? {}), { status: r ? 200 : 404 });
  }) as typeof fetch;
  const dir = mkdtempSync(join(tmpdir(), 'trader-'));
  const log = new EventLog(dir);
  const machine = new TraderMachine();
  const cfg = {
    trader: { strategy: { name: 'place-cancel', cfg: { mode: 'rest', price: 30, size: 10, minGapCents: 5, restMs: 600_000, minSecondsLeft: 60 } }, risk: { maxOpenOrders: 1, maxSharesPerOrder: 10, requireSync: true, knownCyclesOnly: true, blockedConds: ['0xmaker'], blockedTokens: [] }, cidPrefix: 'tt.' },
    latched: null, priorRealizedUsd: 0,
  };
  const cap = startCapture({ log, machine, base: 'https://venue.test', cfg, WebSocket: FakeWs as any, fetch: fakeFetch, executor: (ctx) => new PaperExecutor({ ctx, latencyMs: 3, jitterMs: 2, seed: 9 }) });
  try {
    await until(() => sockets.some((s) => s.url.includes('market-stream') && s.readyState === 1 && s.sent.length > 0));
    const mkt = sockets.find((s) => s.url.includes('market-stream'))!;
    const book = (seq: number, bids: number[][], asks: number[][]) => JSON.stringify({ op: 'update', channel: 'orderbook', token_id: '7', sequence: seq, data: { kind: 'snapshot', bids, asks, tick_size: 1, price_scale: 100, size_scale: 100 } });
    await new Promise((r) => setTimeout(r, 600)); // account grace after the paper stream subscribed
    mkt.receive(book(1, [[20, 500]], [[40, 1000]]));
    await until(() => machine.inner!.st.orders.size === 1 && [...machine.inner!.st.orders.values()][0].live);
    mkt.receive(book(2, [[20, 500]], [[29, 400], [40, 1000]])); // a seller crosses our resting 30c bid: 4 of 10 fill
    await until(() => machine.inner!.st.fills.length === 1);
    assert.deepEqual(machine.inner!.st.fills.map((f) => [f.tag, f.price, f.size]), [['place-cancel:rest', 29, 4]]);
    cap.emit({ k: 'in', c: 'ctl', d: JSON.stringify({ op: 'kill', why: 'shutdown:test' }) });
    await until(() => machine.inner!.st.orders.size === 0 && cap.executor.idle!());
    assert.equal(await cap.executor.confirmFlat!(), true);
    assert.equal(machine.inner!.st.positions.get('7'), 4);
    assert.equal(machine.inner!.halted, null);
  } finally {
    await cap.stop();
    await log.close();
  }
  const events = [...readEvents(dir)];
  const acts = events.filter((e) => e.k === 'act').map((e) => (e as any).a);
  assert.deepEqual(acts.map((a) => a.type), ['place', 'cancel']);
  assert.ok(events.some((e) => e.k === 'in' && e.c === 'paper-acct' && e.d.includes('"synthetic":true')));
  const r = replay(events, new TraderMachine());
  assert.deepEqual({ acts: r.acts, mismatches: r.mismatches }, { acts: 2, mismatches: 0 });
});

test('kill file: seen within one second', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'kill-'));
  const path = join(dir, 'KILL');
  let at = 0;
  const stop = watchKillFile(path, () => { at = Date.now(); });
  const t0 = Date.now();
  writeFileSync(path, '');
  await until(() => at > 0, 2000);
  stop();
  assert.ok(at - t0 < 1000, `${at - t0} ms`);
});

/** All .ts files under a directory. */
const files = (d: string): string[] => readdirSync(d).flatMap((f) => (statSync(join(d, f)).isDirectory() ? files(join(d, f)) : f.endsWith('.ts') ? [join(d, f)] : []));
const code = (p: string) => readFileSync(p, 'utf8').split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n'); // comments stripped

test('no account-wide endpoint is reachable from the trader: no maker client imported, auth only in the allowlisted edge', () => {
  const trader = [...files('src/core'), ...files('src/sm'), ...files('src/sim')];
  for (const f of trader) {
    const c = code(f);
    assert.ok(!/from ['"][./]*(exchange\/(rest|index|ops-source)|venue\/|engine\/|ops\/|main)(\.ts)?['"]/.test(c), `${f} imports a maker client`);
    assert.ok(!/cancelAll|cancelOrderByHash|placeOrders\b|AgaraRestClient|AgaraVenue/.test(c), `${f} references an account-wide call`);
    assert.ok(!/['"`][^'"`]*\/orders\/(cancel-all|signed\/batch)/.test(c), `${f} builds an account-wide path`);
    if (!f.endsWith('src/core/net/orders.ts')) assert.ok(!/Authorization|Bearer/.test(c), `${f} sends credentials outside the allowlisted edge`);
  }
});

test('persisted safety state fails closed; one trader per state directory; config limits must be real numbers', async () => {
  const { loadPersisted, takeLock, validateConfig } = await import('../../src/core/trader.ts');
  const dir = mkdtempSync(join(tmpdir(), 'state-'));
  assert.deepEqual(loadPersisted(dir, 'paper:x'), { latch: null, ledger: { identity: 'paper:x', realizedUsd: 0, open: [], at: '' } });
  writeFileSync(join(dir, 'latch.json'), 'null');
  assert.equal(loadPersisted(dir, 'paper:x').latch, 'latch file present'); // presence latches, whatever is inside
  writeFileSync(join(dir, 'latch.json'), JSON.stringify({ reason: 'loss_stop:5.00' }));
  assert.equal(loadPersisted(dir, 'paper:x').latch, 'loss_stop:5.00');
  writeFileSync(join(dir, 'ledger.json'), '{garbage');
  assert.throws(() => loadPersisted(dir, 'paper:x'));
  writeFileSync(join(dir, 'ledger.json'), JSON.stringify({ identity: 'paper:x', realizedUsd: 4, open: [], at: '' }));
  assert.throws(() => loadPersisted(dir, 'live:prod:0xabc'), /belongs to paper:x/); // paper P&L never becomes live headroom
  writeFileSync(join(dir, 'ledger.json'), JSON.stringify({ identity: 'paper:x', realizedUsd: 'four', open: [], at: '' }));
  assert.throws(() => loadPersisted(dir, 'paper:x'), /malformed/);
  writeFileSync(join(dir, 'ledger.json'), JSON.stringify({ identity: 'paper:x', realizedUsd: 0, open: [{ cond: 'C', up: 'U', down: 'D', series: 's', sym: 'X', refAt: 0, obsAt: 1, cost: 1, reserve: 'garbled', positions: { U: 1 } }], at: '' }));
  assert.throws(() => loadPersisted(dir, 'paper:x'), /malformed open position/);
  const old = mkdtempSync(join(tmpdir(), 'state-old-'));
  writeFileSync(join(old, 'pnl.json'), JSON.stringify({ realizedUsd: -4 }));
  assert.throws(() => loadPersisted(old, 'paper:x'), /older P&L file/); // never silently reset a loss
  const release = takeLock(dir);
  assert.throws(() => takeLock(dir), /another trader/);
  release();
  takeLock(dir)();
  const cfg = JSON.parse(readFileSync('config/trader.json', 'utf8'));
  assert.deepEqual(validateConfig(cfg), []);
  for (const f of ['config/trader.place-cancel.json', 'config/trader.live-example.json', 'config/trader.multi.example.json', 'config/trader.lead.example.json', 'config/trader.close-fav.paper.json', 'config/trader.close-fav.live.json']) assert.deepEqual(validateConfig(JSON.parse(readFileSync(f, 'utf8'))), [], f);
  assert.ok(validateConfig({ ...cfg, risk: { ...cfg.risk, maxTotalUsd: 'two' } }).some((x: string) => x.includes('maxTotalUsd')));
  assert.ok(validateConfig({ ...cfg, risk: { ...cfg.risk, maxTotalUSD: 2 } }).some((x: string) => x.includes('unknown risk key')));
  assert.ok(validateConfig({ ...cfg, executor: 'live', risk: { ...cfg.risk, lossBudget: false } }).some((x: string) => x.includes('lossBudget')));
  assert.ok(validateConfig({ ...cfg, strategy: { name: 'stale-quote', cfg: { stalePublishMs: 'garbled' } } }).length > 0);
  assert.ok(validateConfig({ ...cfg, strategy: { name: 'stale-quote', cfg: { gridMs: 0 } } }).length > 0);
  assert.ok(validateConfig({ ...cfg, strategy: { name: 'stale-quote', cfg: { xx: 1 } } }).some((x: string) => x.includes('unknown strategy')));
  assert.ok(validateConfig({ ...cfg, risk: { ...cfg.risk, maxOpenOrders: 1.5 } }).some((x: string) => x.includes('integer')));
});
