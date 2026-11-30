// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
// Scenario tests of the maker machine on synthetic event sequences, through the in-test edge.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Book } from '../../src/engine/types.ts';
import type { MmAction, MmMarket } from '../../src/mm/types.ts';
import { Edge, mkt, QUOTE, T0 } from './helpers.ts';
const NO_LADDER = { quote: { ...QUOTE, ladderLevels: 0 } };
import type { EdgeOpts } from './helpers.ts';

const FOREIGN_BOOK: Book = { bids: [{ price: 47, size: 80 }], asks: [{ price: 53, size: 80 }], ts: 0 };
const types = (as: { a: MmAction }[]) => as.map((x) => x.a.type);

function booted(over: Partial<EdgeOpts> = {}, n = 2): { edge: Edge; ms: MmMarket[] } {
  const ms = over.markets ?? Array.from({ length: n }, (_, i) => mkt(i + 1));
  const edge = new Edge({ markets: ms, fairs: Object.fromEntries(ms.map((m) => [m.id, 0.5])), foreign: new Map(ms.map((m) => [m.id, FOREIGN_BOOK])), ...over });
  edge.boot();
  return { edge, ms };
}
const sideOf = (edge: Edge, m: MmMarket) => {
  const rest = [...edge.orders.values()].filter((o) => o.marketId === m.id);
  return { bid: rest.some((o) => (o.outcome === 'YES') === (o.side === 'BUY')), ask: rest.some((o) => (o.outcome === 'YES') !== (o.side === 'BUY')), rest };
};
/** Advance in 1 s timer events (resyncs keep being answered unless the edge fails them). */
const advance = (edge: Edge, ms: number) => { for (let t = 0; t < ms; t += 1000) edge.timer(1000); };

test('boot: cancel-all first, nothing placed before discovery and an account resync after it, then every market two-sided', () => {
  const ms = [mkt(1), mkt(2, { lp: null })];
  const edge = new Edge({ markets: ms, fairs: { [ms[0]!.id]: 0.4, [ms[1]!.id]: 0.6 } });
  edge.manual = true;
  edge.feed({ k: 'boot', v: 1, cfg: {} });
  assert.deepEqual(types(edge.acts), ['cancel_all']);
  edge.step();
  edge.ctl({ op: 'doc', name: 'maker', body: bareMakerDoc() });
  edge.ctl({ op: 'doc', name: 'markets', body: { markets: ms.map((m) => ({ condition_id: m.id })) } }); // required before any market is eligible
  edge.ctl({ op: 'markets', reqT: edge.t, markets: ms });
  assert.deepEqual(types(edge.acts), ['cancel_all', 'resync']);
  for (const m of ms) edge.snapshot(m.id);
  edge.ctl({ op: 'doc', name: 'fairs', body: { fairs: { [ms[0]!.id]: { probability: 0.4, asOf: new Date(T0 - 1000).toISOString(), effective_deadline: new Date(T0 + 86_400_000).toISOString() }, [ms[1]!.id]: { probability: 0.6, asOf: new Date(T0 - 1000).toISOString(), effective_deadline: new Date(T0 + 86_400_000).toISOString() } } } });
  assert.equal(edge.m.running, false);
  edge.flush(); // the account reply
  assert.equal(edge.m.running, true);
  edge.manual = false;
  edge.flush();
  assert.ok(types(edge.acts).slice(2).every((x) => x === 'place'));
  assert.equal(edge.m.coverage().twoSided, 2);
  assert.equal(edge.notesOf('engine_started').length, 1);
});
// A maker document without the ladder (illustrative values), spelled out so the boot test does not depend on the helpers.
function bareMakerDoc() { return { _doc: 'x', refreshMs: 1000, resyncMs: 20_000, discoveryMs: 60_000, heartbeatMs: 30_000, quoteCutoffMs: 90_000, portfolioBuyMultiple: 5, fillCooldown: { marketUsd: 3, allUsd: 75, windowMs: 45_000, marketMs: 30_000, allMs: 90_000 }, quote: { targetShare: 0.8, relaxTicks: 2, minPairMaxThroughTicks: 4, maxShares: 150, marketCap: 50, marketCapNoLp: 12, staleCap: 6, heldCap: 35, fallbackShares: 10, fallbackHalfWidth: 2, cashBuffer: 20 }, limits: { totalHeldCap: 100, realizedStop: 150, markSoft: 20, groupCap: 120 } }; }

