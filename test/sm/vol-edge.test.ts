// free signals: https://194-242-56-10.sslip.io/m/gh
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Action } from '../../src/core/events.ts';
import { TradingMachine } from '../../src/sm/machine.ts';
import type { Update } from '../../src/sm/state.ts';
import { harFeatures, harForecastVar, harPredict, impliedSigma, MinuteCloses, ncdf, ninv, VolEdge, type VolEdgeConfig } from '../../src/sm/strategy/vol-edge.ts';
import { VOL_EDGE_MODEL, VOL_EDGE_MODEL_SHA256 } from '../../src/sm/strategy/vol-edge-model.ts';
import { createHash } from 'node:crypto';

const T0 = Date.UTC(2026, 0, 12, 0, 0, 0);
const MIN = 60_000;
const SYM = 'Crypto.BTC/USD';

test('vol-edge: implied-sigma inversion reproduces the mid, and refuses unusable mids', () => {
  for (const [z, mid, T] of [[12, 70, 200], [-8, 31, 600], [3, 56, 45]] as const) {
    const s = impliedSigma(z, mid, T);
    assert.ok(s > 0);
    assert.ok(Math.abs(100 * ncdf(z / (s * Math.sqrt(T))) - mid) < 1e-3, `mid ${mid}`);
  }
  assert.ok(Number.isNaN(impliedSigma(10, 30, 100))); // Up below 50 while the price is above the reference: inconsistent
  assert.ok(Number.isNaN(impliedSigma(10, 51, 100))); // |invPhi(0.51)| < 0.1
  assert.ok(Number.isNaN(impliedSigma(0, 70, 100)));
  assert.ok(Math.abs(ninv(0.975) - 1.959964) < 1e-6 && Math.abs(ninv(0.01) + 2.326348) < 1e-6);
});

test('vol-edge: the model identity label is the sha256 of the model it labels', () => {
  assert.equal(createHash('sha256').update(JSON.stringify(VOL_EDGE_MODEL)).digest('hex'), VOL_EDGE_MODEL_SHA256);
});

test('vol-edge: frozen HAR forecast (both families, interpolation between horizons, hour terms)', () => {
  const r = Array.from({ length: 120 }, (_, i) => (i % 3 === 0 ? 6 : -4) * (1 + i / 120));
  const f = harFeatures(r);
  assert.ok(Math.abs(f.rv1 - (r[119] * r[119]) / 60) < 1e-12);
  assert.ok(Math.abs(f.rv120 - r.reduce((s, x) => s + x * x, 0) / 7200) < 1e-12);
  // BTC 60 s is a level HAR, BTC 900 s a log HAR (model file)
  const lv = VOL_EDGE_MODEL.coins.BTC['60'], lg = VOL_EDGE_MODEL.coins.BTC['900'];
  assert.equal(lv.family, 'positive_mean_HAR'); assert.equal(lg.family, 'log_HAR');
  const hour = 14;
  const lvManual = Math.max(VOL_EDGE_MODEL.epsilon, (lv.b[0] * f.rv1 + lv.b[1] * f.rv5 + lv.b[2] * f.rv30 + lv.b[3] * f.rv120 + lv.b[4] * Math.max(0, f.rv1 - f.rv30) + lv.b[5 + hour]) * lv.smear);
  assert.ok(Math.abs(harPredict('BTC', 60, f, hour) - lvManual) < 1e-12);
  const L = Math.log;
  const lgManual = Math.exp(lg.b[0] + lg.b[1] * L(f.rv1) + lg.b[2] * L(f.rv5) + lg.b[3] * L(f.rv30) + lg.b[4] * L(f.rv120) + lg.b[5] * Math.max(0, L(f.rv1) - L(f.rv30)) + lg.b[5 + hour]) * lg.smear;
  assert.ok(Math.abs(harPredict('BTC', 900, f, hour) / lgManual - 1) < 1e-12);
  // hour 0 is the log family's base level (no dummy)
  assert.ok(Math.abs(harPredict('BTC', 900, f, 0) / (lgManual / Math.exp(lg.b[5 + hour])) - 1) < 1e-12);
  // interpolation: exact at horizons, clamped outside, log-log in between
  assert.equal(harForecastVar('BTC', 300, f, hour), harPredict('BTC', 300, f, hour));
  assert.equal(harForecastVar('BTC', 31, f, hour), harPredict('BTC', 60, f, hour));
  assert.equal(harForecastVar('BTC', 5000, f, hour), harPredict('BTC', 1800, f, hour));
  const v3 = harPredict('BTC', 300, f, hour), v9 = harPredict('BTC', 900, f, hour), w = L(600 / 300) / L(3);
  assert.ok(Math.abs(harForecastVar('BTC', 600, f, hour) / Math.exp((1 - w) * L(v3) + w * L(v9)) - 1) < 1e-12);
});

