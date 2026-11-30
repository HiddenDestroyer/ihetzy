// 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
// Automatic merging of idle YES+NO pairs (maker document `merge`, src/mm/machine.ts "merges"): when the machine merges
// and when it must not, reserved shares (manual_position), shares locked by SELLs, both sides quoted throughout, failures and lost
// replies, the P&L-checkpoint grace, determinism of the output, and the off switch (no key = today's output).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Book } from '../../src/engine/types.ts';
import { MakerMachine } from '../../src/mm/machine.ts';
import { V2_PROFILE } from '../../src/mm/quoters/v2.ts';
import { parseMerge, acceptMaker } from '../../src/mm/docs.ts';
import type { MmAction, MmMarket, Position } from '../../src/mm/types.ts';
import { acctFrame, Edge, makerDoc, mkt } from './helpers.ts';

const FOREIGN_BOOK: Book = { bids: [{ price: 48, size: 100 }], asks: [{ price: 52, size: 100 }], ts: 0 };
const MERGE = { enabled: true, quietMs: 5_000, everyMs: 10_000, reserveMs: 60_000, settleMs: 120_000, retryMs: 600_000, closeMarginMs: 3_600_000 };
// Cash binds: a portfolio budget of 0.5 x cash cannot fund the growth the quoter wants (growthScale < 1).
const TIGHT = { portfolioBuyMultiple: 0.5, merge: MERGE };
const PAIRS: Position = { marketId: '', yes: 60, no: 60, costYes: 28.2, costNo: 28.2 }; // 60 pairs bought for 0.94 each

type MergeMode = 'ok' | 'fail' | 'uncertain' | 'hold' | 'accept_only';
type MergeAct = Extract<MmAction, { type: 'merge' }>;

function setup(o: { maker?: Record<string, unknown>; positions?: Position[]; markets?: MmMarket[]; cash?: number; manual?: { yes?: number; no?: number } } = {}) {
  const m = o.markets?.[0] ?? mkt(1);
  const markets = o.markets ?? [m];
  const edge = new Edge({
    markets, fairs: Object.fromEntries(markets.map((x) => [x.id, 0.5])), foreign: new Map(markets.map((x) => [x.id, FOREIGN_BOOK])),
    positions: o.positions ?? [{ ...PAIRS, marketId: m.id }], cash: o.cash ?? 100, maker: o.maker ?? TIGHT,
  });
  edge.boot();
  if (o.manual) edge.ctl({ op: 'doc', name: 'markets', body: { markets: markets.map((x) => ({ condition_id: x.id, slug: x.slug, ...(x === m ? { manual_position: o.manual } : {}) })) } });
  return { edge, m };
}

/** Shares our SELLs (any state: pending, resting, cancelling, unresolved) offer on a token. */
const offered = (edge: Edge, tok: string) => [...edge.m.st.own.values()].filter((o) => o.token === tok && o.side === 'SELL').reduce((s, o) => s + o.remaining, 0);

/** A merge never takes shares an order of ours could still sell: merged + offered <= held, on both tokens, when it leaves. */
function mergeCovered(edge: Edge, a: MergeAct): void {
  const m = edge.markets.find((x) => x.id === a.market)!;
  const p = edge.positions.get(m.id)!;
  for (const [tok, held] of [[m.yesToken, p.yes], [m.noToken, p.no]] as const) assert.ok(a.shares + offered(edge, tok) <= held + 1e-9, `merge ${a.shares} + SELLs ${offered(edge, tok)} on ${tok} > held ${held}`);
}

/** Both sides of every market have an acknowledged order resting at the venue. */
function twoSided(edge: Edge): void {
  const c = edge.m.coverage();
  // a side covered only by an unresolved order counts here (possible coverage, kept out of the confirmed count)
  const covered = (slug: string) => c.possibleOnly?.includes(slug) ?? false;
  assert.ok([...c.oneSided, ...c.dark].every(covered), `one-sided ${c.oneSided} dark ${c.dark}`);
}

