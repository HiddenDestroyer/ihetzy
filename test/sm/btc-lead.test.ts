// The btc-lead strategy (src/sm/strategy/btc-lead.ts): its default rule, decided on the state as of the update.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { State, type Update } from '../../src/sm/state.ts';
import { TradingMachine } from '../../src/sm/machine.ts';
import { Phi } from '../../src/sm/math.ts';
import { BtcLead, BTC_LEAD_FROZEN, type BtcLeadConfig } from '../../src/sm/strategy/btc-lead.ts';
import { makeStrategy } from '../../src/sm/strategy/index.ts';
import type { Wanted } from '../../src/sm/strategy/types.ts';

const B = 1_000_000, T = B + 100_000; // T: the decision; the ETH cycle runs B .. B + 400 s
const ETH = 'Crypto.ETH/USD', BTC = 'Crypto.BTC/USD';

/** A state with one ETH cycle (cond E, tokens eu / ed) and one BTC cycle (cond X), relay history, Bybit quotes alive
 * every 100 ms up to `T - 10`, a fresh book, and BTC at 60000. */
function rig(cfg: Partial<BtcLeadConfig> = {}, book: { bid?: [number, number]; ask?: [number, number]; at?: number } = {}) {
  const st = new State(), s = new BtcLead(cfg);
  const feed = (u: Update): Wanted[] => { st.apply(u); s.after(st, u); return s.desired(st, u.t, u); };
  feed({ t: B - 2000, u: 'bybit', sym: 'ETHUSDT', b: 1999.9, a: 2000.1 });
  feed({ t: B - 2000, u: 'bybit', sym: 'BTCUSDT', b: 59999.5, a: 60000.5 });
  for (let i = 0; i < 100; i++) { const t = B - 1000 + i * 1000; feed({ t, u: 'px', sym: ETH, p: 2000 * (1 + 1e-4 * Math.sin(i)), pt: t }); feed({ t, u: 'px', sym: BTC, p: 60000, pt: t }); }
  feed({ t: B, u: 'cycle', cond: 'E', up: 'eu', down: 'ed', series: 'eth-5m', sym: ETH, refAt: B, obsAt: B + 400_000 });
  feed({ t: B, u: 'cycle', cond: 'X', up: 'xu', down: 'xd', series: 'btc-5m', sym: BTC, refAt: B, obsAt: B + 400_000 });
  feed({ t: B, u: 'ref', cond: 'E', ref: 2000 }); feed({ t: B, u: 'ref', cond: 'X', ref: 60000 });
  feed({ t: book.at ?? T - 1000, u: 'book', token: 'eu', snap: true, bids: [book.bid ?? [48, 30]], asks: [book.ask ?? [50, 25.557]] });
  feed({ t: book.at ?? T - 1000, u: 'book', token: 'xu', snap: true, bids: [[48, 30]], asks: [[50, 30]] });
  for (let t = T - 1500; t < T; t += 100) { feed({ t, u: 'tick', sym: 'ETHUSDT' }); feed({ t: t + 1, u: 'tick', sym: 'BTCUSDT' }); }
  return { st, s, feed };
}
const btc = (t: number, bp: number): Update => { const m = 60000 * Math.exp(bp / 1e4); return { t, u: 'bybit', sym: 'BTCUSDT', b: m - 0.5, a: m + 0.5 }; };

test('btc-lead: a 4 bp BTC move with ETH quiet buys the ETH cycle Up at the ask, all displayed shares', () => {
  const { st, feed } = rig();
  const w = feed(btc(T, 4));
  assert.equal(w.length, 1);
  const px = st.pxLast(ETH)!, by = st.bybit.get('ETHUSDT')!, left = (B + 400_000 - T) / 1000;
  const scale = px.sig * Math.sqrt(left), z = Math.log((by.mid * px.basis) / st.cycles.get('E')!.ref!) / scale, r = 1e4 * Math.log(60000 * Math.exp(4e-4) / 60000);
  const delta = 100 * (Phi(z + (1.0 * r) / 1e4 / scale) - Phi(z));
  assert.deepEqual({ ...w[0], meta: undefined }, { cond: 'E', token: 'eu', side: 'BUY', price: 50, size: 25.55, tif: 'FAK', tag: 'btc-lead:up', meta: undefined });
  assert.ok(Math.abs(w[0].meta!.delta - delta) < 1e-9 && delta >= 4, JSON.stringify([w[0].meta, delta]));
  assert.ok(Math.abs(w[0].meta!.moveBp - 1.0 * r) < 1e-9);
  assert.equal(w[0].meta!.targetBp, 0);
});

