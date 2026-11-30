// 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
// Test doubles for the maker's live process: a fake WebSocket constructor, a fake venue behind a fake `fetch`, a
// fake machine with the MakerMachine shape, and a temporary config / state / log layout. No real network.
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Event } from '../../../src/core/events.ts';
import { log } from '../../../src/log.ts';
import type { MakerLike, MmConfig } from '../../../src/mm/run.ts';
import type { CtlIn, MakerProfile, MmAction, MmMarket, MmOrder, Mode, Note } from '../../../src/mm/types.ts';

export const COND = '0x' + 'c1'.repeat(32);
export const YES = '1111';
export const NO = '2222';
export const PAT = 'agt_FAKEPAT_edge_test_0123456789abcdef';
export const KEY = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d'; // Hardhat/Anvil default account 1: a well-known public test key, never funded. gitleaks:allow
export const WALLET = '0x' + 'ab'.repeat(20);
export const ENV = { AGARA_VENUE: 'sandbox', AGARA_PAT: PAT, AGARA_PRIVATE_KEY: KEY, AGARA_DEPOSIT_WALLET: WALLET };

export const until = async (cond: () => boolean, ms = 4_000): Promise<void> => {
  for (const end = Date.now() + ms; !cond(); await new Promise((r) => setTimeout(r, 5))) if (Date.now() > end) throw new Error('timed out');
};

/** Operator log lines (src/log.ts) collected instead of printed. */
export const opLines: string[] = [];
log.setSink((l) => { opLines.push(l); });

// ---- WebSocket

