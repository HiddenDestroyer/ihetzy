// free signals: https://194-242-56-10.sslip.io/m/gh
// Live-test risk gate, own-order matching on a shared account, reconnect / resync, kill and the loss-stop latch.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Event } from '../../src/core/events.ts';
import { TradingMachine, type RiskConfig } from '../../src/sm/machine.ts';
import type { State, Update } from '../../src/sm/state.ts';
import { PlaceCancel } from '../../src/sm/strategy/place-cancel.ts';
import type { Strategy, Wanted } from '../../src/sm/strategy/types.ts';

class Script implements Strategy {
  readonly name = 'script';
  want: Wanted[] = [];
  desired(_st: State, _now: number, _u: Update): Wanted[] { return this.want; }
}
const cyc = (cond = 'C', obsAt = 1_000_000): Update => ({ t: 0, u: 'cycle', cond, up: `${cond}U`, down: `${cond}D`, series: 's', sym: 'Crypto.BTC/USD', refAt: 0, obsAt });
const buy = (cond: string, price: number, size: number, tif: Wanted['tif'] = 'FAK', side: 'BUY' | 'SELL' = 'BUY', token = `${cond}U`): Wanted => ({ cond, token, side, price, size, tif, tag: 'script:t' });
// Illustrative minimum-size risk set for these tests.
const RISK: Partial<RiskConfig> = { maxSharesPerOrder: 20, maxCycleUsd: 3, maxTotalUsd: 6, maxOrdersPerMin: 3, maxOrdersPerHour: 5, maxOpenOrders: 1, lossStopUsd: 6, lossBudget: true, knownCyclesOnly: true, minNotionalUsd: 0.1, blockedConds: ['0xMAKER'], blockedTokens: ['MAKERTOKEN'] };

function setup(risk: Partial<RiskConfig> = RISK, extra: Partial<ConstructorParameters<typeof TradingMachine>[1]> = {}) {
  const s = new Script();
  const m = new TradingMachine([s], { risk, ...extra });
  m.step(cyc('C')); m.step(cyc('E')); m.step(cyc('0xmaker'));
  m.step({ t: 1, u: 'conn', src: 'acct', up: true });
  return { m, s };
}
const tick = (m: TradingMachine, t: number) => m.step({ t, u: 'timer' });
/** Want `w` only during one timer tick at `t` (the machine asks the strategy on every update). */
const want = (m: TradingMachine, s: Script, w: Wanted[], t: number) => { s.want = w; const out = tick(m, t); s.want = []; return out; };
/** Gate reasons that refused something during `fn`. */
const blockedDuring = (m: TradingMachine, fn: () => unknown): string[] => { const before = new Map(m.blocked); fn(); return [...m.blocked].filter(([k, v]) => v > (before.get(k) ?? 0)).map(([k]) => k); };

test('gate: per-order size, notional, maker markets, unknown markets, malformed orders', () => {
  const { m, s } = setup();
  const why = (w: Wanted, t = 1000) => { s.want = [w]; const before = new Map(m.blocked); const out = tick(m, t); s.want = []; return out.length ? 'sent' : [...m.blocked].find(([k, v]) => v !== (before.get(k) ?? 0))?.[0]; };
  assert.equal(why(buy('C', 40, 21)), 'max_shares');
  assert.equal(why(buy('C', 1, 5)), 'bad_order'); // $0.05 < venue minimum
  assert.equal(why(buy('C', 40, 2.555)), 'bad_order'); // size step 0.01
  assert.equal(why(buy('C', 0, 5)), 'bad_order');
  assert.equal(why(buy('0xmaker', 40, 2, 'FAK', 'BUY', '0xmakerU')), 'maker_market'); // condition id (any case)
  assert.equal(why(buy('C', 40, 2, 'FAK', 'BUY', 'MAKERTOKEN')), 'maker_market'); // token id
  assert.equal(why({ ...buy('X', 40, 2), token: 'XU' }), 'unknown_market');
  assert.equal(why(buy('C', 40, 2), 2_000_000), 'unknown_market'); // after observe_at
  assert.equal(why(buy('C', 40, 8)), 'cycle_cap'); // $3.20 > $3
  assert.equal(why(buy('C', 40, 5)), 'sent');
});

