// free signals: https://194-242-56-10.sslip.io/m/gh
// Several strategies in one trading machine: config shape, the shared one-order-in-flight gate, momentum's sell-back
// through the gate next to another strategy's position, and the per-strategy split of fills.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildMachine, strategiesOf } from '../../src/core/machines/trader.ts';
import { validateConfig } from '../../src/core/trader.ts';
import { byPrefix } from '../../src/sim/score.ts';
import { TradingMachine, type RiskConfig } from '../../src/sm/machine.ts';
import type { State, Update } from '../../src/sm/state.ts';
import { Momentum } from '../../src/sm/strategy/momentum.ts';
import type { Strategy, Wanted } from '../../src/sm/strategy/types.ts';

class Script implements Strategy {
  readonly name: string;
  want: Wanted[] = [];
  constructor(name: string) { this.name = name; }
  desired(_st: State, _now: number, _u: Update): Wanted[] { return this.want; }
}
const cyc = (cond: string, obsAt = 1_000_000): Update => ({ t: 0, u: 'cycle', cond, up: `${cond}U`, down: `${cond}D`, series: 's', sym: 'Crypto.BTC/USD', refAt: 0, obsAt });
const order = (tag: string, cond: string, price: number, size: number, side: 'BUY' | 'SELL' = 'BUY'): Wanted => ({ cond, token: `${cond}U`, side, price, size, tif: 'FAK', tag });
// Illustrative risk set for these tests.
const RISK: Partial<RiskConfig> = { maxSharesPerOrder: 6, maxCycleUsd: 4, maxSymbolUsd: 20, maxTotalUsd: 50, maxOrdersPerMin: 30, maxOrdersPerHour: 500, maxOpenOrders: 1, maxActionsPerSec: 4, lossStopUsd: 40, lossBudget: true, knownCyclesOnly: true, cryptoOnly: true, minNotionalUsd: 0.1 };
const blockedDuring = (m: TradingMachine, fn: () => unknown): Record<string, number> => { const before = new Map(m.blocked); fn(); return Object.fromEntries([...m.blocked].filter(([k, v]) => v > (before.get(k) ?? 0)).map(([k, v]) => [k, v - (before.get(k) ?? 0)])); };

test('config: strategies [{name, cfg}] next to the old single strategy; strict per entry; boot event of either shape builds the machine', () => {
  const live = JSON.parse(readFileSync('config/trader.live-example.json', 'utf8'));
  const multi = JSON.parse(readFileSync('config/trader.multi.example.json', 'utf8'));
  assert.deepEqual(validateConfig(live), []);
  assert.deepEqual(validateConfig(multi), []);
  assert.equal(multi.strategies[0].name, 'stale-quote'); // stale-quote first (it wins when both want the same instant)
  assert.equal(multi.executor, 'live');
  assert.deepEqual(multi.strategies[1], { name: 'momentum', cfg: { maxShares: 4, maxOrderUsd: 2 } });
  const { strategy: _s, ...noStrategy } = live;
  assert.ok(validateConfig(noStrategy).some((x) => x.includes('exactly one of strategy or strategies')));
  assert.ok(validateConfig({ ...live, strategies: multi.strategies }).some((x) => x.includes('exactly one'))); // both
  assert.ok(validateConfig({ ...noStrategy, strategies: [] }).some((x) => x.includes('non-empty')));
  const bad = (strategies: unknown[]) => validateConfig({ ...noStrategy, strategies } as any);
  assert.ok(bad([live.strategy, live.strategy]).some((x) => x.includes('given twice')));
  assert.ok(bad([live.strategy, { name: 'momentum', cfg: { maxShare: 5 } }]).some((x) => x.includes('unknown strategies[1].cfg key maxShare')));
  assert.ok(bad([live.strategy, { name: 'momentum', cfg: { maxShares: '5' } }]).some((x) => x.includes('strategies[1].cfg.maxShares must be a number')));
  assert.ok(bad([live.strategy, { name: 'momentum', cfg: { lookbackMs: 0 } }]).some((x) => x.includes('must be > 0')));
  assert.ok(bad([{ ...live.strategy, extra: 1 }]).some((x) => x.includes('unknown strategies[0] key extra')));
  assert.ok(bad([{ name: 'martingale' }]).some((x) => x.includes('strategies[0].name')));
  assert.ok(bad([null]).length > 0);
  assert.ok(validateConfig({ ...live, strategy: { ...live.strategy, typo: 1 } }).some((x) => x.includes('unknown strategy key typo')));

  // boot events: the old single-strategy shape still builds the same machine; the new one builds both, in order
  const t = { risk: RISK, cidPrefix: 't.' };
  assert.deepEqual(buildMachine({ trader: { ...t, strategy: live.strategy } }).strategies.map((s) => s.name), ['stale-quote']);
  assert.deepEqual(buildMachine({ trader: { ...t, strategies: multi.strategies } }).strategies.map((s) => s.name), ['stale-quote', 'momentum']);
  assert.equal((buildMachine({ trader: { ...t, strategies: multi.strategies } }).strategies[1] as Momentum).cfg.maxOrderUsd, 2);
  assert.throws(() => strategiesOf({}), /no strategy/);
});