test('fill: requote in the same event, inventory offered, the market cools down to minimum size, then grows again', () => {
  const { edge, ms } = booted({}, 1);
  const m = ms[0]!;
  advance(edge, 4000); // growth once every market reported its need
  const bid = [...edge.orders.values()].find((o) => o.outcome === 'YES' && o.side === 'BUY' && o.size > 10)!;
  assert.ok(bid, 'a grown bid');
  const i = edge.acts.length;
  edge.fill(bid.oid, 20); // $9.80 >= marketUsd 3
  assert.ok(edge.acts.slice(i).length > 0, 'requoted on the fill itself');
  assert.deepEqual(edge.notesOf('fill').at(-1)!.fields, { market: m.slug, outcome: 'YES', side: 'BUY', price: bid.price, size: 20 });
  assert.equal(edge.m.st.position(m.id)!.yes, 20);
  const { rest } = sideOf(edge, m);
  assert.ok(rest.some((o) => o.outcome === 'YES' && o.side === 'SELL'), 'held YES is offered');
  assert.ok(rest.every((o) => o.remaining <= 10 || o === bid), `cooling: minimum size only ${JSON.stringify(edge.resting())}`);
  advance(edge, 31_000);
  assert.ok([...edge.orders.values()].some((o) => o.remaining > 10), 'growth again after the cooldown');
});

test('fairs document: a new fair moves the quotes at once; a bad document keeps the previous copy and the quotes', () => {
  const { edge, ms } = booted({ maker: NO_LADDER, foreign: new Map([[mkt(1).id, { bids: [], asks: [], ts: 0 }]]) }, 1);
  const m = ms[0]!;
  const prices = () => edge.resting().map((s) => s.split('|').slice(1, 3).join('@'));
  assert.deepEqual(prices(), ['BUY@49', 'BUY@49']);
  const before = edge.resting();
  edge.ctl({ op: 'doc', name: 'fairs', body: { fairs: { [m.id]: { probability: 1.5, asOf: new Date(T0).toISOString(), effective_deadline: new Date(T0 + 86_400_000).toISOString() } } } });
  assert.equal(edge.notesOf('fairs_reload_failed').length, 1);
  edge.timer(2000);
  assert.deepEqual(edge.resting(), before);
  edge.ctl({ op: 'doc', name: 'fairs', body: { fairs: { [m.id]: { probability: 0.3, asOf: new Date(edge.t).toISOString(), effective_deadline: new Date(T0 + 86_400_000).toISOString() } } } });
  assert.ok(edge.resting().some((s) => s === `${m.yesToken}|BUY|29|10`), JSON.stringify(edge.resting()));
});

test('an expired fair never leaves a market without quotes', () => {
  const ms = [mkt(1), mkt(2, { lp: null }), mkt(3)];
  const edge = new Edge({ markets: ms, fairs: { [ms[0]!.id]: [0.3, T0 - 3_600_000], [ms[1]!.id]: [0.7, T0 - 86_400_000], [ms[2]!.id]: [0.5, T0 - 1] } });
  edge.boot();
  advance(edge, 10_000);
  for (const m of ms) {
    const s = sideOf(edge, m);
    assert.ok(s.bid && s.ask, `${m.slug} two-sided with a stale fair`);
    assert.ok(((edge.m.wanted.get(m.id) ?? []).length) > 0, `${m.slug} quoter output not empty`);
  }
  assert.equal(edge.m.coverage().twoSided, 3);
});

test('mode: held exposure past the cap switches to minimum-only after three samples, and back after three', () => {
  const m = mkt(1);
  const { edge } = booted({ markets: [m], positions: [{ marketId: m.id, yes: 300, no: 0, costYes: 150, costNo: 0 }], cash: 2000 });
  // samples: boot resync, start, first refresh
  assert.equal(edge.m.st.mode, 'normal');
  edge.timer(2000);
  assert.equal(edge.m.st.mode, 'minimum_only');
  assert.deepEqual(edge.notesOf('mode_changed').map((n) => [n.fields.from, n.fields.to]), [['normal', 'minimum_only']]);
  edge.positions.clear();
  advance(edge, 31_000); // a resync without the position
  advance(edge, 6000);
  assert.equal(edge.m.st.mode, 'normal');
  assert.deepEqual(edge.notesOf('mode_changed').map((n) => n.fields.to), ['minimum_only', 'normal']);
});