test('btc-lead: a BTC fall buys Down at 100 - bid; SOL off when its beta is 0; deterministic', () => {
  const a = rig().feed(btc(T, -4)), b = rig().feed(btc(T, -4));
  assert.equal(a.length, 1);
  assert.equal(a[0].token, 'ed'); assert.equal(a[0].price, 52); assert.equal(a[0].size, 30); assert.equal(a[0].tag, 'btc-lead:down');
  assert.deepEqual(a, b);
  assert.deepEqual(rig({ ethBeta: 0 }).feed(btc(T, 4)), []);
});

test('btc-lead: no order without each condition of the default rule', () => {
  assert.deepEqual(rig().feed(btc(T, 2.9)), [], 'BTC move below 3 bp');
  { const { feed } = rig(); feed({ t: T - 20, u: 'bybit', sym: 'ETHUSDT', b: 2000.1, a: 2000.3 }); assert.deepEqual(feed(btc(T, 4)), [], 'ETH already moved 1 bp in the window'); }
  { const { feed } = rig(); feed({ t: T - 20, u: 'bybit', sym: 'ETHUSDT', b: 1999.7, a: 1999.9 }); assert.deepEqual(feed(btc(T, 4)), [], 'ETH moved against (not quiet)'); }
  { const { feed, st } = rig(); st.bybit.get('ETHUSDT')!.frames.splice(-11); assert.deepEqual(feed(btc(T, 4)), [], 'ETH quote not seen for > 1000 ms'); }
  { const { feed, st } = rig(); st.bybit.get('BTCUSDT')!.frames.splice(-11); assert.deepEqual(feed(btc(T, 4)), [], 'no BTC frame in the 1000 ms before the window start'); }
  assert.deepEqual(rig({}, { at: T - 2001 }).feed(btc(T, 4)), [], 'book older than 2 s');
  assert.deepEqual(rig({}, { bid: [4, 30] }).feed(btc(T, -4)), [], 'bid below 5');
  assert.deepEqual(rig({}, { ask: [96, 30] }).feed(btc(T, 4)), [], 'ask above 95');
  assert.deepEqual(rig().feed(btc(B + 400_000 - 29_000, 4)), [], 'less than 30 s left');
  assert.deepEqual(rig({ hurdleC: 99 }).feed(btc(T, 4)), [], 'predicted change below the hurdle');
  { const { feed, st } = rig(); (st.pxLast(ETH) as any).t = T - 2001; assert.deepEqual(feed(btc(T, 4)), [], 'relay older than 2 s'); }
  { const { feed } = rig(); feed({ t: T - 5, u: 'conn', src: 'pyth', up: false }); assert.deepEqual(feed(btc(T, 4)), [], 'relay feed down'); }
  { const { feed } = rig(); feed({ t: T - 5, u: 'gap', src: 'agara', token: 'eu' }); assert.deepEqual(feed(btc(T, 4)), [], 'book unknown after a gap'); }
  { const { feed } = rig(); assert.deepEqual(feed({ t: T, u: 'tick', sym: 'BTCUSDT' }), [], 'a tick is never a trigger'); }
  { const { feed } = rig(); assert.deepEqual(feed({ t: T, u: 'bybit', sym: 'ETHUSDT', b: 2010, a: 2010.2 }), [], 'only the source triggers'); }
});

test('btc-lead: 30 s cooldown per cycle from each decision; 500 ms trigger spacing armed by a 1 bp move', () => {
  { const { feed } = rig(); assert.equal(feed(btc(T, 4)).length, 1); for (let t = T + 100; t < T + 31_000; t += 100) { feed({ t, u: 'tick', sym: 'ETHUSDT' }); feed({ t: t + 1, u: 'tick', sym: 'BTCUSDT' }); }
    assert.deepEqual(feed(btc(T + 29_000, 0)), []); }
  { const { feed, st } = rig(); assert.equal(feed(btc(T, 4)).length, 1);
    // 29.95 s later: still cooling down (and that move arms the spacing); 30.5 s later, 550 ms after it: again
    for (let t = T + 100; t < T + 30_100; t += 100) { st.apply({ t, u: 'tick', sym: 'ETHUSDT' }); st.apply({ t: t + 1, u: 'tick', sym: 'BTCUSDT' }); }
    feed({ t: T + 29_800, u: 'book', token: 'eu', snap: true, bids: [[48, 30]], asks: [[50, 30]] });
    feed({ t: T + 29_850, u: 'px', sym: ETH, p: 2000, pt: T + 29_850 });
    assert.deepEqual(feed(btc(T + 29_950, 6)), []);
    st.apply({ t: T + 30_150, u: 'tick', sym: 'BTCUSDT' }); st.apply({ t: T + 30_150, u: 'tick', sym: 'ETHUSDT' });
    assert.deepEqual(feed(btc(T + 30_400, 10)), [], 'inside 500 ms of the 6 bp move that armed the spacing');
    st.apply({ t: T + 30_450, u: 'tick', sym: 'BTCUSDT' }); st.apply({ t: T + 30_450, u: 'tick', sym: 'ETHUSDT' });
    assert.equal(feed(btc(T + 30_500, 14)).length, 1); }
  { const { feed } = rig(); assert.deepEqual(feed(btc(T - 5, 1.2)), []); assert.deepEqual(feed(btc(T, 4.2)), [], 'inside 500 ms of the 1.2 bp event row'); }
  { const { feed } = rig({ rowCooldownMs: 0 }); feed(btc(T - 5, 1.2)); assert.equal(feed(btc(T, 4.2)).length, 1, 'spacing off'); }
});

