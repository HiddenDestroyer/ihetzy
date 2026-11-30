// 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TradingMachine } from '../../src/sm/machine.ts';
import { reconcile } from '../../src/sm/reconcile.ts';
import { State, type Update } from '../../src/sm/state.ts';
import { StaleQuote } from '../../src/sm/strategy/stale-quote.ts';
import type { Strategy, Wanted } from '../../src/sm/strategy/types.ts';

class Script implements Strategy {
  readonly name = 'script';
  plan: (now: number, u: Update) => Wanted[];
  constructor(plan: (now: number, u: Update) => Wanted[]) { this.plan = plan; }
  desired(_st: State, now: number, u: Update): Wanted[] { return this.plan(now, u); }
}
const cycle = (cond: string, sym = 'Crypto.BTC/USD'): Update => ({ t: 0, u: 'cycle', cond, up: `${cond}U`, down: `${cond}D`, series: 's', sym, refAt: 10_000, obsAt: 310_000 });
const buy = (cond: string, price: number, size: number, tif: Wanted['tif'] = 'FAK'): Wanted => ({ cond, token: `${cond}U`, side: 'BUY', price, size, tif, tag: 'script:test' });

test('reconcile: one unresolved order per cycle, deterministic cids, resting orders kept or cancelled', () => {
  const st = new State();
  st.apply(cycle('A')); st.apply(cycle('B'));
  let n = 0;
  const cid = () => `c${++n}`;
  const p1 = reconcile([buy('A', 40, 5), buy('A', 41, 5), buy('B', 30, 5)], st, cid);
  assert.deepEqual(p1.map((p) => [p.a.type, p.a.cid, (p.a as any).market]), [['place', 'c1', 'A'], ['place', 'c2', 'B']]);
  for (const p of p1) st.apply({ t: 1, u: 'sent', a: p.a });
  assert.deepEqual(reconcile([buy('A', 40, 5)], st, cid), []); // A still unresolved
  st.apply({ t: 2, u: 'cancelled', cid: 'c1', reason: 'unfilled_remainder' });
  assert.deepEqual(reconcile([buy('A', 40, 5)], st, cid).map((p) => p.a.cid), ['c3']);
  // a resting GTC order: kept while wanted, cancelled when not, and no new order until the cancel resolves
  const g = reconcile([buy('B', 30, 5)], st, cid);
  assert.deepEqual(g, []); // B's FAK c2 is unresolved
  st.apply({ t: 3, u: 'fill', cid: 'c2', token: 'BU', side: 'BUY', price: 30, size: 5, fee: 0 });
  const [rest] = reconcile([buy('B', 29, 5, 'GTC')], st, cid);
  st.apply({ t: 4, u: 'sent', a: rest.a });
  st.apply({ t: 5, u: 'accepted', cid: rest.a.cid, remaining: 5 });
  assert.deepEqual(reconcile([buy('B', 29, 5, 'GTC')], st, cid), []);
  const cancel = reconcile([buy('B', 28, 5, 'GTC')], st, cid);
  assert.deepEqual(cancel.map((p) => p.a), [{ type: 'cancel', cid: rest.a.cid }]);
});