/** Carry out the machine's merge actions at the in-test venue. */
function runMerges(edge: Edge, from: number, mode: MergeMode): MergeAct[] {
  const acts = edge.acts.slice(from).map((x) => x.a).filter((a): a is MergeAct => a.type === 'merge');
  for (const a of acts) {
    mergeCovered(edge, a);
    if (mode === 'hold') continue;
    if (mode === 'fail') { edge.ctl({ op: 'merged', cid: a.cid, status: 'failed', reason: '422:insufficient_balance' }); continue; }
    if (mode === 'uncertain') { edge.ctl({ op: 'merged', cid: a.cid, status: 'uncertain', reason: '0:transport' }); continue; }
    edge.ctl({ op: 'merged', cid: a.cid, status: 'accepted' });
    if (mode === 'accept_only') continue;
    const p = edge.positions.get(a.market)!;
    const yes = p.yes - a.shares, no = p.no - a.shares;
    edge.positions.set(a.market, { ...p, costYes: (p.costYes * yes) / p.yes, costNo: (p.costNo * no) / p.no, yes, no });
    edge.cash += a.shares;
    edge.acct(acctFrame('tokens_merged', { condition_id: a.market, size: a.shares * 1000, size_scale: 1000 }));
  }
  return acts;
}

/** Run timers, checking the invariants after each step and carrying out merges. */
function run(edge: Edge, steps: number, mode: MergeMode = 'ok', dt = 1000, check = true): MergeAct[] {
  const all: MergeAct[] = [];
  for (let i = 0; i < steps; i++) {
    const from = edge.acts.length;
    edge.timer(dt);
    all.push(...runMerges(edge, from, mode));
    if (check) twoSided(edge);
  }
  return all;
}

const notes = (edge: Edge, prefix = 'merge_') => edge.notes.filter((n) => n.event.startsWith(prefix)).map((n) => n.event);

test('merge: idle pairs are merged once the SELLs they back are replaced by BUYs; both sides quoted throughout, never a SELL beyond the holding', () => {
  const { edge, m } = setup();
  twoSided(edge);
  const sellsBefore = [...edge.orders.values()].filter((o) => o.side === 'SELL').reduce((s, o) => s + o.remaining, 0);
  assert.ok(sellsBefore > 0, 'the pairs back SELLs at first');
  const merges = run(edge, 60);
  assert.equal(merges.length, 1, 'one merge');
  const a = merges[0]!;
  assert.equal(a.market, m.id);
  assert.ok(Number.isInteger(a.shares) && a.shares >= 2 && a.shares <= 60, `shares ${a.shares}`);
  assert.deepEqual(notes(edge).slice(0, 5), ['merge_reserved', 'merge_sent', 'merge_accepted', 'merge_settled', 'merge_done']);
  const p = edge.m.st.position(m.id)!;
  assert.equal(p.yes, 60 - a.shares);
  assert.equal(p.no, 60 - a.shares);
  assert.equal(edge.m.st.cash, edge.cash, 'cash from the account read: the merged dollars count');
  // every share the merge took was free at the moment it left (mergeCovered), both sides quoted at every step (twoSided)
});

test('merge: off by default; `enabled: false` gives exactly the output of a document without the key', () => {
  const out = (maker: Record<string, unknown>) => {
    const { edge } = setup({ maker });
    run(edge, 90, 'ok', 1000, false);
    return { acts: JSON.stringify(edge.acts), notes: JSON.stringify(edge.notes) };
  };
  const none = out({ portfolioBuyMultiple: 0.5 });
  const off = out({ portfolioBuyMultiple: 0.5, merge: { ...MERGE, enabled: false } });
  assert.equal(off.acts, none.acts);
  assert.equal(off.notes, none.notes);
  assert.ok(!none.acts.includes('"merge"') && !none.notes.includes('merge_'));
});

