// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Action } from '../../src/core/events.ts';
import { TradingMachine, type RiskConfig } from '../../src/sm/machine.ts';
import type { Update } from '../../src/sm/state.ts';
import { parseQ90Table, Reversal, REVERSAL_FROZEN, type Q90Row, type ReversalConfig } from '../../src/sm/strategy/reversal.ts';

const DAY = 86_400_000;
const MID = Date.UTC(2026, 10, 18); // 18 Nov 2026 00:00 UTC
const REF = MID + 10 * 60_000; // a cycle starting 00:10
const BTC = 'Crypto.BTC/USD', ETH = 'Crypto.ETH/USD';
const iso = (t: number) => new Date(t).toISOString().replace('.000Z', 'Z');

function row(day: string, coin: 'BTC' | 'ETH' | 'SOL', q90: number, windowEnd = Date.parse(`${day}T00:00:00Z`)): Q90Row {
  const r: Q90Row = { day, coin, q90, windowStart: iso(windowEnd - 30 * DAY), windowEnd: iso(windowEnd), n: 8640, computedAt: iso(windowEnd + 3 * 3_600_000) };
  if (windowEnd < Date.parse(`${day}T00:00:00Z`)) r.stale = true;
  return r;
}
const TABLE = { rows: [row('2026-11-18', 'BTC', 0.002), row('2026-11-18', 'ETH', 0.002)] };

// ── a synthetic session through the production TradingMachine ──
interface Sess { m: TradingMachine; s: Reversal; acts: { t: number; a: Action }[]; step: (u: Update, decide?: boolean) => Action[]; places: () => Extract<Action, { type: 'place' }>[] }
function sess(cfg: Partial<ReversalConfig> = {}, risk: Partial<RiskConfig> = {}): Sess {
  const s = new Reversal({ q90: TABLE, ...cfg });
  const m = new TradingMachine([s], { risk });
  const acts: { t: number; a: Action }[] = [];
  const step = (u: Update, decide = true) => { const out = m.step(u, decide); for (const a of out) acts.push({ t: u.t, a }); return out; };
  return { m, s, acts, step, places: () => acts.map((x) => x.a).filter((a): a is Extract<Action, { type: 'place' }> => a.type === 'place') };
}
/** Cycle C (BTC, tokens U / D) starting at REF; relay prints p0 at REF - 5 min and p1 at REF (received 30 ms later) and
 * once a second in between (off-boundary). r = ln(p1 / p0). */
function warm(x: Sess, r: number, o: { cond?: string; up?: string; down?: string; sym?: string; p0?: boolean; p1?: boolean; until?: number } = {}): void {
  const cond = o.cond ?? 'C', sym = o.sym ?? BTC, P0 = 100_000;
  x.step({ t: REF - 400_000, u: 'cycle', cond, up: o.up ?? 'U', down: o.down ?? 'D', series: 'btc-5m', sym, refAt: REF, obsAt: REF + 300_000 });
  for (let pt = REF - 300_000; pt <= (o.until ?? REF); pt += 1000) {
    if (pt === REF - 300_000 && o.p0 === false) continue;
    if (pt === REF && o.p1 === false) continue;
    const p = pt === REF ? P0 * Math.exp(r) : P0 * (1 + 1e-6 * ((pt / 1000) % 7)); // boundary prints exact, others wander
    x.step({ t: pt + 30, u: 'px', sym, p: pt === REF - 300_000 ? P0 : p, pt });
  }
}
const book = (x: Sess, t: number, bid: number, ask: number, token = 'U', size = 32) => x.step({ t, u: 'book', token, snap: true, bids: bid ? [[bid, size]] : [], asks: ask ? [[ask, size]] : [] });
const px = (x: Sess, t: number, sym = BTC, p = 100_000) => x.step({ t, u: 'px', sym, p, pt: Math.floor(t / 1000) * 1000 + 1 });

