// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
// The event-group rules of src/mm/group.ts: the pure parts, and the machine with the keys absent (today, unchanged),
// with the scenario cap on an exclusive event, and with the stable split (order of quoting does not matter).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { allocate, groupMode, jointWorst, roomsFromOthers } from '../../src/mm/group.ts';
import type { Member, Sides } from '../../src/mm/group.ts';
import type { Book, MmMarket } from '../../src/mm/types.ts';
import { Edge, mkt, QUOTE } from './helpers.ts';

test('groupMode: absent or 0 = null (today); only 1 / 2 switch a rule on', () => {
  assert.equal(groupMode(undefined), null);
  assert.equal(groupMode({ groupCap: 300 }), null);
  assert.equal(groupMode({ groupScenario: 0, groupAlloc: 0 }), null);
  assert.equal(groupMode({ groupScenario: 2, groupAlloc: 3 }), null);
  assert.deepEqual(groupMode({ groupScenario: 1 }), { scenario: true, alloc: 0 });
  assert.deepEqual(groupMode({ groupAlloc: 2 }), { scenario: false, alloc: 2 });
  assert.deepEqual(groupMode({ groupScenario: 1, groupAlloc: 1 }), { scenario: true, alloc: 1 });
});

test('jointWorst: sum of own worst cases, or the worst single winner of an exclusive event (and "none wins")', () => {
  const s: Sides[] = [{ no: 2, yes: 90 }, { no: 40, yes: 50 }, { no: 3, yes: 80 }];
  assert.equal(jointWorst(s, false), 90 + 50 + 80);
  // winner 0: 90 + 40 + 3; winner 1: 50 + 2 + 3; winner 2: 80 + 2 + 40; none: 45
  assert.equal(jointWorst(s, true), 133);
  // a held gain (negative side) counts
  assert.equal(jointWorst([{ no: -10, yes: 30 }, { no: 20, yes: 5 }], true), Math.max(30 + 20, 5 - 10, 10));
  // all bids, no asks: "none of them wins" is the worst
  assert.equal(jointWorst([{ no: 10, yes: 0 }, { no: 10, yes: 0 }], true), 20);
  assert.equal(jointWorst([{ no: -5, yes: -5 }], true), 0);
});

test('roomsFromOthers: sum = today\'s formula; exclusive = the room that makes the joint worst exactly the cap', () => {
  const others: Sides[] = [{ no: 2, yes: 90 }, { no: 40, yes: 50 }];
  assert.deepEqual(roomsFromOthers(250, others, false), { bid: 250 - 140, ask: 250 - 140 });
  const r = roomsFromOthers(250, others, true);
  // filling either side up to its room keeps the joint worst at (not above) the cap
  assert.ok(Math.abs(jointWorst([...others, { no: r.bid, yes: 0 }], true) - 250) < 1e-9);
  assert.ok(Math.abs(jointWorst([...others, { no: 0, yes: r.ask }], true) - 250) < 1e-9);
  assert.ok(jointWorst([...others, { no: r.bid, yes: r.ask }], true) <= 250 + 1e-9);
  assert.ok(r.ask > r.bid);
});

// A synthetic market: the side losses grow with the room up to a demand; reward grows with both sides.
const member = (id: string, dNo: number, dYes: number, fixed: Sides = { no: 0, yes: 0 }): Member => ({
  id, fixed, quote: (b, a) => { const no = Math.min(dNo, b), yes = Math.min(dYes, a); return { core: { no, yes }, reward: Math.sqrt(Math.max(0, no)) + Math.sqrt(Math.max(0, yes)) }; },
});

test('allocate: the same rooms whatever the order of the members (sum and exclusive, alloc 1 and 2)', () => {
  const ms = [member('a', 90, 95), member('b', 5, 100), member('c', 45, 60), member('d', 3, 100), member('e', 80, 20)];
  for (const excl of [false, true]) for (const alloc of [1, 2] as const) for (const G of [60, 175, 250, 1000]) {
    const r1 = allocate(G, ms, excl, alloc);
    const r2 = allocate(G, [...ms].reverse(), excl, alloc);
    const r3 = allocate(G, [ms[2]!, ms[0]!, ms[4]!, ms[1]!, ms[3]!], excl, alloc);
    for (const m of ms) for (const r of [r2, r3]) {
      assert.ok(Math.abs(r.get(m.id)!.bid - r1.get(m.id)!.bid) < 1e-6 && Math.abs(r.get(m.id)!.ask - r1.get(m.id)!.ask) < 1e-6, `${m.id} excl ${excl} alloc ${alloc} G ${G}`);
    }
  }
});

test('allocate: the allocation keeps the joint worst within the cap, and a market needing little leaves the rest', () => {
  const ms = [member('a', 90, 95), member('b', 5, 100), member('c', 45, 60), member('d', 3, 100), member('e', 80, 20)];
  for (const excl of [false, true]) for (const G of [60, 175, 250]) {
    const r = allocate(G, ms, excl, 1);
    const used = ms.map((m) => m.quote!(r.get(m.id)!.bid, r.get(m.id)!.ask).core);
    assert.ok(jointWorst(used, excl) <= G + 1e-6, `excl ${excl} G ${G}: ${jointWorst(used, excl)}`);
  }
  // sum, equal split: three markets with 100 each, one needs only 10 -> the others share the rest equally
  const s = [member('x', 100, 100), member('y', 10, 10), member('z', 100, 100)];
  const r = allocate(150, s, false, 1);
  const used = s.map((m) => m.quote!(r.get(m.id)!.bid, r.get(m.id)!.ask).core.no);
  assert.ok(Math.abs(used[0]! - 70) < 1e-6 && Math.abs(used[1]! - 10) < 1e-6 && Math.abs(used[2]! - 70) < 1e-6, String(used));
});

