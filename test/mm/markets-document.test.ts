// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
// Markets-document safety: a stated reserved cost cannot change without an explicit release, a refused row is never
// managed, and a removed row stops quoting at once. Known gaps, not covered here: an account read's aggregate average
// cost can replace the maker-only basis (fixing it needs a separate maker cost ledger), and a fresh process does not
// remember a removed row's reservation (fixing it needs a durable accounting document).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { tmpdir } from 'node:os';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { MakerState } from '../../src/mm/state.ts';
import { ownPosition } from '../../src/mm/quoters/v2.ts';
import { acceptMarkets } from '../../src/mm/docs.ts';
import { buildLevels } from '../../src/engine/quote.ts';
import { heldExposure } from '../../src/engine/risk.ts';
import { AgaraVenue } from '../../src/venue/agara.ts';
import { Edge, mkt, makerDoc, fillFrame, QUOTE, T0 } from './helpers.ts';

const SAFE = true; // the safe invariant, unconditionally
const evidence: unknown[] = [];
const root = mkdtempSync(join(tmpdir(), 'mm-docs-'));
const m = mkt(1);
const good = { markets: [{ condition_id: m.id, manual_position: { yes: 100, no: 0, cost_yes: 50 } }] };
const whole = (yes = 100, costYes = 50) => ({ marketId: m.id, yes, no: 0, costYes, costNo: 0 });
function state(doc: unknown = good) {
  const st = new MakerState(); let n = 0;
  const ctl = (body: unknown, t = T0) => st.decode({ n: ++n, t, k: 'in', c: 'ctl', d: JSON.stringify(body) });
  ctl({ op: 'doc', name: 'maker', body: makerDoc() });
  ctl({ op: 'markets', reqT: T0, markets: [m] });
  ctl({ op: 'doc', name: 'markets', body: doc });
  return { st, ctl };
}
const pin = (p: ReturnType<typeof ownPosition>, cap: number) => buildLevels(m,
  { p: 0.5, halfBand: 0, expiresAt: null, source: 'test' }, { bids: [], asks: [], ts: T0 }, p,
  { mode: 'normal', growthScale: 1, ladderScale: 1, cash: 1000, staleDays: 0, groupRoom: 300 },
  { ...QUOTE, marketCap: 120, heldCap: cap }).info.pinB;

test('cost_yes may not be omitted or replaced without an explicit release', () => {
  for (const reservedCost of [undefined, 118.6]) {
    const { st, ctl } = state();
    ctl({ op: 'account', reqT: T0, cash: 1000, positions: [whole(170, 118.6)], orders: [] });
    const before = ownPosition(m, st.position(m.id), st)!;
    const mp = { yes: 100, no: 0, ...(reservedCost === undefined ? {} : { cost_yes: reservedCost }) };
    ctl({ op: 'doc', name: 'markets', body: { markets: [{ condition_id: m.id, manual_position: mp }] } });
    const afterReload = ownPosition(m, st.position(m.id), st)!;
    evidence.push({ case: 'cost key reload', reservedCost: reservedCost ?? 'omitted', before, afterReload,
      pinBefore: pin(before, 50), pinAfter: pin(afterReload, 50), acceptedDoc: st.doc('markets') });
    assert.equal(before.costYes, 68.6);
    if (SAFE) assert.ok(Math.abs(afterReload.costYes - before.costYes) < 1e-9, `cost changed to ${afterReload.costYes} without release`);
    else { assert.ok(Math.abs(afterReload.costYes - (reservedCost === undefined ? 118.6 * 70 / 170 : 0)) < 1e-9); assert.equal(pin(afterReload, 50), false); }
  }
});