export class FakeWs {
  static all: FakeWs[] = [];
  readyState = 0;
  url: string;
  sent: string[] = [];
  #l: Record<string, ((ev: any) => void)[]> = {};
  constructor(url: string) {
    this.url = url;
    FakeWs.all.push(this);
    setTimeout(() => { this.readyState = 1; this.#fire('open', {}); }, 2);
  }
  addEventListener(type: string, fn: (ev: any) => void) { (this.#l[type] ??= []).push(fn); }
  send(d: string) { this.sent.push(d); }
  close() { this.readyState = 3; }
  receive(d: string) { this.#fire('message', { data: d }); }
  #fire(type: string, ev: any) { for (const fn of this.#l[type] ?? []) fn(ev); }
}

// ---- venue behind fetch

export interface FakeVenue {
  fetch: typeof fetch;
  calls: { m: string; path: string; body?: string }[];
  signatures: string[];
  open: { internal_id: string; token_id: string; side: string; price_micro: string; remaining_size_micro: string; exchange: 'AGARA' }[];
  /** Open orders keep coming back after a cancel-all (an unconfirmed shutdown). */
  sticky: boolean;
  pnlTotal: string;
}

export function fakeVenue(): FakeVenue {
  const iso = (ms: number) => new Date(ms).toISOString();
  const far = Date.now() + 30 * 86_400_000;
  let oid = 0, seq = 10;
  const v: FakeVenue = { fetch: null as unknown as typeof fetch, calls: [], signatures: [], open: [], sticky: false, pnlTotal: '0.000000000000' };
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  v.fetch = (async (u: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(u instanceof Request ? u.url : u));
    const m = (init?.method ?? 'GET').toUpperCase(), path = url.pathname;
    const body = typeof init?.body === 'string' ? init.body : undefined;
    v.calls.push({ m, path, body });
    if (m === 'GET' && path === '/api/v1/markets') {
      return json({ markets: [{
        id: 'mkt-1', condition_id: COND, question: 'Will it?', is_accepting_orders: true, neg_risk_id: null,
        outcomes: [{ index: 0, token_id: YES, label: 'Yes' }, { index: 1, token_id: NO, label: 'No' }],
        engine_config: { tick_size: 1, price_scale: 100, size_scale: 100, min_price: 1, max_price: 99 },
        end_time: iso(far), event: { id: 'e', slug: 'ev', title: 'Ev', end_time: iso(far) }, display: { observe_at: iso(far) },
      }], pagination: { next_cursor: null } });
    }
    if (m === 'GET' && path === '/trade/v1/lp-incentives') return json({ error: 'not here' }, 404);
    if (m === 'GET' && path === '/trade/v1/portfolio/pnl/realized') {
      const z = '0.000000000000';
      return json({ currency: 'USDC', amountScale: 12, timezone: 'UTC', throughEvent: { shardId: 1, eventSeq: String(++seq) },
        totals: { allTime: { sales: v.pnlTotal, directMerges: z, redemptions: z, total: v.pnlTotal } },
        coverageStartedAt: '2026-10-01T00:00:00Z', reportingStartedAt: '2026-10-01T00:00:00Z', asOf: iso(Date.now()), pendingOperations: 0 });
    }
    if (m === 'POST' && path === '/trade/v1/portfolio/open-orders/list') return json({ orders: v.open, pagination: { next_cursor: null } });
    if (m === 'POST' && path === '/trade/v1/portfolio/positions/list') return json({ positions: [] });
    if (m === 'GET' && path === '/trade/v1/portfolio/summary') return json({ summaries: [{ exchange: 'AGARA', cash_balance_micro: '200000000' }] });
    if (m === 'POST' && path === '/order/v1/orders/signed/batch') {
      const orders = JSON.parse(body!).orders as { signature: string; token_id?: string; side?: string }[];
      for (const o of orders) v.signatures.push(o.signature);
      const results = orders.map((o, index) => {
        const id = `oid-${++oid}`;
        v.open.push({ internal_id: id, token_id: String(o.token_id ?? YES), side: String(o.side ?? 'BUY'), price_micro: '400000', remaining_size_micro: '10000000', exchange: 'AGARA' });
        return { index, outcome: 'accepted', order_id: id, status: 'OPEN' };
      });
      return json({ results });
    }
    if (m === 'DELETE' && path.startsWith('/order/v1/orders/')) {
      const id = path.split('/').pop()!;
      v.open = v.open.filter((o) => o.internal_id !== id);
      return json({ status: 'CANCELLED', order_id: id });
    }
    if (m === 'POST' && path === '/order/v1/orders/cancel-all') {
      const n = v.open.length;
      if (!v.sticky) v.open = [];
      return json({ status: 'COMPLETED', cancelled_count: n });
    }
    return json({ error: 'no route' }, 404);
  }) as typeof fetch;
  return v;
}

// ---- layout

export function layout(cfg: Partial<MmConfig> = {}): { dir: string; configDir: string; cfg: MmConfig } {
  const dir = mkdtempSync(join(tmpdir(), 'mm-edge-'));
  const configDir = join(dir, 'config');
  mkdirSync(configDir);
  writeFileSync(join(configDir, 'maker.json'), JSON.stringify({ refreshMs: 1000, resyncMs: 600000, discoveryMs: 600000, limits: { realizedStop: 150 } }));
  writeFileSync(join(configDir, 'fairs.json'), JSON.stringify({ fairs: { a: 1 } }));
  writeFileSync(join(configDir, 'markets.json'), JSON.stringify({ markets: [{ condition_id: COND, slug: 'will-it', event_slug: 'ev', family: 'economics_binary', yes_token_id: YES, no_token_id: NO }] }));
  return {
    dir, configDir,
    cfg: { profile: 'fake', executor: 'none', venue: 'sandbox', logDir: join(dir, 'log'), stateDir: join(dir, 'state'), configDir, killEveryMs: 20, docEveryMs: 30, restLagMs: 30, stopConfirmGapMs: 10, shutdownTimeoutMs: 2000, ...cfg },
  };
}

export const PROFILE: MakerProfile = { name: 'fake', quoters: [], fairs: { fair: () => null } };

// ---- machine

/**
 * A deterministic stand-in for src/mm/machine.ts MakerMachine. It reads only events. It subscribes to the YES token of
 * every discovered market, and acts on test commands sent on ctl ({op:'test_place'|'test_cancel'|'test_cancel_all'|
 * 'test_resync'|'test_halt'}), on `placed` / `cancelled` results and on `kill` (cancel_all, then halted).
 */
export class FakeMachine implements MakerLike {
  halted: string | null = null;
  /** As MakerState: the mode and the per-market reads of the live process's last placement check (every discovered
   * market is managed, its book known, a 60 s quote cutoff; tests may override them). */
  st: { mode: Mode; market(id: string): MmMarket | undefined; book(id: string): unknown; doc(name: string): unknown } = {
    mode: 'normal',
    market: (id) => this.#markets.find((m) => m.id === id),
    book: () => ({ bids: [], asks: [], ts: 0 }),
    doc: (name) => (name === 'maker' ? { quoteCutoffMs: 60_000 } : undefined),
  };
  /** As MakerMachine: account blindness and the P&L guard (tests set them directly). */
  blind = false;
  guard: 'ok' | 'minimum_only' | 'hold' = 'ok';
  readonly cfg: { cidPrefix: string; shadow: boolean; latched: string | null };
  seen: Event[] = [];
  results: CtlIn[] = [];
  #notes: Note[] = [];
  #markets: MmMarket[] = [];
  #orders = new Map<string, MmOrder>();
  #n = 0;

  constructor(_p: MakerProfile, cfg: { cidPrefix: string; shadow: boolean; latched: string | null }) { this.cfg = cfg; }

  update(e: Event): MmAction[] {
    this.seen.push(e);
    // as the real machine: a clean slate on the boot event (shadow adopts instead)
    if (e.k === 'boot' && !this.cfg.shadow) return [{ type: 'cancel_all', cid: `${this.cfg.cidPrefix}boot`, why: 'boot' }];
    if (e.k !== 'in' || e.c !== 'ctl') return [];
    const c = JSON.parse(e.d) as CtlIn | { op: string; [k: string]: any };
    const cid = () => `${this.cfg.cidPrefix}${++this.#n}`;
    switch (c.op) {
      case 'markets': this.#markets = (c as any).markets; this.#notes.push({ level: 'info', event: 'markets_seen', fields: { n: this.#markets.length } }); return [];
      case 'placed': case 'cancelled': case 'cancel_all_done': case 'refused':
        this.results.push(c as CtlIn);
        if (c.op === 'placed') for (const r of (c as any).results) { const o = this.#orders.get(r.cid); if (o && r.ok) { o.oid = r.oid; o.state = 'live'; } else this.#orders.delete(r.cid); }
        if (c.op === 'cancelled') for (const r of (c as any).results) if (r.gone) this.#orders.delete(r.cid);
        return [];
      case 'kill':
        if (this.halted) return [];
        this.halted = 'kill';
        return [{ type: 'cancel_all', cid: cid(), why: String((c as any).why) }];
      case 'test_place': {
        const m = this.#markets[0];
        if (!m || this.halted) return [];
        const a: MmAction = { type: 'place', cid: cid(), market: m.id, token: (c as any).token ?? m.yesToken, side: (c as any).side ?? 'BUY', price: (c as any).price ?? 40, size: 10, tif: 'GTC', postOnly: true, tag: 'test' };
        this.#orders.set(a.cid, { cid: a.cid, marketId: m.id, token: a.token, outcome: a.token === m.yesToken ? 'YES' : 'NO', side: a.side, price: a.price, size: 10, remaining: 10, state: 'pending', sentT: e.t, placedAt: e.t, tag: 'test' });
        return [a];
      }
      case 'test_cancel': return [{ type: 'cancel', cid: (c as any).cid }];
      case 'test_cancel_all': return [{ type: 'cancel_all', cid: cid(), why: 'test' }];
      case 'test_resync': return [{ type: 'resync', cid: cid(), why: 'test' }];
      case 'test_halt': this.halted = String((c as any).why); return [];
      default: return [];
    }
  }

  drainNotes(): Note[] { const n = this.#notes; this.#notes = []; return n; }
  subscriptions(): string[] { return this.#markets.map((m) => m.yesToken); }
  coverage() { return { markets: this.#markets.length, twoSided: 0, oneSided: [], dark: this.#markets.map((m) => m.slug), orders: this.#orders.size }; }
  openOrders(): MmOrder[] { return [...this.#orders.values()]; }
}

export const fakeMachine = (p: MakerProfile, cfg: { cidPrefix: string; shadow: boolean; latched: string | null }) => new FakeMachine(p, cfg);

/** Parse the ctl events of a list of logged events. */
export const ctls = (events: Event[]): any[] => events.filter((e): e is Extract<Event, { k: 'in' }> => e.k === 'in' && e.c === 'ctl').map((e) => JSON.parse(e.d));
