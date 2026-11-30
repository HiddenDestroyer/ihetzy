// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
// The cycle maker's pricing and quote rules (src/cyc/model.ts) and its config ceilings (src/cyc/run.ts loadCfg).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Vol, eligible, fair, ladder, parseCycle, settle, trim, unsafe } from '../../src/cyc/model.ts';
import type { QuoteCfg } from '../../src/cyc/model.ts';
import { loadCfg } from '../../src/cyc/run.ts';

const CFG = JSON.parse(readFileSync(new URL('../../config/cyc.example.json', import.meta.url), 'utf8'));
const Q: QuoteCfg = CFG.quote;

const row = (over: Record<string, unknown> = {}, disp: Record<string, unknown> = {}) => ({
  id: 'm-1', condition_id: '0xABC', question: 'BNB Up or Down', state: 'ACTIVE', is_accepting_orders: true, halted_at: null,
  engine_config: { tick_size: 1, price_scale: 100, size_scale: 100, min_price: 1, max_price: 99 },
  outcomes: [{ index: 1, token_id: 'D', label: 'Down' }, { index: 0, token_id: 'U', label: 'Up' }],
  display: { series_slug: 'bnb-price-up-or-down-30-minutes', pyth_pro_symbol: 'Crypto.BNB/USD', reference_at: '2026-12-01T16:00:00.000Z', observe_at: '2026-12-01T16:30:00.000Z', reference_price: '562.5472', ...disp },
  ...over,
});

test('parseCycle: a live cycle row; Up is outcome 0 whatever the order of the rows', () => {
  const c = parseCycle(row())!;
  assert.deepEqual({ cond: c.cond, up: c.up, down: c.down, sym: c.sym, ref: c.ref, len: (c.obsAt - c.refAt) / 1000 }, { cond: '0xabc', up: 'U', down: 'D', sym: 'Crypto.BNB/USD', ref: 562.5472, len: 1800 });
});

test('parseCycle: refuses anything that is not an orderable cycle with a price to beat on a 1-cent grid', () => {
  assert.equal(parseCycle(row({ is_accepting_orders: false })), null);
  assert.equal(parseCycle(row({ state: 'INACTIVE' })), null);
  assert.equal(parseCycle(row({ halted_at: '2026-12-01T16:01:00Z' })), null);
  assert.equal(parseCycle(row({}, { reference_price: null })), null, 'no price to beat yet');
  assert.equal(parseCycle(row({}, { series_slug: undefined })), null, 'a proposition market (the rewards maker\'s)');
  assert.equal(parseCycle(row({ engine_config: { tick_size: 1, price_scale: 1000, size_scale: 100, min_price: 1, max_price: 999 } })), null);
  assert.equal(parseCycle(row({ outcomes: [{ index: 0, token_id: 'U', label: 'Up' }] })), null);
  assert.equal(parseCycle(row({ outcomes: [{ index: 0, token_id: 'U', label: 'Yes' }, { index: 1, token_id: 'D', label: 'No' }] })), null, 'not an Up/Down market');
  assert.equal(parseCycle(row({ outcomes: [{ index: 0, token_id: 'U', label: 'Up' }, { index: 1, token_id: 'D', label: 'Down' }, { index: 2, token_id: 'O', label: 'Other' }] })), null, 'three outcomes');
  assert.equal(parseCycle({ display: null }), null);
});

test('eligible: stocks always (but for the excluded series), crypto only at the listed cycle lengths', () => {
  const r = CFG.rule;
  assert.deepEqual(r.cryptoCycleSeconds, [3600]);
  assert.equal(eligible(parseCycle(row({}, { observe_at: '2026-12-01T17:00:00.000Z' }))!, r), true, '60-minute crypto');
  assert.equal(eligible(parseCycle(row())!, r), false, '30-minute crypto: not in cryptoCycleSeconds');
  assert.equal(eligible(parseCycle(row({}, { observe_at: '2026-12-01T16:15:00.000Z' }))!, r), false, '15-minute crypto: not in cryptoCycleSeconds');
  assert.equal(eligible(parseCycle(row({}, { pyth_pro_symbol: 'Equity.US.NVDA/USD', series_slug: 'nvidia-price-up-or-down-30-minutes' }))!, r), true);
  assert.equal(eligible(parseCycle(row({}, { pyth_pro_symbol: 'Equity.US.TSLA/USD', series_slug: 'tesla', observe_at: '2026-12-01T21:00:00.000Z' }))!, r), true, 'any length for a stock');
  assert.equal(eligible(parseCycle(row({}, { pyth_pro_symbol: 'Equity.US.XMPL/USD', series_slug: 'example-excluded-series' }))!, r), false, 'an excluded series');
});