test('btc-lead: maxShares caps the size; candidates are both sides of each eligible cycle, none while cooling down', () => {
  const { s, st, feed } = rig({ maxShares: 4 });
  assert.deepEqual(s.candidates(st, T).sort((x, y) => x.token.localeCompare(y.token)), [
    { token: 'ed', side: 'BUY', price: 52, size: 4, tif: 'FAK' }, { token: 'eu', side: 'BUY', price: 50, size: 4, tif: 'FAK' }]);
  const w = feed(btc(T, 4));
  assert.equal(w[0].size, 4);
  assert.deepEqual(s.candidates(st, T + 1), []);
  assert.deepEqual(makeStrategy('btc-lead', {}).name, 'btc-lead');
  assert.equal((makeStrategy('btc-lead', { maxShares: null } as any) as BtcLead).cfg.maxShares, Infinity);
  assert.deepEqual({ ...BTC_LEAD_FROZEN }, { source: 'BTCUSDT', ethBeta: 1.0, solBeta: 0.8, windowMs: 100, minSourceBp: 3, quietBp: 0.5, maxFrameAgeMs: 1000, rowCooldownMs: 500, rowArmBp: 1, hurdleC: 4, cooldownMs: 30_000, minLeftS: 30, minBid: 5, maxAsk: 95, maxBookAgeMs: 2000, stalePythMs: 2000, maxShares: Infinity, minShares: 0, sweepC: 0 });
});

test('btc-lead through the trading machine: the risk gate keeps the last word', () => {
  const mk = (risk: Record<string, unknown>) => {
    const m = new TradingMachine([new BtcLead({ maxShares: 4 })], { risk });
    const step = (u: Update) => m.step(u);
    step({ t: B - 2000, u: 'bybit', sym: 'ETHUSDT', b: 1999.9, a: 2000.1 });
    step({ t: B - 2000, u: 'bybit', sym: 'BTCUSDT', b: 59999.5, a: 60000.5 });
    for (let i = 0; i < 100; i++) { const t = B - 1000 + i * 1000; step({ t, u: 'px', sym: ETH, p: 2000 * (1 + 1e-4 * Math.sin(i)), pt: t }); }
    step({ t: B, u: 'cycle', cond: 'E', up: 'eu', down: 'ed', series: 'eth-5m', sym: ETH, refAt: B, obsAt: B + 400_000 });
    step({ t: T - 1000, u: 'book', token: 'eu', snap: true, bids: [[48, 30]], asks: [[50, 30]] });
    for (let t = T - 1500; t < T; t += 100) { step({ t, u: 'tick', sym: 'ETHUSDT' }); step({ t: t + 1, u: 'tick', sym: 'BTCUSDT' }); }
    return { m, acts: step(btc(T, 4)) };
  };
  const ok = mk({ knownCyclesOnly: true, cryptoOnly: true, symbols: [ETH, 'Crypto.SOL/USD'], maxSharesPerOrder: 4, maxOpenOrders: 1 });
  assert.equal(ok.acts.length, 1);
  assert.deepEqual({ ...ok.acts[0], cid: '' }, { type: 'place', cid: '', market: 'E', token: 'eu', side: 'BUY', price: 50, size: 4, tif: 'FAK', tag: 'btc-lead:up' });
  const other = mk({ symbols: ['Crypto.SOL/USD'] });
  assert.deepEqual(other.acts, []);
  assert.equal(other.m.blocked.get('not_listed'), 1);
  assert.deepEqual(mk({ maxCycleUsd: 1.5 }).acts, []); // 4 x 0.50 = 2.00 > 1.50
  assert.deepEqual(mk({ maxSharesPerOrder: 3 }).acts, []);
  assert.deepEqual(mk({ lossStopUsd: 1.5, lossBudget: true }).acts, []); // the worst case would exceed the loss budget
});

