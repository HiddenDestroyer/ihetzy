// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
// A market marked `held_exempt` in the 'markets' document: its held position (a position held on purpose, outside the maker) does not pin a
// side, shrink the quotes or switch the account to minimum-only; the same position without the mark does all three.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Book } from '../../src/engine/types.ts';
import { Edge, mkt } from './helpers.ts';

const FOREIGN_BOOK: Book = { bids: [{ price: 48, size: 100 }], asks: [{ price: 52, size: 100 }], ts: 0 };
const yes = (o: { outcome: string; side: string; price: number }) => ({ bid: (o.outcome === 'YES') === (o.side === 'BUY'), price: o.outcome === 'YES' ? o.price : 100 - o.price });

function run(exemptMark: boolean) {
  const m = mkt(1);
  const edge = new Edge({ markets: [m], fairs: { [m.id]: 0.5 }, foreign: new Map([[m.id, FOREIGN_BOOK]]), positions: [{ marketId: m.id, yes: 300, no: 0, costYes: 150, costNo: 0 }], cash: 2000 });
  edge.boot();
  if (exemptMark) edge.ctl({ op: 'doc', name: 'markets', body: { markets: [{ condition_id: m.id, slug: m.slug, held_exempt: true }] } });
  for (let i = 0; i < 20; i++) edge.timer(2000);
  const rest = [...edge.orders.values()].map((o) => ({ ...yes(o), size: o.remaining }));
  return { edge, bids: rest.filter((o) => o.bid).map((o) => o.price).sort((a, b) => b - a), asks: rest.filter((o) => !o.bid).map((o) => o.price).sort((a, b) => a - b) };
}

test('held-exempt: without the mark a large held position pins the bid at the floor and the account goes minimum-only', () => {
  const r = run(false);
  assert.equal(r.edge.m.st.mode, 'minimum_only');
  assert.equal(r.bids[0], 1);
});

test('held-exempt: with the mark the market is quoted inside the band on both sides and the account stays normal', () => {
  const r = run(true);
  assert.equal(r.edge.m.st.mode, 'normal');
  assert.ok(r.bids[0]! >= 46 && r.bids[0]! <= 50, `best bid ${r.bids[0]}`);
  assert.ok(r.asks[0]! >= 50 && r.asks[0]! <= 54, `best ask ${r.asks[0]}`);
});

test('manual position: reserved shares are never offered for sale and do not pin a side; shares beyond them are the maker\'s', () => {
  const m = mkt(1);
  const edge = new Edge({ markets: [m], fairs: { [m.id]: 0.5 }, foreign: new Map([[m.id, FOREIGN_BOOK]]), positions: [{ marketId: m.id, yes: 100, no: 1, costYes: 50, costNo: 0.5 }], cash: 2000 });
  edge.boot();
  edge.ctl({ op: 'doc', name: 'markets', body: { markets: [{ condition_id: m.id, slug: m.slug, manual_position: { yes: 100, no: 1 } }] } });
  for (let i = 0; i < 20; i++) edge.timer(2000);
  const rest = [...edge.orders.values()];
  assert.equal(rest.filter((o) => o.side === 'SELL').length, 0, 'no SELL order: the 100 YES are not the maker\'s to sell');
  assert.ok(rest.some((o) => o.outcome === 'YES' && o.side === 'BUY') && rest.some((o) => o.outcome === 'NO' && o.side === 'BUY'), 'both sides quoted with buys');
  assert.equal(edge.m.st.mode, 'normal');
  // 20 more YES arrive (the maker's own fills): only those 20 may be sold
  edge.positions.set(m.id, { marketId: m.id, yes: 120, no: 1, costYes: 60, costNo: 0.5 });
  for (let i = 0; i < 40; i++) edge.timer(2000);
  const sells = [...edge.orders.values()].filter((o) => o.side === 'SELL' && o.outcome === 'YES').reduce((t, o) => t + o.remaining, 0);
  assert.ok(sells > 0 && sells <= 20 + 1e-9, `YES offered for sale: ${sells}`);
});