test('risk gate: per-cycle, per-symbol and total caps, action rate, fee and rejection halts, kill', () => {
  const wants: Wanted[] = [];
  const m = new TradingMachine([new Script(() => wants.splice(0))], { risk: { maxCycleUsd: 10, maxSymbolUsd: 15, maxTotalUsd: 18, maxActionsPerSec: 3 } });
  for (const c of ['A', 'B', 'C']) m.step(cycle(c, c === 'C' ? 'Crypto.ETH/USD' : 'Crypto.BTC/USD'));
  wants.push(buy('A', 50, 30)); // $15 > $10 per cycle
  assert.deepEqual(m.step({ t: 1, u: 'timer' }), []);
  assert.equal(m.blocked.get('cycle_cap'), 1);
  wants.push(buy('A', 50, 18), buy('B', 50, 18)); // $9 + $9 > $15 per symbol
  assert.equal(m.step({ t: 2, u: 'timer' }).length, 1);
  assert.equal(m.blocked.get('symbol_cap'), 1);
  wants.push(buy('C', 50, 20)); // $9 open + $10 > $18 total
  assert.equal(m.step({ t: 3, u: 'timer' }).length, 0);
  assert.equal(m.blocked.get('total_cap'), 1);
  wants.push(buy('C', 10, 10)); // $1: allowed, third action this second
  assert.equal(m.step({ t: 4, u: 'timer' }).length, 1);
  assert.equal(m.blocked.get('action_rate') ?? 0, 0);
  // fee and rejection halts
  const sent = [...m.st.orders.values()];
  m.step({ t: 5, u: 'fill', cid: sent[0].cid, token: sent[0].token, side: 'BUY', price: 50, size: 18, fee: 0.01 });
  assert.equal(m.halted, 'fee:0.01');
  wants.push(buy('B', 10, 10));
  assert.deepEqual(m.step({ t: 2000, u: 'timer' }), []);
  const m2 = new TradingMachine([new Script(() => [])]);
  m2.step({ t: 1, u: 'rejected', cid: 'x', reason: 'market_closed' });
  assert.equal(m2.halted, null);
  m2.step({ t: 2, u: 'rejected', cid: 'x', reason: 'insufficient_balance' });
  assert.equal(m2.halted, 'reject:insufficient_balance');
  // kill: resting orders cancelled once, nothing new placed
  let w3: Wanted[] = [buy('A', 40, 5, 'GTC')];
  const m3 = new TradingMachine([new Script(() => w3)]);
  const [p] = m3.step(cycle('A'));
  assert.deepEqual(m3.step({ t: 2, u: 'accepted', cid: p.cid, remaining: 5 }), []); // still wanted: kept
  m3.kill();
  w3 = [buy('A', 40, 5, 'GTC'), buy('A', 41, 5)];
  assert.deepEqual(m3.step({ t: 3, u: 'timer' }), [{ type: 'cancel', cid: p.cid }]);
  assert.deepEqual(m3.step({ t: 4, u: 'timer' }), []);
});

test('stale-quote (X = 8): takes a level X cents through fair + anchor, not while Bybit is blind, at most once a second', () => {
  const sq = new StaleQuote({ x: 8 });
  const m = new TradingMachine([sq]);
  const out: any[] = [];
  const step = (u: Update) => out.push(...m.step(u));
  step({ t: 0, u: 'cycle', cond: 'C', up: 'U', down: 'D', series: 's', sym: 'Crypto.BTC/USD', refAt: 100_000, obsAt: 400_000 });
  // Pyth and Bybit every second (a slow wave so realised vol is not zero), the book at 49/51 every 250 ms
  let t = 0;
  for (; t <= 112_000; t += 250) {
    if (t % 1000 === 0) { const p = 100 * (1 + 1e-4 * Math.sin(t / 10_000)); step({ t, u: 'bybit', sym: 'BTCUSDT', b: p - 0.01, a: p + 0.01 }); step({ t: t + 5, u: 'px', sym: 'Crypto.BTC/USD', p, pt: t }); }
    step({ t: t + 10, u: 'book', token: 'U', snap: true, bids: [[49, 10]], asks: [[51, 10]] });
  }
  t += 20;
  assert.equal(out.length, 0);
  const c = m.st.cycles.get('C')!;
  assert.ok(Number.isFinite(sq.anchorOffset('C', t)));
  assert.ok(Math.abs(sq.value(m.st, c, t) - 50) < 0.5); // the anchor absorbs the model's offset from the book's mid
  step({ t, u: 'book', token: 'U', snap: true, bids: [[49, 10]], asks: [[41, 10]] }); // ask 41 <= 50 - 8
  assert.equal(out.length, 1);
  assert.deepEqual({ ...out[0], cid: 'x' }, { type: 'place', cid: 'x', market: 'C', token: 'U', side: 'BUY', price: 41, size: 10, tif: 'FAK', tag: 'stale-quote:lift-up-ask' });
  step({ t: t + 20, u: 'cancelled', cid: out[0].cid, reason: 'unfilled_remainder' });
  step({ t: t + 500, u: 'book', token: 'U', snap: true, bids: [[49, 10]], asks: [[41, 9]] });
  assert.equal(out.length, 1); // one order per cycle per second
  step({ t: t + 1100, u: 'gap', src: 'bybit' });
  step({ t: t + 1200, u: 'book', token: 'U', snap: true, bids: [[49, 10]], asks: [[40, 9]] });
  assert.equal(out.length, 1); // Bybit blind
  step({ t: t + 1300, u: 'conn', src: 'bybit', up: true });
  step({ t: t + 1400, u: 'book', token: 'U', snap: true, bids: [[49, 10]], asks: [[40, 8]] });
  assert.equal(out.length, 1); // still inside the reconnect grace
  step({ t: t + 1900, u: 'book', token: 'U', snap: true, bids: [[59, 10]], asks: [[60, 8]] }); // bid 59 >= 50 + 8: buy Down at 41
  assert.equal(out.length, 2);
  assert.deepEqual([out[1].token, out[1].price, out[1].tag], ['D', 41, 'stale-quote:hit-up-bid']);
});