// Sibling rules: the same recipe with another source coin, one instance per source.
import { LEAD_PRESETS } from '../../src/sm/strategy/btc-lead.ts';
import { validateStrategy } from '../../src/core/trader.ts';

/** One BTC cycle (X) and one SOL cycle (S); ETH is the source. Quotes alive every 100 ms up to T - 10. */
function rigEth(cfg: Record<string, unknown> = {}) {
  const st = new State(), s = makeStrategy('eth-lead', cfg) as BtcLead, SOL = 'Crypto.SOL/USD';
  const feed = (u: Update): Wanted[] => { st.apply(u); s.after(st, u); return s.desired(st, u.t, u); };
  feed({ t: B - 2000, u: 'bybit', sym: 'ETHUSDT', b: 1999.9, a: 2000.1 });
  feed({ t: B - 2000, u: 'bybit', sym: 'BTCUSDT', b: 59999.5, a: 60000.5 });
  feed({ t: B - 2000, u: 'bybit', sym: 'SOLUSDT', b: 149.99, a: 150.01 });
  for (let i = 0; i < 100; i++) { const t = B - 1000 + i * 1000, w = 1 + 1e-4 * Math.sin(i); feed({ t, u: 'px', sym: BTC, p: 60000 * w, pt: t }); feed({ t, u: 'px', sym: SOL, p: 150 * w, pt: t }); feed({ t, u: 'px', sym: ETH, p: 2000, pt: t }); }
  feed({ t: B, u: 'cycle', cond: 'X', up: 'xu', down: 'xd', series: 'btc-5m', sym: BTC, refAt: B, obsAt: B + 400_000 });
  feed({ t: B, u: 'cycle', cond: 'S', up: 'su', down: 'sd', series: 'sol-5m', sym: SOL, refAt: B, obsAt: B + 400_000 });
  feed({ t: B, u: 'cycle', cond: 'E', up: 'eu', down: 'ed', series: 'eth-5m', sym: ETH, refAt: B, obsAt: B + 400_000 });
  feed({ t: B, u: 'ref', cond: 'X', ref: 60000 }); feed({ t: B, u: 'ref', cond: 'S', ref: 150 }); feed({ t: B, u: 'ref', cond: 'E', ref: 2000 });
  for (const tok of ['xu', 'su', 'eu']) feed({ t: T - 1000, u: 'book', token: tok, snap: true, bids: [[48, 30]], asks: [[50, 30]] });
  for (let t = T - 1500; t < T; t += 100) { feed({ t, u: 'tick', sym: 'ETHUSDT' }); feed({ t: t + 1, u: 'tick', sym: 'BTCUSDT' }); feed({ t: t + 2, u: 'tick', sym: 'SOLUSDT' }); }
  return { st, s, feed };
}
const eth = (t: number, bp: number): Update => { const m = 2000 * Math.exp(bp / 1e4); return { t, u: 'bybit', sym: 'ETHUSDT', b: m - 0.1, a: m + 0.1 }; };

test('eth-lead: an ETH move with SOL and BTC quiet buys their cycles, never an ETH cycle; own name, tag and betas', () => {
  const { s, st, feed } = rigEth({ maxShares: 8 });
  assert.equal(s.name, 'eth-lead');
  assert.deepEqual(s.cfg.betas, LEAD_PRESETS['eth-lead'].betas);
  assert.deepEqual(s.candidates(st, T).map((c) => c.token).sort(), ['sd', 'su', 'xd', 'xu'], 'both sides of the SOL and BTC cycles; the source coin is never a target');
  const w = feed(eth(T, 8));
  assert.deepEqual(w.map((x) => [x.cond, x.token, x.price, x.size, x.tag]).sort(), [['S', 'su', 50, 8, 'eth-lead:up'], ['X', 'xu', 50, 8, 'eth-lead:up']]);
  const r = 1e4 * Math.log(2000 * Math.exp(8e-4) / 2000);
  assert.ok(Math.abs(w.find((x) => x.cond === 'X')!.meta!.moveBp - 0.5 * r) < 1e-9);
  assert.ok(Math.abs(w.find((x) => x.cond === 'S')!.meta!.moveBp - 0.8 * r) < 1e-9);
  // a fall buys Down; a BTC move triggers nothing here; a target that already moved with ETH is skipped
  assert.deepEqual(rigEth({ maxShares: 8 }).feed(eth(T, -8)).map((x) => [x.token, x.price, x.tag]).sort(), [['sd', 52, 'eth-lead:down'], ['xd', 52, 'eth-lead:down']]);
  assert.deepEqual(rigEth().feed(btc(T, 8)), []);
  { const { feed: f } = rigEth({ maxShares: 8 }); f({ t: T - 20, u: 'bybit', sym: 'BTCUSDT', b: 60005.5, a: 60006.5 }); assert.deepEqual(f(eth(T, 8)).map((x) => x.cond), ['S'], 'BTC already moved 1 bp the same way: only SOL'); }
  assert.deepEqual(rigEth().feed(eth(T, 2.9)), [], 'below 3 bp');
});