test('reversal: illustrative default config is pinned (3 shares, 1 s two-sided book, strict |r| > q90, $0.10 minimum)', () => {
  assert.equal(REVERSAL_FROZEN.maxShares, 3); assert.equal(REVERSAL_FROZEN.minShares, 1);
  assert.equal(REVERSAL_FROZEN.minTwoSidedMs, 1000); assert.equal(REVERSAL_FROZEN.minNotionalUsd, 0.1);
  assert.equal(REVERSAL_FROZEN.maxWindowAgeMs, 0); assert.equal(REVERSAL_FROZEN.sizeMode, 'fixed');
  assert.equal(REVERSAL_FROZEN.maxRelayAgeMs, 2000); assert.equal(REVERSAL_FROZEN.maxBookAgeMs, 5000); assert.equal(REVERSAL_FROZEN.maxEntryMs, 20_000);
  assert.deepEqual(REVERSAL_FROZEN.symbols, ['Crypto.BTC/USD', 'Crypto.ETH/USD', 'Crypto.SOL/USD']);
  assert.throws(() => new Reversal({ q90: TABLE, sizeMode: 'all' }));
  assert.throws(() => new Reversal({ q90: TABLE, maxShares: 0 }));
  assert.throws(() => new Reversal({ q90: TABLE, symbols: ['Equity.US.AAPL/USD'] }));
});

test('reversal: threshold table validation (30 full days, 8640 returns, no look-ahead, no duplicates, stale only when declared)', () => {
  assert.equal(parseQ90Table(TABLE).size, 2);
  const bad = (r: Partial<Q90Row> & Record<string, unknown>) => () => parseQ90Table({ rows: [{ ...row('2026-11-18', 'BTC', 0.002), ...r }] });
  assert.throws(bad({ n: 8639 }));
  assert.throws(bad({ q90: 0 })); assert.throws(bad({ q90: Number.NaN })); assert.throws(bad({ q90: 0.5 }));
  assert.throws(bad({ coin: 'DOGE' as 'BTC' }));
  assert.throws(bad({ day: '2026-11-31' }));
  assert.throws(bad({ windowStart: iso(MID - 29 * DAY) })); // not 30 days
  assert.throws(bad({ windowEnd: iso(MID + DAY), windowStart: iso(MID - 29 * DAY), computedAt: iso(MID + 2 * DAY) })); // look-ahead
  assert.throws(bad({ windowEnd: iso(MID + 3_600_000), windowStart: iso(MID + 3_600_000 - 30 * DAY) })); // not a midnight
  assert.throws(bad({ computedAt: iso(MID - 1) })); // computed before its window ended
  assert.throws(bad({ stale: true })); // a window marked stale
  assert.throws(() => parseQ90Table({ rows: [row('2026-11-18', 'BTC', 0.002), row('2026-11-18', 'BTC', 0.002)] }));
  assert.throws(() => parseQ90Table({ rows: [{ ...row('2026-11-19', 'BTC', 0.002, MID), stale: undefined }] })); // stale window not declared
  assert.throws(() => parseQ90Table(null)); assert.throws(() => parseQ90Table({ rows: 'x' }));
  const stale = { rows: [row('2026-11-19', 'BTC', 0.002, MID)] };
  assert.equal(parseQ90Table(stale, 0).size, 0); // strict rule: a one-day-old window is no threshold
  assert.equal(parseQ90Table(stale, DAY).size, 1); // declared deviation
  assert.equal(parseQ90Table({ rows: [row('2026-11-20', 'BTC', 0.002, MID)] }, DAY).size, 0); // two days old: never
});

test('reversal: arithmetic r = ln(p1/p0), fade the move: r < 0 buys Up at the ask, r > 0 buys Down at 100 - bid', () => {
  const a = sess();
  warm(a, -0.003);
  book(a, REF + 2000, 48, 51);
  px(a, REF + 2500); assert.equal(a.places().length, 0); // two-sided for 0.5 s only
  px(a, REF + 3001);
  const [o] = a.places();
  assert.equal(a.places().length, 1);
  assert.deepEqual([o.token, o.side, o.price, o.size, o.tif, o.tag], ['U', 'BUY', 51, 3, 'FAK', 'reversal:up']);
  const d = a.s.decisions.find((x) => x.sent)!;
  assert.ok(Math.abs(d.r - -0.003) < 1e-12 && d.q90 === 0.002 && d.qualifies && d.twoSidedSince === REF + 2000 && d.received1 === REF + 30);
  assert.equal(d.r, Math.log(d.p1 / d.p0));

  const b = sess();
  warm(b, 0.0025);
  book(b, REF + 2000, 48, 51);
  px(b, REF + 3001);
  const [p] = b.places();
  assert.deepEqual([p.token, p.price, p.size, p.tag], ['D', 52, 3, 'reversal:down']);
});