test('two strategies wanting orders at the same instant: one order leaves, the other is held by the gate (never an edge in_flight refusal)', () => {
  const a = new Script('stale-quote'), b = new Script('momentum');
  const m = new TradingMachine([a, b], { risk: RISK });
  m.step(cyc('C')); m.step(cyc('E'));
  m.step({ t: 1, u: 'conn', src: 'acct', up: true });
  const both = (t: number, wa: Wanted[], wb: Wanted[]) => { a.want = wa; b.want = wb; const out = m.step({ t, u: 'timer' }); a.want = []; b.want = []; return out; };
  // different cycles: reconcile plans both, the gate lets the first through and holds the second
  let out: ReturnType<typeof both> = [];
  assert.deepEqual(blockedDuring(m, () => { out = both(1000, [order('stale-quote:lift-up-ask', 'C', 40, 5)], [order('momentum:entry-up', 'E', 30, 5)]); }), { max_open_orders: 1 });
  assert.deepEqual(out.map((x) => x.type === 'place' && x.tag), ['stale-quote:lift-up-ask']);
  // still in flight: nothing from either
  assert.deepEqual(blockedDuring(m, () => assert.deepEqual(both(1010, [], [order('momentum:entry-up', 'E', 30, 5)]), [])), { max_open_orders: 1 });
  // the same cycle: reconcile itself plans only one (a cycle with an unfinished order gets nothing new)
  m.step({ t: 1020, u: 'cancelled', cid: out[0].cid, reason: 'UNFILLED' });
  out = both(1030, [order('stale-quote:lift-up-ask', 'C', 40, 5)], [order('momentum:entry-up', 'C', 41, 5)]);
  assert.equal(out.length, 1);
  m.step({ t: 1040, u: 'cancelled', cid: out[0].cid, reason: 'UNFILLED' });
  // once nothing is in flight the waiting strategy goes
  out = both(1050, [], [order('momentum:entry-up', 'E', 30, 5)]);
  assert.deepEqual(out.map((x) => x.type === 'place' && x.tag), ['momentum:entry-up']);
  assert.equal(m.halted, null);
});