test('fair: 50% at the price to beat, monotone in price, sharper with less time, a tie is Up', () => {
  const sig = 3e-4;
  assert.ok(Math.abs(fair(100, 100, sig, 900).p - 0.5) < 1e-12);
  assert.ok(fair(100.2, 100, sig, 900).p > fair(100.1, 100, sig, 900).p);
  assert.ok(fair(100.1, 100, sig, 60).p > fair(100.1, 100, sig, 900).p);
  // 10 bp above with 900 s left at 3 bp per sqrt-second: d = 0.001 / 0.009 = 0.1111 -> 54.4%
  assert.ok(Math.abs(fair(100.1, 100, sig, 900).p - 0.5442) < 2e-3);
  assert.deepEqual(fair(100, 100, sig, 0).p, 1);
  assert.deepEqual(fair(99.99, 100, sig, 0).p, 0);
  assert.ok(Number.isNaN(fair(0, 100, sig, 10).p));
  // the fair moves 100 * phi(0) / sqrt(900) = 1.33 cents for a one-sd move over one second
  assert.ok(Math.abs(fair(100, 100, sig, 900).move - 1.3298) < 1e-3);
});

test('ladder: three levels a side on the 4-cent grid, at least the half distance from fair, a few dollars a side', () => {
  const f = fair(100, 100, 3e-4, 900); // 50%, move 1.33 -> half = 3.5 x 1.33 = 4.65, safe = 2 x 1.33 = 2.66
  const l = ladder(f, Q);
  assert.ok(Math.abs(l.half - 4.654) < 1e-3 && Math.abs(l.safe - 2.660) < 1e-3, `${l.half} ${l.safe}`);
  const ups = l.want.filter((w) => w.token === 'up').map((w) => w.price), downs = l.want.filter((w) => w.token === 'down').map((w) => w.price);
  assert.deepEqual(ups, [44, 40, 36]);
  assert.deepEqual(downs, [44, 40, 36], 'asks at 56, 60, 64 are BUYs of Down at 44..36');
  assert.ok(l.want.every((w) => w.size === 3));
  const usd = (t: string) => l.want.filter((w) => w.token === t).reduce((s, w) => s + (w.size * w.price) / 100, 0);
  assert.ok(Math.abs(usd('up') - 3.6) < 1e-9 && Math.abs(usd('down') - 3.6) < 1e-9 && usd('up') <= Q.sideUsd);
  assert.ok(l.safe < l.half && l.safe >= Q.minSafeTicks);
});

test('ladder: never tighter than the half distance, for any fair and time left', () => {
  for (let i = 0; i < 4000; i++) {
    const left = 95 + ((i * 7919) % 20000), price = 100 * Math.exp(((i % 201) - 100) * 2e-5 * Math.sqrt(left) / 10);
    const f = fair(price, 100, 2.5e-4, left), l = ladder(f, Q), c = 100 * f.p;
    for (const w of l.want) {
      const up = w.token === 'up' ? w.price : 100 - w.price;
      assert.ok(w.token === 'up' ? up <= c - l.half + 1e-6 : up >= c + l.half - 1e-6, `level ${w.token} ${w.price} at fair ${c.toFixed(2)}`);
      assert.ok(w.price >= Q.minTick && w.price <= Q.maxTick && w.price % Q.stepTicks === 0);
      assert.equal(unsafe(w.token, w.price, f, l.safe), false, 'a level just wanted is never unsafe');
    }
    for (const t of ['up', 'down'] as const) assert.ok(l.want.filter((w) => w.token === t).reduce((s, w) => s + (w.size * w.price) / 100, 0) <= Q.sideUsd + 1e-9);
  }
});