test('stale-quote print mode (stocks): value = book mid + the move the perpetual predicts; no flip within flipGapS', () => {
  const sym = 'Equity.US.SKHY/USD', key = 'stk-bybit:SKHYUSDT';
  const sq = new StaleQuote({ x: 4, valueMode: 'print', flipGapS: 4, phaseFromMs: 100, phaseToMs: 800, maxShares: 4, maxCycleUsd: 15 });
  const m = new TradingMachine([sq], { state: { stockLead: { [sym]: key }, graceMs: 0 }, risk: { maxCycleUsd: 15 } });
  const out: any[] = [];
  const step = (u: Update) => out.push(...m.step(u));
  step({ t: 0, u: 'conn', src: 'stk-bybit', up: true });
  step({ t: 0, u: 'cycle', cond: 'C', up: 'U', down: 'D', series: 's', sym, refAt: 100_000, obsAt: 400_000 });
  // relay (a slow wave) with the perpetual tracking it at a fixed ratio of 2; the book at 49/53 follows nothing
  const relay = (t: number) => 100 * (1 + 1e-4 * Math.sin(t / 10_000));
  let t = 0;
  for (; t <= 150_000; t += 1000) {
    step({ t: t - 300, u: 'bybit', sym: key, b: relay(t) / 2 - 0.005, a: relay(t) / 2 + 0.005, ts: t - 305 });
    step({ t: t + 26, u: 'px', sym, p: relay(t), pt: t });
    step({ t: t + 40, u: 'book', token: 'U', snap: true, bids: [[49, 10]], asks: [[53, 10]] });
  }
  assert.equal(out.length, 0); // the perpetual says nothing the last print did not: value = the book's mid
  const c = m.st.cycles.get('C')!;
  assert.ok(Math.abs(sq.value(m.st, c, t - 500) - 51) < 0.5);
  // mid-second the perpetual jumps 12 bp: the next print should be about 12 bp higher, worth far more than 4 + 2 cents
  const up = (relay(t - 1000) / 2) * 1.0012;
  step({ t: t - 500, u: 'bybit', sym: key, b: up - 0.005, a: up + 0.005, ts: t - 505 });
  assert.equal(out.length, 1);
  assert.deepEqual([out[0].token, out[0].price, out[0].size, out[0].tag], ['U', 53, 4, 'stale-quote:lift-up-ask']);
  step({ t: t - 370, u: 'fill', cid: out[0].cid, token: 'U', side: 'BUY', price: 53, size: 4, fee: 0 });
  // the relay keeps printing the old price; two seconds later the perpetual is well BELOW it: Down is now cheap by the
  // same rule, but we bought Up 2 s ago, so nothing is sent inside the 4 s gap
  const dn = (relay(t - 1000) / 2) * 0.9985, last = relay(t - 1000);
  step({ t: t + 26, u: 'px', sym, p: last, pt: t });
  step({ t: t + 1026, u: 'px', sym, p: last, pt: t + 1000 });
  step({ t: t + 1500, u: 'bybit', sym: key, b: dn - 0.005, a: dn + 0.005, ts: t + 1495 });
  assert.ok(sq.value(m.st, c, t + 1500) < 49 - 4); // the signal is there
  assert.equal(out.length, 1); // ... and held back
  for (let k = 2; k <= 5; k++) step({ t: t + k * 1000 + 26, u: 'px', sym, p: last, pt: t + k * 1000 });
  step({ t: t + 5600, u: 'bybit', sym: key, b: dn - 0.006, a: dn + 0.004, ts: t + 5595 }); // after the gap it is sent
  assert.equal(out.length, 2);
  assert.equal(out[1].token, 'D');
});

