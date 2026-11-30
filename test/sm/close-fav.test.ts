// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
// The close-fav strategy (src/sm/strategy/close-fav.ts): its default rule, entry conditions, caps and config checks.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { State, type Update } from '../../src/sm/state.ts';
import { CloseFav, CLOSE_FAV_FROZEN, type CloseFavConfig } from '../../src/sm/strategy/close-fav.ts';
import { makeStrategy } from '../../src/sm/strategy/index.ts';
import type { Strategy, Wanted } from '../../src/sm/strategy/types.ts';
import { validateConfig, validateStrategy } from '../../src/core/trader.ts';
import { readFileSync } from 'node:fs';

const B = 1_000_000, END = B + 300_000; // a 5-minute ETH cycle B .. END
const ETH = 'Crypto.ETH/USD';

/** A state with one ETH cycle (cond E, tokens eu / ed), relay history, a live Bybit quote, and the given Up book. */
function rig(cfg: Partial<CloseFavConfig> = {}, make: (c: Partial<CloseFavConfig>) => Strategy = (c) => new CloseFav(c)) {
  const st = new State(), s = make(cfg);
  const feed = (u: Update): Wanted[] => { st.apply(u); s.after?.(st, u); return s.desired(st, u.t, u); };
  feed({ t: B - 2000, u: 'bybit', sym: 'ETHUSDT', b: 1999.9, a: 2000.1 });
  for (let i = 0; i < 100; i++) { const t = B - 100_000 + i * 1000; feed({ t, u: 'px', sym: ETH, p: 2000 * (1 + 1e-4 * Math.sin(i)), pt: t }); }
  feed({ t: B, u: 'cycle', cond: 'E', up: 'eu', down: 'ed', series: 'eth-5m', sym: ETH, refAt: B, obsAt: END });
  feed({ t: B, u: 'ref', cond: 'E', ref: 2000 });
  return { st, s, feed };
}
const book = (t: number, bid: [number, number], ask: [number, number]): Update => ({ t, u: 'book', token: 'eu', snap: true, bids: [bid], asks: [ask] });
const bare = (w: Wanted[]) => w.map((x) => ({ ...x, meta: undefined }));

test('close-fav: registered, and the illustrative default config is pinned (3 shares, 95-97c, last 20 s)', () => {
  assert.ok(makeStrategy('close-fav') instanceof CloseFav);
  assert.deepEqual(CLOSE_FAV_FROZEN, { minLeftS: 1, maxLeftS: 20, minPx: 95, maxPx: 97, zMin: 0, maxShares: 3, maxAttempts: 2, gapMs: 2000, skipAfterTradeMs: 0, stalePythMs: 3000 });
  assert.equal((makeStrategy('close-fav', { maxShares: 10 }) as CloseFav).cfg.maxShares, 10);
});

test('close-fav: buys Up at a 97c ask inside the window, Down when the Up bid is 3c, capped by maxShares', () => {
  { const { feed } = rig();
    const w = feed(book(END - 10_000, [96, 270], [97, 270]));
    assert.deepEqual(bare(w), [{ cond: 'E', token: 'eu', side: 'BUY', price: 97, size: 3, tif: 'FAK', tag: 'close-fav:up', meta: undefined }]);
    assert.equal(w[0].meta!.left, 10); }
  { const { feed } = rig({ maxShares: 500 });
    const w = feed(book(END - 10_000, [3, 150.257], [4, 200]));
    assert.deepEqual(bare(w), [{ cond: 'E', token: 'ed', side: 'BUY', price: 97, size: 150.25, tif: 'FAK', tag: 'close-fav:down', meta: undefined }]); }
});