test('ladder: a lopsided fair is quoted one-sided, an expensive side is cut to the dollar limit, post-only against others', () => {
  const hi = ladder({ p: 0.97, d: 1.9, move: 0.2 }, Q);
  assert.deepEqual(hi.want.filter((w) => w.token === 'up').map((w) => w.price), [92, 88], '3 x (0.92 + 0.88) = 5.40; a third level would pass 6 USD');
  assert.deepEqual(hi.want.filter((w) => w.token === 'down'), [{ token: 'down', price: 1, size: 10 }], 'an ask at 100 does not exist: the tail keeps one 1-cent bid (an Up offer at 99)');
  const lo = ladder({ p: 0.04, d: -1.75, move: 0.2 }, Q);
  assert.deepEqual(lo.want.filter((w) => w.token === 'up'), [{ token: 'up', price: 1, size: 10 }]);
  assert.ok(lo.want.filter((w) => w.token === 'down').every((w) => w.price <= 93));
  const f = fair(100, 100, 3e-4, 900);
  const cl = ladder(f, Q, { ask: 45, bid: 56 });
  assert.ok(cl.want.filter((w) => w.token === 'up').every((w) => w.price < 45), 'bids stay under a foreign ask');
  assert.ok(cl.want.filter((w) => w.token === 'down').every((w) => 100 - w.price > 56), 'asks stay above a foreign bid');
  assert.deepEqual(ladder({ p: NaN, d: NaN, move: NaN }, Q).want, []);
});

test('unsafe: a level closer to fair than the safe distance, or passed by it', () => {
  const f = { p: 0.5, d: 0, move: 1 };
  assert.equal(unsafe('up', 46, f, 2), false);
  assert.equal(unsafe('up', 48, f, 2), false, 'exactly the safe distance');
  assert.equal(unsafe('up', 49, f, 2), true);
  assert.equal(unsafe('down', 46, f, 2), false, 'an ask at 54');
  assert.equal(unsafe('down', 49, f, 2), true, 'an ask at 51');
  assert.equal(unsafe('up', 10, { p: NaN, d: NaN, move: NaN }, 2), true, 'no fair: nothing is safe');
});

test('Vol: the prior before any data, the realized value after enough of it, never under half the prior', () => {
  const v = new Vol(2e-4);
  assert.ok(Math.abs(v.sig() - 2e-4) < 1e-12);
  let p = 100, seed = 11;
  const rnd = () => { let s = 0; for (let k = 0; k < 12; k++) { seed = (seed * 1103515245 + 12345) % 2147483648; s += seed / 2147483648; } return s - 6; }; // about N(0,1)
  for (let i = 0; i < 3000; i++) { p *= Math.exp(4e-4 * rnd()); v.add(1_000_000 + i * 1000, p); }
  assert.ok(v.sig() > 3.2e-4 && v.sig() < 4.8e-4, `realized 4e-4, got ${v.sig()}`);
  const flat = new Vol(2e-4);
  for (let i = 0; i < 3000; i++) flat.add(1_000_000 + i * 1000, 50);
  assert.ok(Math.abs(flat.sig() - 1e-4) < 1e-12, 'a relay that repeats one price: half the prior');
  const gap = new Vol(2e-4);
  for (let i = 0; i < 11; i++) gap.add(i * 1000, 100);
  gap.add(500_000, 130); // after a feed gap: not a 10-second return
  assert.equal(gap.samples, 1);
  gap.add(400_000, 90); // an older print is ignored
  assert.equal(gap.samples, 1);
});

test('settle: Up at or above the price to beat', () => {
  assert.deepEqual(settle(4, 0, 1.8, 100, 100), { outcome: 'Up', pnl: 2.2 });
  assert.deepEqual(settle(4, 0, 1.8, 99.99, 100), { outcome: 'Down', pnl: -1.8 });
  assert.deepEqual(settle(2, 2, 1.8, 50, 100), { outcome: 'Down', pnl: 0.19999999999999996 }, 'a pair pays a dollar a share either way');
});