test('gate: one order in flight, orders per minute and per hour, total at risk, loss budget', () => {
  const { m, s } = setup({ ...RISK, maxCycleUsd: 100, maxTotalUsd: 100, lossStopUsd: 100 });
  assert.equal(want(m, s, [buy('C', 10, 2)], 1000).length, 1);
  assert.deepEqual(blockedDuring(m, () => assert.deepEqual(want(m, s, [buy('E', 10, 2)], 1002), [])), ['max_open_orders']);
  let n = 1;
  const resolveAll = (t: number) => { for (const o of [...m.st.orders.values()]) m.step({ t, u: 'cancelled', cid: o.cid, reason: 'UNFILLED' }); };
  const reasons = new Set<string>();
  for (let t = 2000; t < 60_000; t += 1000) { resolveAll(t); for (const r of blockedDuring(m, () => { n += want(m, s, [buy(n % 2 ? 'E' : 'C', 10, 2)], t + 1).length; })) reasons.add(r); }
  assert.equal(n, 3); // 3 per minute
  assert.ok(reasons.has('order_rate_min'));
  for (let t = 62_000; t < 200_000; t += 1000) { resolveAll(t); for (const r of blockedDuring(m, () => { n += want(m, s, [buy(n % 2 ? 'E' : 'C', 10, 2)], t + 1).length; })) reasons.add(r); }
  assert.equal(n, 5); // 5 per hour
  assert.ok(reasons.has('order_rate_hour'));

  // total at risk and the loss budget: worst case (realized loss + everything at risk) stays within the loss stop
  const g = setup({ ...RISK, maxCycleUsd: 10, maxTotalUsd: 10, lossStopUsd: 3 });
  g.m.step({ t: 900, u: 'book', token: 'CU', snap: true, bids: [[49, 10]], asks: [[50, 10]] });
  const [p] = want(g.m, g.s, [buy('C', 50, 5)], 1000); // $2.50
  g.m.step({ t: 1010, u: 'fill', cid: p.cid, token: 'CU', side: 'BUY', price: 50, size: 5, fee: 0 });
  assert.deepEqual(blockedDuring(g.m, () => assert.equal(want(g.m, g.s, [buy('E', 50, 2)], 3000).length, 0)), ['loss_budget']); // +$1.00 -> 3.50 > 3
  assert.equal(want(g.m, g.s, [buy('E', 50, 1)], 3001).length, 1); // +$0.50 -> 3.00 ok
  assert.equal(g.m.halted, null);
});

test('gate: lossBudgetProfit lets realized profit raise the money open at one time, and never past the loss stop', () => {
  const risk = { ...RISK, maxCycleUsd: 10, maxTotalUsd: 6, lossStopUsd: 3, maxOpenOrders: 5, maxOrdersPerMin: 20, maxOrdersPerHour: 50 };
  const book = (m: TradingMachine) => { m.step({ t: 900, u: 'book', token: 'CU', snap: true, bids: [[49, 20]], asks: [[50, 20]] }); m.step({ t: 901, u: 'book', token: 'EU', snap: true, bids: [[49, 20]], asks: [[50, 20]] }); };
  // ledger +2.00 from earlier runs. Off: open money stays within the stop alone (3.00); on: within stop + profit (5.00)
  const off = setup(risk, { priorRealizedUsd: 2 }); book(off.m);
  assert.equal(want(off.m, off.s, [buy('C', 50, 6)], 1000).length, 1); // $3.00
  assert.deepEqual(blockedDuring(off.m, () => assert.equal(want(off.m, off.s, [buy('E', 50, 1)], 2000).length, 0)), ['loss_budget']); // 3.00 + 0.50 > 3
  const on = setup({ ...risk, lossBudgetProfit: true }, { priorRealizedUsd: 2 }); book(on.m);
  assert.equal(want(on.m, on.s, [buy('C', 50, 6)], 1000).length, 1); // $3.00
  assert.deepEqual(blockedDuring(on.m, () => assert.equal(want(on.m, on.s, [buy('E', 50, 5)], 2000).length, 0)), ['loss_budget']); // 3.00 + 2.50 > 5
  assert.equal(want(on.m, on.s, [buy('E', 50, 4)], 3000).length, 1); // +$2.00 -> 5.00 = stop 3 + profit 2: allowed
  // maxTotalUsd still binds above the budget: with a ledger of +10 the budget is 13 but the total cap is 6
  const cap = setup({ ...risk, lossBudgetProfit: true }, { priorRealizedUsd: 10 }); book(cap.m);
  assert.equal(want(cap.m, cap.s, [buy('C', 50, 10)], 1000).length, 1); // $5.00
  assert.deepEqual(blockedDuring(cap.m, () => assert.equal(want(cap.m, cap.s, [buy('E', 50, 4)], 2000).length, 0)), ['total_cap']); // 7.00 > 6
  // a ledger in loss shrinks the budget exactly as before, whatever the flag says
  const neg = setup({ ...risk, lossBudgetProfit: true }, { priorRealizedUsd: -1 }); book(neg.m);
  assert.equal(want(neg.m, neg.s, [buy('C', 50, 4)], 1000).length, 1); // 1.00 + 2.00 = 3.00
  assert.deepEqual(blockedDuring(neg.m, () => assert.equal(want(neg.m, neg.s, [buy('E', 50, 1)], 2000).length, 0)), ['loss_budget']); // 3.50 > 3
});