test('reversal: |r| equal to or below q90 sends nothing, and the cycle is settled once (not re-tried)', () => {
  const a = sess({ q90: { rows: [row('2026-11-18', 'BTC', 0.003)] } });
  warm(a, Math.log(Math.exp(-0.003))); // |r| == q90 up to rounding: strict comparison
  book(a, REF + 2000, 48, 51);
  for (let t = REF + 3001; t < REF + 10_000; t += 500) px(a, t);
  const d = a.s.decisions[0];
  assert.equal(a.places().length, 0);
  assert.equal(d.qualifies, Math.abs(d.r) > 0.003);
  assert.equal(a.s.decisions.length, 1);
  assert.equal(a.s.diag.below, 1);
});

test('reversal: no threshold for the cycle day (missing row, or a stale row without the declared deviation) = no order', () => {
  for (const q90 of [{ rows: [row('2026-11-17', 'BTC', 0.002)] }, { rows: [row('2026-11-18', 'BTC', 0.002, MID - DAY)] }]) {
    const a = sess({ q90 });
    warm(a, -0.01);
    book(a, REF + 2000, 48, 51);
    for (let t = REF + 3001; t < REF + 6000; t += 500) px(a, t);
    assert.equal(a.places().length, 0);
    assert.equal(a.s.diag.noThreshold, 1);
  }
  const ok = sess({ q90: { rows: [row('2026-11-18', 'BTC', 0.002, MID - DAY)] }, maxWindowAgeMs: DAY });
  warm(ok, -0.01); book(ok, REF + 2000, 48, 51); px(ok, REF + 3001);
  assert.equal(ok.places().length, 1);
  assert.throws(() => new Reversal({ q90: TABLE, maxWindowAgeMs: 3_600_000 })); // whole days only
});

test('reversal: endpoints must be prints the strategy itself received at exactly reference_at and 5 minutes earlier', () => {
  // started after p0 was published: never trades this cycle
  const a = sess();
  warm(a, -0.01, { p0: false });
  book(a, REF + 2000, 48, 51);
  for (let t = REF + 3001; t < REF + 20_000; t += 500) px(a, t);
  assert.equal(a.places().length, 0);
  // p1 missing (an off-boundary print 1 ms later does not count)
  const b = sess();
  warm(b, -0.01, { p1: false });
  b.step({ t: REF + 40, u: 'px', sym: BTC, p: 90_000, pt: REF + 1 });
  book(b, REF + 2000, 48, 51);
  for (let t = REF + 3001; t < REF + 20_000; t += 500) px(b, t);
  assert.equal(b.places().length, 0);
  // p1 that arrives late (after the book is ready) is used once it is received, never before
  const c = sess();
  warm(c, -0.01, { p1: false });
  book(c, REF + 2000, 48, 51);
  px(c, REF + 3001); assert.equal(c.places().length, 0);
  c.step({ t: REF + 3500, u: 'px', sym: BTC, p: 100_000 * Math.exp(-0.01), pt: REF });
  assert.equal(c.places().length, 1);
  assert.equal(c.s.decisions[0].received1, REF + 3500);
  // the FIRST instance of a boundary print counts (a repeat with another price is ignored)
  const d = sess();
  warm(d, -0.01);
  d.step({ t: REF + 100, u: 'px', sym: BTC, p: 100_000, pt: REF });
  book(d, REF + 2000, 48, 51); px(d, REF + 3001);
  assert.equal(d.places()[0]?.price, 51);
});

test('reversal: the two-sided clock resets on a one-sided, crossed or unknown book', () => {
  const a = sess();
  warm(a, -0.01);
  book(a, REF + 2000, 48, 51);
  book(a, REF + 2600, 48, 0); // one-sided
  book(a, REF + 2700, 48, 51);
  px(a, REF + 3200); assert.equal(a.places().length, 0);
  book(a, REF + 3300, 52, 51); // crossed
  book(a, REF + 3400, 48, 51);
  px(a, REF + 4300); assert.equal(a.places().length, 0);
  px(a, REF + 4401);
  assert.equal(a.places().length, 1);
  assert.equal(a.s.decisions[0].twoSidedSince, REF + 3400);
});