test('vol-edge: minute closes use the last print at or before each boundary, stale after 3 s, 120 returns', () => {
  const m = new MinuteCloses();
  m.add(100, T0 + 59_000); m.add(101, T0 + 61_000); // close of T0+60 s = 100 (1 s old)
  assert.equal(m.closes.get(T0 + MIN), 100);
  m.add(102, T0 + 2 * MIN - 5000); m.add(103, T0 + 2 * MIN + 1000); // the last print before T0+120 s is 5 s old: stale
  assert.ok(Number.isNaN(m.closes.get(T0 + 2 * MIN)!));
  m.add(104, T0 + 3 * MIN); // exactly on the boundary
  assert.equal(m.closes.get(T0 + 3 * MIN), 104);
  assert.equal(m.returns(T0 + 3 * MIN + 500, 2), null); // the stale close breaks the window
  const n = new MinuteCloses();
  for (let k = 0; k <= 121; k++) n.add(100 * Math.exp(1e-3 * (k % 2)), T0 + k * MIN);
  const h = n.returns(T0 + 121 * MIN + 500)!;
  assert.equal(h.M, T0 + 121 * MIN);
  assert.equal(h.r.length, 120);
  assert.ok(h.r.every((x) => Math.abs(Math.abs(x) - 10) < 1e-9));
});

// ── a synthetic BTC session through the production TradingMachine ──
// Relay = Bybit, one print a second, price alternating +-10 bp from minute to minute (realised ~1.3 bp/sqrt s); a
// 300 s cycle whose Up book is quoted at `mid` +- 0.5 (30 shares), i.e. an implied volatility far below the forecast.
interface Scenario { refMin: number; minutes: number; bid: number; ask: number; topSize?: number; cfg?: Partial<VolEdgeConfig>; fill?: boolean }
function session(s: Scenario): { m: TradingMachine; v: VolEdge; acts: { t: number; a: Action }[] } {
  const v = new VolEdge(s.cfg ?? {});
  const m = new TradingMachine([v]);
  const acts: { t: number; a: Action }[] = [];
  const step = (u: Update) => { for (const a of m.step(u)) acts.push({ t: u.t, a }); };
  const refAt = T0 + s.refMin * MIN, obsAt = refAt + 300_000, top = s.topSize ?? 30;
  step({ t: T0 - 1, u: 'cycle', cond: 'C', up: 'U', down: 'D', series: 'btc-5m', sym: SYM, refAt, obsAt });
  for (let sec = 0; sec <= s.minutes * 60; sec++) {
    const t = T0 + sec * 1000, k = Math.floor(sec / 60), p = 90_000 * Math.exp(1e-3 * (k % 2));
    step({ t, u: 'px', sym: SYM, p, pt: t });
    step({ t: t + 5, u: 'bybit', sym: 'BTCUSDT', b: p - 0.5, a: p + 0.5 });
    step({ t: t + 10, u: 'book', token: 'U', snap: true, bids: [[s.bid, top]], asks: [[s.ask, top]] });
    for (const x of acts.filter((y) => y.a.type === 'place' && !m.st.orders.get(y.a.cid)?.acked && m.st.orders.has(y.a.cid))) {
      const a = x.a as Extract<Action, { type: 'place' }>;
      if (s.fill) step({ t: t + 20, u: 'fill', cid: a.cid, token: a.token, side: 'BUY', price: a.price, size: a.size, fee: 0 });
      step({ t: t + 21, u: 'cancelled', cid: a.cid, reason: 'unfilled_remainder' });
    }
    // Evaluate the frozen grid before the next price print can invalidate the decision.
    step({ t: t + 500, u: 'timer' });
  }
  return { m, v, acts };
}