test('close-fav: no order outside the window, at another price, on an unknown book or a resolved cycle', () => {
  assert.deepEqual(rig().feed(book(END - 20_001, [96, 270], [97, 270])), [], 'more than 20 s left');
  assert.equal(rig().feed(book(END - 20_000, [96, 270], [97, 270])).length, 1, 'exactly 20 s left is inside');
  assert.equal(rig().feed(book(END - 1000, [96, 270], [97, 270])).length, 1, 'exactly 1 s left is inside');
  assert.deepEqual(rig().feed(book(END - 999, [96, 270], [97, 270])), [], 'less than 1 s left');
  assert.deepEqual(rig().feed(book(END, [96, 270], [97, 270])), [], 'at observe_at');
  assert.deepEqual(rig().feed(book(END - 5000, [97, 270], [98, 270])), [], 'favourite offered at 98: above maxPx');
  assert.deepEqual(rig().feed(book(END - 5000, [93, 270], [94, 270])), [], 'favourite offered at 94: below minPx');
  assert.equal(rig().feed(book(END - 5000, [94, 270], [95, 270])).length, 1, 'favourite offered at 95: inside');
  assert.deepEqual(rig().feed(book(END - 5000, [2, 270], [3, 270])), [], 'underdog bid 2: Down would cost 98');
  assert.deepEqual(rig().feed(book(END - 5000, [48, 30], [50, 30])), [], 'no favourite');
  assert.deepEqual(rig().feed(book(END - 5000, [96, 270], [97, 0.5])), [], 'under one share displayed');
  { const { feed } = rig(); feed(book(END - 9000, [96, 270], [97, 270])); feed({ t: END - 8000, u: 'gap', src: 'agara', token: 'eu' });
    assert.deepEqual(feed({ t: END - 7000, u: 'timer' }), [], 'book unknown after a gap'); }
  { const { feed } = rig(); feed(book(END - 9000, [96, 270], [97, 270])); feed({ t: END - 8000, u: 'conn', src: 'agara', up: false });
    assert.deepEqual(feed({ t: END - 7000, u: 'timer' }), [], 'venue feed down'); }
  { const { feed } = rig(); feed({ t: END - 9000, u: 'result', cond: 'E', outcome: 'Up' });
    assert.deepEqual(feed(book(END - 8000, [96, 270], [97, 270])), [], 'already resolved'); }
});

test('close-fav: one fill a cycle, at most maxAttempts orders, gapMs apart; a timer or Bybit update also triggers', () => {
  const { feed } = rig();
  const place = (t: number, cid: string): Update => ({ t, u: 'sent', a: { type: 'place', cid, market: 'E', token: 'eu', side: 'BUY', price: 97, size: 3, tif: 'FAK', tag: 'close-fav:up' } });
  assert.equal(feed(book(END - 15_000, [96, 270], [97, 270])).length, 1);
  feed(place(END - 15_000, 'c1'));
  assert.deepEqual(feed({ t: END - 13_500, u: 'timer' }), [], 'inside the 2 s gap');
  assert.equal(feed({ t: END - 13_000, u: 'bybit', sym: 'ETHUSDT', b: 2001.9, a: 2002.1 }).length, 1, 'a Bybit update triggers, again after the gap (the first got nothing)');
  feed(place(END - 13_000, 'c2'));
  assert.deepEqual(feed({ t: END - 10_000, u: 'timer' }), [], 'two attempts used');
  // three attempts allowed: a timer triggers the third
  { const r = rig({ maxAttempts: 3 });
    r.feed(book(END - 15_000, [96, 270], [97, 270])); r.feed(place(END - 15_000, 'e1'));
    r.feed(place(END - 13_000, 'e2'));
    assert.equal(r.feed({ t: END - 11_000, u: 'timer' }).length, 1, 'a timer triggers');
    r.feed(place(END - 11_000, 'e3'));
    assert.deepEqual(r.feed({ t: END - 9000, u: 'timer' }), [], 'three attempts used'); }
  // a second rig: a fill ends it
  const r = rig();
  assert.equal(r.feed(book(END - 11_000, [96, 270], [97, 270])).length, 1);
  r.feed(place(END - 11_000, 'd1'));
  r.feed({ t: END - 10_800, u: 'fill', cid: 'd1', oid: 'o1', fillId: 'f1', token: 'eu', side: 'BUY', price: 97, size: 3, fee: 0 });
  assert.deepEqual(r.feed({ t: END - 8000, u: 'timer' }), [], 'position held: no second order');
});