test('momentum sell-back next to a stale-quote position on the same token: passes a full cycle cap, sells only its own shares (also after a replayed fill), P&L adds up per strategy', () => {
  const mom = new Momentum({ maxShares: 4, maxOrderUsd: 2 });
  const s = new Script('stale-quote'); // also injects momentum's entry: its entry signal needs an hour of prices
  const risk = { ...RISK, maxCycleUsd: 3.73 }; // exactly what the two buys below put at risk
  const m = new TradingMachine([s, mom], { risk });
  m.step(cyc('C'));
  m.step({ t: 1, u: 'conn', src: 'acct', up: true });
  const px = (t: number) => m.step({ t, u: 'px', sym: 'Crypto.BTC/USD', p: 90_000, pt: t });
  const book = (t: number, bid: number, ask: number) => m.step({ t, u: 'book', token: 'CU', snap: true, bids: [[bid, 10]], asks: [[ask, 10]] });
  const want = (t: number, w: Wanted) => { s.want = [w]; const out = m.step({ t, u: 'timer' }); s.want = []; return out; };
  px(900); book(900, 45, 46);
  const [p1] = want(1000, order('stale-quote:lift-up-ask', 'C', 46, 3));
  m.step({ t: 1010, u: 'fill', cid: p1.cid, fillId: 'F1', token: 'CU', side: 'BUY', price: 46, size: 3, fee: 0 });
  book(1500, 46, 47);
  const [p2] = want(2000, { ...order('momentum:entry-up', 'C', 47, 5), meta: { edge: 10 } });
  m.step({ t: 2010, u: 'fill', cid: p2.cid, fillId: 'F2', token: 'CU', side: 'BUY', price: 47, size: 5, fee: 0 });
  m.step({ t: 2011, u: 'fill', cid: p2.cid, fillId: 'F2', token: 'CU', side: 'BUY', price: 47, size: 5, fee: 0 }); // replayed after a reconnect
  assert.equal(m.st.positions.get('CU'), 8);
  // the cycle cap is full: another buy is refused, whichever strategy asks
  assert.deepEqual(blockedDuring(m, () => assert.deepEqual(want(3000, order('stale-quote:lift-up-ask', 'C', 47, 1)), [])), { cycle_cap: 1 });
  // holdMs (10 s) after the fill momentum sells back at bid - exitSlipCents (2): its 5 shares, not the stale-quote ones
  // (nor 10 counted twice)
  book(11_000, 45, 47);
  assert.deepEqual(px(11_500).filter((a) => a.type === 'place'), []); // not due yet
  const exits = px(12_100);
  assert.equal(exits.length, 1);
  const ex = exits[0];
  assert.ok(ex.type === 'place');
  assert.deepEqual([ex.side, ex.token, ex.price, ex.size, ex.tif, ex.tag], ['SELL', 'CU', 43, 5, 'FAK', 'momentum:exit']);
  m.step({ t: 12_110, u: 'fill', cid: ex.cid, fillId: 'F3', token: 'CU', side: 'SELL', price: 45, size: 5, fee: 0 });
  assert.equal(m.st.positions.get('CU'), 3);
  assert.deepEqual(px(14_000).filter((a) => a.type === 'place'), []); // nothing more to sell
  // a sell beyond our own shares never passes
  assert.deepEqual(blockedDuring(m, () => want(14_500, order('momentum:exit', 'C', 40, 4, 'SELL'))), { sell_exceeds_position: 1 });
  // ledger: cost = 1.38 + 2.35 - 2.25; Up settles -> 3 - 1.48 = 1.52 = stale-quote 3 x 0.54 + momentum 5 x (0.45 - 0.47)
  assert.ok(Math.abs(m.st.cost.get('C')! - 1.48) < 1e-9);
  m.step({ t: 20_000, u: 'result', cond: 'C', outcome: 'Up' });
  assert.ok(Math.abs(m.pnl().realized - 1.52) < 1e-9);
  assert.deepEqual(m.st.openRows(), []);
  const fills = m.st.fills.map((f) => ({ ...f, pnl: ((f.side === 'BUY' ? 1 : -1) * (100 - f.price) * f.size) / 100 }));
  const rows = byPrefix([{ tag: 'stale-quote:lift-up-ask', filled: 3 }, { tag: 'stale-quote:lift-up-ask', filled: 0 }, { tag: 'momentum:entry-up', filled: 5 }, { tag: 'momentum:exit', filled: 5 }], fills);
  assert.deepEqual(rows, [
    { strategy: 'momentum', orders: 2, filledOrders: 2, fills: 2, buys: 1, sells: 1, cost: 2.35, settledFills: 2, pnl: -0.1 },
    { strategy: 'stale-quote', orders: 2, filledOrders: 1, fills: 1, buys: 1, sells: 0, cost: 1.38, settledFills: 1, pnl: 1.62 },
  ]);
  assert.equal(m.halted, null);
});

test('Decoder lead: binance-fut drives the fast price and Bybit is ignored; default is the other way round', async () => {
  const { Decoder } = await import('../../src/sm/state.ts');
  const bn = (b: string, a: string) => ({ n: 1, t: 1000, k: 'in' as const, c: 'binance-fut', d: JSON.stringify({ stream: 'btcusdt@bookTicker', data: { s: 'BTCUSDT', b, a, T: 1 } }) });
  const by = { n: 2, t: 1001, k: 'in' as const, c: 'bybit', d: JSON.stringify({ topic: 'orderbook.1.BTCUSDT', type: 'snapshot', ts: 1, data: { s: 'BTCUSDT', b: [['100', '1']], a: [['101', '1']] } }) };
  const lead = new Decoder({ lead: 'binance-fut' });
  assert.deepEqual(lead.decode(bn('64000.1', '64000.2')), [{ t: 1000, u: 'bybit', sym: 'BTCUSDT', b: 64000.1, a: 64000.2 }]);
  assert.deepEqual(lead.decode(bn('64000.1', '64000.2')), [{ t: 1000, u: 'tick', sym: 'BTCUSDT' }]); // unchanged quote: liveness only
  assert.deepEqual(lead.decode(by), []);
  assert.deepEqual(lead.decode({ n: 3, t: 1002, k: 'open', c: 'binance-fut', url: 'x' }), [{ t: 1002, u: 'conn', src: 'bybit', up: true }]);
  const dflt = new Decoder();
  assert.deepEqual(dflt.decode(bn('1', '2')), []);
  assert.equal(dflt.decode(by).length, 1);
});