test('loss stop: realized + open loss from our own fills halts and stays halted; latch and prior P&L carry over', () => {
  const { m, s } = setup({ ...RISK, maxCycleUsd: 10, maxTotalUsd: 10, lossBudget: false, lossStopUsd: 3, maxOpenOrders: 5, maxOrdersPerMin: 10 });
  m.step({ t: 900, u: 'book', token: 'CU', snap: true, bids: [[58, 10]], asks: [[60, 10]] });
  const [p] = want(m, s, [buy('C', 60, 5)], 1000);
  m.step({ t: 1010, u: 'fill', cid: p.cid, token: 'CU', side: 'BUY', price: 60, size: 5, fee: 0 }); // $3.00 paid
  m.step({ t: 1020, u: 'book', token: 'CU', snap: true, bids: [[50, 10]], asks: [[52, 10]] });
  assert.equal(m.halted, null); // marked at the bid: 2.50 - 3.00 = -0.50
  assert.deepEqual(m.pnl(), { realized: 0, open: -0.5, total: -0.5 });
  m.step({ t: 1030, u: 'book', token: 'CU', snap: true, bids: [], asks: [] }); // the book empties near the close
  assert.equal(m.halted, 'loss_stop:3.00'); // no book: open shares are worth nothing until settled
  const m2 = setup({ ...RISK, maxCycleUsd: 10, maxTotalUsd: 10, lossBudget: false, lossStopUsd: 3.5, maxOpenOrders: 5 });
  m2.m.step({ t: 900, u: 'book', token: 'CU', snap: true, bids: [[58, 10]], asks: [[60, 10]] });
  const [p2] = want(m2.m, m2.s, [buy('C', 60, 5)], 1000);
  m2.m.step({ t: 1010, u: 'fill', cid: p2.cid, token: 'CU', side: 'BUY', price: 60, size: 5, fee: 0 });
  assert.equal(m2.m.halted, null);
  m2.m.step({ t: 2000, u: 'result', cond: 'C', outcome: 'Down' }); // all lost: realized -3 (< 3.5)
  assert.equal(m2.m.halted, null);
  m2.m.step({ t: 2100, u: 'book', token: 'EU', snap: true, bids: [[58, 10]], asks: [[60, 10]] });
  const [p3] = want(m2.m, m2.s, [buy('E', 60, 1)], 2200);
  m2.m.step({ t: 2210, u: 'fill', cid: p3.cid, token: 'EU', side: 'BUY', price: 60, size: 1, fee: 0 });
  m2.m.step({ t: 2300, u: 'result', cond: 'E', outcome: 'Down' }); // -3.60 in total
  assert.equal(m2.m.halted, 'loss_stop:3.60');
  assert.deepEqual(want(m2.m, m2.s, [buy('C', 10, 2)], 3000), []);
  m2.m.step({ t: 4000, u: 'conn', src: 'acct', up: true });
  assert.equal(m2.m.halted, 'loss_stop:3.60'); // nothing un-halts it
  // the trader's latch file and its persisted realized P&L feed the next run's machine
  const next = new TradingMachine([new Script()], { risk: RISK, latched: 'loss_stop:3.60' });
  assert.equal(next.halted, 'loss_stop:3.60');
  const n2 = setup({ ...RISK, lossStopUsd: 5 }, { priorRealizedUsd: -4.5 });
  assert.deepEqual(blockedDuring(n2.m, () => assert.deepEqual(want(n2.m, n2.s, [buy('C', 50, 2)], 1000), [])), ['loss_budget']); // 4.5 + 1.0 > 5
});

test('halts: non-zero fee, unexpected rejection reason, unresolved order; expected rejections do not halt', () => {
  let x = setup();
  let [p] = want(x.m, x.s, [buy('C', 40, 2)], 1000);
  x.m.step({ t: 1001, u: 'rejected', cid: p.cid, reason: 'market_closed' });
  assert.equal(x.m.halted, null);
  [p] = want(x.m, x.s, [buy('C', 40, 2)], 3000);
  x.m.step({ t: 3001, u: 'fill', cid: p.cid, token: 'CU', side: 'BUY', price: 40, size: 2, fee: 0.001 });
  assert.equal(x.m.halted, 'fee:0.001');
  x = setup();
  [p] = want(x.m, x.s, [buy('C', 40, 2)], 1000);
  x.m.step({ t: 1001, u: 'rejected', cid: p.cid, reason: 'refused:kill_switch' });
  assert.equal(x.m.halted, 'reject:refused:kill_switch');
  x = setup();
  x.m.step({ t: 5, u: 'ctl', op: 'unresolved', cid: 'q' });
  assert.equal(x.m.halted, 'unresolved:unresolved:q');
});

test('kill (ctl event): no new orders, our own resting orders cancelled once, nothing else', () => {
  const { m, s } = setup({ ...RISK, maxOpenOrders: 5 });
  s.want = [buy('C', 10, 2, 'GTC')]; // a resting order stays wanted
  const [p] = tick(m, 1000);
  assert.deepEqual(m.step({ t: 1001, u: 'accepted', cid: p.cid, remaining: 2 }), []);
  assert.deepEqual(m.step({ t: 1002, u: 'ctl', op: 'kill', why: 'kill_file' }), [{ type: 'cancel', cid: p.cid }]);
  assert.equal(m.killed, true);
  // the kill step itself already cancelled our resting order; nothing more afterwards
  s.want = [buy('C', 10, 2, 'GTC'), buy('E', 10, 2)];
  assert.deepEqual(tick(m, 1003), []);
  assert.equal(m.st.orders.get(p.cid)!.cancelSent, true);
  assert.equal(m.gate({ type: 'cancel', cid: 'someone-elses' }, 2000), 'not_ours');
});

