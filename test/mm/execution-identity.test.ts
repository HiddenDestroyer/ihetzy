// Execution identity and order tombstones:
//   - one execution (order id, fill id) is applied once, before any accounting field changes; distinct fill ids count;
//   - an order dropped after two MATURE absent account reads is closed (tombstone): a stale accept cannot recreate it.
// The randomized cover of the first rule is test/mm/property-identity.test.ts (its generator replays fill frames too).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MakerState } from '../../src/mm/state.ts';
import { planMarket } from '../../src/mm/plan.ts';
import { ownPosition } from '../../src/mm/quoters/v2.ts';
import type { Event } from '../../src/core/events.ts';
import type { MmOrder, Position } from '../../src/mm/types.ts';
import { acceptFrame, fillFrame, makerDoc, mkt, T0 } from './helpers.ts';

const M = mkt('r6id', { lp: null });
const pos = (yes: number): Position => ({ marketId: M.id, yes, no: 0, costYes: yes * .4, costNo: 0 });
class Rig {
  st = new MakerState(); t = T0; n = 0;
  ctl(c: Record<string, unknown>) { return this.st.decode({ k: 'in', c: 'ctl', d: JSON.stringify(c), t: this.t, n: ++this.n } as Event); }
  frame(d: string) { return this.st.decode({ k: 'in', c: 'agara-acct', d, t: this.t, n: ++this.n } as Event); }
  constructor(yes = 0, reserved = 0) {
    this.ctl({ op: 'doc', name: 'maker', body: makerDoc({ restLagMs: 35_000, fillCooldown: { marketUsd: 1e6, allUsd: 1e6, windowMs: 60_000, marketMs: 0, allMs: 0 } }) });
    this.ctl({ op: 'doc', name: 'markets', body: { markets: [{ condition_id: M.id, ...(reserved ? { manual_position: { yes: reserved, no: 0 } } : {}) }] } });
    this.ctl({ op: 'markets', markets: [M], reqT: this.t });
    this.account([], yes);
  }
  account(orders: { oid: string; remaining: number; side?: 'BUY' | 'SELL' }[], yes: number) {
    return this.ctl({ op: 'account', reqT: this.t, orders: orders.map((o) => ({ token: M.yesToken, side: 'BUY', price: 40, ...o })), positions: [pos(yes)], cash: 1000 });
  }
  live(cid: string, oid: string, size: number, side: 'BUY' | 'SELL' = 'BUY') {
    const p: MmOrder = { cid, marketId: M.id, token: M.yesToken, outcome: 'YES', side, price: 40, size, remaining: size, state: 'pending', sentT: this.t, placedAt: this.t, tag: 'r6' };
    this.st.addPending(p); this.ctl({ op: 'placed', results: [{ cid, ok: true, oid }] });
    return p;
  }
  get closed() { return (this.st as unknown as { closed: Map<string, number> }).closed; }
  get sellableMaker() { const whole = this.st.position(M.id)!; const sw = this.st.sellPosition(M.id, whole, M); return ownPosition(M, { ...whole, yes: sw.yes, no: sw.no }, this.st)?.yes ?? 0; }
}

test('a fill redelivered after a reconnect is applied once; the order still rests and stays budgeted', () => {
  const r = new Rig(); r.frame(JSON.stringify({ op: 'subscribed', channel: 'account_events' })); r.live('p', 'A', 100);
  const f = fillFrame('A', M.yesToken, 'BUY', 40, 50, 'F-one-execution');
  r.t += 1; r.frame(f);
  const cash = r.st.cash, realized = r.st.localRealized;
  r.st.decode({ k: 'close', c: 'agara-acct', t: ++r.t, n: ++r.n } as Event);
  r.frame(JSON.stringify({ op: 'subscribed', channel: 'account_events' }));
  r.t += 1; r.frame(f);
  assert.equal(r.st.own.get('p')?.remaining, 50);
  assert.equal(r.closed.has('A'), false);
  assert.equal(r.st.position(M.id)?.yes, 50);
  assert.equal(r.st.cash, cash); assert.equal(r.st.localRealized, realized);
  assert.equal(r.st.lastFillAt.get(M.id), r.t - 2, 'the duplicate does not count as a new fill (cooldowns, freshness)');
  assert.ok(r.st.notes.some((x) => x.event === 'fill_duplicate'));
  const plan = planMarket(M, [{ marketId: M.id, token: M.yesToken, outcome: 'YES', side: 'BUY', price: 40, size: 100 }], r.st.orders(M.id), { sideCap: 40, minShares: 10 }, () => 0, r.t);
  const restingUsd = (50 + plan.placeFirst.reduce((n, o) => n + o.size, 0)) * .4;
  assert.ok(restingUsd <= 49.9 + 1e-9, `resting ${restingUsd} (60 before the fix)`);
});