test('merge: reserved shares are never merged; only the maker\'s own pairs', () => {
  const m = mkt(1);
  // 100 reserved YES plus 30 pairs of the maker's
  const a = setup({ markets: [m], positions: [{ marketId: m.id, yes: 130, no: 30, costYes: 130 * 0.47, costNo: 30 * 0.47 }], manual: { yes: 100 } });
  const merges = run(a.edge, 60);
  assert.equal(merges.length, 1);
  assert.ok(merges[0]!.shares <= 30, `merged ${merges[0]!.shares} > the maker's 30 pairs`);
  assert.ok(a.edge.positions.get(m.id)!.yes >= 100, 'the 100 reserved YES are still there');
  // only the reserved YES and a few NO: nothing of the maker's to merge
  const b = setup({ markets: [m], positions: [{ marketId: m.id, yes: 100, no: 40, costYes: 100 * 0.47, costNo: 40 * 0.47 }], manual: { yes: 100 } });
  assert.equal(run(b.edge, 60).length, 0);
  assert.equal(notes(b.edge).length, 0);
});

test('merge: no benefit, no merge: cash that does not bind leaves the pairs backing SELLs', () => {
  const { edge } = setup({ maker: { portfolioBuyMultiple: 50, merge: MERGE }, cash: 100_000 });
  run(edge, 5, 'ok', 1000, false);
  assert.ok(edge.m.st.growthScale >= 1 && edge.m.st.ladderScale >= 1);
  assert.equal(run(edge, 60).length, 0);
  assert.equal(notes(edge).length, 0);
});

test('merge: not within the quiet period after a fill, not near the market\'s close, never on a pair bought for more than $1', () => {
  // a fill right before: nothing until quietMs has passed without fills
  const f = setup({ maker: { ...TIGHT, merge: { ...MERGE, quietMs: 60_000 } } });
  f.edge.fill([...f.edge.orders.values()][0]!.oid, 1); // one share of our first quote, right after the start
  assert.equal(run(f.edge, 50).length, 0, 'quiet period');
  assert.equal(run(f.edge, 30).length, 1, 'merges after it');
  // close in 50 minutes: inside the 1 h margin
  const m = mkt(1, { closeAt: Date.UTC(2026, 10, 17, 12) + 50 * 60_000 });
  const c = setup({ markets: [m] });
  assert.equal(run(c.edge, 60).length, 0);
  // pairs bought for 1.04: merging would book a realized loss the loss stop reads
  const l = setup({ positions: [{ ...PAIRS, marketId: mkt(1).id, costYes: 60 * 0.6, costNo: 60 * 0.44 }] });
  assert.equal(run(l.edge, 60).length, 0);
  const l2 = setup({ positions: [{ ...PAIRS, marketId: mkt(1).id, costYes: 60 * 0.6, costNo: 60 * 0.44 }], maker: { ...TIGHT, merge: { ...MERGE, maxLossUsd: 5 } } });
  assert.equal(run(l2.edge, 60).length, 1, 'allowed when maxLossUsd is raised');
});

test('merge: nothing while halted; a kill during a reservation abandons it before anything is sent', () => {
  const a = setup();
  a.edge.ctl({ op: 'kill', why: 'operator' });
  assert.equal(run(a.edge, 60, 'ok', 1000, false).length, 0);
  assert.equal(notes(a.edge).length, 0);
  // the reservation is made, but its replacement BUYs never answer: the kill comes before the merge could go
  const b = setup();
  b.edge.manual = true;
  b.edge.timer(1000);
  b.edge.timer(1000);
  assert.deepEqual(notes(b.edge), ['merge_reserved']);
  b.edge.ctl({ op: 'kill', why: 'operator' });
  b.edge.flush();
  b.edge.manual = false;
  assert.equal(run(b.edge, 30, 'ok', 1000, false).length, 0);
  assert.deepEqual(notes(b.edge), ['merge_reserved', 'merge_abandoned']);
  assert.equal(b.edge.notes.find((n) => n.event === 'merge_abandoned')!.fields.why, 'account_not_ok');
});

