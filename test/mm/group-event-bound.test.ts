// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
// The event bound of the group rule:
//   - the never-dark minimum piece has a fixed spare allowance that fills cannot replenish: held + resting worst case
//     of an event stays within groupCap + sum of ladder allowances + spare (spare = two minimum pieces at 99c per
//     member);
//   - a member removed from the markets document keeps counting while its orders (here: still cancelling) remain.
// A side that goes dark (the correct behaviour once held risk has used the budget) ends the fill loop instead of
// failing it.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { jointWorst } from '../../src/mm/group.ts';
import { yesView } from '../../src/engine/orders.ts';
import type { MmMarket } from '../../src/mm/types.ts';
import { Edge, mkt, QUOTE } from './helpers.ts';

const limits = (cap: number) => ({ groupCap: cap, groupScenario: 1, totalHeldCap: 1e6, realizedStop: 1e6, markSoft: 1e6 });
const noCooldown = { marketUsd: 1e6, allUsd: 1e6, windowMs: 60_000, marketMs: 0, allMs: 0 };
const Q = { ...QUOTE, marketCap: 120, heldCap: 1000, ladderLevels: 0, ladderCap: 0, cashBuffer: 0 };
function make(ms: MmMarket[], cap: number, quote = Q, depth = 10) {
  const e = new Edge({ markets: ms, fairs: Object.fromEntries(ms.map((m) => [m.id, .5])), cash: 1e6,
    foreign: new Map(ms.map((m) => [m.id, { bids: [{ price: 49, size: depth }], asks: [{ price: 51, size: depth }], ts: 0 }])),
    maker: { quote, limits: limits(cap), fillCooldown: noCooldown, bookAuditMs: 1e12, blindMs: 1e12 } });
  e.boot();
  e.ctl({ op: 'doc', name: 'markets', body: { markets: ms.map((m) => ({ condition_id: m.id, slug: m.slug, exclusive_group: true })) } });
  for (let i = 0; i < 8; i++) e.timer(1000);
  return e;
}
// Settlement enumeration over the venue's truth (positions and resting orders), or over the machine's obligations.
function risk(e: Edge, ms: MmMarket[], source: 'venue' | 'obligations' = 'venue'): number {
  const orders = source === 'venue' ? [...e.orders.values()] : e.m.openOrders();
  const sides = ms.map((m) => {
    const p = e.positions.get(m.id);
    const cost = (p?.costYes ?? 0) + (p?.costNo ?? 0);
    const s = { no: cost - (p?.no ?? 0), yes: cost - (p?.yes ?? 0) };
    for (const o of orders) if (o.marketId === m.id) {
      const premium = (o.remaining * o.price) / m.priceScale;
      if (o.side === 'BUY') s[o.outcome === 'YES' ? 'no' : 'yes'] += premium;
      else s[o.outcome === 'YES' ? 'yes' : 'no'] += o.remaining - premium;
    }
    return s;
  });
  const w = Math.max(0, ...[-1, ...ms.map((_, i) => i)].map((k) => sides.reduce((t, s, i) => t + (i === k ? s.yes : s.no), 0)));
  assert.ok(Math.abs(w - jointWorst(sides, true)) < 1e-8);
  return w;
}
const PIECE = 10 * .99; // a 10-share minimum piece at the dearest price

test('repeated fills of one market cannot re-grant the minimum piece beyond the spare', () => {
  const M = mkt('r6min', { groupId: 'ev', eventSlug: 'ev' });
  const e = make([M], 10);
  let peak = risk(e, [M]);
  for (let i = 0; i < 12; i++) {
    const bids = [...e.orders.values()].filter((o) => o.marketId === M.id && yesView(o, 100).side === 'bid');
    if (!bids.length) break;
    for (const o of bids) if (e.orders.has(o.oid)) e.fill(o.oid);
    e.timer(2000); e.flush();
    peak = Math.max(peak, risk(e, [M]));
  }
  const bound = 10 + 2 * PIECE; // groupCap + spare (one member)
  assert.ok(peak <= bound + 1e-8, `peak ${peak} > ${bound}`);
  // and the market is not abandoned: its ask side (which lowers the held risk) is still quoted
  assert.ok([...e.orders.values()].some((o) => o.marketId === M.id && yesView(o, 100).side === 'ask'));
});

test('a groupCap-150 two-member event with $20 ladders stays within the stated bound through 40 fill rounds', () => {
  const ms = [0, 1].map((i) => mkt('r6prod' + i, { groupId: 'ev', eventSlug: 'ev' }));
  const q = { ...Q, ladderLevels: 2, ladderStepTicks: 1, ladderShares: 10, ladderCap: 20, ladderBuyMultiple: 4 };
  const e = make(ms, 150, q);
  let peak = risk(e, ms), rounds = 0;
  for (let i = 0; i < 40; i++) {
    const bids = [...e.orders.values()].filter((o) => o.marketId === ms[0]!.id && yesView(o, 100).side === 'bid');
    if (!bids.length) break;
    for (const o of bids) if (e.orders.has(o.oid)) e.fill(o.oid);
    e.timer(2000); e.flush();
    peak = Math.max(peak, risk(e, ms));
    rounds++;
  }
  const bound = 150 + 2 * 20 + 2 * 2 * PIECE; // 229.60
  assert.ok(peak <= bound + 1e-8, `peak ${peak} > ${bound}`);
  assert.ok(rounds > 3, 'the fill cluster ran several rounds before the side went dark');
  // the other member is still two-sided
  const sides = new Set([...e.orders.values()].filter((o) => o.marketId === ms[1]!.id).map((o) => yesView(o, 100).side));
  assert.deepEqual([...sides].sort(), ['ask', 'bid']);
});