test('P&L guard: unreadable checkpoints shrink after 2 min, cancel and hold after 5, and recover when readable', () => {
  const { edge, ms } = booted({}, 2);
  advance(edge, 4000);
  const pnl = (status: string) => edge.ctl({ op: 'pnl', lineageUsd: status === 'invalid' ? null : 0, status });
  pnl('ok');
  for (let s = 0; s < 30; s++) (advance(edge, 10_000), pnl('invalid'));
  // 290 s invalid by now
  assert.deepEqual(edge.notesOf('guard_changed').map((n) => n.fields.to), ['minimum_only']);
  assert.ok([...edge.orders.values()].every((o) => o.remaining <= 10), 'minimum size only');
  const i = edge.acts.length;
  advance(edge, 20_000);
  pnl('invalid');
  assert.deepEqual(edge.notesOf('guard_changed').map((n) => n.fields.to), ['minimum_only', 'hold']);
  assert.ok(types(edge.acts.slice(i)).includes('cancel_all'));
  assert.equal(edge.orders.size, 0);
  assert.equal(edge.m.openOrders().length, 0);
  advance(edge, 5000);
  assert.equal(edge.placesSince(i).length, 0, 'nothing placed while holding');
  pnl('ok');
  assert.equal(edge.notesOf('guard_changed').at(-1)!.fields.to, 'ok');
  for (const m of ms) assert.ok(sideOf(edge, m).bid && sideOf(edge, m).ask);
});

test('blind: an unreadable account for longer than blindMs cancels everything until a resync works again', () => {
  const { edge } = booted({ maker: { blindMs: 60_000 } }, 1);
  edge.readsFail = true;
  const i = edge.acts.length;
  advance(edge, 62_000);
  assert.equal(edge.notesOf('account_blind').length, 1);
  assert.ok(types(edge.acts.slice(i)).includes('cancel_all'));
  assert.equal(edge.orders.size, 0);
  assert.equal(edge.notesOf('resync_failed').length >= 2, true);
  edge.readsFail = false;
  advance(edge, 31_000);
  assert.equal(edge.notesOf('account_visible_again').length, 1);
  assert.equal(edge.m.coverage().twoSided, 1);
});

test('realized-loss stop: final, cancels everything, places nothing more; a tripped checkpoint does the same', () => {
  const { edge } = booted({}, 1);
  edge.ctl({ op: 'pnl', lineageUsd: -250, status: 'ok' });
  const i = edge.acts.length;
  edge.timer(2000);
  assert.equal(edge.m.halted, 'realized_loss_stop');
  assert.equal(edge.notesOf('realized_loss_stop').length, 1);
  assert.ok(types(edge.acts.slice(i)).includes('cancel_all'));
  edge.ctl({ op: 'pnl', lineageUsd: 0, status: 'ok' });
  advance(edge, 10_000);
  assert.equal(edge.placesSince(i).length, 0);
  assert.equal(edge.orders.size, 0);
  assert.equal(edge.m.halted, 'realized_loss_stop', 'sticky');

  const b = booted({}, 1).edge;
  b.ctl({ op: 'pnl', lineageUsd: -150, status: 'tripped' });
  assert.equal(b.m.halted, 'realized_loss_stop');
  assert.equal(b.orders.size, 0);
  const k = booted({}, 1).edge;
  k.ctl({ op: 'kill', why: 'SIGTERM' });
  assert.equal(k.m.halted, 'kill:SIGTERM');
  assert.equal(k.orders.size, 0);
  advance(k, 5000);
  assert.equal(k.orders.size, 0);
});

test('market removed: its orders are cancelled, the others keep quoting', () => {
  const { edge, ms } = booted({}, 2);
  edge.ctl({ op: 'markets', reqT: edge.t, markets: [ms[1]] });
  assert.deepEqual(edge.notesOf('market_removed').map((n) => n.fields.slug), [ms[0]!.slug]);
  assert.equal(sideOf(edge, ms[0]!).rest.length, 0);
  assert.ok(sideOf(edge, ms[1]!).bid);
  assert.deepEqual(edge.m.subscriptions(), [ms[1]!.yesToken]);
});

test('quote cutoff: quotes are pulled before the market closes and not replaced', () => {
  const m = mkt(1, { closeAt: T0 + 100_000 });
  const { edge } = booted({ markets: [m] });
  assert.ok(sideOf(edge, m).bid);
  const place = edge.acts.find((x) => x.a.type === 'place')!.a as Extract<MmAction, { type: 'place' }>;
  assert.equal(place.tif, 'GTD');
  assert.equal(place.expiresAt, T0 + 100_000);
  advance(edge, 11_000);
  assert.equal(edge.orders.size, 0);
  assert.deepEqual(edge.m.coverage().dark, [m.slug]);
});

