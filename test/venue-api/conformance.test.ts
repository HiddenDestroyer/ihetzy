// Conformance suite: runs against EVERY registered venue adapter (src/venue-api/registry.ts; the harness ships Agara's).
// It pins the contract the trader, capture, paper executor and simulator rely on.
// No network, no files: each adapter carries its own small verbatim sample in `conformance`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Tif } from '../../src/core/events.ts';
import { State, type Update } from '../../src/sm/state.ts';
import { allVenues, getVenue, registerVenue, venueNames } from '../../src/venue-api/registry.ts';
import { CAP_GROUPS, type VenueAdapter } from '../../src/venue-api/types.ts';
import { SRC_SLOTS, connSpec, onGrid, roundToTick, validateUpdate } from '../../src/venue-api/util.ts';
import { TradingMachine } from '../../src/sm/machine.ts';

type A = VenueAdapter<any, any>;
const ALL_TIFS: Tif[] = ['GTC', 'GTD', 'FAK', 'FOK'];

/** Every leaf path of an object ('timing.takerHoldMs'); functions and arrays count as leaves. */
function leaves(o: Record<string, unknown>, pre = ''): string[] {
  return Object.entries(o).flatMap(([k, v]) => (v && typeof v === 'object' && !Array.isArray(v) ? leaves(v as Record<string, unknown>, `${pre}${k}.`) : [`${pre}${k}`]));
}