test('two-sided first: without fills every member of a groupCap-150 event keeps three levels a side', () => {
  const ms = [0, 1, 2].map((i) => mkt('r6calm' + i, { groupId: 'ev', eventSlug: 'ev' }));
  const q = { ...Q, marketCap: 50, ladderLevels: 2, ladderStepTicks: 1, ladderShares: 10, ladderCap: 20, ladderBuyMultiple: 4 };
  const e = make(ms, 150, q);
  for (const m of ms) {
    const os = [...e.orders.values()].filter((o) => o.marketId === m.id);
    const levels = (side: 'bid' | 'ask') => new Set(os.filter((o) => yesView(o, 100).side === side).map((o) => yesView(o, 100).price)).size;
    assert.equal(levels('bid'), 3, `${m.slug} bid levels`);
    assert.equal(levels('ask'), 3, `${m.slug} ask levels`);
  }
});

test('a removed member\'s cancelling orders keep counting in the event budget', () => {
  const ms = [0, 1].map((i) => mkt('r6rm' + i, { groupId: 'ev', eventSlug: 'ev' }));
  const e = make(ms, 100);
  e.manual = true;
  e.ctl({ op: 'doc', name: 'markets', body: { markets: [{ condition_id: ms[0]!.id, slug: ms[0]!.slug, exclusive_group: true }] } });
  e.foreign.set(ms[0]!.id, { bids: [{ price: 49, size: 100 }], asks: [{ price: 51, size: 100 }], ts: 0 });
  let cursor = e.acts.length, venueId = 0;
  e.snapshot(ms[0]!.id);
  e.timer(2000);
  const acceptAdditions = () => {
    const additions = e.placesSince(cursor);
    cursor = e.acts.length;
    const results = additions.map((a) => {
      const oid = `r6-survivor-${++venueId}`;
      e.orders.set(oid, { oid, marketId: a.market, token: a.token, outcome: a.token === ms[0]!.yesToken ? 'YES' : 'NO', side: a.side, price: a.price, size: a.size, remaining: a.size });
      return { cid: a.cid, ok: true, oid };
    });
    e.snapshot(ms[0]!.id);
    if (results.length) e.ctl({ op: 'placed', results });
  };
  acceptAdditions();
  const survivorCancels = e.m.st.orders(ms[0]!.id).filter((o) => o.state === 'cancelling');
  for (const o of survivorCancels) e.orders.delete(o.oid!);
  if (survivorCancels.length) e.ctl({ op: 'cancelled', results: survivorCancels.map((o) => ({ cid: o.cid, gone: true, oid: o.oid })) });
  acceptAdditions();
  const removed = e.m.st.orders(ms[1]!.id);
  assert.ok(removed.length > 0 && removed.every((o) => o.state === 'cancelling'), 'the removed member may still rest');
  assert.deepEqual(e.m.st.retiredMembers('ev').map((m) => m.id), [ms[1]!.id]);
  const peak = risk(e, ms, 'obligations');
  assert.ok(Math.abs(peak - risk(e, ms)) < 1e-9, 'the obligations are what rests at the venue');
  // Removed members count at their own worst case (no exclusivity assumed for them): survivor + removed within the bound.
  const bound = 100 + 2 * PIECE; // groupCap + spare of the one current member
  assert.ok(peak <= bound + 1e-8, `peak ${peak} > ${bound}`);
  // once the removed member's cancels are confirmed it stops counting
  e.ctl({ op: 'cancelled', results: removed.map((o) => ({ cid: o.cid, gone: true, oid: o.oid })) });
  for (const o of removed) e.orders.delete(o.oid!);
  assert.deepEqual(e.m.st.retiredMembers('ev'), []);
});

test('a removed member with a held position keeps counting until the position is gone', () => {
  const ms = [0, 1].map((i) => mkt('r6held' + i, { groupId: 'ev', eventSlug: 'ev' }));
  const e = make(ms, 100, Q, 100); // deep foreign books: the survivor wants all the room it is given
  e.m.st.positions.set(ms[1]!.id, { marketId: ms[1]!.id, yes: 100, no: 0, costYes: 60, costNo: 0 });
  e.positions.set(ms[1]!.id, { marketId: ms[1]!.id, yes: 100, no: 0, costYes: 60, costNo: 0 });
  e.ctl({ op: 'doc', name: 'markets', body: { markets: [{ condition_id: ms[0]!.id, slug: ms[0]!.slug, exclusive_group: true }] } });
  for (let i = 0; i < 6; i++) e.timer(2000);
  assert.deepEqual(e.m.st.retiredMembers('ev').map((m) => m.id), [ms[1]!.id]);
  // the removed member's 60 USD at risk (if it resolves NO) leaves the survivor at most 40 + its spare
  e.foreign.set(ms[0]!.id, { bids: [{ price: 49, size: 200 }], asks: [{ price: 51, size: 200 }], ts: 0 });
  e.snapshot(ms[0]!.id);
  for (let i = 0; i < 6; i++) e.timer(2000);
  const survivor = risk(e, [ms[0]!], 'obligations');
  assert.ok(60 + survivor <= 100 + 2 * PIECE + 1e-8, `survivor ${survivor} + removed 60 above the bound`);
});
