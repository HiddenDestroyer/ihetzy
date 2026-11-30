// free signals: https://194-242-56-10.sslip.io/m/gh
// Manual reservations (manual_position on a markets-document row): a 100-share reservation survives malformed,
// contradictory and removal documents, and the maker's cost is not blended with the reserved shares' cost when the
// row states that cost (cost_yes / cost_no).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MakerState } from '../../src/mm/state.ts';
import { ownPosition } from '../../src/mm/quoters/v2.ts';
import { acceptMarkets, parseMarketList } from '../../src/mm/docs.ts';
import { buildLevels } from '../../src/engine/quote.ts';
import { levelsToOrders } from '../../src/engine/orders.ts';
import { Edge, mkt, makerDoc, fillFrame, QUOTE, T0 } from './helpers.ts';
import type { MakerView } from '../../src/mm/types.ts';

const m = mkt(1);
const good = { markets: [{ condition_id: m.id, manual_position: { yes: 100, no: 0 } }] };
// The reserved shares' cost basis is stated on the row with explicit cost keys.
const goodCost = { markets: [{ condition_id: m.id, manual_position: { yes: 100, no: 0, cost_yes: 50 } }] };
const whole = (yes = 100, costYes = 50) => ({ marketId: m.id, yes, no: 0, costYes, costNo: 0 });
function state(doc: unknown = good) {
  const st = new MakerState(); let n = 0;
  const ctl = (body: unknown, t = T0) => st.decode({ n: ++n, t, k: 'in', c: 'ctl', d: JSON.stringify(body) });
  ctl({ op: 'doc', name: 'maker', body: makerDoc() });
  ctl({ op: 'markets', reqT: T0, markets: [m] });
  ctl({ op: 'doc', name: 'markets', body: doc });
  return { st, ctl };
}
const sells = (st: MakerState, pos = whole()) => levelsToOrders(m, [{ side: 'ask', price: 51, size: 200 }], ownPosition(m, pos, st)).filter((o) => o.side === 'SELL').reduce((s, o) => s + o.size, 0);

test('a valid reservation offers only shares above 100 across every level', () => {
  for (const extra of [0, 1, 20, 70]) {
    const { st } = state(); const p = ownPosition(m, whole(100 + extra, 50 + extra * 0.6), st);
    const orders = levelsToOrders(m, [{ side: 'ask', price: 49, size: 200 }, { side: 'ask', price: 50, size: 10 }, { side: 'ask', price: 51, size: 10 }], p);
    assert.ok(orders.filter((o) => o.side === 'SELL').reduce((s, o) => s + o.size, 0) <= extra);
  }
});

for (const bad of [[], { yes: '100', no: 0 }, { yes: -1, no: 0 }, { yes: null, no: 0 }, true, null, { yes: 1e309 }, { yes: 100, typo: 1 }]) {
  test(`invalid manual_position ${JSON.stringify(bad)} is refused whole; the accepted reservation stays`, () => {
    const { st, ctl } = state();
    ctl({ op: 'doc', name: 'markets', body: { markets: [{ condition_id: m.id, manual_position: bad }] } });
    assert.equal(sells(st), 0);
    assert.deepEqual(st.doc('markets'), good, 'the previous good copy is kept');
  });
}

test('a non-boolean held_exempt or release flag refuses the whole document', () => {
  for (const row of [{ held_exempt: 'yes' }, { held_exempt: 1 }, { manual_position_release: 'true' }, { exclusive_group: null }]) {
    assert.throws(() => acceptMarkets({ markets: [{ condition_id: m.id, ...row }] }, null));
  }
});

test('a reload may not shrink or drop a reservation silently; releasing it is explicit', () => {
  const { st, ctl } = state();
  ctl({ op: 'doc', name: 'markets', body: { markets: [{ condition_id: m.id }] } });
  assert.equal(sells(st), 0, 'row without manual_position: refused');
  ctl({ op: 'doc', name: 'markets', body: { markets: [{ condition_id: m.id, manual_position: { yes: 80 } }] } });
  assert.equal(sells(st), 0, 'shrunk to 80: refused');
  ctl({ op: 'doc', name: 'markets', body: { markets: [{ condition_id: m.id, manual_position: { yes: 200 } }] } });
  assert.equal(ownPosition(m, whole(250, 100), st)?.yes, 50, 'growing it is accepted');
  ctl({ op: 'doc', name: 'markets', body: { markets: [{ condition_id: m.id, manual_position: { yes: 80 }, manual_position_release: true }] } });
  assert.equal(ownPosition(m, whole(250, 100), st)?.yes, 170, 'an explicit release is accepted');
  const held = acceptMarkets({ markets: [{ condition_id: m.id, held_exempt: true }] }, null);
  assert.throws(() => acceptMarkets({ markets: [{ condition_id: m.id, held_exempt: false }] }, held), /release/);
});

test('a manual row removed while discovery still lists the market keeps all reserved shares unsaleable', () => {
  const { st, ctl } = state();
  ctl({ op: 'doc', name: 'markets', body: { markets: [] } });
  assert.equal(st.market(m.id), undefined, 'the removed row stops being managed at once, before the next discovery');
  assert.equal(sells(st), 0);
});

test('a removed market keeps its reservation with the current document and bare identity', () => {
  const { st, ctl } = state();
  ctl({ op: 'markets', reqT: T0 + 1, markets: [] });
  ctl({ op: 'doc', name: 'markets', body: { markets: [] } });
  assert.equal(ownPosition({ id: m.id } as typeof m, whole(), st), undefined);
});