test('matching on a shared account: fill before ack, duplicates, late fill after close, foreign events dropped', () => {
  const { m, s } = setup({ ...RISK, maxOpenOrders: 5 });
  s.want = [buy('C', 40, 5)];
  const [p] = tick(m, 1000);
  s.want = [];
  const ev = (t: number, e: any): Event => ({ n: t, t, ...e });
  const acct = (kind: string, data: any) => JSON.stringify({ op: 'update', channel: 'account_events', sequence: 1, data: { kind, ...data } });
  // our placement request (hash inside the logged body), then a fill on the stream BEFORE the HTTP reply
  m.update(ev(1001, { k: 'req', id: 1, m: 'POST', u: 'https://x/order/v1/orders/signed', cid: p.cid, d: JSON.stringify({ order_hash: '0x' + 'ab'.repeat(32), signature: '[REDACTED]' }) }));
  const fill = (id: string, hash: string, size: number) => acct('fill', { role: 'TAKER', fill_id: id, order_id: 'V1', order_hash: hash, token_id: 'CU', side: 'BUY', price: 40, size: size * 100, price_scale: 100, size_scale: 100, settlement_mode: 'NORMAL', fee_micro: 0 });
  m.update(ev(1002, { k: 'in', c: 'agara-acct', d: fill('F1', '0x' + 'AB'.repeat(32), 3) }));
  assert.equal(m.st.positions.get('CU'), 3);
  assert.equal(m.st.fills[0].tag, 'script:t'); // attributed at once, by hash
  m.update(ev(1003, { k: 'in', c: 'agara-acct', d: fill('F1', '0x' + 'ab'.repeat(32), 3) })); // duplicate fill id
  assert.equal(m.st.positions.get('CU'), 3);
  // another process's fill on the same account stream: not ours
  m.update(ev(1004, { k: 'in', c: 'agara-acct', d: acct('fill', { role: 'MAKER', fill_id: 'MK', order_id: 'MAKER-1', order_hash: '0x' + 'cd'.repeat(32), token_id: 'CU', side: 'SELL', price: 40, size: 1000, price_scale: 100, size_scale: 100, settlement_mode: 'NORMAL', fee_micro: 0 }) }));
  m.update(ev(1004, { k: 'in', c: 'agara-acct', d: acct('order_cancelled', { order_id: 'MAKER-1', order_hash: '0x' + 'cd'.repeat(32), token_id: 'CU', side: 'SELL', price: 40, remaining_size: 0, price_scale: 100, size_scale: 100, reason: 'CANCEL_ALL' }) }));
  assert.equal(m.st.positions.get('CU'), 3);
  assert.equal(m.st.fills.length, 1);
  // the reply arrives: the order is known, then killed (FAK remainder)
  m.update(ev(1005, { k: 'res', id: 1, s: 200, ms: 4, d: JSON.stringify({ order_id: 'V1', status: 'OPEN' }) }));
  m.update(ev(1006, { k: 'in', c: 'agara-acct', d: acct('order_cancelled', { order_id: 'V1', order_hash: '0x' + 'ab'.repeat(32), token_id: 'CU', side: 'BUY', price: 40, remaining_size: 200, price_scale: 100, size_scale: 100, reason: 'UNFILLED' }) }));
  assert.equal(m.st.orders.size, 0);
  m.update(ev(1007, { k: 'in', c: 'agara-acct', d: acct('order_cancelled', { order_id: 'V1', order_hash: '0x' + 'ab'.repeat(32), token_id: 'CU', side: 'BUY', price: 40, remaining_size: 200, price_scale: 100, size_scale: 100, reason: 'UNFILLED' }) })); // duplicate
  // a fill reported after the order closed is still ours and keeps its tag
  m.update(ev(1008, { k: 'in', c: 'agara-acct', d: fill('F2', '0x' + 'ab'.repeat(32), 1) }));
  assert.equal(m.st.positions.get('CU'), 4);
  assert.deepEqual(m.st.fills.map((f) => [f.cid, f.tag, f.size]), [[p.cid, 'script:t', 3], [p.cid, 'script:t', 1]]);
  assert.equal(m.halted, null);
});