test('lead siblings: registered, validated, and btc-lead itself is unchanged', () => {
  assert.equal(makeStrategy('sol-lead', {}).name, 'sol-lead');
  assert.deepEqual((makeStrategy('sol-lead', {}) as BtcLead).cfg.betas, { BTCUSDT: 0.4, ETHUSDT: 0.5 });
  assert.equal((makeStrategy('sol-lead', {}) as BtcLead).cfg.source, 'SOLUSDT');
  const plain = makeStrategy('btc-lead', {}) as BtcLead;
  assert.equal(plain.name, 'btc-lead'); assert.equal(plain.cfg.betas, undefined); assert.equal(plain.cfg.source, 'BTCUSDT');
  // a betas map that names the source drops it; an explicit map in the config equals the preset
  assert.equal((makeStrategy('eth-lead', { betas: { SOLUSDT: 0.8, BTCUSDT: 0.5 }, source: 'ETHUSDT' }) as BtcLead).name, 'eth-lead');
  assert.deepEqual(validateStrategy({ name: 'eth-lead', cfg: { source: 'ETHUSDT', betas: { SOLUSDT: 0.8, BTCUSDT: 0.5 }, hurdleC: 4, maxShares: 4, minShares: 2 } }), []);
  assert.deepEqual(validateStrategy({ name: 'sol-lead', cfg: { maxShares: 4 } }), []);
  assert.equal(validateStrategy({ name: 'eth-lead', cfg: { betas: { ETHUSDT: 1 } } }).length, 1, 'the source as its own target');
  assert.equal(validateStrategy({ name: 'eth-lead', cfg: { betas: { SOLUSDT: -1 } } }).length, 1);
  assert.equal(validateStrategy({ name: 'eth-lead', cfg: { betas: { DOGEUSDT: 1 } } }).length, 1);
  assert.equal(validateStrategy({ name: 'eth-lead', cfg: { source: 'XRPUSDT' } }).length, 1);
  assert.ok(validateStrategy({ name: 'eth-lead', cfg: { name: 'x' } as any }).length >= 1, 'the name comes from the entry, never from cfg');
  assert.ok(validateStrategy({ name: 'btc-lead', cfg: { betas: { SOLUSDT: 1 } } as any }).length >= 1, 'btc-lead keeps its frozen keys only');
});

// Two-level orders: with sweepC > 0 an order may also take the levels just behind the best price.
const deep = (feed: (u: Update) => Wanted[], bids: [number, number][], asks: [number, number][]) => feed({ t: T - 900, u: 'book', token: 'eu', snap: true, bids, asks });
const LADDER_BIDS: [number, number][] = [[48, 30], [47, 30], [46, 70], [45, 70]], LADDER_ASKS: [number, number][] = [[50, 30], [51, 30], [52, 70], [53, 70]];
/** The predicted fair change (cents) of the rig's ETH cycle for a BTC move of `bpMove`. */
function rigDelta(bpMove: number): number {
  const { feed } = rig({ hurdleC: 0.01 });
  return feed(btc(T, bpMove))[0].meta!.delta;
}