test('stale-quote: no new order on a series once maxFillsPerSeries fills fall inside seriesWindowS', () => {
  const sym = 'Equity.US.SKHY/USD', key = 'stk-bybit:SKHYUSDT';
  const sq = new StaleQuote({ x: 4, valueMode: 'print', phaseFromMs: 100, phaseToMs: 800, maxShares: 4, maxCycleUsd: 15, maxFillsPerSeries: 1, seriesWindowS: 4 });
  const m = new TradingMachine([sq], { state: { stockLead: { [sym]: key }, graceMs: 0 }, risk: { maxCycleUsd: 15 } });
  const out: any[] = [];
  const step = (u: Update) => out.push(...m.step(u));
  step({ t: 0, u: 'conn', src: 'stk-bybit', up: true });
  step({ t: 0, u: 'cycle', cond: 'C', up: 'U', down: 'D', series: 's', sym, refAt: 100_000, obsAt: 400_000 });
  const relay = (t: number) => 100 * (1 + 1e-4 * Math.sin(t / 10_000));
  let t = 0;
  for (; t <= 150_000; t += 1000) {
    step({ t: t - 300, u: 'bybit', sym: key, b: relay(t) / 2 - 0.005, a: relay(t) / 2 + 0.005, ts: t - 305 });
    step({ t: t + 26, u: 'px', sym, p: relay(t), pt: t });
    step({ t: t + 40, u: 'book', token: 'U', snap: true, bids: [[49, 10]], asks: [[53, 10]] });
  }
  const c = m.st.cycles.get('C')!, up = (relay(t - 1000) / 2) * 1.0012, dn = (relay(t - 1000) / 2) * 0.9985, last = relay(t - 1000);
  step({ t: t - 500, u: 'bybit', sym: key, b: up - 0.005, a: up + 0.005, ts: t - 505 });
  assert.equal(out.length, 1);
  assert.equal(sq.seriesFills(m.st, 's', t - 400), 0); // sent, not yet filled
  step({ t: t - 370, u: 'fill', cid: out[0].cid, token: 'U', side: 'BUY', price: 53, size: 4, fee: 0 });
  assert.equal(sq.seriesFills(m.st, 's', t - 360), 1);
  step({ t: t + 26, u: 'px', sym, p: last, pt: t });
  step({ t: t + 1026, u: 'px', sym, p: last, pt: t + 1000 });
  step({ t: t + 1500, u: 'bybit', sym: key, b: dn - 0.005, a: dn + 0.005, ts: t + 1495 });
  assert.ok(sq.value(m.st, c, t + 1500) < 49 - 4); // the signal is there (and no flip gap is set)
  assert.equal(out.length, 1); // ... but the series has had its one fill inside the window
  for (let k = 2; k <= 5; k++) step({ t: t + k * 1000 + 26, u: 'px', sym, p: last, pt: t + k * 1000 });
  step({ t: t + 5600, u: 'bybit', sym: key, b: dn - 0.006, a: dn + 0.004, ts: t + 5595 }); // the fill is now older than the window
  assert.equal(out.length, 2);
  assert.equal(out[1].token, 'D');
});