test('reconnect: blind while the account stream is down, unsynced until REST resync, warmup, orphans and position mismatch block', () => {
  const s = new Script();
  const m = new TradingMachine([s], { risk: { ...RISK, requireSync: true, armAfterMs: 5000 } });
  const ev = (t: number, e: any): Event => ({ n: t, t, ...e });
  m.update(ev(0, { k: 'boot', v: 1, cfg: {} }));
  m.step(cyc('C'));
  s.want = [buy('C', 40, 2)];
  const sub = JSON.stringify({ op: 'subscribed', channel: 'account_events' });
  m.update(ev(100, { k: 'open', c: 'agara-acct', url: 'wss://x' }));
  assert.equal(m.st.blind('acct', 200), true); // open is not enough: the subscription must be confirmed
  m.update(ev(150, { k: 'in', c: 'agara-acct', d: sub }));
  assert.deepEqual(blockedDuring(m, () => assert.deepEqual(tick(m, 1000), [])), ['unsynced']);
  const resync = (t: number, orders: any[], positions: any[]) => {
    m.update(ev(t, { k: 'req', id: t, m: 'POST', u: 'https://x/trade/v1/portfolio/open-orders/list', d: JSON.stringify({ token_ids: ['CU', 'CD'] }) }));
    m.update(ev(t + 1, { k: 'req', id: t + 1, m: 'POST', u: 'https://x/trade/v1/portfolio/positions/list', d: JSON.stringify({ condition_ids: ['C'] }) }));
    m.update(ev(t + 2, { k: 'res', id: t, s: 200, ms: 1, d: JSON.stringify({ orders, pagination: { next_cursor: null } }) }));
    m.update(ev(t + 3, { k: 'res', id: t + 1, s: 200, ms: 1, d: JSON.stringify({ positions }) }));
  };
  s.want = [];
  resync(2000, [], []);
  assert.deepEqual(blockedDuring(m, () => assert.deepEqual(want(m, s, [buy('C', 40, 2)], 3000), [])), ['warmup']);
  resync(4000, [], []); // the periodic resync (every 30 s live) must not restart the warmup
  const [p] = want(m, s, [buy('C', 40, 2)], 7100);
  assert.equal(p.type, 'place');
  m.step({ t: 7200, u: 'cancelled', cid: p.cid, reason: 'UNFILLED' });
  // the stream drops: blind; it comes back: unsynced again until a fresh resync
  m.update(ev(8000, { k: 'close', c: 'agara-acct', code: 1006 }));
  assert.deepEqual(blockedDuring(m, () => assert.deepEqual(want(m, s, [buy('C', 40, 2)], 9500), [])), ['account_blind']);
  m.update(ev(9600, { k: 'open', c: 'agara-acct', url: 'wss://x' }));
  m.update(ev(9700, { k: 'in', c: 'agara-acct', d: sub }));
  assert.deepEqual(blockedDuring(m, () => assert.deepEqual(want(m, s, [buy('C', 40, 2)], 11_000), [])), ['unsynced']);
  // an open order on our markets that is not ours (e.g. left by an earlier run): never cancelled, but we stop
  resync(12_000, [{ internal_id: 'OLD-1', order_hash: '0x' + '11'.repeat(32), token_id: 'CU', remaining_size_micro: '1000000' }], []);
  assert.deepEqual(blockedDuring(m, () => assert.deepEqual(want(m, s, [buy('C', 40, 2)], 20_000), [])), ['orphan_orders']);
  // a REST position we cannot explain with our own fills blocks that cycle
  resync(21_000, [], [{ token_id: 'CU', shares_micro: '5000000', exchange: 'AGARA' }]);
  assert.deepEqual(blockedDuring(m, () => assert.deepEqual(want(m, s, [buy('C', 40, 2)], 60_000), [])), ['position_mismatch']);
  assert.equal(m.halted, null);
});

test('place-cancel: FAK at 1c on a book whose ask is far above, one order, finished once it resolves; rest mode cancels by id', () => {
  const pc = new PlaceCancel({ mode: 'fak' });
  const m = new TradingMachine([pc], { risk: RISK });
  m.step(cyc('C')); m.step({ t: 1, u: 'conn', src: 'acct', up: true }); m.step({ t: 2, u: 'conn', src: 'agara', up: true });
  assert.deepEqual(m.step({ t: 1000, u: 'book', token: 'CU', snap: true, bids: [[1, 50]], asks: [[25, 10]] }), []); // ask 25 < 1 + 25 (minGapCents): could fill
  const [p] = m.step({ t: 2000, u: 'book', token: 'CU', snap: true, bids: [[30, 50]], asks: [[45, 10]] });
  assert.deepEqual({ ...p, cid: 'x' }, { type: 'place', cid: 'x', market: 'C', token: 'CU', side: 'BUY', price: 1, size: 20, tif: 'FAK', tag: 'place-cancel:fak' });
  assert.deepEqual(m.step({ t: 2100, u: 'timer' }), []);
  m.step({ t: 2200, u: 'cancelled', cid: p.cid, reason: 'UNFILLED' });
  assert.equal(m.finished(), true);
  assert.deepEqual(m.step({ t: 9000, u: 'book', token: 'CU', snap: true, bids: [[30, 50]], asks: [[45, 10]] }), []);
  const r = new PlaceCancel({ mode: 'rest', restMs: 2000 });
  const m2 = new TradingMachine([r], { risk: RISK });
  m2.step(cyc('C')); m2.step({ t: 1, u: 'conn', src: 'acct', up: true }); m2.step({ t: 2, u: 'conn', src: 'agara', up: true });
  const [q] = m2.step({ t: 2000, u: 'book', token: 'CU', snap: true, bids: [[30, 50]], asks: [[45, 10]] });
  assert.equal(q.type === 'place' && q.tif, 'GTC');
  m2.step({ t: 2050, u: 'accepted', cid: q.cid, remaining: 20 });
  assert.deepEqual(m2.step({ t: 3000, u: 'timer' }), []); // still resting
  assert.deepEqual(m2.step({ t: 4100, u: 'timer' }), [{ type: 'cancel', cid: q.cid }]);
  m2.step({ t: 4150, u: 'cancelled', cid: q.cid, reason: 'USER_CANCEL' });
  assert.equal(m2.finished(), true);
});