/** Static checks: the capability table, provenance, connections, rounding, fees, the pre-trade check. */
function staticChecks(a: A): void {
  const c = a.caps, p = c.price;
  test(`${a.name}: capability table is complete`, () => {
    assert.equal(c.venue, a.name);
    for (const g of CAP_GROUPS) {
      assert.ok(c[g] && typeof c[g] === 'object', `group ${g}`);
      assert.ok(a.provenance[g], `provenance for ${g}`);
      for (const [k, v] of Object.entries(c[g])) if (k !== 'twapWindowS' && k !== 'settleDelayMs' && k !== 'ordersPerSec' && k !== 'gtdMinLeadS' && !k.startsWith('min') && !k.startsWith('max')) assert.notEqual(v, undefined, `${g}.${k}`);
    }
    const all = new Set(leaves(c as unknown as Record<string, unknown>));
    for (const k of Object.keys(a.provenance)) assert.ok((CAP_GROUPS as readonly string[]).includes(k) || all.has(k), `provenance key ${k} names no capability`);
    for (const v of Object.values(a.provenance)) assert.ok(['measured', 'documented', 'code', 'assumed', 'unknown'].includes(v.how));
  });

  test(`${a.name}: capability values are sane`, () => {
    assert.equal(p.unit, 'cents');
    assert.ok(p.orderTick > 0 && p.bookTick > 0 && onGrid(p.orderTick, p.bookTick), 'orderTick is a multiple of bookTick');
    assert.ok(p.min >= p.orderTick - 1e-9 && p.max <= 100 - p.orderTick + 1e-9 && p.min < p.max, 'price range inside (0, 100)');
    assert.ok(onGrid(p.min, p.orderTick) && onGrid(p.max, p.orderTick), 'range ends on the order grid');
    assert.ok(c.size.step > 0);
    for (const x of [c.size.minShares, c.size.minNotionalUsd, c.size.maxNotionalUsd]) assert.ok(x === null || (Number.isFinite(x) && x > 0));
    assert.ok(c.orders.tifs.length > 0 && c.orders.tifs.every((t) => ALL_TIFS.includes(t)));
    assert.ok(c.orders.batchPlaceMax >= 1 && c.orders.batchCancelMax >= 1);
    assert.ok(c.orders.ordersPerSec === null || c.orders.ordersPerSec > 0);
    assert.ok(c.orders.gtdMinLeadS === null || c.orders.gtdMinLeadS >= 0);
    if (c.orders.cancelByClientId || c.orders.lookupBy === 'client-id') assert.ok(c.orders.clientOrderId, 'client-id use needs clientOrderId');
    assert.ok(Number.isFinite(c.timing.takerHoldMs) && c.timing.takerHoldMs >= 0);
    assert.equal(c.timing.takerHoldMs === 0, c.timing.takerHoldAppliesTo === 'none', 'a hold of 0 applies to none, and only then');
    assert.ok(Number.isFinite(c.timing.restLagMs) && c.timing.restLagMs >= 0);
    assert.equal(c.settlement.payoutUsd, 1, 'the core assumes $1 per winning share');
    assert.equal(c.settlement.observation === 'twap', c.settlement.twapWindowS !== null && c.settlement.twapWindowS > 0);
    for (const v of c.auth.envVars) assert.match(v, /^[A-Z][A-Z0-9_]*$/, 'env var NAMES only');
    assert.equal(c.auth.perOrderSignature, c.auth.style === 'bearer+per-order-signature');
  });

  test(`${a.name}: connections are unique and map to known feed slots`, () => {
    const names = a.conns.map((s) => s.name);
    assert.equal(new Set(names).size, names.length);
    for (const s of a.conns) assert.ok(s.slot === null || (SRC_SLOTS as readonly string[]).includes(s.slot), `${s.name} slot`);
    assert.ok(a.conns.some((s) => s.role === 'market'), 'a market connection');
    if (a.account.stream) assert.equal(connSpec(a.conns, a.account.stream)?.role, 'account');
  });

  test(`${a.name}: fee function bounds`, () => {
    for (const fee of [c.fee.taker, c.fee.maker, a.sim.fee]) {
      for (let px = p.min; px <= p.max + 1e-9; px = Math.round((px + p.orderTick) * 1e6) / 1e6) {
        assert.equal(fee('BUY', px, 0), 0, `zero shares pay nothing at ${px}`);
        for (const sh of [0.01, 1, 100, 10_000]) for (const side of ['BUY', 'SELL'] as const) {
          const f = fee(side, px, sh);
          assert.ok(Number.isFinite(f) && f >= 0, `fee >= 0 at ${px}x${sh}`);
          assert.ok(f <= (Math.max(px, 100 - px) * sh) / 100 + 1e-9, `fee below notional at ${px}x${sh}`);
        }
      }
    }
    if (c.fee.kind === 'zero') assert.equal(c.fee.taker('BUY', 50, 10), 0);
  });

  test(`${a.name}: price rounding to the order tick`, () => {
    for (let i = 0; i <= 2000; i++) {
      const x = p.min - 2 + (i * (p.max - p.min + 4)) / 2000; // also a little outside the range
      for (const mode of ['down', 'up', 'nearest'] as const) {
        const r = a.orders.roundPrice(x, mode);
        assert.ok(onGrid(r, p.orderTick), `${x} ${mode} -> ${r} on grid`);
        assert.ok(r >= p.min && r <= p.max, `${r} in range`);
        assert.equal(a.orders.roundPrice(r, mode), r, 'idempotent');
        if (x >= p.min && x <= p.max) {
          if (mode === 'down') assert.ok(r <= x + 1e-9 && x - r < p.orderTick + 1e-9);
          if (mode === 'up') assert.ok(r >= x - 1e-9 && r - x < p.orderTick + 1e-9);
          if (mode === 'nearest') assert.ok(Math.abs(r - x) <= p.orderTick / 2 + 1e-9);
        }
      }
    }
    assert.ok(Number.isNaN(a.orders.roundPrice(NaN, 'down')));
  });

  test(`${a.name}: pre-trade check follows the capability table`, () => {
    const g = a.conformance.goodPlace;
    assert.equal(a.orders.check(g), null);
    if (p.orderTick >= 0.02) assert.notEqual(a.orders.check({ ...g, price: g.price + p.orderTick / 2 }), null, 'off-tick refused');
    assert.notEqual(a.orders.check({ ...g, price: 0 }), null);
    assert.notEqual(a.orders.check({ ...g, price: 100 }), null);
    assert.notEqual(a.orders.check({ ...g, size: 0 }), null);
    assert.notEqual(a.orders.check({ ...g, size: c.size.step / 2 }), null);
    for (const t of ALL_TIFS) if (!c.orders.tifs.includes(t)) assert.notEqual(a.orders.check({ ...g, tif: t }), null, `${t} refused`);
    if (c.orders.postOnly !== 'any-tif') assert.notEqual(a.orders.check({ ...g, tif: 'FAK', postOnly: true }), null);
    if (c.size.maxNotionalUsd !== null) assert.notEqual(a.orders.check({ ...g, size: Math.ceil((c.size.maxNotionalUsd * 100) / g.price) + 1 }), null);
  });

  test(`${a.name}: endpoint allowlist refuses obvious escapes`, () => {
    for (const [m, path, q] of [['GET', '/../admin', ''], ['DELETE', '/', ''], ['POST', '', ''], ['GET', '//evil', '']] as const) assert.equal(a.orders.allowedEndpoint(m, path, q), false, `${m} ${path}`);
  });

  test(`${a.name}: State and sim defaults agree with the capability table`, () => {
    const sd = a.stateDefaults(), md = a.sim.simDefaults();
    if (sd.priceTick !== undefined) assert.ok(sd.priceTick === p.orderTick || sd.priceTick === p.bookTick, 'State priceTick is the order or the book tick');
    if (sd.refAuthority !== undefined) assert.equal(sd.refAuthority, c.settlement.reference);
    if (md.takerDelayMs !== undefined) assert.equal(md.takerDelayMs, c.timing.takerHoldMs, 'sim hold = capability hold');
  });
}