test('allocate: never more room than the siblings\' current sides leave (today\'s invariant)', () => {
  const ms = [member('a', 100, 100, { no: 100, yes: 100 }), member('b', 100, 100)];
  const r = allocate(150, ms, false, 1); // b's fair split is 75, but a still rests 100
  assert.ok(r.get('b')!.bid <= 50 + 1e-9 && r.get('b')!.ask <= 50 + 1e-9);
  assert.ok(r.get('a')!.bid <= 150 + 1e-9);
});

// ---- the machine ----
const books = (ms: MmMarket[], rows: [number, number][]): Map<string, Book> =>
  new Map(ms.map((m, i) => [m.id, { bids: [{ price: rows[i]![0], size: 60 }], asks: [{ price: rows[i]![1], size: 60 }], ts: 0 }]));
const FAIRS = [0.03, 0.45, 0.4, 0.1, 0.02];
const ROWS: [number, number][] = [[2, 4], [44, 47], [39, 42], [9, 12], [1, 3]];
const group = () => FAIRS.map((_, i) => mkt(`g${i}`, { groupId: 'ev', eventSlug: 'ev' }));

function run(ms: MmMarket[], limits: Record<string, unknown>, exclusive = true, ticks = 12): Edge {
  const ordered = group();
  const e = new Edge({
    markets: ms, fairs: Object.fromEntries(ordered.map((m, i) => [m.id, FAIRS[i]!])), foreign: books(ordered, ROWS), cash: 2000,
    maker: { limits: { totalHeldCap: 1000, realizedStop: 150, markSoft: 100, groupCap: 150, ...limits }, quote: { ...QUOTE, maxShares: 300, marketCap: 120, heldCap: 50, cashBuffer: 40 } },
  });
  e.boot();
  e.ctl({ op: 'doc', name: 'markets', body: { markets: ms.map((m) => ({ condition_id: m.id, slug: m.slug, exclusive_group: exclusive })) } });
  for (let k = 0; k < ticks; k++) e.timer(1000);
  return e;
}
const pairs = (e: Edge) => Object.fromEntries([...e.m.wanted].map(([id, os]) => [id, os.map((o) => `${o.outcome}${o.side}${o.size}@${o.price}`).sort().join(' ')]));
const sides = (e: Edge, ms: MmMarket[]): Sides[] => ms.map((m) => {
  const os = e.m.wanted.get(m.id) ?? [];
  // innermost YES-space bid (YES BUY or NO SELL) and ask (YES SELL or NO BUY): this group has no positions, so all are buys
  const bids = os.filter((o) => o.outcome === 'YES').sort((a, b) => b.price - a.price);
  const asks = os.filter((o) => o.outcome === 'NO').sort((a, b) => b.price - a.price);
  return { no: bids[0] ? (bids[0].size * bids[0].price) / 100 : 0, yes: asks[0] ? (asks[0].size * asks[0].price) / 100 : 0 };
});

test('machine: keys absent and keys 0 give identical actions and notes (today\'s rule)', () => {
  const a = run(group(), {});
  const b = run(group(), { groupScenario: 0, groupAlloc: 0 });
  assert.deepEqual(b.acts, a.acts);
  assert.deepEqual(b.notes, a.notes);
  assert.ok(a.acts.length > 10);
});

test('machine: today\'s rule caps the SUM of the markets\' worst cases; the scenario rule caps the joint worst case', () => {
  const ms = group();
  const base = run(ms, {});
  const sumBase = sides(base, ms).reduce((t, s) => t + Math.max(s.no, s.yes), 0);
  assert.ok(sumBase <= 150 + 15, `sum ${sumBase}`); // the cap, plus minimum pairs
  for (const alloc of [0, 1, 2]) {
    const sc = run(group(), { groupScenario: 1, groupAlloc: alloc });
    const s = sides(sc, ms);
    assert.ok(jointWorst(s, true) <= 150 + 1e-6, `alloc ${alloc}: joint ${jointWorst(s, true)}`);
    assert.ok(s.reduce((t, x) => t + Math.max(x.no, x.yes), 0) > sumBase + 50, `alloc ${alloc}: more resting room than today`);
  }
  // not flagged exclusive: the scenario key changes nothing
  const plain = run(group(), { groupScenario: 1 }, false);
  assert.deepEqual(pairs(plain), pairs(run(group(), {}, false)));
});


test('machine: with the stable split the sizes do not depend on the order markets are quoted in', () => {
  for (const lim of [{ groupAlloc: 1 }, { groupAlloc: 2 }, { groupScenario: 1, groupAlloc: 1 }, { groupScenario: 1, groupAlloc: 2 }]) {
    const fwd = pairs(run(group(), lim));
    const rev = pairs(run(group().reverse(), lim));
    assert.deepEqual(rev, fwd, JSON.stringify(lim));
  }
  // today's rule does depend on it (the reason for this work)
  assert.notDeepEqual(pairs(run(group().reverse(), {})), pairs(run(group(), {})));
});