test('vol-edge: buys the underdog when the book\'s implied volatility is too low and the forecast edge is >= 5 c; once per cycle', () => {
  // reference at minute 122 (price 90,000, k even); minute 123 is +10 bp: Up is the favourite at mid 80
  const { v, acts } = session({ refMin: 122, minutes: 127, bid: 79, ask: 81 });
  const places = acts.filter((x) => x.a.type === 'place');
  assert.equal(places.length, 1, JSON.stringify(v.diag));
  const a = places[0].a as Extract<Action, { type: 'place' }>, d = v.decisions[0];
  assert.equal(d.fav, false); assert.equal(d.side, 'Down');
  assert.ok(d.ratio <= 1 / 1.5 && d.edge >= 5, JSON.stringify(d));
  assert.deepEqual([a.token, a.side, a.price, a.size, a.tif, a.tag], ['D', 'BUY', 21, 30, 'FAK', 'vol-edge:underdog']);
  assert.equal((d.t - 500) % 1000, 0, 'decided on the UTC second + 500 ms grid');
  assert.ok(places[0].t >= d.t && places[0].t - d.t < 1000, 'sent with the first update after the grid instant');
  // the order went unfilled, yet the cycle is used up: no second attempt in the minutes that follow
  assert.ok(places[0].t < T0 + 125 * MIN);
  assert.equal(v.decisions.length, 1);
});

test('vol-edge: the edge test is against the actual ask (edge just above the threshold: no order)', () => {
  const base = session({ refMin: 122, minutes: 124, bid: 79, ask: 81 }).v.decisions[0];
  assert.ok(base);
  const { acts, v } = session({ refMin: 122, minutes: 124, bid: 79, ask: 81, cfg: { edgeCents: base.edge + 0.01 } });
  assert.equal(acts.filter((x) => x.a.type === 'place').length, 0);
  assert.ok((v.diag.edge ?? 0) > 0);
  // a ratio inside (1/ratio, ratio): nothing
  const n = session({ refMin: 122, minutes: 124, bid: 79, ask: 81, cfg: { ratio: 1 / base.ratio + 0.01 } });
  assert.equal(n.acts.filter((x) => x.a.type === 'place').length, 0);
  assert.ok((n.v.diag.ratio ?? 0) > 0);
});

test('vol-edge: no decision until 120 completed relay minutes exist (warm-up)', () => {
  // cycle from minute 118: the first 2 minutes of it have less than 120 completed minutes of history. The first usable
  // instant (minute 121) has 120 s left, so the Up mid sits in the tail (88, midHi raised to 90) for the implied
  // volatility to be below 1 / ratio of the forecast.
  const { v, acts } = session({ refMin: 118, minutes: 123, bid: 87, ask: 89, cfg: { midHi: 90 } });
  assert.ok((v.diag.noHistory ?? 0) > 0);
  const places = acts.filter((x) => x.a.type === 'place');
  assert.equal(places.length, 1);
  assert.ok(places[0].t >= T0 + 120 * MIN, new Date(places[0].t).toISOString());
  // a session that never reaches 120 completed minutes never trades
  const s2 = session({ refMin: 110, minutes: 114, bid: 79, ask: 81 });
  assert.equal(s2.acts.filter((x) => x.a.type === 'place').length, 0);
  assert.equal(s2.v.decisions.length, 0);
});

test('vol-edge: underdog arm, size caps and the venue minimum', () => {
  // implied volatility far ABOVE the forecast: a favourite signal. The underdog arm uses the cycle up and sends nothing.
  const fav = session({ refMin: 122, minutes: 124, bid: 54, ask: 55, cfg: { ratio: 1.5 } });
  const d = fav.v.decisions[0];
  assert.ok(d && d.fav && d.ratio >= 1.5 && d.side === 'Up', JSON.stringify(d));
  assert.equal((fav.acts.find((x) => x.a.type === 'place')!.a as any).tag, 'vol-edge:favourite');
  const u = session({ refMin: 122, minutes: 124, bid: 54, ask: 55, cfg: { side: 'underdog' } });
  assert.equal(u.acts.filter((x) => x.a.type === 'place').length, 0);
  assert.equal(u.v.diag.favouriteSkipped, 1);
  assert.equal(u.v.decisions.length, 1);
  const one = session({ refMin: 122, minutes: 124, bid: 79, ask: 81, cfg: { maxShares: 1 } });
  assert.equal((one.acts.find((x) => x.a.type === 'place')!.a as any).size, 1);
  const v = new VolEdge({ maxShares: 1 });
  assert.equal(v.size(30, 21), 1);
  assert.equal(v.size(0.5, 21), 0); // less than one share displayed
  assert.equal(v.size(30, 8), 0); // 1 share at 8 c is under the $0.10 minimum: skipped, never more than maxShares
  assert.equal(new VolEdge({ maxShares: 5 }).size(30, 8), 5);
  assert.equal(new VolEdge().size(1.2, 8), 0); // 1.2 shares at 8 c = $0.096
  assert.equal(new VolEdge().size(30.456, 40), 30.45);
  assert.throws(() => new VolEdge({ side: 'favourite' }));
});