/** Dynamic checks: decoding the recorded sample, folding it into State, reply classification. */
function decodeChecks(a: A): void {
  const decodeAll = (): Update[] => { const d = a.newDecoder(); return a.conformance.sampleEvents.flatMap((e) => d.decode(e)); };

  test(`${a.name}: the recorded sample decodes to valid Updates`, () => {
    assert.ok(a.conformance.sampleEvents.length > 0, 'a sample is required');
    const us = decodeAll();
    for (const u of us) assert.equal(validateUpdate(u), null, JSON.stringify(u));
    const kinds = new Set(us.map((u) => u.u));
    for (const k of a.conformance.expectKinds) assert.ok(kinds.has(k), `sample yields ${k}`);
    for (const e of a.conformance.sampleEvents) if (e.k === 'in' || e.k === 'open' || e.k === 'close') assert.ok(connSpec(a.conns, e.c), `connection ${e.c} is declared`);
    const slots = new Set(a.conns.map((s) => s.slot));
    for (const u of us) if (u.u === 'conn' || u.u === 'gap') assert.ok(slots.has(u.src), `${u.u} on undeclared slot ${u.src}`);
    for (const u of us) if (u.u === 'book') for (const [px] of [...u.bids, ...u.asks]) assert.ok(onGrid(px, a.caps.price.bookTick), `book level ${px} on the book tick`);
  });

  test(`${a.name}: decoding is deterministic`, () => assert.deepEqual(decodeAll(), decodeAll()));

  // Each fill is checked against the formula of ITS liquidity role (`liq`, as the venue reported it). The role is never
  // inferred from the side or from a zero fee; a fill without `liq` passes only if the maker and taker formulas agree.
  test(`${a.name}: decoded fills carry the fee the model predicts for their maker/taker role`, () => {
    if (!a.caps.fee.reportedOnFill) return;
    const fills = decodeAll().filter((u): u is Extract<Update, { u: 'fill' }> => u.u === 'fill');
    assert.ok(fills.length > 0, 'the sample has one of our fills');
    for (const f of fills) {
      const taker = a.caps.fee.taker(f.side, f.price, f.size), maker = a.caps.fee.maker(f.side, f.price, f.size);
      if (f.liq === undefined) assert.ok(Math.abs(taker - maker) < 1e-6, `fill without a role at ${f.price}: maker ${maker} and taker ${taker} differ, so the decoder must report liq`);
      const want = f.liq === 'maker' ? maker : taker;
      assert.ok(Math.abs(f.fee - want) < 1e-6, `fee ${f.fee} vs ${f.liq ?? 'role-free'} model ${want}`);
    }
  });

  test(`${a.name}: the sample folds into State (cycle, book, result)`, () => {
    const st = new State(a.stateDefaults());
    const us = decodeAll();
    for (const u of us) st.apply(u);
    const conds = us.filter((u) => u.u === 'cycle').map((u) => (u as Extract<Update, { u: 'cycle' }>).cond);
    assert.ok(conds.length > 0);
    assert.ok(conds.some((c) => st.cycles.get(c)?.outcome), 'a cycle settled');
    if (a.markets.parseMarketId) for (const u of us) if (u.u === 'cycle') assert.equal(a.markets.parseMarketId(u.cond)?.closeMs, u.obsAt, 'market id parses to the cycle close');
  });

  test(`${a.name}: order replies classify as recorded`, () => {
    for (const f of a.conformance.place) assert.equal(a.orders.classifyPlace(f.status, f.body).kind, f.expect, `place ${f.status} ${f.body}`);
    for (const f of a.conformance.lookup) assert.equal(a.orders.classifyLookup(f.status, f.body, f.cid ?? '').kind, f.expect, `lookup ${f.status} ${f.body}`);
    for (const f of a.conformance.cancel) assert.equal(a.orders.classifyCancel(f.status, f.body), f.expect, `cancel ${f.status} ${f.body}`);
    const acks = a.conformance.place.map((f) => a.orders.classifyPlace(f.status, f.body)).filter((o) => o.kind === 'ack');
    for (const o of acks) assert.ok(o.kind === 'ack' && o.oid.length > 0);
    assert.ok(a.conformance.place.some((f) => f.expect === 'unknown'), 'a timeout/5xx fixture: uncertain placements must be "unknown", never resent');
  });
}