test('lead sweep: off by default; sweepC 1 takes the best level and the one a cent behind, at the second level\'s price', () => {
  { const { feed } = rig({ hurdleC: 1 }); deep(feed, LADDER_BIDS, LADDER_ASKS); const w = feed(btc(T, 4)); assert.deepEqual([w[0].price, w[0].size], [50, 30], 'sweepC 0: best level only, as before'); }
  { const { feed } = rig({ hurdleC: 1, sweepC: 1, maxShares: 60 }); deep(feed, LADDER_BIDS, LADDER_ASKS); const w = feed(btc(T, 4)); assert.deepEqual([w[0].token, w[0].price, w[0].size, w[0].tif], ['eu', 51, 60, 'FAK']); }
  { const { feed } = rig({ hurdleC: 1, sweepC: 1, maxShares: 60 }); deep(feed, LADDER_BIDS, LADDER_ASKS); const w = feed(btc(T, -4)); assert.deepEqual([w[0].token, w[0].price, w[0].size], ['ed', 53, 60], 'Down: 100 - bid, one cent dearer for the second level'); }
  { const { feed } = rig({ hurdleC: 1, sweepC: 1, maxShares: 200 }); deep(feed, LADDER_BIDS, LADDER_ASKS); const w = feed(btc(T, 4)); assert.deepEqual([w[0].price, w[0].size], [51, 60], 'the third level is two cents behind: outside sweepC 1'); }
  { const { feed } = rig({ hurdleC: 1, sweepC: 2, maxShares: 100 }); deep(feed, LADDER_BIDS, LADDER_ASKS); const w = feed(btc(T, 4)); assert.deepEqual([w[0].price, w[0].size], [52, 100], 'three levels, capped by maxShares'); }
  { const { feed } = rig({ hurdleC: 1, sweepC: 2, maxShares: 60 }); deep(feed, LADDER_BIDS, LADDER_ASKS); const w = feed(btc(T, 4)); assert.deepEqual([w[0].price, w[0].size], [51, 60], 'maxShares reached at the second level: the limit goes no deeper'); }
  { const { feed } = rig({ hurdleC: 1, sweepC: 2, maxShares: 120 }); deep(feed, LADDER_BIDS, LADDER_ASKS); const w = feed(btc(T, 4)); assert.deepEqual([w[0].token, w[0].price, w[0].size], ['eu', 52, 120], '120 over three levels: 30 + 30 + 60 of the 70'); }
  { const { feed } = rig({ hurdleC: 1, sweepC: 2, maxShares: 120 }); deep(feed, LADDER_BIDS, LADDER_ASKS); const w = feed(btc(T, -4)); assert.deepEqual([w[0].token, w[0].price, w[0].size], ['ed', 54, 120], 'Down: 100 - bid, two cents dearer for the third level'); }
  { const { feed } = rig({ hurdleC: 1, deepHurdleC: 100, sweepC: 2, maxShares: 120 }); deep(feed, LADDER_BIDS, LADDER_ASKS); const w = feed(btc(T, 4)); assert.deepEqual([w[0].price, w[0].size], [50, 30], 'deepHurdleC above the predicted change: the best level only'); }
  { const { feed } = rig({ hurdleC: 1, deepHurdleC: -100, sweepC: 2, maxShares: 120 }); deep(feed, LADDER_BIDS, LADDER_ASKS); const w = feed(btc(T, 4)); assert.deepEqual([w[0].price, w[0].size], [52, 120], 'deepHurdleC far below: every level within sweepC once the entry bar is cleared'); }
  { const { s, st, feed } = rig({ hurdleC: 1, sweepC: 2, maxShares: 120 }); deep(feed, LADDER_BIDS, LADDER_ASKS); const c = s.candidates!(st, T).filter((x) => x.token === 'eu').map((x) => [x.price, x.size]); assert.deepEqual(c, [[50, 30], [51, 60], [52, 120]], 'all three possible orders are signed ahead'); }
  { const { feed } = rig({ hurdleC: 1, sweepC: 2, maxShares: 20 }); deep(feed, LADDER_BIDS, LADDER_ASKS); const w = feed(btc(T, 4)); assert.deepEqual([w[0].price, w[0].size], [50, 20], 'maxShares within the best level: no sweep at all'); }
  { const { feed } = rig({ hurdleC: 1, sweepC: 1, maxShares: 60 }); deep(feed, [[48, 32], [45, 32]], [[50, 32], [53, 32]]); const w = feed(btc(T, 4)); assert.deepEqual([w[0].price, w[0].size], [50, 32], 'next level three cents behind: best level only'); }
  { const { feed } = rig({ hurdleC: 1, sweepC: 1, maxShares: 60, minShares: 2 }); deep(feed, LADDER_BIDS, [[50, 1], [51, 32]]); const w = feed(btc(T, 4)); assert.deepEqual([w[0].price, w[0].size], [51, 33], 'a thin best level plus the next one'); }
  { const { feed } = rig({ hurdleC: 1, sweepC: 3, maxShares: 500 }); deep(feed, [[6, 32], [5, 32], [4, 32]], [[97, 5], [98, 5]]); const w = feed(btc(T, -4)); assert.equal(w.length, 0, 'ask above maxAsk still blocks the cycle'); }
});

