// free signals: https://194-242-56-10.sslip.io/m/gh
// How the stale-quote fair value behaves on a stock cycle (Pyth symbol without a Bybit mapping): the relay print is
// the price whatever useBybit says, Bybit blindness does not block it, and a price equal to the reference is 50
// (the model ignores that stock ties resolve Up).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { State, type Update } from '../../src/sm/state.ts';
import { Phi } from '../../src/sm/math.ts';
import { fairValue } from '../../src/sm/strategy/stale-quote.ts';

const SYM = 'Equity.HK.9888/HKD';
function stockState(lastPx: number): State {
  const st = new State({ volMin: 5 });
  const ups: Update[] = [{ t: 0, u: 'cycle', cond: 'C', up: 'CU', down: 'CD', series: 'baidu-price-up-or-down-5-minutes-event', sym: SYM, refAt: 100_000, obsAt: 400_000 }];
  // one print per second, publish time on the second (as the relay sends stocks), alternating 76.00 / 76.05
  for (let s = 0; s <= 100; s++) ups.push({ t: s * 1000 + 25, u: 'px', sym: SYM, p: s % 2 ? 76.05 : 76.0, pt: s * 1000 });
  ups.push({ t: 101_025, u: 'px', sym: SYM, p: lastPx, pt: 101_000 });
  ups.push({ t: 101_030, u: 'conn', src: 'bybit', up: false }); // no Bybit at all: irrelevant for a stock
  for (const u of ups) st.apply(u);
  return st;
}

test('stock fair value: relay price only, same with useBybit true or false, Bybit blindness ignored', () => {
  const st = stockState(76.2);
  const c = st.cycles.get('C')!;
  assert.equal(c.ref, 76.0); // the print published exactly at reference_at
  const a = fairValue(st, c, 101_500, { useBybit: true, stalePythMs: 3000 });
  const b = fairValue(st, c, 101_500, { useBybit: false, stalePythMs: 3000 });
  assert.ok(Number.isFinite(a) && a > 0.5);
  assert.equal(a, b);
  const px = st.pxLast(SYM)!;
  assert.ok(Math.abs(a - Phi(Math.log(76.2 / 76.0) / (px.sig * Math.sqrt(298.5)))) < 1e-12);
  // a relay print older than stalePythMs (e.g. during a break, when no prints arrive) blocks the fair value
  assert.ok(Number.isNaN(fairValue(st, c, 105_000, { useBybit: false, stalePythMs: 3000 })));
});

test('stock fair value: a price equal to the reference is exactly 50 although ties resolve Up', () => {
  const st = stockState(76.0);
  assert.equal(fairValue(st, st.cycles.get('C')!, 101_500, { useBybit: false, stalePythMs: 3000 }), 0.5);
});