test('reversal: stale or blind inputs refuse (relay silent, Pyth down, Agara blind, book silent)', () => {
  // relay silent for more than 2 s at the decision: wait; resume when a print arrives
  const a = sess();
  warm(a, -0.01, { until: REF });
  book(a, REF + 2000, 48, 51);
  book(a, REF + 3100, 48, 51); // a book update 3.07 s after the last relay print: no order
  assert.equal(a.places().length, 0);
  assert.equal(a.s.diag.relayStale, 1);
  px(a, REF + 3200);
  assert.equal(a.places().length, 1);
  // Pyth connection down
  const b = sess();
  warm(b, -0.01);
  book(b, REF + 2000, 48, 51);
  b.step({ t: REF + 2500, u: 'conn', src: 'pyth', up: false });
  book(b, REF + 3100, 48, 51); px(b, REF + 3200);
  assert.equal(b.places().length, 0);
  // Agara feed down and back: books unknown, then blind for the grace period, then 1 s two-sided again
  const c = sess();
  warm(c, -0.01);
  book(c, REF + 2000, 48, 51);
  c.step({ t: REF + 2900, u: 'conn', src: 'agara', up: false });
  c.step({ t: REF + 2950, u: 'conn', src: 'agara', up: true });
  px(c, REF + 3100); assert.equal(c.places().length, 0);
  book(c, REF + 3200, 48, 51);
  px(c, REF + 4100); assert.equal(c.places().length, 0);
  px(c, REF + 4201); assert.equal(c.places().length, 1);
  // a silent book channel with maxBookAgeMs: no order while the book is older than that
  const d = sess({ maxBookAgeMs: 2000 });
  warm(d, -0.01);
  book(d, REF + 2000, 48, 51);
  px(d, REF + 4100);
  assert.equal(d.places().length, 0);
  assert.equal(d.s.diag.bookStale, 1);
  book(d, REF + 4200, 48, 51); // the book changes: fresh again, but a new snapshot restarts nothing (still two-sided)
  px(d, REF + 4300);
  assert.equal(d.places().length, 1);
});

test('reversal: one attempt per cycle - a partial fill, a refused order or a later better signal never adds another', () => {
  // partial fill: 2 of 3, remainder cancelled
  const a = sess();
  warm(a, -0.01);
  book(a, REF + 2000, 48, 51);
  const [o] = px(a, REF + 3001) as Extract<Action, { type: 'place' }>[];
  a.step({ t: REF + 3020, u: 'fill', cid: o.cid, token: 'U', side: 'BUY', price: 51, size: 2, fee: 0 });
  a.step({ t: REF + 3021, u: 'cancelled', cid: o.cid, reason: 'unfilled_remainder', remaining: 1 });
  for (let t = REF + 3500; t < REF + 60_000; t += 500) { book(a, t, 48, 51 + (t % 2)); px(a, t + 1); }
  assert.equal(a.places().length, 1);
  assert.equal(a.m.st.positions.get('U'), 2);
  // refused by the risk gate (maxSharesPerOrder 1 < 3): the cycle is still spent, nothing is retried
  const b = sess({}, { maxSharesPerOrder: 1 });
  warm(b, -0.01);
  book(b, REF + 2000, 48, 51);
  for (let t = REF + 3001; t < REF + 20_000; t += 500) px(b, t);
  assert.equal(b.places().length, 0);
  assert.equal(b.m.blocked.get('max_shares'), 1);
  assert.equal(b.s.diag.attempt, 1);
  // a cycle we already hold (e.g. restored from an earlier run) is never traded
  const c = sess();
  c.m.st.positions.set('D', 3);
  warm(c, -0.01);
  book(c, REF + 2000, 48, 51);
  px(c, REF + 3001);
  assert.equal(c.places().length, 0);
  assert.equal(c.s.diag.ours, 1);
});

test('reversal: the order is decided on the state it is handed off with (an input changing in the same batch counts)', () => {
  // a qualifying moment is deferred (same-timestamp batching); before hand-off the ask moves: the order uses the new ask
  const a = sess();
  warm(a, -0.01);
  book(a, REF + 2000, 48, 51);
  a.step({ t: REF + 3001, u: 'px', sym: BTC, p: 100_000, pt: REF + 3000 }, false);
  a.step({ t: REF + 3001, u: 'book', token: 'U', snap: false, bids: [], asks: [[51, 0], [53, 10]] });
  const [o] = a.places();
  assert.equal(a.places().length, 1);
  assert.equal(o.price, 53);
  assert.equal(a.s.decisions[0].ask, 53);
  // ... and if the book became one-sided before hand-off, nothing is sent (and the clock restarts)
  const b = sess();
  warm(b, -0.01);
  book(b, REF + 2000, 48, 51);
  b.step({ t: REF + 3001, u: 'px', sym: BTC, p: 100_000, pt: REF + 3000 }, false);
  b.step({ t: REF + 3001, u: 'book', token: 'U', snap: false, bids: [], asks: [[51, 0]] });
  assert.equal(b.places().length, 0);
});