test('merge: shares under a SELL that cannot be cancelled (reply lost: no venue id) are never merged', () => {
  const m = mkt(1);
  const edge = new Edge({ markets: [m], fairs: { [m.id]: 0.5 }, foreign: new Map([[m.id, FOREIGN_BOOK]]), positions: [{ ...PAIRS, marketId: m.id }], cash: 100, maker: TIGHT });
  edge.placeResult = (o) => (o.side === 'SELL' ? { ok: false, uncertain: true, reason: 'timeout' } : null); // the boot SELLs: outcome unknown
  edge.boot();
  edge.placeResult = null;
  const stuck = [...edge.m.st.own.values()].filter((o) => o.side === 'SELL' && o.uncertain);
  assert.equal(stuck.length, 2, 'one unresolved SELL on each token');
  const merges = run(edge, 60);
  assert.equal(merges.length, 1);
  assert.ok(merges[0]!.shares <= 60 - stuck[0]!.remaining, `merged ${merges[0]!.shares} of 60 with ${stuck[0]!.remaining} under an unresolved SELL`);
});

test('merge: a failed merge releases the pairs at once (quotes go back to SELLs) and the market waits retryMs', () => {
  const { edge, m } = setup();
  const first = run(edge, 60, 'fail');
  assert.equal(first.length, 1);
  assert.ok(notes(edge).includes('merge_failed'));
  run(edge, 10);
  const sells = [...edge.orders.values()].filter((o) => o.side === 'SELL' && o.marketId === m.id).reduce((s, o) => s + o.remaining, 0);
  assert.ok(sells > 0, 'the pairs back SELLs again');
  assert.equal(run(edge, 120).length, 0, 'not tried again within retryMs');
});

test('merge: a lost reply is settled by account reads only; merging stops for the run; SELLs never rest on the shares in doubt', () => {
  const { edge, m } = setup();
  const sent = run(edge, 40, 'uncertain');
  assert.equal(sent.length, 1);
  const n = sent[0]!.shares;
  assert.ok(notes(edge).includes('merge_uncertain'));
  // the merge did happen at the venue, unseen by us (no frame): the next account reads show it
  const p = edge.positions.get(m.id)!;
  edge.positions.set(m.id, { ...p, yes: p.yes - n, no: p.no - n, costYes: (p.costYes * (p.yes - n)) / p.yes, costNo: (p.costNo * (p.no - n)) / p.no });
  edge.cash += n;
  // all 60 pairs were in doubt: no SELL of either token until a read shows them gone
  for (let i = 0; i < 70 && !notes(edge).includes('merge_done'); i++) {
    run(edge, 1, 'uncertain');
    assert.equal(offered(edge, m.yesToken) + offered(edge, m.noToken), 0, 'a SELL on shares in doubt');
  }
  assert.ok(notes(edge).includes('merge_done'));
  assert.equal(edge.m.st.position(m.id)!.yes, 60 - n);
  assert.equal(run(edge, 120).length, 0, 'merging off for the run');
});

test('merge: an accepted merge that never settles keeps its pairs set aside (a late settlement must not burn shares under a SELL) until the outcome is known', () => {
  const { edge, m } = setup();
  const [a] = run(edge, 40, 'accept_only');
  assert.ok(a);
  run(edge, 400); // settleMs 120 s, many account reads later: the position never moved
  assert.ok(notes(edge).includes('merge_unsettled'));
  assert.ok(!notes(edge).includes('merge_done'), 'still set aside');
  assert.equal(offered(edge, m.yesToken) + offered(edge, m.noToken), 0, 'no SELL on the 60 pairs in doubt');
  // the batch fails for good: the pairs go back to the SELLs; merging stays off for the run
  edge.ctl({ op: 'merged', cid: a.cid, status: 'failed', reason: 'batch_failed' });
  run(edge, 10);
  assert.ok(offered(edge, m.yesToken) > 0);
  assert.equal(run(edge, 120).length, 0);
});

