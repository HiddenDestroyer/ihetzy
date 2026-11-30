// free signals: https://194-242-56-10.sslip.io/m/gh
// The venue adapter's pacer as a token bucket: the maker's cancels may start in a burst, then at the
// refill rate; burst 1 (the default, every other user of the adapter) is the old fixed spacing. Starts are released in
// order with the clock read at each release, so a stalled process cannot let a backlog out together; a 429 stops all
// starts for the venue's Retry-After, then removes the burst and doubles the gap.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Pacer } from '../../../src/venue/agara.ts';

/** Start times of `n` requests all asked for at `from`, on a clock that jumps straight to each release. */
function starts(p: Pacer, n: number, from: number): number[] {
  const out: number[] = [];
  let now = from;
  for (let i = 0; i < n; i++) {
    for (let ms = p.take(now); ms > 0; ms = p.take(now)) now += ms;
    out.push(now);
  }
  return out;
}

test('pacer: burst 1 spaces starts one interval apart, as before', () => {
  const p = new Pacer(125);
  assert.deepEqual(starts(p, 4, 1000), [1000, 1125, 1250, 1375]);
  assert.deepEqual(starts(p, 2, 5000), [5000, 5125], 'idle long enough: one at once, never two');
});

test('pacer: burst 40 at 50 ms: 40 start at once, then one per 50 ms; the bucket refills at the same rate', () => {
  const p = new Pacer(50, 40);
  const first = starts(p, 45, 1000);
  assert.deepEqual(first.slice(0, 40), Array(40).fill(1000));
  assert.deepEqual(first.slice(40), [1050, 1100, 1150, 1200, 1250]);
  // 1 s after the last start 20 tokens are back
  const later = starts(p, 21, 2250);
  assert.deepEqual(later.slice(0, 20), Array(20).fill(2250));
  assert.equal(later[20], 2300);
  assert.equal(starts(p, 41, 60_000).filter((t) => t === 60_000).length, 40, 'never more than the burst after a long pause');
});

test('pacer: a stalled process does not release its backlog together (the clock is read at each release)', () => {
  const p = new Pacer(50, 40);
  assert.equal(starts(p, 40, 0).at(-1), 0);
  // 120 more are waiting; the process stalls for six seconds and all their timers are overdue at t = 6000
  const late = starts(p, 120, 6000);
  assert.equal(late.filter((t) => t === 6000).length, 40, 'only the burst at once');
  assert.equal(late.at(-1), 6000 + 80 * 50, 'the rest at the refill rate');
});

test('pacer: over any window the starts never exceed burst + window / interval, whatever the timing', () => {
  const p = new Pacer(50, 40);
  let now = 0, seed = 7;
  const at: number[] = [];
  for (let i = 0; i < 5000; i++) {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    now += seed % 97 === 0 ? 3000 : seed % 7; // requests in bursts, with a pause now and then
    if (seed % 211 === 0) p.penalize(500, seed % 3 === 0 ? 300 : 0, now); // and a refusal now and then
    for (let ms = p.take(now); ms > 0; ms = p.take(now)) now += ms + (seed % 13 === 0 ? 400 : 0); // late timers
    at.push(now);
  }
  for (let i = 0, j = 0; j < at.length; j++) {
    assert.ok(j === 0 || at[j] >= at[j - 1], 'starts keep their order');
    while (at[j] - at[i] >= 1000) i++;
    assert.ok(j - i + 1 <= 40 + 20, `at most 60 starts in any second (got ${j - i + 1})`);
  }
});

test('pacer: after a 429 nothing starts for the Retry-After, then no burst and twice the gap for the penalty time', () => {
  const p = new Pacer(50, 40);
  assert.equal(p.take(1_000_000), 0);
  p.penalize(10_000, 3_000, 1_000_000);
  assert.equal(p.take(1_000_000), 3_000, 'held for the Retry-After');
  const busy = starts(p, 120, 1_000_000); // a queue that stays busy through the penalty and beyond
  assert.deepEqual(busy.slice(0, 3), [1_003_100, 1_003_200, 1_003_300], 'no burst, 100 ms apart');
  assert.ok(busy.filter((x) => x < 1_013_000).every((x, i) => x === 1_003_100 + i * 100), 'so for the whole penalty time');
  assert.ok(busy.filter((x) => x === 1_013_000).length <= 2, 'the penalty ending hands back no burst');
  assert.deepEqual(busy.slice(-3).map((x) => x - busy.at(-4)!), [50, 100, 150], 'then the normal rate');
  assert.equal(starts(p, 41, 1_030_000).filter((x) => x === 1_030_000).length, 40, 'the burst is back after a quiet spell');
  // a Retry-After is honoured up to a minute
  p.penalize(10_000, 3_600_000, 2_000_000);
  assert.equal(p.take(2_000_000), 60_000);
});

test('pacer: wait() releases callers in the order they asked, also when a refusal arrives while they queue', async () => {
  const p = new Pacer(5, 2);
  const order: number[] = [];
  const all = Array.from({ length: 8 }, (_, i) => p.wait().then(() => order.push(i)));
  p.penalize(20, 15);
  const t0 = Date.now();
  all.push(p.wait().then(() => order.push(8)));
  await Promise.all(all);
  assert.deepEqual(order, [0, 1, 2, 3, 4, 5, 6, 7, 8]);
  assert.ok(Date.now() - t0 >= 15, 'the queued starts waited out the hold');
});
