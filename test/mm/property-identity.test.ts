// free signals: https://194-242-56-10.sslip.io/m/gh
// Randomized property test of order identity and lifecycle: the real MakerMachine
// (MakerState + planMarket) and the real LiveMmExecutor against a fake venue, with seeded schedules that delay, reorder
// and duplicate placement replies, cancel results, stream frames and account reads. After every step it checks:
//   I1  no venue id is held by two orders of ours;
//   I2  every order RESTING at the venue is represented: by the order holding its venue id, or by its own placement
//       intent (pending / unresolved, no venue id yet);
//   I3  what is reserved for it is at least what rests (remaining in the state >= remaining at the venue);
//   I4  no resting order's id is in the state's closed set;
//   I5  per YES-space side, the dollars resting at the venue stay within the side cap + one minimum piece;
//   I6  the 100 reserved YES shares (manual_position) are never sold (the venue's YES position never falls below 100).
// MM_PROPERTY_SEEDS (default 1500) sets the number of schedules; a failure prints its seed and step for replay.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LiveMmExecutor } from '../../src/mm/exec.ts';
import { MakerMachine } from '../../src/mm/machine.ts';
import { machineSideCap } from '../../src/mm/plan.ts';
import { yesView } from '../../src/engine/orders.ts';
import { ownPosition } from '../../src/mm/quoters/v2.ts';
import { acceptFrame, bookFrame, cancelFrame, fillFrame, makerDoc, mkt, QUOTE, SUBSCRIBED, T0 } from './helpers.ts';
import type { Event } from '../../src/core/events.ts';
import type { CtlIn, MakerProfile, MmAction, MmOrder, Position } from '../../src/mm/types.ts';
import type { NewOrder, PlaceResult } from '../../src/engine/types.ts';

const SEEDS = Number(process.env.MM_PROPERTY_SEEDS ?? 1500);
const STEPS = Number(process.env.MM_PROPERTY_STEPS ?? 160);
const RESERVED = 100;
const M = mkt('prop', { lp: { minShares: 10, maxSpreadTicks: 4, poolPerDay: 1 }, closeAt: T0 + 30 * 86_400_000 });
const Q = { ...QUOTE, marketCap: 50, ladderLevels: 0 };
const CAP = machineSideCap(Q);
const MIN = 10;

function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

// The quoter: a bid and an ask whose prices and sizes the schedule moves (the 'target' document), within the cap.
const profile: MakerProfile = {
  name: 'prop', fairs: { fair: () => null }, ownPosition,
  quoters: [{ name: 'fixed', owns: () => true, quote: (i) => {
    const tg = (i.view.doc('target') as { bid: number; ask: number; size: number } | undefined) ?? { bid: 40, ask: 60, size: 20 };
    return { levels: [{ side: 'bid', price: tg.bid, size: tg.size }, { side: 'ask', price: tg.ask, size: tg.size }], need: { min: 0, growth: 0 }, worst: 0, info: {} };
  } }],
};

interface VOrder { oid: string; cid: string; token: string; side: 'BUY' | 'SELL'; price: number; size: number; remaining: number; resting: boolean }
interface Snap { orders: { oid: string; token: string; side: 'BUY' | 'SELL'; price: number; remaining: number }[]; pos: Position; cash: number }

