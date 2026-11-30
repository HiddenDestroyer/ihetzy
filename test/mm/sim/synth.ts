// free signals: https://194-242-56-10.sslip.io/m/gh
// Synthetic recorded maker logs for the simulator tests: what a maker process (executor live) would have logged,
// including its own decisions and their consequences, which the simulator must strip.
import type { Event } from '../../../src/core/events.ts';
import type { MmMarket } from '../../../src/mm/types.ts';
import { acceptFrame, bookFrame, fairsDoc, makerDoc, marketsDoc, mkt, SUBSCRIBED, T0 } from '../helpers.ts';

export const M1 = mkt(1);

export const tradeFrame = (m: MmMarket, makerToken: string, takerSide: 'BUY' | 'SELL', price: number, size: number, seq = 1) =>
  JSON.stringify({ op: 'update', channel: 'trades', condition_id: m.id, sequence: seq, data: { kind: 'trade', fill_id: `t${seq}`, taker_token_id: makerToken, maker_token_id: makerToken, side: takerSide, price, size: Math.round(size * 1000), price_scale: 100, size_scale: 1000, settlement_mode: 'NORMAL' } });

export class LogBuilder {
  t: number;
  n = 0;
  readonly events: Event[] = [];
  seq = 0;
  constructor(t0 = T0) { this.t = t0; }
  push(e: Record<string, unknown>, t = this.t): this { this.events.push({ ...e, n: ++this.n, t } as Event); return this; }
  ctl(body: unknown, t = this.t): this { return this.push({ k: 'in', c: 'ctl', d: JSON.stringify(body) }, t); }
  book(m: MmMarket, bids: [number, number][], asks: [number, number][], kind: 'snapshot' | 'delta' = 'snapshot'): this { return this.push({ k: 'in', c: 'agara-mkt-0', d: bookFrame(m.yesToken, bids, asks, ++this.seq, kind) }); }
  timers(n: number, each?: (b: this, i: number) => void): this {
    for (let i = 0; i < n; i++) { this.t += 1000; this.push({ k: 'timer' }); each?.(this, i); }
    return this;
  }
  /** Boot, documents, discovery, a book, the account stream and the first REST read, as the live process logs them. */
  boot(o: { markets?: MmMarket[]; fair?: number; cash?: number; executor?: string; maker?: Record<string, unknown>; bids?: [number, number][]; asks?: [number, number][]; recorded?: { oid: string; token: string; side: 'BUY' | 'SELL'; price: number; remaining: number }[] } = {}): this {
    const ms = o.markets ?? [M1];
    this.push({ k: 'boot', v: 1, cfg: { mm: { profile: 'v2', executor: o.executor ?? 'live', shadow: o.executor === 'none', cidPrefix: 'rec.' } } });
    this.push({ k: 'act', a: { type: 'cancel_all', cid: 'rec.1', why: 'boot' } }); // the recorded process's own: stripped
    this.ctl({ op: 'cancel_all_done', cid: 'rec.1', ok: true });
    this.ctl({ op: 'doc', name: 'maker', body: makerDoc(o.maker) });
    this.ctl({ op: 'doc', name: 'fairs', body: fairsDoc(Object.fromEntries(ms.map((m) => [m.id, o.fair ?? 0.5]))) });
    this.ctl({ op: 'doc', name: 'markets', body: marketsDoc(ms) });
    this.ctl({ op: 'markets', reqT: this.t, markets: ms });
    for (const m of ms) this.book(m, o.bids ?? [[45, 50]], o.asks ?? [[55, 50]]);
    this.push({ k: 'in', c: 'agara-acct', d: SUBSCRIBED });
    this.t += 50;
    this.ctl({ op: 'account', reqT: this.t - 40, orders: o.recorded ?? [], positions: [], cash: o.cash ?? 1000 });
    for (const r of o.recorded ?? []) this.push({ k: 'in', c: 'agara-acct', d: acceptFrame(r.oid, r.token, r.side, r.price, r.remaining) });
    return this;
  }
}