test('merge: after the settlement a lagging account read that still shows the pairs does not bring them back', () => {
  const { edge, m } = setup();
  const [a] = run(edge, 3); // the merge goes and settles within the first seconds
  assert.ok(a);
  const after = { ...edge.m.st.position(m.id)! };
  assert.equal(after.yes, 60 - a.shares);
  edge.t += 1000; // a read requested after the settlement but served from a lagging replica: the pre-merge position
  edge.ctl({ ...edge.account(), positions: [{ ...PAIRS, marketId: m.id }], cash: 100 });
  assert.equal(edge.m.st.position(m.id)!.yes, after.yes, 'the local view stands within the REST lag');
  run(edge, 5);
  assert.ok(offered(edge, m.yesToken) <= after.yes + 1e-9 && offered(edge, m.noToken) <= after.no + 1e-9, 'no SELL on merged shares');
  run(edge, 60); // past the REST lag the venue's own reads take over
  assert.equal(edge.m.st.position(m.id)!.yes, edge.positions.get(m.id)!.yes);
});

test('merge: fills around the settlement keep the machine\'s position equal to the venue\'s', () => {
  const { edge, m } = setup();
  const [a] = run(edge, 40, 'accept_only');
  assert.ok(a);
  const fillOne = () => { const b = [...edge.orders.values()].find((o) => o.marketId === m.id && o.side === 'BUY'); if (b) edge.fill(b.oid, 1); };
  fillOne(); // a fill between the merge and its settlement
  const p = edge.positions.get(m.id)!;
  const yes = p.yes - a.shares, no = p.no - a.shares;
  edge.positions.set(m.id, { ...p, costYes: (p.costYes * yes) / p.yes, costNo: (p.costNo * no) / p.no, yes, no });
  edge.cash += a.shares;
  edge.acct(acctFrame('tokens_merged', { condition_id: m.id, size: a.shares * 1000, size_scale: 1000 }));
  assert.ok(notes(edge).includes('merge_done'));
  for (let i = 0; i < 60; i++) {
    edge.timer(5_000);
    fillOne();
    const mine = edge.m.st.position(m.id)!, venue = edge.positions.get(m.id)!;
    assert.ok(Math.abs(mine.yes - venue.yes) < 1e-9 && Math.abs(mine.no - venue.no) < 1e-9, `machine ${JSON.stringify(mine)} venue ${JSON.stringify(venue)}`);
    twoSided(edge);
  }
});

test('merge: a tokens_merged frame that is not ours (other size or batch) settles nothing', () => {
  const { edge, m } = setup();
  const [a] = run(edge, 40, 'hold');
  assert.ok(a);
  edge.ctl({ op: 'merged', cid: a.cid, status: 'accepted', batch: '0x' + 'aa'.repeat(32) });
  edge.acct(acctFrame('tokens_merged', { condition_id: m.id, size: 1000, size_scale: 1000 }));
  edge.acct(acctFrame('tokens_merged', { condition_id: m.id, size: a.shares * 1000, size_scale: 1000, batch_hash: '0x' + 'cc'.repeat(32), batch_index: 0 }));
  assert.ok(!notes(edge).includes('merge_settled'));
  assert.equal(notes(edge).filter((n) => n === 'merge_frame_not_ours').length, 2);
  edge.acct(acctFrame('tokens_merged', { condition_id: m.id, size: a.shares * 1000, size_scale: 1000, batch_hash: '0x' + 'aa'.repeat(32), batch_index: 0 }));
  assert.ok(notes(edge).includes('merge_settled'));
});