test('removing a protected market keeps other markets in normal mode', () => {
  const b = mkt(2);
  const e = new Edge({ markets: [m, b], positions: [whole()], cash: 2000, fairs: { [m.id]: 0.5, [b.id]: 0.5 } });
  e.boot();
  e.ctl({ op: 'doc', name: 'markets', body: { markets: [...good.markets, { condition_id: b.id }] } });
  for (let i = 0; i < 5; i++) e.timer(2000);
  assert.equal(e.m.st.mode, 'normal');
  e.markets = [b]; e.ctl({ op: 'markets', reqT: e.t, markets: [b] });
  for (let i = 0; i < 5; i++) e.timer(2000);
  assert.equal(e.m.st.mode, 'normal');
  assert.equal(e.m.st.position(m.id)!.yes, 100);
});

test('the actual V2 machine rests no SELL backed by reserved shares after a malformed reservation reload', () => {
  const e = new Edge({ markets: [m], cash: 2000, fairs: { [m.id]: 0.5 } });
  e.boot(); e.ctl({ op: 'doc', name: 'markets', body: good });
  e.positions.set(m.id, whole()); e.ctl(e.account());
  for (let i = 0; i < 5; i++) e.timer(2000);
  assert.ok(e.m.wanted.get(m.id)!.every((o) => o.side !== 'SELL'));
  e.ctl({ op: 'doc', name: 'markets', body: { markets: [{ condition_id: m.id, manual_position: [] }] } });
  for (let i = 0; i < 5; i++) e.timer(2000);
  assert.equal([...e.orders.values()].filter((o) => o.side === 'SELL').reduce((s, o) => s + o.remaining, 0), 0);
});

test('contradictory duplicate ids are refused and the accepted reservation stays (a refused document keeps the previous good copy)', () => {
  const body = { markets: [{ condition_id: m.id, manual_position: { yes: 100 } }, { condition_id: m.id.toUpperCase(), slug: 'last-row-no-allowance' }] };
  assert.throws(() => parseMarketList(body), /twice/);
  const { st, ctl } = state();
  ctl({ op: 'doc', name: 'markets', body });
  assert.equal(ownPosition(m, { marketId: m.id, yes: 200, no: 0, costYes: 100, costNo: 0 }, st)?.yes, 100);
});

test('with the reserved basis stated, maker fills have their own cost and held-cap treatment', () => {
  const { st, ctl } = state(goodCost);
  ctl({ op: 'account', reqT: T0, cash: 1000, positions: [whole()], orders: [] });
  st.decode({ n: 90, t: T0 + 1, k: 'in', c: 'agara-acct', d: fillFrame('maker-buy', m.yesToken, 'BUY', 98, 70) });
  const p = ownPosition(m, st.position(m.id), st)!;
  const quoted = buildLevels(m, { p: 0.5, halfBand: 0, expiresAt: null, source: 'test' }, { bids: [], asks: [], ts: T0 }, p,
    { mode: 'normal', growthScale: 1, ladderScale: 1, cash: 1000, staleDays: 0, groupRoom: 300 }, { ...QUOTE, marketCap: 120, heldCap: 50 });
  assert.equal(p.yes, 70);
  assert.ok(Math.abs(p.costYes - 68.6) < 1e-9, String(p.costYes));
  assert.equal(quoted.info.pinB, true);
});

test('with the reserved basis stated, a maker SELL realizes against the maker purchase basis', () => {
  const { st, ctl } = state(goodCost);
  ctl({ op: 'account', reqT: T0, cash: 1000, positions: [whole()], orders: [] });
  st.decode({ n: 90, t: T0 + 1, k: 'in', c: 'agara-acct', d: fillFrame('maker-buy-20', m.yesToken, 'BUY', 98, 20) });
  st.decode({ n: 91, t: T0 + 2, k: 'in', c: 'agara-acct', d: fillFrame('maker-sell-20', m.yesToken, 'SELL', 51, 20) });
  assert.equal(st.position(m.id)!.yes, 100, 'share reservation remains');
  assert.ok(Math.abs(st.localRealized - -9.4) < 1e-9, String(st.localRealized));
  assert.ok(Math.abs(st.position(m.id)!.costYes - 50) < 1e-9, 'the reserved basis is what is left');
});

test('without the cost keys the pro-rata rule stays', () => {
  const { st, ctl } = state(good);
  ctl({ op: 'account', reqT: T0, cash: 1000, positions: [whole()], orders: [] });
  st.decode({ n: 90, t: T0 + 1, k: 'in', c: 'agara-acct', d: fillFrame('maker-buy', m.yesToken, 'BUY', 98, 70) });
  assert.ok(Math.abs(ownPosition(m, st.position(m.id), st)!.costYes - 118.6 * 70 / 170) < 1e-9);
  st.decode({ n: 91, t: T0 + 2, k: 'in', c: 'agara-acct', d: fillFrame('maker-sell', m.yesToken, 'SELL', 51, 20) });
  assert.ok(Math.abs(st.localRealized - (10.2 - 118.6 * 20 / 170)) < 1e-9);
});

test('held_exempt true still exempts subsequent maker shares (recorded legacy scope)', () => {
  const body = { markets: [{ condition_id: m.id, held_exempt: true }] };
  const view = { doc: () => body } as unknown as MakerView;
  assert.equal(ownPosition(m, whole(170, 120), view), undefined);
});