test('reversal: a market socket close that invalidates two books sends nothing, not even between its updates', () => {
  // BTC cycle C (U / D) and ETH cycle E (EU / ED); E's book becomes 1 s two-sided exactly at the close time
  const x = sess();
  warm(x, -0.01);
  warm(x, -0.01, { cond: 'E', up: 'EU', down: 'ED', sym: ETH });
  book(x, REF + 2000, 48, 51); // C: decides on its own
  const T = REF + 4000;
  // C trades at its first chance; consume it so only E is pending
  px(x, REF + 3001); assert.equal(x.places().length, 1);
  px(x, REF + 3002, ETH);
  book(x, T - 1000, 48, 51, 'EU');
  // one raw close decodes into two token gaps with the same time: the first gap is a decision opportunity for E
  x.step({ t: T, u: 'gap', src: 'agara', token: 'U' });
  x.step({ t: T, u: 'gap', src: 'agara', token: 'EU' });
  assert.equal(x.places().length, 1);
  assert.equal(x.s.diag.transition >= 1, true);
  // after the books come back they must be two-sided for 1 s again
  book(x, T + 100, 48, 51, 'EU'); px(x, T + 600, ETH); px(x, T + 700);
  assert.equal(x.places().length, 1);
  px(x, T + 1101, ETH);
  assert.equal(x.places().length, 2);
  assert.equal(x.places()[1].token, 'EU');
});

test('reversal: below the $0.10 minimum the instant is skipped (not spent); displayed size mode caps at the top', () => {
  const a = sess();
  warm(a, 0.01); // buy Down at 100 - bid
  book(a, REF + 2000, 99, 100);
  px(a, REF + 3001);
  assert.equal(a.places().length, 0); // Down at 1 c x 3 = $0.03
  book(a, REF + 3100, 97, 100);
  px(a, REF + 3150);
  assert.equal(a.places().length, 0); // Down at 3 c x 3 = $0.09
  book(a, REF + 3180, 96, 100);
  px(a, REF + 3200);
  assert.equal(a.places().length, 1);
  assert.equal(a.places()[0].price, 4); // 4 c x 3 = $0.12
  const b = sess({ sizeMode: 'displayed' });
  warm(b, -0.01);
  book(b, REF + 2000, 48, 51, 'U', 2.257);
  px(b, REF + 3001);
  assert.equal(b.places()[0].size, 2.25);
});

test('reversal: late entry limit, cycle length and symbol filters', () => {
  const a = sess({ maxEntryMs: 2500 });
  warm(a, -0.01);
  book(a, REF + 2000, 48, 51);
  px(a, REF + 3001);
  assert.equal(a.places().length, 0);
  assert.equal(a.s.diag.late, 1);
  const b = sess();
  b.step({ t: REF - 400_000, u: 'cycle', cond: 'C', up: 'U', down: 'D', series: 'btc-15m', sym: BTC, refAt: REF, obsAt: REF + 900_000 });
  for (let pt = REF - 300_000; pt <= REF; pt += 1000) b.step({ t: pt + 30, u: 'px', sym: BTC, p: pt === REF ? 90_000 : 100_000, pt });
  book(b, REF + 2000, 48, 51); px(b, REF + 3001);
  assert.equal(b.places().length, 0);
  const c = sess({ symbols: [ETH] });
  warm(c, -0.01); book(c, REF + 2000, 48, 51); px(c, REF + 3001);
  assert.equal(c.places().length, 0);
});

test('reversal: conflicting later metadata cannot activate a stored fifteen-minute cycle', () => {
  const a = sess();
  a.step({ t: REF - 400_000, u: 'cycle', cond: 'C', up: 'U', down: 'D', series: 'btc-15m', sym: BTC, refAt: REF, obsAt: REF + 900_000 });
  a.step({ t: REF - 399_000, u: 'cycle', cond: 'C', up: 'U', down: 'D', series: 'btc-5m', sym: BTC, refAt: REF, obsAt: REF + 300_000 });
  a.step({ t: REF - 299_970, u: 'px', sym: BTC, p: 100_000, pt: REF - 300_000 });
  a.step({ t: REF + 30, u: 'px', sym: BTC, p: 100_000 * Math.exp(-0.003), pt: REF });
  book(a, REF + 2000, 48, 51); px(a, REF + 3001);
  assert.equal(a.m.st.cycles.get('C')!.obsAt - a.m.st.cycles.get('C')!.refAt, 900_000);
  assert.equal(a.places().length, 0);
});