test('lead sweep: a deeper level is taken only while the predicted change minus its extra cents clears the hurdle', () => {
  const d = rigDelta(4);
  assert.ok(d > 3.5, `rig delta ${d}`);
  { const { feed } = rig({ hurdleC: d - 0.5, sweepC: 2, maxShares: 500 }); deep(feed, LADDER_BIDS, LADDER_ASKS); const w = feed(btc(T, 4)); assert.deepEqual([w[0].price, w[0].size], [50, 30], 'change - 1c is under the hurdle: best level only'); }
  { const { feed } = rig({ hurdleC: d - 1, sweepC: 2, maxShares: 500 }); deep(feed, LADDER_BIDS, LADDER_ASKS); const w = feed(btc(T, 4)); assert.deepEqual([w[0].price, w[0].size], [51, 60], 'change - 1c equals the hurdle: second level in, third out'); }
  { const { feed } = rig({ hurdleC: d - 2.5, sweepC: 2, maxShares: 500 }); deep(feed, LADDER_BIDS, LADDER_ASKS); const w = feed(btc(T, 4)); assert.deepEqual([w[0].price, w[0].size], [52, 130]); }
  { const { feed } = rig({ hurdleC: d + 0.01, sweepC: 2, maxShares: 500 }); deep(feed, LADDER_BIDS, LADDER_ASKS); assert.deepEqual(feed(btc(T, 4)), [], 'under the hurdle: nothing, sweep or not'); }
  // a best level under minShares is skipped when the deeper level is not allowed, and the cycle still cools down
  { const { feed } = rig({ hurdleC: d - 0.5, sweepC: 1, maxShares: 60, minShares: 2 }); deep(feed, LADDER_BIDS, [[50, 1], [51, 32]]); assert.deepEqual(feed(btc(T, 4)), []); }
});

test('lead sweep: candidates hold every order a side could become, so each is signed ahead of time', () => {
  const { s, st, feed } = rig({ sweepC: 1, maxShares: 60 });
  deep(feed, LADDER_BIDS, LADDER_ASKS);
  assert.deepEqual(s.candidates(st, T).map((c) => [c.token, c.price, c.size]).sort(), [['ed', 52, 30], ['ed', 53, 60], ['eu', 50, 30], ['eu', 51, 60]]);
  const w = feed(btc(T, 4));
  assert.ok([[50, 30], [51, 60]].some(([p, x]) => p === w[0].price && x === w[0].size), 'the order sent is one of the candidates');
  assert.deepEqual(s.candidates(st, T + 1), [], 'none while cooling down');
  // the machine's size factor (trailing protection) scales maxShares: 130 -> 65 -> 32.5, for candidates and orders alike
  const big = rig({ sweepC: 2, maxShares: 130 }); deep(big.feed, LADDER_BIDS, LADDER_ASKS);
  const sizes = () => big.s.candidates(big.st, T).filter((c) => c.token === 'eu').map((c) => c.size);
  assert.deepEqual(sizes(), [30, 60, 130]);
  big.st.sizeScale = 0.5; assert.deepEqual(sizes(), [30, 60, 65]);
  big.st.sizeScale = 0.25; assert.deepEqual(sizes(), [30, 32.5]);
  const wq = big.feed(btc(T, 4));
  assert.ok(wq.length > 0 && wq.every((x) => x.size <= 32.5), 'orders obey the factor too');
  // sweepC 0: exactly the old two candidates
  const flat = rig({ maxShares: 60 }); deep(flat.feed, LADDER_BIDS, LADDER_ASKS);
  assert.deepEqual(flat.s.candidates(flat.st, T).map((c) => [c.token, c.price, c.size]).sort(), [['ed', 52, 30], ['eu', 50, 30]]);
  assert.deepEqual(validateStrategy({ name: 'btc-lead', cfg: { hurdleC: 4, maxShares: 60, minShares: 2, sweepC: 1 } }), []);
  assert.equal(validateStrategy({ name: 'btc-lead', cfg: { sweepC: -1 } }).length, 1);
  assert.equal(validateStrategy({ name: 'btc-lead', cfg: { sweepC: '1' } as any }).length, 1);
  assert.deepEqual(validateStrategy({ name: 'sol-lead', cfg: { sweepC: 1, maxShares: 60 } }), []);
});