test('ladder at extreme odds: cheap levels carry the minimum order value; a tail keeps one 1-cent bid', () => {
  const q = { ...CFG.quote, stepTicks: 1, minTick: 3, maxTick: 97, pinTails: true } as QuoteCfg; // a 1-cent grid reaches every price
  const show = (p: number) => ladder({ p, d: 0, move: 0.1 }, q).want.map((w) => `${w.token}${w.price}x${w.size}`).join(' ');
  // fair 99.7: Up bids up to 95 (two levels fit in 6 USD), and Down has no level of its own -> 10 Down at 1 cent (Up offered at 99)
  assert.equal(show(0.997), 'up95x3 up94x3 down1x10');
  // fair 93: the Up offer is at 97 = 4 Down at 3 cents (3 shares would be under the 0.1 USD minimum); no pin, the side has a level
  assert.equal(show(0.93), 'up89x3 up88x3 down3x4');
  // the mirror image
  assert.equal(show(0.003), 'down95x3 down94x3 up1x10');
  // mid odds are unchanged by the new keys
  assert.equal(show(0.5), ladder({ p: 0.5, d: 0, move: 0.1 }, { ...q, minTick: 5, maxTick: 95, pinTails: false }).want.map((w) => `${w.token}${w.price}x${w.size}`).join(' '));
  // no pin through another order: someone already bids Up at 99
  assert.equal(ladder({ p: 0.997, d: 0, move: 0.1 }, q, { bid: 99 }).want.some((w) => w.price === 1), false);
  // without the key: nothing on the cheap side, as before
  assert.equal(ladder({ p: 0.997, d: 0, move: 0.1 }, { ...q, pinTails: false }).want.some((w) => w.token === 'down'), false);
  // a 1-cent bid is never "too close to fair"
  assert.equal(unsafe('down', 1, { p: 0.997, d: 0, move: 0.1 }, 2), false);
  assert.equal(unsafe('down', 4, { p: 0.997, d: 0, move: 0.1 }, 2), true);
});

test('trim: a cycle that holds shares rests only what each token may still cost', () => {
  const want = [
    { token: 'up' as const, price: 46, size: 2 }, { token: 'up' as const, price: 44, size: 2 }, { token: 'up' as const, price: 42, size: 2 },
    { token: 'down' as const, price: 46, size: 2 }, { token: 'down' as const, price: 44, size: 2 },
  ];
  assert.deepEqual(trim(want, { up: 10, down: 10 }), want, 'room for everything');
  assert.deepEqual(trim(want, { up: 1.8, down: 10 }).map((w) => `${w.token}${w.price}`), ['up46', 'up44', 'down46', 'down44'], 'up: 0.92 + 0.88 fit, the third level does not');
  assert.deepEqual(trim(want, { up: 0.9, down: 0.95 }).map((w) => `${w.token}${w.price}`), ['down46'], 'a level that does not fit ends its side: no farther level slips in');
  assert.deepEqual(trim(want, { up: 0, down: -3 }), [], 'a side at or over its budget rests nothing');
});

test('loadCfg: the example config loads; one above the built-in ceilings is refused', () => {
  const file = fileURLToPathSafe(new URL('../../config/cyc.example.json', import.meta.url));
  const c = loadCfg(file);
  assert.equal(c.quote.shares * c.quote.levels, 9);
  const dir = mkdtempSync(join(tmpdir(), 'cyc-'));
  const bad = (edit: (x: any) => void, re: RegExp) => { const x = JSON.parse(JSON.stringify(CFG)); edit(x); const f = join(dir, 'c.json'); writeFileSync(f, JSON.stringify(x)); assert.throws(() => loadCfg(f), re); };
  bad((x) => { x.quote.sideUsd = 25; }, /ceilings/);
  bad((x) => { x.quote.shares = 20; }, /ceilings/); // 20 x 3 levels = 60 shares a side
  bad((x) => { x.limits.dayLossStop = 200; }, /ceilings/);
  bad((x) => { x.limits.restingCap = 500; }, /ceilings/);
  bad((x) => { delete x.limits.restingCap; }, /limits\.restingCap/);
  bad((x) => { x.batchMax = 64; }, /batchMax/);
  bad((x) => { x.renewSeconds = 130; }, /gtdSeconds/); // not under gtdSeconds 150 - 20
  bad((x) => { x.cutoffMs = 10_000; }, /cutoffMs/);
  bad((x) => { delete x.quote.kSafe; }, /quote\.kSafe/);
  bad((x) => { x.limits.cycleSideCap = 50; }, /cycleSideCap/);
  bad((x) => { x.limits.cycleSideCap = -1; }, /cycleSideCap/);
});

function fileURLToPathSafe(u: URL): string { return decodeURIComponent(u.pathname); }