test('merge: only pairs whose replacement BUYs cash pays for are reserved; a refused replacement gives them back at once', () => {
  // cash 25, buffer 20: the 50 pairs no SELL backs (the start quotes 10 a side) and at most 5 more
  const a = setup({ cash: 25 });
  const [x] = run(a.edge, 60);
  assert.ok(x && x.shares <= 55, `merged ${x?.shares}`);
  assert.equal(a.edge.notes.find((n) => n.event === 'merge_reserved')!.fields.shares, 55);
  // the venue refuses every BUY: the reservation ends, both sides keep their SELLs
  const b = setup();
  b.edge.placeResult = (o) => (o.side === 'BUY' ? { ok: false, reason: 'insufficient_collateral' } : null);
  assert.equal(run(b.edge, 30, 'ok', 1000, false).length, 0);
  assert.ok(notes(b.edge).includes('merge_abandoned'));
  assert.equal(b.edge.notes.find((n) => n.event === 'merge_abandoned')!.fields.why, 'replacement_refused');
  run(b.edge, 5, 'ok', 1000, false);
  twoSided(b.edge);
});

test('merge: never more pairs than the realized-loss stop\'s headroom less $1 (the venue books merges FIFO)', () => {
  const { edge } = setup();
  edge.ctl({ op: 'pnl', lineageUsd: -130, status: 'ok' }); // stop 150: 20 left
  const [a] = run(edge, 60);
  assert.ok(a && a.shares <= 19, `merged ${a?.shares}`);
});

test('merge: a definitely failed merge gives the P&L checkpoint no extra grace', () => {
  const { edge } = setup();
  run(edge, 40, 'fail', 1000, false);
  for (let i = 0; i < 15; i++) { edge.t += 10_000; edge.ctl({ op: 'pnl', lineageUsd: 0, status: 'invalid' }); }
  assert.equal(edge.m.guard, 'minimum_only');
});

test('merge: the P&L checkpoint the venue holds after a merge gets pnlGraceMs more before minimum-only / hold', () => {
  const go = (withMerge: boolean) => {
    const { edge } = setup(withMerge ? {} : { maker: { portfolioBuyMultiple: 0.5 } });
    run(edge, 40, 'accept_only', 1000, false);
    for (let i = 0; i < 15; i++) { edge.t += 10_000; edge.ctl({ op: 'pnl', lineageUsd: 0, status: 'invalid' }); }
    return edge.m.guard;
  };
  assert.equal(go(false), 'minimum_only', '150 s of a bad checkpoint: minimum only without a merge');
  assert.equal(go(true), 'ok', 'within the merge grace');
});

test('merge: replay of the recorded events reproduces every action and note exactly', () => {
  const { edge } = setup();
  run(edge, 90);
  const m2 = new MakerMachine(V2_PROFILE, { cidPrefix: 'k' });
  const acts: MmAction[] = [];
  const ns: unknown[] = [];
  for (const e of edge.events) { acts.push(...m2.update(e)); ns.push(...m2.drainNotes()); }
  assert.equal(JSON.stringify(acts), JSON.stringify(edge.acts.map((x) => x.a)));
  assert.equal(JSON.stringify(ns), JSON.stringify(edge.notes));
  assert.ok(acts.some((a) => a.type === 'merge'));
});

test('merge document: defaults, unknown keys refused, reloadable on and off', () => {
  assert.equal(parseMerge(undefined), undefined);
  assert.equal(parseMerge({ enabled: true })!.minShares, 2);
  assert.throws(() => parseMerge({ enabled: true, minshares: 3 }), /not a known key/);
  assert.throws(() => parseMerge({ minShares: 3 }), /enabled missing/);
  assert.throws(() => parseMerge({ enabled: true, minShares: 1.5 }), /whole number/);
  const first = acceptMaker(makerDoc(), null);
  assert.equal(first.merge, undefined);
  const on = acceptMaker(makerDoc({ merge: { enabled: true } }), first);
  assert.equal(on.merge?.enabled, true);
  assert.equal(acceptMaker(makerDoc(), on).merge, undefined);
  assert.throws(() => acceptMaker(makerDoc({ merge: { enabled: 'yes' } }), on));
});
