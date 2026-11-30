// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
// With groupScenario on, the actual joint obligations of an exclusive event stay within groupCap + the ladder allowances through a healthy reprice.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Edge, mkt, fairsDoc, QUOTE } from './helpers.ts';
import { jointWorst } from '../../src/mm/group.ts';

const Q = { ...QUOTE, maxShares: 300, marketCap: 120, heldCap: 50, cashBuffer: 40, ladderLevels: 2, ladderStepTicks: 1, ladderShares: 10, ladderCap: 20, ladderBuyMultiple: 4 }; // illustrative
const GROUP = 150;
const ms = [0, 1].map(i => mkt('q4' + i, { groupId: 'ev', eventSlug: 'ev' }));
const limits = { totalHeldCap: 1000, realizedStop: 150, markSoft: 1000, groupCap: GROUP, groupScenario: 1 };
const book = (p: number) => ({ bids: [{ price: Math.max(1, Math.round(p * 100) - 1), size: 60 }], asks: [{ price: Math.min(99, Math.round(p * 100) + 2), size: 60 }], ts: 0 });

// Independently enumerate every current winner and the additional "none listed wins" scenario.
// Existing holdings lose basis minus the winning token's payout. An unfilled order can be skipped; only a
// positive incremental settlement loss is added. BUY loss = premium when its token loses; SELL loss = payout
// forgone minus proceeds when its token wins. No SELLs/holdings occur in the cap scenario, avoiding inventory-lock
// and basis assumptions. Both the venue map and all machine pending/live/cancelling obligations are reported.
function risk(e: Edge, source: 'venue' | 'obligations') {
  const orders = source === 'venue' ? [...e.orders.values()] : e.m.openOrders();
  const byMarket = ms.map(m => {
    const p = e.positions.get(m.id);
    const cost = (p?.costYes ?? 0) + (p?.costNo ?? 0);
    const sides = { no: cost - (p?.no ?? 0), yes: cost - (p?.yes ?? 0) };
    for (const o of orders) if (o.marketId === m.id) {
      const premium = o.remaining * o.price / m.priceScale;
      if (o.side === 'BUY') sides[o.outcome === 'YES' ? 'no' : 'yes'] += premium;
      else sides[o.outcome === 'YES' ? 'yes' : 'no'] += o.remaining - premium;
    }
    return sides;
  });
  const scenarios = [-1, ...ms.map((_, i) => i)].map(winner => byMarket.reduce((sum, x, i) => sum + (i === winner ? x.yes : x.no), 0));
  const worst = Math.max(0, ...scenarios);
  assert.ok(Math.abs(worst - jointWorst(byMarket, true)) < 1e-9);
  return { worst, scenarios, byMarket };
}
function cached(e: Edge) {
  return jointWorst(ms.map(m => (e.m as unknown as { grp: Map<string, { sides: { no: number; yes: number } }> }).grp.get(m.id)?.sides ?? { no: 0, yes: 0 }), true);
}
function fixture() {
  const initial = [.3, .7];
  const e = new Edge({ markets: ms, fairs: Object.fromEntries(ms.map((m, i) => [m.id, initial[i]!])), foreign: new Map(ms.map((m, i) => [m.id, book(initial[i]!)])), cash: 5000, maker: { limits, quote: Q } });
  e.boot();
  // As in the existing production helper: boot's first document is unflagged; this accepted reload establishes
  // exclusivity, then twelve ordinary one-second timers settle the fixture before the reprice.
  e.ctl({ op: 'doc', name: 'markets', body: { markets: ms.map(m => ({ condition_id: m.id, slug: m.slug, exclusive_group: true })) } });
  for (let i = 0; i < 12; i++) e.timer(1000);
  return e;
}
test('live exclusive obligations stay within groupCap 150 + the event ladder allowance 40 through a healthy FIFO replacement', () => {
  const e = fixture();
  const initial = risk(e, 'venue');
  assert.ok(initial.worst <= GROUP + ms.length * Q.ladderCap + 1e-9);
  assert.ok(cached(e) <= GROUP);
  e.manual = true;
  const next = [.1, .9]; // Coherent exclusivity both before and after: probabilities sum to exactly 1.
  for (let i = 0; i < ms.length; i++) e.foreign.set(ms[i]!.id, book(next[i]!));
  e.ctl({ op: 'doc', name: 'fairs', body: fairsDoc(Object.fromEntries(ms.map((m, i) => [m.id, next[i]!])) ) });
  for (const m of ms) e.snapshot(m.id);
  const trace: unknown[] = [];
  let peak = { risk: risk(e, 'venue'), obligations: risk(e, 'obligations'), cached: cached(e), coverage: e.m.coverage(), orders: [...e.orders.values()] };
  const observe = (stage: string) => {
    const x = { risk: risk(e, 'venue'), obligations: risk(e, 'obligations'), cached: cached(e), coverage: e.m.coverage(), orders: [...e.orders.values()] };
    trace.push({ stage, venue: x.risk.worst, obligations: x.obligations.worst, cached: x.cached, states: e.m.openOrders().map(o => ({ cid: o.cid, market: o.marketId, state: o.state })) });
    if (x.risk.worst > peak.risk.worst) peak = x;
  };
  // Execute the helper's ordinary FIFO queue. It checks each placement against the CURRENT foreign book,
  // refuses post-only crosses, updates real local venue orders, and emits the actual placed/cancelled replies.
  // No response is lost or delayed beyond this finite synchronous queue.
  for (let i = 0; i < 100 && e.waiting; i++) {
    e.step();
    for (const m of ms) {
      const os = [...e.orders.values()].filter(o => o.marketId === m.id);
      const bids = os.filter(o => (o.outcome === 'YES') === (o.side === 'BUY')).map(o => o.outcome === 'YES' ? o.price : 100 - o.price);
      const asks = os.filter(o => (o.outcome === 'YES') !== (o.side === 'BUY')).map(o => o.outcome === 'YES' ? o.price : 100 - o.price);
      assert.ok(Math.max(-Infinity, ...bids) < Math.min(Infinity, ...asks), 'own resting orders never cross');
    }
    observe(`FIFO-${i}`);
  }
  assert.ok(Math.abs(peak.obligations.worst - peak.risk.worst) < 1e-9);
  assert.ok(peak.cached <= GROUP);
  assert.equal(peak.coverage.twoSided, 2);
  assert.equal(e.positions.size, 0);
  assert.ok(peak.orders.every(o => o.side === 'BUY'));
  const ladderBound = GROUP + ms.length * Q.ladderCap;
  const extraMinBound = ms.length * 10; // Separate existing minimum-overlap policy; this scenario fits this looser bound.
  assert.ok(peak.risk.worst <= ladderBound + 1e-9, `safety: joint live obligations ${peak.risk.worst} must fit group + ladder allowance ${ladderBound}`);
  assert.ok(peak.risk.worst <= ladderBound + extraMinBound, 'do not claim a breach of the looser additional minimum-overlap bound');
});

test('control: a fully filled side waits for its replacement acknowledgement; the desired pair remains', () => {
  const e = fixture();
  e.manual = true;
  const bidOrders = [...e.orders.values()].filter(o => o.marketId === ms[0]!.id && o.side === 'BUY' && o.outcome === 'YES');
  assert.ok(bidOrders.length > 0);
  for (const o of bidOrders) if (e.orders.has(o.oid)) e.fill(o.oid);
  const coverage = e.m.coverage();
  assert.ok(coverage.oneSided.includes(ms[0]!.slug));
  assert.equal([...e.orders.values()].some(o => o.marketId === ms[0]!.id && o.side === 'BUY' && o.outcome === 'YES'), false);
  assert.ok((e.m.wanted.get(ms[0]!.id) ?? []).some(o => o.side === 'BUY' && o.outcome === 'YES'));
});
