// free signals: https://194-242-56-10.sslip.io/m/gh
// Safety of close-fav through the whole trading machine: missing executions, the guards that charge them, and the
// first-loss halts, as assertions of the intended behaviour.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Action } from '../../src/core/events.ts';
import { TradingMachine, type RiskConfig } from '../../src/sm/machine.ts';
import type { Update } from '../../src/sm/state.ts';
import { CloseFav } from '../../src/sm/strategy/close-fav.ts';

const B = 1_000_000, END = B + 300_000, ETH = 'Crypto.ETH/USD', SOL = 'Crypto.SOL/USD';
// Illustrative limits (round numbers for the test, not a recommendation).
const RISK: Partial<RiskConfig> = { cryptoOnly: true, maxSharesPerOrder: 12, maxCycleUsd: 12, maxSymbolUsd: 30, maxTotalUsd: 50, maxOrdersPerMin: 30, maxOrdersPerHour: 200, maxOpenOrders: 8,
  lossStopUsd: 50, lossBudget: true, ddHaltUsd: 8, maxLosingCycles: 1, knownCyclesOnly: true, haltOnFee: true, minNotionalUsd: 0.1, expectedRejects: ['market_closed', 'order_not_fillable'] };
type Place = Extract<Action, { type: 'place' }>;

/** A machine with close-fav's default rule (95-97c, last 20 s, 2 attempts) at 10 shares, an ETH cycle E (eu / ed) and a SOL cycle S (su / sd) ending together at END. */
function rig(risk: Partial<RiskConfig> = RISK, extra: Partial<ConstructorParameters<typeof TradingMachine>[1]> = {}) {
  const m = new TradingMachine([new CloseFav({ maxShares: 10, minLeftS: 1 })], { risk, ...extra });
  const step = (u: Update) => m.step(u);
  step({ t: B - 2000, u: 'conn', src: 'acct', up: true });
  step({ t: B - 2000, u: 'bybit', sym: 'ETHUSDT', b: 1999.9, a: 2000.1 }); step({ t: B - 2000, u: 'bybit', sym: 'SOLUSDT', b: 99.99, a: 100.01 });
  step({ t: B, u: 'cycle', cond: 'E', up: 'eu', down: 'ed', series: 'eth-5m', sym: ETH, refAt: B, obsAt: END });
  step({ t: B, u: 'cycle', cond: 'S', up: 'su', down: 'sd', series: 'sol-5m', sym: SOL, refAt: B, obsAt: END });
  const book = (t: number, token: string, size = 270) => step({ t, u: 'book', token, snap: true, bids: [[96, 270]], asks: [[97, size]] });
  /** Offer the favourite of cycle `token` at 97c at time t and return the order the machine places (or undefined). */
  const offer = (t: number, token = 'eu', size = 270) => book(t, token, size).find((a): a is Place => a.type === 'place');
  return { m, step, offer, book, real: () => Math.round(m.pnl().realized * 100) / 100 };
}