async function schedule(seed: number): Promise<void> {
  const r = rng(seed);
  const pick = <T>(xs: T[]): T => xs[Math.floor(r() * xs.length)]!;
  let clock = T0, n = 0, oidN = 0, gen = 0;
  const venue = new Map<string, VOrder>(); // by venue id
  let pos: Position = { marketId: M.id, yes: RESERVED, no: 0, costYes: 50, costNo: 0 };
  let cash = 1000;
  const history: { t: number; snap: Snap }[] = [];
  const snapshot = (): Snap => ({ orders: [...venue.values()].filter((o) => o.resting && o.remaining > 1e-9).map((o) => ({ oid: o.oid, token: o.token, side: o.side, price: o.price, remaining: o.remaining })), pos: { ...pos }, cash });
  // what is in flight
  const places: { cid: string; order: NewOrder; resolve: (r: PlaceResult[]) => void; decided?: { oid?: string; reject?: boolean } }[] = [];
  const cancels: { ids: string[]; resolve: (gone: string[]) => void }[] = [];
  const cancelAlls: { resolve: () => void }[] = [];
  const frames: string[] = [];
  const reads: CtlIn[] = [];
  const cidOf = new Map<string, string>(); // our placement order (by token|side|price|size|seq) -> cid, from execute()
  const m = new MakerMachine(profile, { cidPrefix: 'p.' });
  let x!: LiveMmExecutor;
  const trace: string[] = [];
  const feed = (e: Record<string, unknown>): void => {
    trace.push(`${clock - T0} ${e.k} ${e.c ?? ''} ${typeof e.d === 'string' ? e.d.slice(0, 220) : ''}`);
    const acts = m.update({ ...e, t: clock, n: ++n } as Event);
    for (const a of acts) trace.push(`   -> ${JSON.stringify(a).slice(0, 160)}`);
    m.drainNotes();
    for (const a of acts) act(a);
  };
  const ctl = (c: CtlIn | Record<string, unknown>) => feed({ k: 'in', c: 'ctl', d: JSON.stringify(c) });
  const queued: Extract<MmAction, { type: 'place' }>[] = [];
  const act = (a: MmAction): void => {
    if (a.type === 'resync') { reads.push({ op: 'account', reqT: clock, gen: ++gen } as unknown as CtlIn); return; }
    if (a.type === 'place') queued.push(a);
    x.execute(a);
  };
  const fakeVenue = {
    place: (orders: NewOrder[]) => new Promise<PlaceResult[]>((resolve) => {
      const o = orders[0]!;
      const a = queued.find((q) => q.token === o.token && q.side === o.side && q.price === o.price && q.size === o.size)!;
      queued.splice(queued.indexOf(a), 1);
      places.push({ cid: a.cid, order: o, resolve });
    }),
    cancel: (ids: string[]) => new Promise<string[]>((resolve) => { cancels.push({ ids, resolve }); }),
    cancelAll: () => new Promise<void>((resolve) => { cancelAlls.push({ resolve }); }),
    listOpenOrders: async () => [],
  };
  x = new LiveMmExecutor({ venue: fakeVenue, now: () => clock, killFile: '/nonexistent-property-KILL', orderOf: (cid) => m.st.own.get(cid), batchIntervalMs: 0,
    emit: (e) => { if (e.k === 'in' && e.c === 'ctl') { const c = JSON.parse(e.d); feed({ k: 'in', c: 'ctl', d: e.d }); if (c.op === 'placed' && r() < 0.05) pendingDup.push(e.d); } } });
  const pendingDup: string[] = [];
  const turns = async () => { for (let i = 0; i < 6; i++) await new Promise<void>((res) => setImmediate(res)); };

  // ---- venue actions
  const accept = (p: (typeof places)[number]): void => {
    const o = p.order;
    const yesLocked = [...venue.values()].filter((v) => v.resting && v.side === 'SELL' && v.token === M.yesToken).reduce((s, v) => s + v.remaining, 0);
    const noLocked = [...venue.values()].filter((v) => v.resting && v.side === 'SELL' && v.token === M.noToken).reduce((s, v) => s + v.remaining, 0);
    const short = o.side === 'SELL' && (o.token === M.yesToken ? pos.yes - yesLocked : pos.no - noLocked) < o.size - 1e-9;
    if (short || r() < 0.08) { p.decided = { reject: true }; return; } // insufficient shares, or post-only cross
    const oid = `v${++oidN}`;
    venue.set(oid, { oid, cid: p.cid, token: o.token, side: o.side, price: o.price, size: o.size, remaining: o.size, resting: true });
    p.decided = { oid };
    frames.push(acceptFrame(oid, o.token, o.side, o.price, o.size));
  };
  const fill = (v: VOrder): void => {
    const size = Math.max(1, Math.floor(r() * v.remaining));
    v.remaining -= size;
    if (v.remaining <= 1e-9) v.resting = false;
    const usd = (size * v.price) / 100;
    const sh = v.token === M.yesToken ? 'yes' : 'no', cost = sh === 'yes' ? 'costYes' : 'costNo';
    if (v.side === 'BUY') { pos[sh] += size; pos[cost] += usd; cash -= usd; } else { const avg = pos[sh] > 0 ? pos[cost] / pos[sh] : 0; pos[sh] -= size; pos[cost] -= avg * size; cash += usd; }
    frames.push(fillFrame(v.oid, v.token, v.side, v.price, size, `f${++oidN}`));
  };
  const cancelOne = (oid: string): boolean => {
    const v = venue.get(oid);
    if (v?.resting) { v.resting = false; frames.push(cancelFrame(oid, v.token, v.side, v.price, 'USER_CANCELLED')); }
    return true;
  };

  // ---- boot
  feed({ k: 'boot', v: 1, cfg: {} });
  await turns();
  ctl({ op: 'doc', name: 'maker', body: makerDoc({ blindMs: 1e12, restLagMs: 35_000, bookAuditMs: 1e12, quote: Q, limits: { totalHeldCap: 1e6, realizedStop: 1e6, markSoft: 1e6, groupCap: 1e6 }, fillCooldown: { marketUsd: 1e6, allUsd: 1e6, windowMs: 60_000, marketMs: 0, allMs: 0 } }) });
  ctl({ op: 'doc', name: 'markets', body: { markets: [{ condition_id: M.id, manual_position: { yes: RESERVED, no: 0 } }] } });
  ctl({ op: 'markets', reqT: clock, markets: [M] });
  x.observe({ k: 'in', c: 'ctl', n: ++n, t: clock, d: JSON.stringify({ op: 'markets', reqT: clock, markets: [M] }) });
  feed({ k: 'in', c: 'agara-mkt-0', d: bookFrame(M.yesToken, [], []) });
  feed({ k: 'in', c: 'agara-acct', d: SUBSCRIBED });
  await turns();

  let reservedSold = false;
  const check = (step: string): void => {
    const where = `seed ${seed} step ${step}`;
    const own = [...m.st.own.values()];
    const held = new Map<string, MmOrder>();
    for (const o of own) if (o.oid) { assert.ok(!held.has(o.oid), `${where}: I1 venue id ${o.oid} held twice`); held.set(o.oid, o); }
    const closed = (m.st as unknown as { closed: Map<string, number> }).closed;
    const resting = [...venue.values()].filter((v) => v.resting && v.remaining > 1e-9);
    for (const v of resting) {
      const h = held.get(v.oid);
      const intent = m.st.own.get(v.cid);
      const rep = h ?? (intent && !intent.oid ? intent : undefined);
      assert.ok(rep, `${where}: I2 resting ${v.oid} (${v.cid} ${v.side} ${v.remaining}@${v.price}) not represented; own=${JSON.stringify(own.map((o) => [o.cid, o.oid ?? null, o.state, o.remaining]))}`);
      assert.ok(rep!.remaining >= v.remaining - 1e-9, `${where}: I3 ${v.oid} reserves ${rep!.remaining} < resting ${v.remaining}`);
      assert.ok(!closed.has(v.oid), `${where}: I4 resting ${v.oid} is marked closed`);
    }
    const usd = { bid: 0, ask: 0 };
    for (const v of resting) usd[yesView({ outcome: v.token === M.yesToken ? 'YES' : 'NO', side: v.side, price: v.price }, 100).side] += (v.remaining * v.price) / 100;
    for (const s of ['bid', 'ask'] as const) assert.ok(usd[s] <= CAP + MIN * 0.99 + 1e-9, `${where}: I5 ${s} rests $${usd[s].toFixed(2)} > cap ${CAP} + a minimum piece`);
    if (pos.yes < RESERVED - 1e-9) reservedSold = true;
    assert.ok(!reservedSold, `${where}: I6 the reserved shares were sold (venue YES ${pos.yes})`);
  };
  check('boot');

  for (let step = 0; step < STEPS; step++) {
    const choices: (() => void)[] = [];
    const undecided = places.filter((p) => !p.decided);
    const decided = places.filter((p) => p.decided);
    if (undecided.length) choices.push(() => accept(pick(undecided)));
    if (decided.length) choices.push(() => { // the placement reply (sometimes lost: uncertain), in any order
      const p = pick(decided); places.splice(places.indexOf(p), 1);
      const lost = r() < 0.2;
      p.resolve([lost ? { ok: false, uncertain: true, reason: 'outcome_unknown' } : p.decided!.oid ? { ok: true, id: p.decided!.oid } : { ok: false, reason: 'post_only_would_cross' }]);
    });
    if (cancels.length) choices.push(() => { const c = pick(cancels); cancels.splice(cancels.indexOf(c), 1); const gone = c.ids.filter((id) => r() < 0.9 && cancelOne(id)); c.resolve(gone); });
    if (cancelAlls.length) choices.push(() => { const c = cancelAlls.shift()!; for (const v of venue.values()) if (v.resting) cancelOne(v.oid); c.resolve(); });
    if (frames.length) choices.push(() => { const i = Math.floor(r() * Math.min(frames.length, 4)); const f = frames[i]!; if (!(r() < 0.1)) frames.splice(i, 1); /* else delivered again later: a reconnect replays frames, fills included */ feed({ k: 'in', c: 'agara-acct', d: f }); });
    const restingNow = [...venue.values()].filter((v) => v.resting);
    if (restingNow.length) choices.push(() => fill(pick(restingNow)));
    if (reads.length) choices.push(() => { // an account read: the venue as of up to the REST lag before its request
      const rd = reads[Math.floor(r() * reads.length)]! as unknown as { reqT: number; gen: number };
      if (clock - rd.reqT < 200) return;
      if (r() >= 0.15) reads.splice(reads.indexOf(rd as never), 1); // else delivered twice
      const lagged = history.filter((h) => h.t <= rd.reqT && h.t >= rd.reqT - 35_000);
      const s = lagged.length ? pick(lagged).snap : snapshot();
      ctl({ op: 'account', reqT: rd.reqT, gen: rd.gen, orders: s.orders, positions: [s.pos], cash: s.cash });
    });
    if (pendingDup.length) choices.push(() => feed({ k: 'in', c: 'ctl', d: pendingDup.shift()! })); // a duplicated reply
    choices.push(() => { clock += Math.floor(r() * 3000); feed({ k: 'timer' }); });
    choices.push(() => { const b = 30 + Math.floor(r() * 15); ctl({ op: 'doc', name: 'target', body: { bid: b, ask: b + 4 + Math.floor(r() * 10), size: MIN + Math.floor(r() * 4) * 5 } }); });
    pick(choices)();
    history.push({ t: clock, snap: snapshot() });
    if (history.length > 400) history.shift();
    await turns();
    try { check(String(step)); } catch (err) { if (process.env.MM_PROPERTY_TRACE) console.log(trace.slice(-Number(process.env.MM_PROPERTY_TRACE)).join('\n')); throw err; }
  }
  // settle whatever is still in flight, so stop() has nothing to wait for
  x.inhibit('done');
  for (let i = 0; i < 20; i++) {
    await turns();
    if (!cancels.length && !cancelAlls.length && !places.length) break;
    for (const c of cancels.splice(0)) c.resolve([]);
    for (const c of cancelAlls.splice(0)) c.resolve();
    for (const p of places.splice(0)) p.resolve([{ ok: false, uncertain: true }]);
  }
  x.inhibit('done');
  await x.stop();
}

test(`property: order identity holds over ${SEEDS} seeded schedules of delayed, duplicated and reordered replies, frames and reads`, async () => {
  const first = Number(process.env.MM_PROPERTY_FIRST ?? 1);
  for (let seed = first; seed < first + SEEDS; seed++) {
    const t0 = performance.now();
    await schedule(seed);
    if (process.env.MM_PROPERTY_TIMING) console.log(`seed ${seed}: ${(performance.now() - t0).toFixed(0)} ms`);
  }
});