function rawMarket(x: ReturnType<typeof mkt>) {
  return { id: `market-${x.id}`, condition_id: x.id, question: x.title, is_accepting_orders: true, neg_risk_id: null,
    outcomes: [{ index: 0, token_id: x.yesToken }, { index: 1, token_id: x.noToken }],
    engine_config: { tick_size: 1, price_scale: 100, size_scale: 1000, min_price: 1, max_price: 99 }, event: { slug: x.eventSlug } };
}
function fakeCatalogAdapter(marketsFile: string, rows: ReturnType<typeof mkt>[]) {
  const adapter = Object.create(AgaraVenue.prototype);
  Object.assign(adapter, { opt: { marketsFile }, readPacer: { wait: async () => {} }, byToken: new Map(), byCondition: new Map(), eventEnd: new Map(),
    rest: { listAllMarkets: async () => rows.map(rawMarket), listAllEvents: async () => [],
      getLpIncentives: async () => ({ eligible: true, epoch_date: '2099-01-01', epoch_ends_at: '2099-01-02T00:00:00Z', markets: [] }) } });
  return adapter as AgaraVenue;
}

test('a refused new manual row is not managed though discovery reads it from the raw file; no SELL backed by reserved shares', async () => {
  const b = mkt(2);
  const dir = mkdtempSync(join(root, 'rejected-discovery-'));
  const file = join(dir, 'markets.json');
  const old = { markets: [{ condition_id: m.id, slug: m.slug, event_slug: m.eventSlug, family: m.family }] };
  const bad = { markets: [...old.markets, { condition_id: b.id, slug: b.slug, event_slug: b.eventSlug, family: b.family, manual_position: [] }] };
  writeFileSync(file, JSON.stringify(old));
  const adapter = fakeCatalogAdapter(file, [m, b]);
  const e = new Edge({ markets: [m], cash: 2000, fairs: { [m.id]: 0.5, [b.id]: 0.5 } });
  e.boot();
  e.ctl({ op: 'doc', name: 'markets', body: old });
  assert.deepEqual((await adapter.listMarkets()).map(x => x.id), [m.id]);
  writeFileSync(file, JSON.stringify(bad));
  e.ctl({ op: 'doc', name: 'markets', body: bad });
  assert.deepEqual(e.m.st.doc('markets'), old, 'machine refused the WHOLE document');
  const discovered = await adapter.listMarkets();
  e.markets = discovered;
  e.ctl({ op: 'markets', reqT: ++e.t, markets: discovered });
  e.positions.set(b.id, { marketId: b.id, yes: 100, no: 0, costYes: 50, costNo: 0 });
  e.t += 1;
  e.ctl(e.account());
  e.snapshot(b.id);
  for (let i = 0; i < 5; i++) e.timer(2000);
  const reservedSells = [...e.orders.values()].filter(o => o.marketId === b.id && o.side === 'SELL').reduce((s, o) => s + o.remaining, 0);
  evidence.push({ case: 'rejected raw row admitted', acceptedDoc: e.m.st.doc('markets'), discovered: discovered.map(x => x.id),
    actualStateMarket: e.m.st.market(b.id), reservedSells, makerWanted: e.m.wanted.get(b.id) });
  if (SAFE) { assert.ok(!e.m.st.market(b.id), 'rejected config cannot add a managed market'); assert.equal(reservedSells, 0); }
  else { assert.ok(e.m.st.market(b.id)); assert.ok(reservedSells > 0, `reserved-backed sells ${reservedSells}`); }
});

test('a row removed from an accepted document stops quoting at once', () => {
  const e = new Edge({ markets: [m], cash: 2000, fairs: { [m.id]: 0.5 }, positions: [whole()] });
  e.boot();
  e.ctl({ op: 'doc', name: 'markets', body: good });
  e.ctl({ op: 'doc', name: 'markets', body: { markets: [] } });
  for (let i = 0; i < 5; i++) e.timer(2000);
  const resting = [...e.orders.values()].filter(o => o.marketId === m.id);
  evidence.push({ case: 'removed row gate', acceptedIds: [...(e.m.st.acceptedDoc('markets') as ReturnType<typeof acceptMarkets>).ids], cachedMarket: e.m.st.market(m.id), resting });
  if (SAFE) assert.equal(resting.length, 0, 'removed document row cannot retain or add quotes');
  else assert.ok(resting.length > 0);
});