test('a result that arrives before the fill is charged at once, and the real fill, a cancel or a rejection gives back what it disproves', () => {
  // REST says FILLED, fills not delivered, the cycle resolves against us inside the 3 s grace: the ledger must
  // already show the possible loss (a checkpoint and a crash here used to leave 0 for a lost order)
  { const { m, step, offer, real } = rig();
    const a = offer(END - 1500)!; assert.deepEqual([a.token, a.price, a.size], ['eu', 97, 10]);
    step({ t: END - 1400, u: 'ack', cid: a.cid, oid: 'o1', status: 'FILLED', terminal: true });
    assert.equal(real(), 0);
    step({ t: END + 500, u: 'result', cond: 'E', outcome: 'Down' });
    assert.equal(real(), -9.7, 'charged when the result arrives, not after the grace');
    assert.deepEqual(m.st.openRows(), [], 'nothing open: the charge is in the realized ledger that the checkpoint saves');
    assert.ok(m.halted, 'stopped for reconciliation');
    step({ t: END + 900, u: 'fill', cid: a.cid, oid: 'o1', fillId: 'f1', token: 'eu', side: 'BUY', price: 97, size: 10, fee: 0 });
    assert.equal(real(), -9.7, 'the real losing fill replaces the charge exactly once');
    step({ t: END + 5000, u: 'timer' }); step({ t: END + 5001, u: 'fill', cid: a.cid, oid: 'o1', fillId: 'f1', token: 'eu', side: 'BUY', price: 97, size: 10, fee: 0 });
    assert.equal(real(), -9.7, 'after the grace, and a replayed fill, still once'); }
  // the same with the cycle won: conservative until the fill arrives, then the true +$0.30
  { const { m, step, offer, real } = rig();
    const a = offer(END - 1500)!;
    step({ t: END - 1400, u: 'ack', cid: a.cid, oid: 'o1', status: 'FILLED', terminal: true });
    step({ t: END + 500, u: 'result', cond: 'E', outcome: 'Up' });
    assert.equal(real(), -9.7); assert.match(m.halted ?? '', /^unresolved:result_before_fill:/);
    step({ t: END + 900, u: 'fill', cid: a.cid, oid: 'o1', fillId: 'f1', token: 'eu', side: 'BUY', price: 97, size: 10, fee: 0 });
    assert.equal(real(), 0.3);
    step({ t: END + 9000, u: 'timer' }); assert.equal(real(), 0.3); }
  // a held order with no answer at all when the cycle resolves, then a cancel that returns all 10 shares: nothing executed
  { const { step, offer, real } = rig();
    const a = offer(END - 1500)!;
    step({ t: END + 500, u: 'result', cond: 'E', outcome: 'Down' });
    assert.equal(real(), -9.7);
    step({ t: END + 900, u: 'cancelled', cid: a.cid, reason: 'KILLED', remaining: 10 });
    assert.equal(real(), 0, 'nothing executed: the charge is given back');
    step({ t: END + 9000, u: 'timer' }); assert.equal(real(), 0); }
  // ... but a REJECTION is not such proof (the venue also rejects orders it had accepted):
  // the charge stays, the machine stays stopped, and only the real fill replaces it
  { const { m, step, offer, real } = rig();
    const a = offer(END - 1500)!;
    step({ t: END - 1400, u: 'ack', cid: a.cid, oid: 'o1', status: 'DELAYED', terminal: false });
    step({ t: END + 500, u: 'result', cond: 'E', outcome: 'Down' });
    step({ t: END + 900, u: 'rejected', cid: a.cid, reason: 'internal_error' });
    assert.equal(real(), -9.7, 'no refund on a rejection');
    assert.ok(m.halted);
    step({ t: END + 9000, u: 'timer' }); assert.equal(real(), -9.7);
    step({ t: END + 9500, u: 'fill', cid: a.cid, oid: 'o1', fillId: 'late', token: 'eu', side: 'BUY', price: 97, size: 10, fee: 0 });
    assert.equal(real(), -9.7, 'the late losing fill replaces the charge once'); }
  // a cancel that proves 4 of the 10 executed, their fills never shown: 4 x 97c stays charged
  { const { step, offer, real } = rig();
    const a = offer(END - 1500)!;
    step({ t: END + 500, u: 'result', cond: 'E', outcome: 'Down' });
    step({ t: END + 900, u: 'cancelled', cid: a.cid, reason: 'KILLED', remaining: 6 });
    assert.equal(real(), -3.88); }
});

test('ddHaltUsd or maxLosingCycles alone turn the missing-execution guards on', () => {
  for (const key of ['ddHaltUsd', 'maxLosingCycles'] as const) {
    const { m, step, offer } = rig({ ...RISK, ddHaltUsd: Infinity, maxLosingCycles: Infinity, [key]: key === 'ddHaltUsd' ? 8 : 1 });
    assert.equal(m.st.strictReserves, true, key);
    const a = offer(END - 11_000)!;
    step({ t: END - 10_900, u: 'ack', cid: a.cid, oid: 'o1', status: 'FILLED', terminal: true });
    step({ t: END - 7000, u: 'timer' }); // past the 3 s grace with the fills still missing
    assert.match(m.halted ?? '', /^unresolved:terminal_fill_unknown:/, `${key}: uncertainty stops the machine before the result`);
    assert.equal(offer(END - 6000, 'su'), undefined, 'no order on another cycle meanwhile');
  }
  assert.equal(rig({ ...RISK, ddHaltUsd: Infinity, maxLosingCycles: Infinity }).m.st.strictReserves, false, 'both off: as before');
});