test('control: two distinct fills with the same price and quantity both apply', () => {
  const r = new Rig(); r.live('p', 'A', 100);
  r.t += 1; r.frame(fillFrame('A', M.yesToken, 'BUY', 40, 50, 'F1'));
  r.t += 1; r.frame(fillFrame('A', M.yesToken, 'BUY', 40, 50, 'F2'));
  assert.equal(r.st.position(M.id)?.yes, 100);
  assert.equal(r.st.own.has('p'), false); assert.equal(r.closed.has('A'), true);
});

test('control: the same fill id on two different orders is two executions', () => {
  const r = new Rig(); r.live('p', 'A', 100); r.live('q', 'B', 100);
  r.t += 1; r.frame(fillFrame('A', M.yesToken, 'BUY', 40, 30, 'F'));
  r.t += 1; r.frame(fillFrame('B', M.yesToken, 'BUY', 40, 30, 'F'));
  assert.equal(r.st.position(M.id)?.yes, 60);
  assert.equal(r.st.own.get('p')?.remaining, 70); assert.equal(r.st.own.get('q')?.remaining, 70);
});

test('a redelivered BUY fill does not inflate the local position after a mature read', () => {
  const r = new Rig(120, 100); r.live('sell', 'S', 20, 'SELL');
  r.t += 1; r.ctl({ op: 'cancelled', results: [{ cid: 'sell', oid: 'S', gone: true }] });
  r.t += 1; r.frame(fillFrame('B', M.yesToken, 'BUY', 40, 20, 'F-buy'));
  r.t = T0 + 35_001; r.account([], 120);
  assert.equal(r.st.position(M.id)?.yes, 140);
  r.t += 1; r.frame(fillFrame('B', M.yesToken, 'BUY', 40, 20, 'F-buy'));
  assert.equal(r.st.position(M.id)?.yes, 140, 'applied once (160 before the fix)');
  assert.equal(r.sellableMaker, 20);
});

test('two mature absent reads close the order; a stale accept does not recreate it', () => {
  const r = new Rig(); r.live('p', 'A', 20);
  r.t = T0 + 35_000; r.account([], 0);
  r.t = T0 + 35_001; r.account([], 0);
  assert.equal(r.st.own.has('p'), false);
  assert.equal(r.closed.has('A'), true);
  r.t += 1; r.frame(acceptFrame('A', M.yesToken, 'BUY', 40, 20));
  assert.equal(r.st.byOid.has('A'), false);
  assert.equal(r.st.own.has('adopt:A'), false);
});

test('boundary: a row-adopted order dropped by reads younger than the REST lag is forgotten, not closed', () => {
  // Such reads may show the account from before the order appeared (property test I4): the next row re-adopts it.
  const r = new Rig();
  r.t += 1; r.account([{ oid: 'X', remaining: 10 }], 0);
  assert.equal(r.st.byOid.get('X'), 'adopt:X');
  r.t += 1; r.account([], 0);
  r.t += 1; r.account([], 0);
  assert.equal(r.st.byOid.has('X'), false);
  assert.equal(r.closed.has('X'), false);
  r.t += 1; r.account([{ oid: 'X', remaining: 10 }], 0);
  assert.equal(r.st.byOid.get('X'), 'adopt:X');
});