/** The members the core selects through: defaults derived from the table, recording, secrets. */
function contractChecks(a: A): void {
  const c = a.caps;
  test(`${a.name}: State and risk defaults derived from the table agree with it`, () => {
    const sd = a.stateDefaults();
    if (sd.sizeStep !== undefined) assert.equal(sd.sizeStep, c.size.step, 'State sizeStep = caps.size.step');
    if (sd.minPrice !== undefined && sd.minPrice !== null) assert.equal(sd.minPrice, c.price.min);
    if (sd.maxPrice !== undefined && sd.maxPrice !== null) assert.equal(sd.maxPrice, c.price.max);
    if (sd.cryptoSymPrefixes !== undefined) assert.ok(Array.isArray(sd.cryptoSymPrefixes) && sd.cryptoSymPrefixes.every((x) => typeof x === 'string' && x.length > 0));
    const rd = a.riskDefaults?.() ?? {};
    if (c.fee.kind !== 'zero') assert.equal(rd.haltOnFee, false, 'a fee-charging venue must not halt on its own fees (riskDefaults)');
    if (rd.haltOnFee !== undefined) assert.equal(rd.haltOnFee, c.fee.kind === 'zero');
    if (rd.minNotionalUsd !== undefined) assert.equal(rd.minNotionalUsd, c.size.minNotionalUsd ?? 0);
  });

  test(`${a.name}: recording, decoder options and secrets are well-formed`, () => {
    if (a.recording.mode === 'external-recorder') assert.equal(typeof a.recording.ingest, 'function', 'an external recorder needs ingest');
    if (a.recording.start) assert.equal(a.recording.mode, 'in-process', 'start is an in-process recorder');
    if (a.recording.defaultBase !== undefined) assert.match(a.recording.defaultBase, /^https?:\/\//);
    assert.equal(typeof a.newDecoder({ lead: 'bybit' }).decode, 'function');
    for (const k of a.secretEnvVars ?? []) assert.ok(c.auth.envVars.includes(k), `secret ${k} is one of caps.auth.envVars`);
    if (a.live) assert.equal(typeof a.live.loadEnv, 'function');
  });
}

/** Registered adapters only: the core builds a machine, a paper executor and (refusing) live credentials from them. */
function coreChecks(a: A): void {
  test(`${a.name}: TradingMachine runs on the venue by name (decoder, State and risk defaults)`, () => {
    const m = new TradingMachine([], { venue: a.name });
    assert.equal(m.venue, a.name);
    for (const [k, v] of Object.entries(a.stateDefaults())) assert.deepEqual((m.st.cfg as unknown as Record<string, unknown>)[k], v, `state.${k}`);
    for (const [k, v] of Object.entries(a.riskDefaults?.() ?? {})) assert.deepEqual((m.risk as unknown as Record<string, unknown>)[k], v, `risk.${k}`);
    for (const e of a.conformance.sampleEvents) m.update(e);
    assert.ok(m.st.cycles.size > 0, 'the raw sample reached the State through update(e)');
  });

  test(`${a.name}: the core can build its paper executor`, () => {
    assert.equal(typeof a.orders.createPaperExecutor, 'function', 'a registered venue brings its own paper executor');
    const ex = a.orders.createPaperExecutor!({ ctx: { emit: () => {}, nextReqId: () => 0 }, latencyMs: 1, jitterMs: 0, seed: 1 });
    assert.equal(ex.kind, 'paper');
  });

  test(`${a.name}: live credentials are refused without an environment`, () => {
    if (!a.live) return;
    assert.throws(() => a.live!.loadEnv({ base: 'https://example.invalid', env: {} }));
  });
}

for (const a of allVenues()) { staticChecks(a); decodeChecks(a); contractChecks(a); coreChecks(a); }

test('registry: lookup, unknown names and duplicates', () => {
  // agara present, list sorted and unique; NOT exhaustive, so another registered adapter passes (test/venue-api/renamed-venue.test.ts)
  const names = venueNames();
  assert.ok(names.includes('agara'), 'built-in agara registered');
  assert.deepEqual(names, [...new Set(names)].sort());
  assert.equal(getVenue('agara').name, 'agara');
  assert.throws(() => getVenue('nope'), /unknown venue/);
  assert.throws(() => registerVenue(getVenue('agara')), /already registered/);
  assert.throws(() => registerVenue({ ...getVenue('agara'), name: 'Bad Name' }), /lower-case/);
});

test('roundToTick: deci-cent grid without float noise', () => {
  assert.equal(roundToTick(47.35, 0.1, 'down', 0.1, 99.9), 47.3);
  assert.equal(roundToTick(0.30000000000000004, 0.1, 'up', 0.1, 99.9), 0.3);
  assert.equal(roundToTick(99.97, 1, 'nearest', 1, 99), 99);
});