test('book unknown: resting quotes survive a short outage, the market is pulled after blindMs, and comes back with a snapshot', () => {
  const { edge, ms } = booted({}, 1);
  const m = ms[0]!;
  const before = edge.resting();
  edge.feed({ k: 'in', c: 'agara-mkt-0', d: JSON.stringify({ op: 'sequence_reset', channel: 'orderbook', reason: 'lagged', token_id: m.yesToken }) });
  advance(edge, 30_000);
  assert.deepEqual(edge.resting(), before);
  advance(edge, 31_000); // the cancels' book snapshot would let the next refresh (every 1 s here) quote again
  assert.equal(edge.notesOf('book_blind_cancel_market').length, 1);
  assert.equal(edge.orders.size, 0);
  edge.snapshot(m.id);
  edge.timer(2000);
  assert.ok(sideOf(edge, m).bid && sideOf(edge, m).ask);
});

test('shadow mode: no cancel-all, existing orders adopted, only reads go out, differences are reported', () => {
  const m = mkt(1, { lp: null });
  const edge = new Edge({ markets: [m], fairs: { [m.id]: 0.5 }, machine: { shadow: true }, maker: NO_LADDER });
  // the live bot rests bid 48 x10 (what we would quote) and a stray ask at 60
  edge.orders.set('L1', { oid: 'L1', marketId: m.id, token: m.yesToken, outcome: 'YES', side: 'BUY', price: 48, size: 10, remaining: 10 });
  edge.orders.set('L2', { oid: 'L2', marketId: m.id, token: m.noToken, outcome: 'NO', side: 'BUY', price: 40, size: 10, remaining: 10 });
  edge.boot();
  advance(edge, 10_000);
  assert.ok(types(edge.acts).every((x) => x === 'resync'), JSON.stringify(types(edge.acts)));
  assert.deepEqual(edge.m.openOrders().map((o) => [o.cid, o.adopted]), [['adopt:L1', true], ['adopt:L2', true]]);
  const diffs = edge.notesOf('shadow_diff');
  assert.equal(diffs.length, 1, 'reported once, not on every tick');
  assert.deepEqual(diffs[0]!.fields, { market: m.slug, place: ['BUY NO 10@48'], cancel: ['BUY NO 10@40'] });
  assert.equal(edge.orders.size, 2, 'nothing touched');
});

test('gate: an action-rate cap holds back a flood; places outside the tick range never leave', () => {
  const ms = Array.from({ length: 4 }, (_, i) => mkt(i + 1, { lp: null }));
  const { edge } = booted({ markets: ms, maker: { ...NO_LADDER, maxActionsPerSec: 3 } });
  assert.equal(edge.acts.filter((x) => x.a.type === 'place').length, 3);
  assert.equal(edge.m.blocked.get('action_rate')! > 0, true);
  advance(edge, 12_000);
  assert.equal(edge.m.coverage().twoSided, 4, 'the rest follow within the cap');
  assert.ok(edge.acts.filter((x) => x.a.type === 'place' || x.a.type === 'cancel').every((x, j, all) => all.filter((y) => y.t > x.t - 1000 && y.t <= x.t).length <= 3), 'never more than 3 a second');
  const g = edge.m.gate({ type: 'place', cid: 'x', market: ms[0]!.id, token: ms[0]!.yesToken, side: 'BUY', price: 100, size: 10, tif: 'GTC', postOnly: true, tag: 't' }, edge.t + 10_000);
  assert.equal(g, 'bad_price');
  assert.equal(edge.m.gate({ type: 'place', cid: 'x', market: ms[0]!.id, token: ms[0]!.yesToken, side: 'BUY', price: 50, size: 10, tif: 'FAK', postOnly: true, tag: 't' }, edge.t + 20_000), 'not_resting');
  assert.equal(edge.m.gate({ type: 'place', cid: 'x', market: 'nope', token: 'z', side: 'BUY', price: 50, size: 10, tif: 'GTC', postOnly: true, tag: 't' }, edge.t + 30_000), 'unmanaged');
  assert.equal(edge.m.gate({ type: 'place', cid: 'x', market: ms[0]!.id, token: ms[0]!.yesToken, side: 'BUY', price: 1, size: 5, tif: 'GTC', postOnly: true, tag: 't' }, edge.t + 40_000), 'min_notional');
});

test('heartbeat: the engine heartbeat fields every heartbeatMs', () => {
  const { edge } = booted({}, 2);
  advance(edge, 30_000);
  const hb = edge.notesOf('heartbeat');
  assert.equal(hb.length, 1);
  assert.deepEqual(Object.keys(hb[0]!.fields), ['rewardPerDay', 'mode', 'guard', 'blind', 'cash', 'growthScale', 'ladderScale', 'realized', 'markets', 'twoSided', 'oneSided', 'dark', 'orders']);
  assert.equal(hb[0]!.fields.twoSided, 2);
});