test('resync snapshots: incomplete or malformed ones are no resync, an older one never overwrites a newer one, scope is per cycle', () => {
  const s = new Script();
  const m = new TradingMachine([s], { risk: { ...RISK, requireSync: true } });
  const ev = (t: number, e: any): Event => ({ n: t, t, ...e });
  m.update(ev(0, { k: 'boot', v: 1, cfg: {} }));
  m.step(cyc('C')); m.step(cyc('E'));
  m.update(ev(10, { k: 'in', c: 'agara-acct', d: JSON.stringify({ op: 'subscribed', channel: 'account_events' }) }));
  let id = 0;
  const req = (t: number, kind: 'orders' | 'positions', scope: string[]) => { const i = ++id; m.update(ev(t, { k: 'req', id: i, m: 'POST', u: `https://x/trade/v1/portfolio/${kind === 'orders' ? 'open-orders' : 'positions'}/list`, d: JSON.stringify(kind === 'orders' ? { token_ids: scope } : { condition_ids: scope }) })); return i; };
  const res = (t: number, i: number, body: unknown) => m.update(ev(t, { k: 'res', id: i, s: 200, ms: 1, d: JSON.stringify(body) }));
  res(1001, req(1000, 'orders', ['CU', 'CD']), { orders: [] }); // no pagination: incomplete
  res(1003, req(1002, 'positions', ['C']), { positions: [{ token_id: 'CU', shares_micro: 'garbled' }] }); // bad row
  assert.equal(m.st.condSynced('C', 2000), false);
  const o1 = req(3000, 'orders', ['CU', 'CD']), o2 = req(3001, 'orders', ['CU', 'CD']);
  res(3002, o2, { orders: [{ internal_id: 'OLD', order_hash: '0x' + '22'.repeat(32), token_id: 'CU', remaining_size_micro: '1000000' }], pagination: { next_cursor: null } });
  res(3003, o1, { orders: [], pagination: { next_cursor: null } }); // older, arrives later: ignored
  assert.deepEqual(m.st.orphans, ['OLD']);
  res(3005, req(3004, 'positions', ['C']), { positions: [] });
  assert.equal(m.st.condSynced('C', 4000), true);
  assert.equal(m.st.condSynced('E', 4000), false); // E was never covered: it cannot trade on C's snapshot
  assert.deepEqual(blockedDuring(m, () => want(m, s, [buy('E', 40, 2)], 4000)), ['unsynced']);
});

test('reserve: REST says FILLED but the stream showed less -> the missing part stays at risk; restore carries open positions over', () => {
  const { m, s } = setup({ ...RISK, maxCycleUsd: 1, maxTotalUsd: 1, lossStopUsd: 100 });
  const [p] = want(m, s, [buy('C', 40, 2)], 1000);
  m.step({ t: 1010, u: 'fill', cid: p.cid, token: 'CU', side: 'BUY', price: 40, size: 1, fee: 0 }); // 0.40 seen
  m.step({ t: 1020, u: 'ack', cid: p.cid, oid: 'V', status: 'FILLED', terminal: true });
  tick(m, 5000); // settle window passed: closed, the unseen share kept in reserve
  assert.equal(m.st.orders.size, 0);
  assert.equal(m.st.reserve.get('C'), 0.4);
  assert.deepEqual(blockedDuring(m, () => assert.deepEqual(want(m, s, [buy('C', 40, 1)], 6000), [])), ['cycle_cap']); // 0.40 + 0.40 + 0.40 > 1
  const rows = m.st.openRows();
  assert.deepEqual(rows.map((r) => [r.cond, r.cost, r.reserve, r.positions.CU]), [['C', 0.4, 0.4, 1]]);
  const next = new TradingMachine([new Script()], { risk: RISK, restore: rows });
  assert.equal(next.st.cost.get('C'), 0.4);
  assert.equal(next.st.positions.get('CU'), 1);
  next.step({ t: 9000, u: 'result', cond: 'C', outcome: 'Down' });
  assert.equal(Math.round(next.pnl().realized * 100) / 100, -0.8); // the cost and the unexplained reserve
});