test('lead sweep through the trading machine: two fills at two prices, and a part fill with the rest cancelled', () => {
  const mk = () => {
    const m = new TradingMachine([new BtcLead({ hurdleC: 1, sweepC: 1, maxShares: 60, minShares: 2 })], { risk: { knownCyclesOnly: true, cryptoOnly: true, maxSharesPerOrder: 60, maxCycleUsd: 95, lossStopUsd: 200, lossBudget: true, haltOnFee: true } });
    const step = (u: Update) => m.step(u);
    step({ t: B - 2000, u: 'bybit', sym: 'ETHUSDT', b: 1999.9, a: 2000.1 });
    step({ t: B - 2000, u: 'bybit', sym: 'BTCUSDT', b: 59999.5, a: 60000.5 });
    for (let i = 0; i < 100; i++) { const t = B - 1000 + i * 1000; step({ t, u: 'px', sym: ETH, p: 2000 * (1 + 1e-4 * Math.sin(i)), pt: t }); }
    step({ t: B, u: 'cycle', cond: 'E', up: 'eu', down: 'ed', series: 'eth-5m', sym: ETH, refAt: B, obsAt: B + 400_000 });
    step({ t: T - 1000, u: 'book', token: 'eu', snap: true, bids: LADDER_BIDS, asks: LADDER_ASKS });
    for (let t = T - 1500; t < T; t += 100) { step({ t, u: 'tick', sym: 'ETHUSDT' }); step({ t: t + 1, u: 'tick', sym: 'BTCUSDT' }); }
    const acts = step(btc(T, 4));
    assert.equal(acts.length, 1);
    const a = acts[0] as Extract<typeof acts[0], { type: 'place' }>;
    assert.deepEqual([a.token, a.price, a.size, a.tif], ['eu', 51, 60, 'FAK']);
    return { m, step, cid: a.cid };
  };
  { // both levels fill, each at its own price
    const { m, step, cid } = mk();
    step({ t: T + 20, u: 'ack', cid, oid: 'o1' });
    step({ t: T + 21, u: 'fill', cid, oid: 'o1', fillId: 'f1', token: 'eu', side: 'BUY', price: 50, size: 30, fee: 0 });
    step({ t: T + 21, u: 'fill', cid, oid: 'o1', fillId: 'f2', token: 'eu', side: 'BUY', price: 51, size: 30, fee: 0 });
    step({ t: T + 21, u: 'fill', cid, oid: 'o1', fillId: 'f2', token: 'eu', side: 'BUY', price: 51, size: 30, fee: 0 }); // a replayed fill counts once
    assert.equal(m.halted, null);
    assert.equal(m.st.positions.get('eu'), 60);
    assert.ok(Math.abs(m.st.cost.get('E')! - (15 + 15.3)) < 1e-9, 'premium paid: 30 x 0.50 + 30 x 0.51');
    assert.equal(m.st.orders.size, 0, 'the order is done');
    assert.equal(m.st.pendingUsd('E'), 0); assert.equal(m.st.reserve.get('E') ?? 0, 0);
    step({ t: B + 400_500, u: 'result', cond: 'E', outcome: 'Up' });
    assert.ok(Math.abs(m.pnl().realized - (60 - 30.3)) < 1e-9, JSON.stringify(m.pnl()));
  }
  { // the second level was pulled first: 30 filled, the venue cancels the rest
    const { m, step, cid } = mk();
    step({ t: T + 20, u: 'ack', cid, oid: 'o1' });
    step({ t: T + 21, u: 'fill', cid, oid: 'o1', fillId: 'f1', token: 'eu', side: 'BUY', price: 50, size: 30, fee: 0 });
    step({ t: T + 22, u: 'cancelled', cid, oid: 'o1', reason: 'FAK_REMAINDER', remaining: 30 });
    assert.equal(m.halted, null);
    assert.equal(m.st.positions.get('eu'), 30);
    assert.ok(Math.abs(m.st.cost.get('E')! - 15) < 1e-9);
    assert.equal(m.st.orders.size, 0); assert.equal(m.st.pendingUsd('E'), 0); assert.equal(m.st.reserve.get('E') ?? 0, 0);
    step({ t: B + 400_500, u: 'result', cond: 'E', outcome: 'Down' });
    assert.ok(Math.abs(m.pnl().realized - -15) < 1e-9, JSON.stringify(m.pnl()));
  }
});


test('lead sweep: a fractional cap never raises the limit without adding executable shares', () => {
  const { s, st, feed } = rig({ hurdleC: 1, sweepC: 1, maxShares: 30.005 });
  deep(feed, LADDER_BIDS, LADDER_ASKS);
  assert.deepEqual(s.candidates(st, T).map(c => [c.token, c.price, c.size]).sort(), [['ed', 52, 30], ['eu', 50, 30]]);
  const w = feed(btc(T, 4));
  assert.deepEqual([w[0].price, w[0].size], [50, 30]);
});


test('lead sweep: subcent displayed depth cannot raise a limit without adding executable shares', () => {
  const { s, st, feed } = rig({ hurdleC: 1, sweepC: 1, maxShares: 60 });
  deep(feed, LADDER_BIDS, [[50, 32], [51, 0.009]]);
  assert.deepEqual(s.candidates(st, T).filter(c => c.token === 'eu').map(c => [c.price, c.size]), [[50, 32]]);
  const w = feed(btc(T, 4));
  assert.deepEqual([w[0].price, w[0].size], [50, 32]);
});
