import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startCapture } from '../../src/core/capture.ts';
import type { EventInput } from '../../src/core/log.ts';
import type { Action, Event } from '../../src/core/events.ts';

const timeline: string[] = [];
const sockets: FakeWs[] = [];

class FakeWs {
  readyState = 0;
  url: string;
  #l: Record<string, ((ev: any) => void)[]> = {};
  constructor(url: string) {
    this.url = url;
    sockets.push(this);
    setTimeout(() => { this.readyState = 1; this.#fire('open', {}); }, 5);
  }
  addEventListener(type: string, fn: (ev: any) => void) { (this.#l[type] ??= []).push(fn); }
  send(d: string) { timeline.push(`send ${d}`); }
  close() { this.readyState = 3; }
  receive(d: string) { this.#fire('message', { data: d }); }
  #fire(type: string, ev: any) { for (const fn of this.#l[type] ?? []) fn(ev); }
}

const now = Date.now();
const iso = (ms: number) => new Date(now + ms).toISOString();
const routes: Record<string, unknown> = {
  '/api/v1/events?limit=100': { events: [{ slug: 'btc-5m', event_type: 'RECURRING_PROPOSITION', state: 'ACTIVE', primary_category: { slug: 'crypto' } }] },
  '/api/v1/events/btc-5m': { markets: [{ condition_id: '0xc', slug: 'btc-1', state: 'ACTIVE', display: { reference_at: iso(-60_000), observe_at: iso(240_000), pyth_pro_symbol: 'Crypto.BTC/USD' }, outcomes: [{ index: 0, token_id: '7' }, { index: 1, token_id: '8' }] }] },
};
const fakeFetch = (async (u: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(u));
  timeline.push(`fetch ${url.pathname}${url.search}`);
  if (url.pathname === '/api/v1/prices/stream') {
    const body = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('data: {"parsed":[]}\n\n')); init?.signal?.addEventListener('abort', () => c.error(new Error('aborted'))); } });
    return new Response(body, { status: 200 });
  }
  const r = routes[url.pathname + url.search];
  return new Response(JSON.stringify(r ?? {}), { status: r ? 200 : 404 });
}) as typeof fetch;

const until = async (cond: () => boolean, ms = 3_000) => {
  for (const end = Date.now() + ms; !cond(); await new Promise((r) => setTimeout(r, 5))) if (Date.now() > end) throw new Error('timed out');
};

test('outgoing frames are logged before they are sent; incoming ones before the machine sees them', async () => {
  const logged: Event[] = [];
  const seen: number[] = [];
  let n = 0;
  const log = { append(e: EventInput): Event { const ev = { n: ++n, t: n, ...e } as Event; logged.push(ev); timeline.push(`log ${e.k} ${(e as { d?: string }).d ?? ''}`); return ev; } };
  const machine = {
    update(e: Event): Action[] {
      seen.push(e.n);
      timeline.push(`machine ${e.k} ${(e as { d?: string }).d ?? ''}`);
      return e.k === 'timer' ? [{ type: 'cancel', cid: `c${e.n}` }] : [];
    },
  };
  const cap = startCapture({ log, machine, base: 'https://venue.test', WebSocket: FakeWs as any, fetch: fakeFetch });
  try {
    await until(() => timeline.some((l) => l.startsWith('send {"op":"subscribe","channels"')));
    const agara = sockets.find((s) => s.url === 'wss://venue.test/trade/v1/market-stream')!;
    const bybit = sockets.find((s) => s.url.includes('bybit'))!;
    assert.ok(agara && bybit);

    const subFrame = JSON.stringify({ op: 'subscribe', channels: [{ name: 'orderbook', token_id: '7' }, { name: 'trades', condition_id: '0xc' }] });
    const iLog = timeline.indexOf(`log out ${subFrame}`), iSend = timeline.indexOf(`send ${subFrame}`);
    assert.ok(iLog >= 0 && iSend > iLog, 'subscribe logged before send');
    assert.ok(timeline.indexOf(`machine out ${subFrame}`) < iSend, 'machine saw the out frame before it left');
    const bySub = timeline.find((l) => l.startsWith('send {"op":"subscribe","args"'))!;
    assert.ok(timeline.indexOf(`log out ${bySub.slice(5)}`) < timeline.indexOf(bySub));

    const snap = '{"op":"update","channel":"orderbook","token_id":"7","sequence":1,"data":{"kind":"snapshot","bids":[[450,1]],"asks":[],"tick_size":10,"price_scale":1000,"size_scale":1000}}';
    agara.receive(snap);
    bybit.receive('{"topic":"orderbook.1.BTCUSDT","type":"delta"}');
    const iIn = timeline.indexOf(`log in ${snap}`);
    assert.ok(iIn >= 0 && timeline.indexOf(`machine in ${snap}`) > iIn, 'incoming logged before the machine');
    assert.equal((logged.find((e) => e.k === 'in' && e.d === snap) as Extract<Event, { k: 'in' }>).c, 'agara-mkt-0');

    // REST traffic: req logged before the fetch, res with the verbatim body
    const iReq = timeline.indexOf('log req ');
    assert.ok(iReq >= 0 && iReq < timeline.indexOf('fetch /api/v1/events?limit=100'));
    const res = logged.find((e) => e.k === 'res') as Extract<Event, { k: 'res' }>;
    assert.equal(res.d, JSON.stringify(routes['/api/v1/events?limit=100']));
    assert.ok(logged.some((e) => e.k === 'open' && e.c === 'pyth' && e.url.endsWith('symbols=Crypto.BTC%2FUSD')));

    await until(() => logged.some((e) => e.k === 'act'), 2_500); // the 1 s timer drives an action
    const timer = logged.find((e) => e.k === 'timer')!;
    const act = logged.find((e) => e.k === 'act') as Extract<Event, { k: 'act' }>;
    assert.deepEqual(act.a, { type: 'cancel', cid: `c${timer.n}` });
    assert.equal(act.n, timer.n + 1);
  } finally {
    await cap.stop();
  }
  // The machine saw every logged event, once, in log order.
  assert.deepEqual(seen, logged.map((e) => e.n));
  assert.ok(logged.some((e) => e.k === 'close' && e.c === 'agara-mkt-0' && e.why === 'client stop'));
  assert.doesNotMatch(JSON.stringify(logged), /authorization|api-key|bearer|cookie/i);
});
