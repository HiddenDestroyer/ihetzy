// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
// The maker's plan (src/mm/plan.ts) and the make-before-break sequence the machine builds on it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { levelsToOrders } from '../../src/engine/orders.ts';
import { planMarket } from '../../src/mm/plan.ts';
import type { MmOrder } from '../../src/mm/types.ts';
import { Edge, mkt, T0 } from './helpers.ts';

const M = mkt(1);
const PO = { sideCap: 40, minShares: 10 };
const own = (cid: string, outcome: 'YES' | 'NO', side: 'BUY' | 'SELL', price: number, size: number, state: MmOrder['state'] = 'live'): MmOrder =>
  ({ cid, oid: `o-${cid}`, marketId: M.id, token: outcome === 'YES' ? M.yesToken : M.noToken, outcome, side, price, size, remaining: size, state, sentT: T0, placedAt: T0, tag: 't' });
const want = (levels: { side: 'bid' | 'ask'; price: number; size: number }[], pos?: Parameters<typeof levelsToOrders>[2]) => levelsToOrders(M, levels, pos);
const never = () => 0;

test('plan: an order already being cancelled is dying, not cancelled twice, and still blocks a crossing replacement', () => {
  // our ask at 45 (BUY NO 55) is being cancelled; the new bid at 46 would cross it, so it waits
  const p = planMarket(M, want([{ side: 'bid', price: 46, size: 10 }]), [own('a', 'NO', 'BUY', 55, 10, 'cancelling')], PO, never, T0);
  assert.deepEqual(p.cancel, []);
  assert.deepEqual(p.placeFirst, []);
  assert.deepEqual(p.placeAfter.map((o) => [o.side, o.price]), [['BUY', 46]]);
  // a dying order at the wanted key is never "kept": the wanted order is placed again
  const q = planMarket(M, want([{ side: 'bid', price: 40, size: 10 }]), [own('b', 'YES', 'BUY', 40, 10, 'cancelling')], PO, never, T0);
  assert.equal(q.placeFirst.length + q.placeAfter.length, 1);
  assert.deepEqual(q.cancel, []);
});

test('plan: a dying SELL still locks the shares; dying dollars count against the side cap', () => {
  const pos = { marketId: M.id, yes: 50, no: 0, costYes: 20, costNo: 0 };
  const p = planMarket(M, want([{ side: 'ask', price: 61, size: 50 }], pos), [own('s', 'YES', 'SELL', 60, 50, 'cancelling')], PO, never, T0);
  assert.deepEqual(p.placeFirst, []);
  assert.deepEqual(p.placeAfter.map((o) => [o.side, o.price, o.size]), [['SELL', 61, 50]]);
  // $38 of a dying bid leaves no room for a $39 replacement: only a minimum piece goes first
  const b = planMarket(M, want([{ side: 'bid', price: 39, size: 100 }]), [own('d', 'YES', 'BUY', 38, 100, 'cancelling')], PO, never, T0);
  assert.deepEqual(b.placeFirst.map((o) => o.size), [10]);
  assert.deepEqual(b.placeAfter.map((o) => o.size), [90]);
});

test('plan: pending placements count as resting; a rejected price waits out its cooldown', () => {
  const p = planMarket(M, want([{ side: 'bid', price: 40, size: 10 }]), [own('p', 'YES', 'BUY', 40, 10, 'pending')], PO, never, T0);
  assert.deepEqual([p.placeFirst.length, p.cancel.length, p.placeAfter.length], [0, 0, 0]);
  const until = (k: string) => (k === `${M.yesToken}|BUY|40` ? T0 + 30_000 : 0);
  assert.deepEqual(planMarket(M, want([{ side: 'bid', price: 40, size: 10 }]), [], PO, until, T0 + 29_999).placeFirst, []);
  assert.equal(planMarket(M, want([{ side: 'bid', price: 40, size: 10 }]), [], PO, until, T0 + 30_000).placeFirst.length, 1);
});

test('machine: make-before-break — new orders first, cancels once they rest, waiting orders once the cancels are confirmed', () => {
  const m = mkt(1, { lp: null });
  const edge = new Edge({ markets: [m], fairs: { [m.id]: 0.5 } });
  edge.boot();
  const before = edge.resting();
  assert.deepEqual(before, [`${m.yesToken}|BUY|48|10`, `${m.noToken}|BUY|48|10`]); // no LP: fair +/- 2, ladder rungs come with growth only
  edge.manual = true;
  // fair jumps to 0.60: the new bid (58) crosses our old ask (52), so it must wait; the new ask (62) can go first
  const i = edge.acts.length;
  edge.ctl({ op: 'doc', name: 'fairs', body: { fairs: { [m.id]: { probability: 0.6, asOf: new Date(T0 - 1000).toISOString(), effective_deadline: new Date(T0 + 86_400_000).toISOString() } } } });
  const first = edge.acts.slice(i).map((x) => x.a);
  assert.deepEqual(first.map((a) => a.type), ['place']);
  assert.equal((first[0] as any).price, 38); // BUY NO 38 = ask 62
  assert.equal(edge.waiting, 1);
  edge.step(); // placement reply -> the cancels go out
  const second = edge.acts.slice(i + 1).map((x) => x.a);
  assert.deepEqual(second.map((a) => a.type).sort(), ['cancel', 'cancel']);
  // while the cancels are unconfirmed nothing else happens, whatever is asked
  edge.timer(5000);
  assert.equal(edge.acts.slice(i + 3).filter((x) => x.a.type !== 'resync').length, 0);
  edge.step(); // cancels confirmed -> the market is re-planned at once under today's rules: the bid that waited goes
  const third = edge.acts.slice(i + 3).map((x) => x.a).filter((a) => a.type === 'place');
  // not the saved tail: the refresh during the wait turned growth on, so the re-plan may add rungs
  assert.ok(third.some((a) => (a as any).token === m.yesToken && (a as any).side === 'BUY' && (a as any).price === 58), JSON.stringify(third));
  edge.manual = false;
  edge.flush();
  assert.ok(edge.resting().some((x) => x.startsWith(`${m.yesToken}|BUY|58|`)) && edge.resting().some((x) => x.startsWith(`${m.noToken}|BUY|38|`)));
});