test('close-fav: zMin filters on the model distance of the bought side; skipAfterTradeMs skips after a public trade', () => {
  // Bybit at the reference: z is about 0, so any zMin > 0 refuses; with zMin 0 the model is metadata only.
  assert.equal(rig().feed(book(END - 10_000, [96, 270], [97, 270])).length, 1);
  assert.deepEqual(rig({ zMin: 3 }).feed(book(END - 10_000, [96, 270], [97, 270])), []);
  // relay and Bybit both +1 % and fresh (the model needs a relay price younger than stalePythMs): far in the money
  const far = (feed: (u: Update) => Wanted[]) => { for (let t = END - 40_000; t <= END - 10_500; t += 500) { feed({ t, u: 'px', sym: ETH, p: 2020, pt: t }); feed({ t, u: 'bybit', sym: 'ETHUSDT', b: 2019.9, a: 2020.1 }); } };
  { const { feed } = rig({ zMin: 3 }); far(feed);
    const w = feed(book(END - 10_000, [96, 270], [97, 270]));
    assert.equal(w.length, 1); assert.ok(w[0].meta!.z >= 3 && w[0].meta!.fair > 99); }
  { const { feed } = rig({ zMin: 3 }); far(feed);
    assert.deepEqual(feed(book(END - 10_000, [3, 270], [4, 270])), [], 'Down offered at 97 while the model favours Up'); }
  { const { feed } = rig({ zMin: 3 }); far(feed); feed({ t: END - 10_400, u: 'conn', src: 'pyth', up: false });
    assert.deepEqual(feed(book(END - 10_000, [96, 270], [97, 270])), [], 'zMin > 0 needs the model: relay feed down refuses'); }
  { const { feed } = rig({ skipAfterTradeMs: 60_000 }); feed({ t: END - 30_000, u: 'trade', cond: 'E', price: 97, size: 3 });
    assert.deepEqual(feed(book(END - 10_000, [96, 270], [97, 270])), []); }
});

test('close-fav: bad configs are refused', () => {
  assert.throws(() => new CloseFav({ minPx: 40 }));
  assert.throws(() => new CloseFav({ maxPx: 100 }));
  assert.throws(() => new CloseFav({ maxLeftS: 0.1 }));
  assert.throws(() => new CloseFav({ maxShares: Number.NaN }));
  assert.throws(() => new CloseFav({ maxShares: '10' as unknown as number }));
});

test('close-fav: the trader config check knows the strategy; the example live and paper configs are valid', () => {
  assert.deepEqual(validateStrategy({ name: 'close-fav', cfg: { maxShares: 10, minLeftS: 1 } }), []);
  assert.deepEqual(validateStrategy({ name: 'close-fav', cfg: { typo: 1 } }), ['unknown strategy.cfg key typo']);
  assert.equal(validateStrategy({ name: 'close-fav', cfg: { maxShares: '10' as unknown as number } }).length, 1);
  for (const f of ['config/trader.close-fav.live.json', 'config/trader.close-fav.paper.json']) {
    const cfg = JSON.parse(readFileSync(new URL(`../../${f}`, import.meta.url), 'utf8'));
    assert.deepEqual(validateConfig(cfg), [], f);
    assert.equal(cfg.strategies.length, 1); assert.equal(cfg.strategies[0].name, 'close-fav');
    // the first-loss halt must be smaller than one loss (at the highest accepted price), three cycles must fit under
    // the money caps, and the total stays small
    const sc = cfg.strategies[0].cfg, sh = sc.maxShares, loss = (sc.maxPx * sh) / 100;
    assert.ok(sc.minPx <= sc.maxPx && sc.maxPx <= 99, f);
    assert.ok(cfg.risk.ddHaltUsd < loss && cfg.risk.maxSharesPerOrder === sh && cfg.risk.maxCycleUsd >= loss && cfg.risk.maxTotalUsd >= 3 * loss && cfg.risk.lossStopUsd >= cfg.risk.maxTotalUsd && cfg.risk.maxTotalUsd <= 20, f);
    assert.equal(cfg.strategies[0].cfg.maxAttempts, 1, `${f}: one order a cycle`); assert.equal(cfg.risk.maxLosingCycles, 1);
  }
});