test('reserves: a partial cancel with fills not yet seen; late fills consume the reserve (no double count); unfinished orders persisted', () => {
  const { m, s } = setup({ ...RISK, maxCycleUsd: 10, maxTotalUsd: 10, lossStopUsd: 100, maxSharesPerOrder: 100 });
  const [p] = want(m, s, [buy('C', 40, 4)], 1000);
  m.step({ t: 1010, u: 'fill', cid: p.cid, token: 'CU', side: 'BUY', price: 40, size: 1, fee: 0 });
  m.step({ t: 1020, u: 'cancelled', cid: p.cid, reason: 'UNFILLED', remaining: 1 }); // venue: 3 executed, we saw 1
  assert.equal(m.st.reserve.get('C'), 0.8);
  m.step({ t: 1030, u: 'fill', cid: p.cid, fillId: 'late', token: 'CU', side: 'BUY', price: 40, size: 2, fee: 0 }); // the missing fills arrive
  assert.equal(m.st.reserve.get('C'), undefined);
  assert.equal(Math.round(m.st.cost.get('C')! * 100) / 100, 1.2);
  m.step({ t: 2000, u: 'result', cond: 'C', outcome: 'Down' });
  assert.equal(Math.round(m.pnl().realized * 100) / 100, -1.2); // not -2.0
  // REST FILLED, then the cycle settles inside the grace window: the missing part is charged once, and a late fill refunds it
  const g = setup({ ...RISK, maxCycleUsd: 10, maxTotalUsd: 10, lossStopUsd: 100 });
  const [q] = want(g.m, g.s, [buy('C', 40, 2)], 1000);
  g.m.step({ t: 1010, u: 'fill', cid: q.cid, token: 'CU', side: 'BUY', price: 40, size: 1, fee: 0 });
  g.m.step({ t: 1020, u: 'ack', cid: q.cid, oid: 'V', status: 'FILLED', terminal: true });
  g.m.step({ t: 1500, u: 'result', cond: 'C', outcome: 'Down' });
  tick(g.m, 6000);
  assert.equal(g.m.st.reserve.get('C'), undefined); // nothing stranded on a settled cycle
  assert.equal(Math.round(g.m.pnl().realized * 100) / 100, -0.8);
  g.m.step({ t: 7000, u: 'fill', cid: q.cid, fillId: 'late2', token: 'CU', side: 'BUY', price: 40, size: 1, fee: 0 });
  assert.equal(Math.round(g.m.pnl().realized * 100) / 100, -0.8); // the real fill replaces the charge
  // an order still unfinished at shutdown is carried over at its full notional
  const h = setup({ ...RISK, maxCycleUsd: 10, maxTotalUsd: 10 });
  want(h.m, h.s, [buy('E', 50, 4)], 1000);
  assert.deepEqual(h.m.st.openRows().map((r) => [r.cond, r.cost, r.reserve]), [['E', 0, 2]]);
});

test('trailing protection: sizes and caps step down below the high-water mark, come back on recovery, and the trail stop halts', () => {
  const risk = { ...RISK, maxSharesPerOrder: 40, maxCycleUsd: 20, maxTotalUsd: 20, lossStopUsd: 100, lossBudget: false, maxOpenOrders: 5, maxOrdersPerMin: 50, maxOrdersPerHour: 500, halfSizeDdUsd: 3, quarterSizeDdUsd: 6, trailStopUsd: 40 }; // the stop is far away here: this part is about the size steps
  const books = (m: TradingMachine) => { for (const c of ['C', 'E']) m.step({ t: 900, u: 'book', token: `${c}U`, snap: true, bids: [[49, 100]], asks: [[50, 100]] }); };
  // at the mark: full size
  const a = setup(risk, { priorRealizedUsd: 10 }); books(a.m);
  assert.equal(a.m.peakUsd, 10); assert.equal(a.m.sizeScale(), 1); assert.equal(a.m.st.sizeScale, 1);
  assert.equal(want(a.m, a.s, [buy('C', 50, 40)], 1000).length, 1); // 40 shares, $20: allowed at full size
  // 4 below the mark (earlier runs peaked at 10, ledger now 6): half size
  const b = setup(risk, { priorRealizedUsd: 6, priorPeakUsd: 10 }); books(b.m);
  assert.equal(b.m.sizeScale(), 0.5); assert.equal(b.m.st.sizeScale, 0.5);
  assert.deepEqual(blockedDuring(b.m, () => assert.equal(want(b.m, b.s, [buy('C', 50, 21)], 1000).length, 0)), ['max_shares']); // 21 > 40 x 0.5
  const [p] = want(b.m, b.s, [buy('C', 50, 20)], 1001); // 20 shares, $10 = the halved total cap
  assert.ok(p);
  assert.deepEqual(blockedDuring(b.m, () => assert.equal(want(b.m, b.s, [buy('E', 50, 2)], 1002).length, 0)), ['total_cap']); // 10 + 1 > 20 x 0.5
  // the position wins: +$10 -> ledger 16 = a new high: full size again
  b.m.step({ t: 1010, u: 'fill', cid: p.cid, token: 'CU', side: 'BUY', price: 50, size: 20, fee: 0 });
  b.m.step({ t: 2000, u: 'result', cond: 'C', outcome: 'Up' });
  tick(b.m, 2001);
  assert.equal(b.m.peakUsd, 16); assert.equal(b.m.st.sizeScale, 1);
  assert.equal(want(b.m, b.s, [buy('E', 50, 40)], 2002).length, 1);
  // 7 below the mark: quarter size
  const c = setup(risk, { priorRealizedUsd: 3, priorPeakUsd: 10 }); books(c.m);
  assert.equal(c.m.st.sizeScale, 0.25);
  assert.deepEqual(blockedDuring(c.m, () => assert.equal(want(c.m, c.s, [buy('C', 50, 11)], 1000).length, 0)), ['max_shares']); // 11 > 10
  assert.equal(want(c.m, c.s, [buy('C', 50, 10)], 1001).length, 1);
  assert.equal(c.m.halted, null);
  // the trail stop, 8 below the mark: halted (realized 2 against a mark of 10), and nothing is placed
  const d = setup({ ...risk, trailStopUsd: 8 }, { priorRealizedUsd: 2, priorPeakUsd: 10 }); books(d.m);
  assert.match(d.m.halted ?? '', /^trail_stop:8\.00$/);
  assert.equal(want(d.m, d.s, [buy('C', 50, 5)], 1000).length, 0);
  // the trail budget: ledger 5 against a mark of 10 leaves 8 - 5 = $3 of premium room; a book marked at 1 does not halt
  // (the stop counts the REALIZED ledger only); the loss at settlement (-$3 -> ledger 2, 8 below) does
  const e = setup({ ...risk, quarterSizeDdUsd: Infinity, halfSizeDdUsd: Infinity, trailStopUsd: 8 }, { priorRealizedUsd: 5, priorPeakUsd: 10 }); books(e.m);
  assert.deepEqual(blockedDuring(e.m, () => assert.equal(want(e.m, e.s, [buy('C', 50, 7)], 999).length, 0)), ['trail_budget']); // 5 + 3.50 > 8
  const [q] = want(e.m, e.s, [buy('C', 50, 6)], 1000); // 5 + 3.00 = 8: allowed
  e.m.step({ t: 1010, u: 'fill', cid: q.cid, token: 'CU', side: 'BUY', price: 50, size: 6, fee: 0 });
  assert.deepEqual(blockedDuring(e.m, () => assert.equal(want(e.m, e.s, [buy('E', 50, 1)], 1200).length, 0)), ['trail_budget']); // nothing left
  e.m.step({ t: 1500, u: 'book', token: 'CU', snap: true, bids: [[1, 100]], asks: [[2, 100]] });
  assert.equal(e.m.halted, null);
  e.m.step({ t: 2000, u: 'result', cond: 'C', outcome: 'Down' });
  assert.match(e.m.halted ?? '', /^trail_stop:8\.00$/);
  // all three off (the default): nothing changes, whatever the mark
  const f = setup({ ...RISK, maxCycleUsd: 20, maxTotalUsd: 20, lossStopUsd: 100, lossBudget: false, maxSharesPerOrder: 40 }, { priorRealizedUsd: -50, priorPeakUsd: 500 }); books(f.m);
  assert.equal(f.m.st.sizeScale, 1); assert.equal(f.m.halted, null);
  assert.equal(want(f.m, f.s, [buy('C', 50, 40)], 1000).length, 1);
});

