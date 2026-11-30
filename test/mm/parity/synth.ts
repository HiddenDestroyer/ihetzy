// Synthetic shadow logs for the parity tests: the "live bot" (the account's orders the machine adopts) rests a given
// order set, optionally replaced at given seconds; REST resyncs every 20 s; a timer every second.
import assert from 'node:assert/strict';
import type { Event } from '../../../src/core/events.ts';
import { buildMaker } from '../../../src/core/machines/maker.ts';
import type { Book } from '../../../src/engine/types.ts';
import type { MmMarket } from '../../../src/mm/types.ts';
import { acceptFrame, bookFrame, cancelFrame, fairsDoc, fullBook, makerDoc, marketsDoc, mkt, SUBSCRIBED, T0 } from '../helpers.ts';
import type { VOrder } from '../helpers.ts';

export const M = mkt(1);
export const FOREIGN: Book = { bids: [{ price: 45, size: 50 }], asks: [{ price: 55, size: 50 }], ts: 0 };

/** A shadow log: the live bot's orders `live` from the start; `changes[s]` replaces them at second s. */
export function shadowLog(live: VOrder[], secs = 60, changes: Record<number, VOrder[]> = {}, m: MmMarket = M): Event[] {
  const ev: Event[] = [];
  let n = 0, t = T0, seq = 0;
  const push = (e: Record<string, unknown>) => ev.push({ ...e, n: ++n, t } as Event);
  const ctl = (b: unknown) => push({ k: 'in', c: 'ctl', d: JSON.stringify(b) });
  const book = (os: VOrder[]) => {
    const b = fullBook(m, FOREIGN, os);
    push({ k: 'in', c: 'agara-mkt-0', d: bookFrame(m.yesToken, b.bids.map((l) => [l.price, l.size]), b.asks.map((l) => [l.price, l.size]), ++seq) });
  };
  push({ k: 'boot', v: 1, cfg: { mm: { profile: 'v2', executor: 'none', shadow: true, cidPrefix: 'sh.' } } });
  ctl({ op: 'doc', name: 'maker', body: makerDoc() });
  ctl({ op: 'doc', name: 'fairs', body: fairsDoc({ [m.id]: 0.5 }) });
  ctl({ op: 'doc', name: 'markets', body: marketsDoc([m]) });
  ctl({ op: 'markets', reqT: t, markets: [m] });
  book(live);
  push({ k: 'in', c: 'agara-acct', d: SUBSCRIBED });
  t += 50;
  ctl({ op: 'account', reqT: t - 40, orders: live.map((o) => ({ oid: o.oid, token: o.token, side: o.side, price: o.price, remaining: o.remaining })), positions: [], cash: 1000 });
  let cur = live;
  for (let s = 1; s <= secs; s++) {
    t = T0 + 50 + s * 1000;
    const next = changes[s];
    if (next) {
      t -= 400; // the live bot replaces between two timers
      const keep = new Set(next.map((o) => o.oid));
      for (const o of next) if (!cur.some((x) => x.oid === o.oid)) push({ k: 'in', c: 'agara-acct', d: acceptFrame(o.oid, o.token, o.side, o.price, o.remaining) });
      for (const o of cur) if (!keep.has(o.oid)) push({ k: 'in', c: 'agara-acct', d: cancelFrame(o.oid, o.token, o.side, o.price, 'USER_CANCEL') });
      cur = next;
      book(cur);
      t += 400;
    }
    push({ k: 'timer' });
    if (s % 20 === 0) ctl({ op: 'account', reqT: t, orders: cur.map((o) => ({ oid: o.oid, token: o.token, side: o.side, price: o.price, remaining: o.remaining })), positions: [], cash: 1000 }); // the machine's periodic resync
  }
  return ev;
}

/** What the machine wants with nobody resting: the "live bot" that matches it exactly. */
export function wanted(): VOrder[] {
  const mm = buildMaker({ mm: { profile: 'v2', cidPrefix: 'x', shadow: true } });
  for (const e of shadowLog([], 5)) mm.update(e);
  const w = mm.wanted.get(M.id);
  assert.ok(w && w.length >= 2, 'the machine quotes the test market');
  return w.map((o, i) => ({ oid: `L${i}`, marketId: M.id, token: o.token, outcome: o.outcome, side: o.side, price: o.price, size: o.size, remaining: o.size }));
}
export const yesBid = (o: VOrder) => (o.outcome === 'YES') === (o.side === 'BUY');
export const best = (os: VOrder[], bid: boolean) => os.filter((o) => yesBid(o) === bid).sort((a, b) => (bid ? 1 : -1) * ((b.outcome === 'YES' ? b.price : 100 - b.price) - (a.outcome === 'YES' ? a.price : 100 - a.price)))[0]!;