test('once any execution on a cycle is known, close-fav sends nothing more on it', () => {
  // a cancel that leaves 9 of 10 unfilled proves 1 share executed while its fill is delayed
  { const { m, step, offer } = rig({ ...RISK, ddHaltUsd: Infinity, maxLosingCycles: Infinity }); // guards off: the strategy itself must hold back
    const a = offer(END - 11_000)!;
    step({ t: END - 10_850, u: 'cancelled', cid: a.cid, reason: 'KILLED', remaining: 9 });
    assert.equal(m.halted, null);
    assert.equal(Math.round((m.st.reserve.get('E') ?? 0) * 100), 97);
    assert.equal(offer(END - 9000, 'eu', 9), undefined, 'no second order on the cycle');
    assert.equal(step({ t: END - 8000, u: 'timer' }).length, 0);
    assert.ok(offer(END - 7000, 'su'), 'another cycle still trades'); }
  // with maxAttempts 1 (as in the example live config) there is never a second order on a cycle, whatever the first one's fate:
  // an accepted order that the venue later rejects is not proof of zero execution
  { const m = new TradingMachine([new CloseFav({ maxShares: 10, minLeftS: 2, maxAttempts: 1 })], { risk: RISK });
    m.step({ t: B - 2000, u: 'conn', src: 'acct', up: true });
    m.step({ t: B, u: 'cycle', cond: 'E', up: 'eu', down: 'ed', series: 'eth-5m', sym: ETH, refAt: B, obsAt: END });
    const offer = (t: number) => m.step({ t, u: 'book', token: 'eu', snap: true, bids: [[96, 270]], asks: [[97, 270]] }).find((x): x is Place => x.type === 'place');
    const a = offer(END - 11_000)!;
    m.step({ t: END - 10_950, u: 'ack', cid: a.cid, oid: 'o1', status: 'DELAYED', terminal: false });
    m.step({ t: END - 10_850, u: 'rejected', cid: a.cid, reason: 'market_closed' });
    assert.equal(m.halted, null, 'an expected rejection does not stop the machine');
    assert.equal(offer(END - 9000), undefined, 'and there is no retry');
    assert.equal(m.step({ t: END - 5000, u: 'timer' }).length, 0); }
  // (the strategy's default of 2 attempts still retries once after an order that got nothing)
  { const { step, offer } = rig();
    const a = offer(END - 11_000)!;
    step({ t: END - 10_850, u: 'cancelled', cid: a.cid, reason: 'KILLED', remaining: 10 });
    const b = offer(END - 9000)!; assert.ok(b && b.cid !== a.cid, 'second and last attempt');
    step({ t: END - 8900, u: 'rejected', cid: b.cid, reason: 'order_not_fillable' });
    assert.equal(offer(END - 7000), undefined, 'no third attempt');
    assert.equal(step({ t: END - 5000, u: 'timer' }).length, 0); }
  // a position carried over a restart (cost known) blocks the cycle too
  { const { offer } = rig(RISK, { restore: [{ cond: 'E', up: 'eu', down: 'ed', series: 'eth-5m', sym: ETH, refAt: B, obsAt: END, cost: 9.7, reserve: 0, positions: { eu: 10 } }] });
    assert.equal(offer(END - 9000), undefined); }
});

test('maxLosingCycles 1 halts at the first losing cycle, even a one-share clip; wins never count', () => {
  const { m, step, offer, real } = rig();
  const a = offer(END - 11_000)!;
  step({ t: END - 10_850, u: 'fill', cid: a.cid, oid: 'o1', fillId: 'f1', token: 'eu', side: 'BUY', price: 97, size: 10, fee: 0 });
  const s = offer(END - 9000, 'su', 1)!; assert.equal(s.size, 1); // only one share displayed
  step({ t: END - 8850, u: 'fill', cid: s.cid, oid: 'o2', fillId: 'f2', token: 'su', side: 'BUY', price: 97, size: 1, fee: 0 });
  step({ t: END + 20_000, u: 'result', cond: 'E', outcome: 'Up' });
  assert.equal(m.halted, null); assert.equal(real(), 0.3);
  step({ t: END + 20_001, u: 'result', cond: 'S', outcome: 'Down' });
  assert.equal(real(), -0.67);
  assert.equal(m.halted, 'losing_cycles:1', 'a $0.97 loss is far below ddHaltUsd 8 and still stops the machine');
  // with the count off, the same loss does not halt (ddHaltUsd 8 is the aggregate line)
  const r = rig({ ...RISK, maxLosingCycles: Infinity });
  const b = r.offer(END - 9000, 'su', 1)!;
  r.step({ t: END - 8850, u: 'fill', cid: b.cid, oid: 'o2', fillId: 'f2', token: 'su', side: 'BUY', price: 97, size: 1, fee: 0 });
  r.step({ t: END + 20_001, u: 'result', cond: 'S', outcome: 'Down' });
  assert.equal(r.m.halted, null);
});

test('the gate\'s size step shrinks the order instead of refusing it; whole attempts and finite settings only', () => {
  const { offer } = rig({ ...RISK, maxLosingCycles: Infinity, ddHaltUsd: Infinity, halfSizeDdUsd: 3 }, { priorRealizedUsd: 6, priorPeakUsd: 10 });
  assert.equal(offer(END - 9000)!.size, 5);
  assert.throws(() => new CloseFav({ maxAttempts: 2.5 }));
  assert.throws(() => new CloseFav({ gapMs: Infinity }));
  assert.throws(() => new CloseFav({ zMin: -1 }));
});