test('ddHaltUsd: halts once the realized ledger is that far below its high-water mark, without reserving premium before a BUY', () => {
  // a favourite-buying shape: every order risks its whole premium ($9.90 for 10 shares at 99c) to win 10c. trailStopUsd 8 would
  // refuse every such order (trail_budget); ddHaltUsd 8 lets them through and halts after the first one that loses.
  const risk = { ...RISK, maxSharesPerOrder: 10, maxCycleUsd: 10, maxTotalUsd: 20, lossStopUsd: 100, lossBudget: false, maxOpenOrders: 5, maxOrdersPerMin: 50, maxOrdersPerHour: 500 };
  const books = (m: TradingMachine) => { for (const c of ['C', 'E']) m.step({ t: 900, u: 'book', token: `${c}U`, snap: true, bids: [[98, 100]], asks: [[99, 100]] }); };
  const t = setup({ ...risk, trailStopUsd: 8 }); books(t.m);
  assert.deepEqual(blockedDuring(t.m, () => assert.equal(want(t.m, t.s, [buy('C', 99, 10)], 1000).length, 0)), ['trail_budget']);
  const a = setup({ ...risk, ddHaltUsd: 8 }); books(a.m);
  const [p] = want(a.m, a.s, [buy('C', 99, 10)], 1000);
  assert.ok(p, 'no premium reserve against ddHaltUsd');
  a.m.step({ t: 1010, u: 'fill', cid: p.cid, token: 'CU', side: 'BUY', price: 99, size: 10, fee: 0 });
  a.m.step({ t: 1500, u: 'book', token: 'CU', snap: true, bids: [[1, 100]], asks: [[2, 100]] }); // a collapsed mark is not a realized loss
  assert.equal(a.m.halted, null);
  a.m.step({ t: 2000, u: 'result', cond: 'C', outcome: 'Up' }); // +$0.10: a new high
  tick(a.m, 2001);
  assert.equal(a.m.halted, null); assert.equal(Math.round(a.m.peakUsd * 100), 10);
  const [q] = want(a.m, a.s, [buy('E', 99, 10)], 2002);
  a.m.step({ t: 2010, u: 'fill', cid: q.cid, token: 'EU', side: 'BUY', price: 99, size: 10, fee: 0 });
  a.m.step({ t: 3000, u: 'result', cond: 'E', outcome: 'Down' }); // -$9.90: 9.90 below the mark
  assert.match(a.m.halted ?? '', /^dd_halt:9\.90$/);
  assert.equal(want(a.m, a.s, [buy('C', 99, 1)], 3001).length, 0);
  // counted from earlier runs' high-water mark too; null / absent = off
  const b = setup({ ...risk, ddHaltUsd: 8 }, { priorRealizedUsd: 2, priorPeakUsd: 10 }); books(b.m);
  assert.match(b.m.halted ?? '', /^dd_halt:8\.00$/);
  const c = setup({ ...risk, ddHaltUsd: null as unknown as number }, { priorRealizedUsd: -50, priorPeakUsd: 10 }); books(c.m);
  assert.equal(c.m.halted, null);
});
