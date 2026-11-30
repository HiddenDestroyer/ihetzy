// 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
// The maker reaches its venue only through the adapter registry (VenueAdapter.maker, src/venue-api/maker.ts).
//   1. The default and an explicit venue 'agara' (constructor, boot event, simulator option) give identical actions,
//      notes and simulator reports on the same log.
//   2. A second venue defined HERE, with its own connection names and a plain-text wire format (no JSON), drives the
//      maker machine, the replay factory, the maker simulator, RecordedBooks and the paper executor, with no edit to
//      src/mm: an Agara log translated frame by frame into that format gives the same actions, notes, fills and
//      simulator report as the original.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { Event } from '../../src/core/events.ts';
import makerFactory from '../../src/core/machines/maker.ts';
import { MidPrinter } from '../../src/core/machines/mid-printer.ts';
import { PaperMmExecutor } from '../../src/mm/exec.ts';
import { MakerMachine } from '../../src/mm/machine.ts';
import { V2_PROFILE } from '../../src/mm/quoters/v2.ts';
import { MakerSim, report } from '../../src/mm/sim.ts';
import { RecordedBooks } from '../../src/mm/simlib/books.ts';
import { AGARA_CAPS, agaraAdapter } from '../../src/venue-api/agara.ts';
import { AGARA_MAKER } from '../../src/venue-api/agara-maker.ts';
import { makerVenue } from '../../src/venue-api/maker.ts';
import type { MakerAccountMsg, MakerMarketMsg, MakerVenue, SynthAccountMsg, WireLevel } from '../../src/venue-api/maker.ts';
import { registerVenue } from '../../src/venue-api/registry.ts';
import { Edge, mkt, T0 } from './helpers.ts';
import { LogBuilder, M1, tradeFrame } from './sim/synth.ts';

// ── the fake venue "pipe": text frames, its own connection names, its own price and size scales ──────────────────
// market  (pipe-md-<n>):  BOOK <bc> <token> <seq> S|D <bids> <asks>   levels "p@s;p@s" or "-"
//                         RESET <bc> <cause> <token|-> <condition|->  |  TRADE <bc> <seq> <fill> <taker> <maker> <side> <settle> <price> <size>
//                         OTHER <bc>  |  BROKEN <bc>        (<bc> 1 = order-book channel, 0 = another channel)
// account (pipe-acct, paper: pipe-paper):  SUB <0|1> | GAP <reason|-> | FILL seq oid fill token side price size
//                         | ACC seq oid token side price rem | CXL seq oid token side price rem reason | REJ seq oid token|- code
//                         | BAL what [cond size batch|-] | NOP
// Prices are integers in 1/10 000 of a dollar, sizes in 1/1 000 000 of a share (Agara: cents and 1/100 or 1/1000).
const PS = 10_000, SS = 1_000_000;
const enc = (s: string | null) => (s === null ? '-' : encodeURIComponent(s));
const dec = (s: string | undefined) => (s === undefined || s === '-' ? null : decodeURIComponent(s));
const lvOut = (ls: WireLevel[]) => (ls.length ? ls.map((l) => `${l.price}@${l.size}`).join(';') : '-');
const lvIn = (s: string): WireLevel[] => (s === '-' ? [] : s.split(';').map((x) => { const [p, z] = x.split('@'); return { price: Number(p), size: Number(z) }; }));
const toPS = (price: number, scale: number) => price * (PS / scale); // exact: the test's scales divide PS and SS
const toSS = (size: number, scale: number) => size * (SS / scale);

function pipeMarket(d: string): MakerMarketMsg {
  const w = d.split(' ');
  const bookChannel = w[1] === '1';
  try {
    switch (w[0]) {
      case 'BOOK': return { k: 'book', bookChannel, token: dec(w[2])!, seq: BigInt(w[3]!), snapshot: w[4] === 'S', bids: lvIn(w[5]!), asks: lvIn(w[6]!), priceScale: PS, sizeScale: SS };
      case 'RESET': return { k: 'reset', bookChannel, cause: w[2] as 'sequence_reset' | 'reconnect', token: dec(w[3]), condition: dec(w[4]) };
      case 'TRADE': return { k: 'trade', bookChannel, seq: BigInt(w[2]!), fillId: dec(w[3])!, takerToken: dec(w[4])!, makerToken: dec(w[5])!, takerSide: w[6]!, settlement: w[7]!, price: Number(w[8]), priceScale: PS, size: Number(w[9]), sizeScale: SS };
      case 'OTHER': return { k: 'other', bookChannel };
      case 'BROKEN': return { k: 'broken', bookChannel };
      default: return { k: 'broken', bookChannel: true };
    }
  } catch { return { k: 'broken', bookChannel: true }; }
}

function pipeAccount(d: string): MakerAccountMsg {
  const w = d.split(' ');
  try {
    switch (w[0]) {
      case 'SUB': return { k: 'subscribed', account: w[1] === '1' };
      case 'GAP': return { k: 'gap', reason: dec(w[1]) };
      case 'FILL': return { k: 'fill', seq: BigInt(w[1]!), orderId: dec(w[2])!, fillId: dec(w[3])!, token: dec(w[4])!, side: w[5]!, price: Number(w[6]), priceScale: PS, size: Number(w[7]), sizeScale: SS };
      case 'ACC': return { k: 'order_accepted', seq: BigInt(w[1]!), orderId: dec(w[2])!, token: dec(w[3])!, side: w[4]!, price: Number(w[5]), priceScale: PS, remaining: Number(w[6]), sizeScale: SS };
      case 'CXL': return { k: 'order_cancelled', seq: BigInt(w[1]!), orderId: dec(w[2])!, token: dec(w[3])!, side: w[4]!, price: Number(w[5]), priceScale: PS, remaining: Number(w[6]), sizeScale: SS, reason: dec(w[7]) ?? '' };
      case 'REJ': return { k: 'order_rejected', seq: BigInt(w[1]!), orderId: dec(w[2])!, token: dec(w[3]), code: dec(w[4])! };
      case 'BAL': return { k: 'balance', what: w[1]!, merged: w[2] ? { conditionId: dec(w[2])!, size: Number(w[3]), sizeScale: SS, batch: dec(w[4]) } : null };
      case 'NOP': return { k: 'other' };
      default: return { k: 'broken' };
    }
  } catch { return { k: 'broken' }; }
}

/** Normalized market message -> pipe text (the translator below and nothing else uses this). */
function marketText(f: MakerMarketMsg): string {
  const bc = f.bookChannel ? '1' : '0';
  switch (f.k) {
    case 'book': return `BOOK ${bc} ${enc(f.token)} ${f.seq} ${f.snapshot ? 'S' : 'D'} ${lvOut(f.bids.map((l) => ({ price: toPS(l.price, f.priceScale), size: toSS(l.size, f.sizeScale) })))} ${lvOut(f.asks.map((l) => ({ price: toPS(l.price, f.priceScale), size: toSS(l.size, f.sizeScale) })))}`;
    case 'reset': return `RESET ${bc} ${f.cause} ${enc(f.token)} ${enc(f.condition)}`;
    case 'trade': return `TRADE ${bc} ${f.seq} ${enc(f.fillId)} ${enc(f.takerToken)} ${enc(f.makerToken)} ${f.takerSide} ${f.settlement} ${toPS(f.price, f.priceScale)} ${toSS(f.size, f.sizeScale)}`;
    case 'other': return `OTHER ${bc}`;
    case 'broken': return `BROKEN ${bc}`;
  }
}
function accountText(f: MakerAccountMsg): string {
  switch (f.k) {
    case 'subscribed': return `SUB ${f.account ? 1 : 0}`;
    case 'gap': return `GAP ${enc(f.reason)}`;
    case 'fill': return `FILL ${f.seq} ${enc(f.orderId)} ${enc(f.fillId)} ${enc(f.token)} ${f.side} ${toPS(f.price, f.priceScale)} ${toSS(f.size, f.sizeScale)}`;
    case 'order_accepted': return `ACC ${f.seq} ${enc(f.orderId)} ${enc(f.token)} ${f.side} ${toPS(f.price, f.priceScale)} ${toSS(f.remaining, f.sizeScale)}`;
    case 'order_cancelled': return `CXL ${f.seq} ${enc(f.orderId)} ${enc(f.token)} ${f.side} ${toPS(f.price, f.priceScale)} ${toSS(f.remaining, f.sizeScale)} ${enc(f.reason)}`;
    case 'order_rejected': return `REJ ${f.seq} ${enc(f.orderId)} ${enc(f.token)} ${enc(f.code)}`;
    case 'balance': return f.merged ? `BAL ${f.what} ${enc(f.merged.conditionId)} ${toSS(f.merged.size, f.merged.sizeScale)} ${enc(f.merged.batch)}` : `BAL ${f.what}`;
    case 'other': return 'NOP';
    case 'broken': return 'garbage';
  }
}

function synthText(m: SynthAccountMsg, seq: number): string {
  if (m.k === 'tokens_merged') return `BAL tokens_merged ${enc(m.conditionId)} ${toSS(m.size, m.sizeScale)} -`;
  const o = m.o;
  const p = toPS(o.price, o.priceScale);
  if (m.k === 'order_accepted') return `ACC ${seq} ${enc(o.oid)} ${enc(o.token)} ${o.side} ${p} ${toSS(m.remaining, m.sizeScale)}`;
  if (m.k === 'order_cancelled') return `CXL ${seq} ${enc(o.oid)} ${enc(o.token)} ${o.side} ${p} ${toSS(m.remaining, m.sizeScale)} ${m.reason}`;
  return `FILL ${seq} ${enc(o.oid)} ${enc(m.fillId)} ${enc(o.token)} ${o.side} ${p} ${toSS(m.size, m.sizeScale)}`;
}

const PIPE: MakerVenue = {
  conns: { market: (c) => c.startsWith('pipe-md-'), account: 'pipe-acct', paperAccount: 'pipe-paper', paperAccountUrl: 'paper://pipe', defaultMarket: 'pipe-md-0' },
  decodeMarket: pipeMarket,
  decodeAccount: pipeAccount,
  decodeSubscription: (d) => { const [op, ...tokens] = d.split(' '); return op === 'SUBSCRIBE' || op === 'UNSUBSCRIBE' ? { op: op === 'SUBSCRIBE' ? 'subscribe' : 'unsubscribe', tokens } : null; },
  encodeSubscribed: () => 'SUB 1',
  encodeAccount: (m, seq) => synthText(m, seq),
  encodeBook: (b) => `BOOK 1 ${enc(b.token)} ${b.seq} S ${lvOut(b.bids.map(([p, s]) => ({ price: toPS(p, b.priceScale), size: toSS(s, b.sizeScale) })))} ${lvOut(b.asks.map(([p, s]) => ({ price: toPS(p, b.priceScale), size: toSS(s, b.sizeScale) })))}`,
  sequenceOf(c, d) {
    const w = d.split(' ');
    const s = (x: string | undefined) => (x && x !== '0' ? x : null);
    if (c.startsWith('pipe-md-')) return w[0] === 'BOOK' && w[1] === '1' ? { kind: 'book', seq: s(w[3]) } : w[0] === 'TRADE' ? { kind: 'trade', seq: s(w[2]) } : { kind: null, seq: null };
    if (c === 'pipe-acct' || c === 'pipe-paper') return ['FILL', 'ACC', 'CXL', 'REJ'].includes(w[0]!) ? { kind: 'acct', seq: s(w[1]) } : w[0] === 'SUB' || w[0] === 'GAP' || w[0] === 'BAL' ? { kind: 'acct', seq: null } : { kind: null, seq: null };
    return { kind: null, seq: null };
  },
};
registerVenue({ ...agaraAdapter, name: 'pipe', caps: { ...AGARA_CAPS, venue: 'pipe' }, maker: PIPE });

/** An Agara maker log, frame by frame, in the pipe venue's format and connection names (boot names the venue). */
function toPipe(events: Event[], bootVenue = true): Event[] {
  const conn = (c: string) => (c.startsWith('agara-mkt-') ? `pipe-md-${c.slice('agara-mkt-'.length)}` : c === 'agara-acct' ? 'pipe-acct' : c === 'paper-acct' ? 'pipe-paper' : c);
  return events.map((e): Event => {
    if (e.k === 'boot') return bootVenue ? { ...e, cfg: { ...e.cfg, mm: { ...(e.cfg as { mm?: object }).mm, venue: 'pipe' } } } : e;
    if (e.k === 'close' || e.k === 'open') return { ...e, c: conn(e.c) } as Event;
    if (e.k !== 'in' || e.c === 'ctl') return e;
    if (AGARA_MAKER.conns.market(e.c)) return { ...e, c: conn(e.c), d: marketText(AGARA_MAKER.decodeMarket(e.d)) };
    if (e.c === 'agara-acct' || e.c === 'paper-acct') return { ...e, c: conn(e.c), d: accountText(AGARA_MAKER.decodeAccount(e.d)) };
    return e;
  });
}

// ── a busy Agara session (as test/mm/determinism.test.ts): boot, fills, a fair change, a book gap, a removed market ──
function session(): Event[] {
  const ms = [mkt(1), mkt(2, { lp: null }), mkt(3, { closeAt: T0 + 100_000 })];
  const foreign = new Map(ms.map((m) => [m.id, { bids: [{ price: 46, size: 60 }], asks: [{ price: 54, size: 60 }], ts: 0 }]));
  const e = new Edge({ markets: ms, foreign, fairs: { [ms[0]!.id]: 0.5, [ms[1]!.id]: 0.55, [ms[2]!.id]: [0.45, T0 - 1000] }, cash: 400 });
  e.boot();
  for (let s = 0; s < 60; s++) {
    e.timer(1000);
    if (s % 7 === 3 && e.orders.size) e.fill([...e.orders.keys()].sort()[s % e.orders.size]!, 3);
    if (s === 30) e.feed({ k: 'in', c: 'agara-mkt-0', d: JSON.stringify({ op: 'sequence_reset', channel: 'orderbook', reason: 'lagged', token_id: ms[1]!.yesToken }) });
    if (s === 31) e.feed({ k: 'in', c: 'agara-mkt-0', d: '{not json' });
    if (s === 32) e.acct(JSON.stringify({ op: 'sequence_reset', channel: 'account_events', reason: 'lagged' }));
    if (s === 33) e.snapshot(ms[1]!.id);
    if (s === 34) e.acct(JSON.stringify({ op: 'update', channel: 'account_events', sequence: 9, data: { kind: 'order_cancelled', order_id: 'zz', order_hash: '0x0', token_id: 'nope', side: 'BUY', price: 1, remaining_size: 0, price_scale: 100, size_scale: 1000, reason: 'USER' } }));
    if (s === 40) e.feed({ k: 'close', c: 'agara-mkt-0' });
    if (s === 41) for (const m of ms) e.snapshot(m.id);
    if (s % 10 === 0) e.ctl({ op: 'pnl', lineageUsd: s > 25 ? null : -3, status: s > 25 ? 'invalid' : 'ok' });
    if (s === 50) e.ctl({ op: 'markets', reqT: e.t, markets: ms.slice(0, 2) });
  }
  assert.ok(e.acts.length > 50 && e.notesOf('fill').length >= 5, 'the session does something');
  return e.events;
}

const runMachine = (events: Event[], m = new MakerMachine(V2_PROFILE, { cidPrefix: 'k' })) => {
  const out: string[] = [];
  for (const e of events) {
    for (const a of m.update(e)) out.push(`${e.n} act ${JSON.stringify(a)}`);
    for (const n of m.drainNotes()) out.push(`${e.n} note ${JSON.stringify(n)}`);
  }
  return { out, m };
};
const replayLines = (events: Event[]) => { const out: string[] = []; const m = makerFactory((l) => out.push(l)); for (const e of events) m.update(e); return out; };
const withBootVenue = (events: Event[], venue: string) => events.map((e) => (e.k === 'boot' ? { ...e, cfg: { ...e.cfg, mm: { ...(e.cfg as { mm?: object }).mm, venue } } } : e));

/** A recorded live session for the simulator (as test/mm/sim/sim.test.ts), with trades and the recorded bot's orders. */
function recorded(): Event[] {
  const b = new LogBuilder().boot({ recorded: [{ oid: 'R1', token: M1.yesToken, side: 'BUY', price: 46, remaining: 30 }] });
  b.book(M1, [[46, 30], [45, 50]], [[55, 50]]);
  b.timers(120, (x, i) => {
    if (i % 7 === 0) x.push({ k: 'act', a: { type: 'place', cid: `rec.${i}`, market: M1.id, token: M1.yesToken, side: 'BUY', price: 46, size: 30, tif: 'GTC', postOnly: true, tag: 'v2' } }).ctl({ op: 'placed', results: [{ cid: `rec.${i}`, ok: true, oid: `R${i + 10}` }] });
    if (i % 30 === 29) x.ctl({ op: 'account', reqT: x.t, orders: [{ oid: 'R1', token: M1.yesToken, side: 'BUY', price: 46, remaining: 30 }], positions: [{ marketId: M1.id, yes: 500, no: 0, costYes: 250, costNo: 0 }], cash: 1 });
    if (i === 40) x.push({ k: 'in', c: 'agara-mkt-0', d: tradeFrame(M1, M1.yesToken, 'SELL', 47, 25, 1001) });
    if (i === 60) x.push({ k: 'in', c: 'agara-mkt-0', d: tradeFrame(M1, M1.noToken, 'BUY', 52, 40, 1002) });
    if (i === 80) x.book(M1, [[44, 50]], [[46, 30]]);
  });
  return b.events;
}

// ── 1. default == explicit 'agara' ────────────────────────────────────────────────────────────────────────────────

test("venue: the default and an explicit 'agara' (constructor, boot event, replay factory) give identical actions and notes", () => {
  const ev = session();
  const base = runMachine(ev).out;
  assert.ok(base.some((l) => l.includes('"type":"place"')) && base.some((l) => l.includes('"event":"fill"')) && base.some((l) => l.includes('stream_gap')));
  assert.deepEqual(runMachine(ev, new MakerMachine(V2_PROFILE, { cidPrefix: 'k', venue: 'agara' })).out, base);
  assert.deepEqual(runMachine(withBootVenue(ev, 'agara')).out, base);
  assert.deepEqual(replayLines(withBootVenue(ev, 'agara')), replayLines(ev));
  assert.equal(makerVenue(), AGARA_MAKER);
  assert.equal(makerVenue('agara'), agaraAdapter.maker);
});

test("venue: the maker simulator gives a byte-identical report with no venue, opts.venue 'agara' and a boot naming 'agara'", () => {
  const ev = recorded();
  const a = report(new MakerSim({ latencyMs: 20, jitterMs: 20, seed: 1 }).run(ev));
  assert.match(a, /^summary .* fills=[1-9]/m);
  assert.equal(report(new MakerSim({ latencyMs: 20, jitterMs: 20, seed: 1, venue: 'agara' }).run(ev)), a);
  assert.equal(report(new MakerSim({ latencyMs: 20, jitterMs: 20, seed: 1 }).run(withBootVenue(ev, 'agara'))), a);
});

// ── 2. a second venue, defined in this file ──────────────────────────────────────────────────────────────────────

test('second venue: the maker machine quotes and takes fills from pipe frames exactly as from the same Agara frames', () => {
  const ev = session();
  const pipe = toPipe(ev);
  assert.ok(pipe.some((e) => e.k === 'in' && e.c === 'pipe-acct' && e.d.startsWith('FILL ')) && !pipe.some((e) => e.k === 'in' && /agara/.test(e.c)));
  const want = runMachine(ev).out;
  // the venue named by the boot event (as replay sees it), and the venue given to the constructor
  const viaBoot = runMachine(pipe);
  assert.equal(viaBoot.m.venueName, 'pipe');
  assert.deepEqual(viaBoot.out, want);
  assert.deepEqual(runMachine(toPipe(ev, false), new MakerMachine(V2_PROFILE, { cidPrefix: 'k', venue: 'pipe' })).out, want);
  assert.deepEqual(replayLines(pipe), replayLines(ev));
  // positions came from pipe fills
  assert.ok([...viaBoot.m.st.positions.values()].some((p) => p.yes > 0 || p.no > 0));
  // read as Agara, the pipe frames mean nothing: no book, so no quote (the boot without a venue name)
  const blind = runMachine(toPipe(ev, false)).out;
  assert.ok(!blind.some((l) => l.includes('"type":"place"')));
});

test('second venue: the maker simulator runs a pipe log to the same fills and report as the Agara log', () => {
  const ev = recorded();
  const agara = new MakerSim({ latencyMs: 20, jitterMs: 20, seed: 1 }).run(ev);
  const pipe = new MakerSim({ latencyMs: 20, jitterMs: 20, seed: 1 }).run(toPipe(ev));
  assert.equal(pipe.venueName, 'pipe');
  assert.ok(pipe.result().all.placed > 0 && pipe.venue.fills.length > 0, JSON.stringify(pipe.result().all));
  assert.equal(pipe.notes.get('fill'), pipe.venue.fills.length); // every simulated fill reached the machine as a pipe FILL frame
  assert.deepEqual(pipe.venue.fills, agara.venue.fills);
  assert.equal(report(pipe), report(agara));
  // and through the option instead of the boot event
  assert.equal(report(new MakerSim({ latencyMs: 20, jitterMs: 20, seed: 1, venue: 'pipe' }).run(toPipe(ev, false))), report(agara));
});


test('second venue: the paper executor reads pipe books and writes pipe account frames the machine decodes', async () => {
  const emitted: { k: string; c?: string; d?: string; url?: string }[] = [];
  const later: (() => void)[] = [];
  const x = new PaperMmExecutor({ emit: (e) => emitted.push(e as never), nextReqId: (() => { let i = 0; return () => ++i; })(), cash: 100, venue: 'pipe', later: (fn) => void later.push(fn) });
  x.start();
  assert.deepEqual(emitted.slice(0, 2), [{ k: 'open', c: 'pipe-paper', url: 'paper://pipe' }, { k: 'in', c: 'pipe-paper', d: 'SUB 1' }]);
  const M = mkt(1);
  x.observe({ k: 'in', c: 'ctl', d: JSON.stringify({ op: 'markets', reqT: 0, markets: [M] }), n: 1, t: 1 } as Event);
  x.observe({ k: 'in', c: 'pipe-md-0', d: `BOOK 1 ${M.yesToken} 5 S 4500@10000000 5500@10000000`, n: 2, t: 2 } as Event);
  x.execute({ type: 'place', cid: 'c1', market: M.id, token: M.yesToken, side: 'BUY', price: 44, size: 5, tif: 'GTC', postOnly: true, tag: 't' });
  while (later.length) later.shift()!();
  await new Promise((r) => setImmediate(r));
  const acc = emitted.find((e) => e.c === 'pipe-paper' && e.d?.startsWith('ACC '));
  assert.ok(acc, JSON.stringify(emitted));
  const f = PIPE.decodeAccount(acc!.d!);
  assert.equal(f.k, 'order_accepted');
  if (f.k === 'order_accepted') { assert.equal((f.price * M.priceScale) / f.priceScale, 44); assert.equal(f.remaining / f.sizeScale, 5); }
  // the book moves through our bid: a pipe FILL frame follows
  x.observe({ k: 'in', c: 'pipe-md-0', d: `BOOK 1 ${M.yesToken} 6 S 4000@10000000 4400@3000000`, n: 3, t: 3 } as Event);
  while (later.length) later.shift()!();
  const fill = emitted.find((e) => e.c === 'pipe-paper' && e.d?.startsWith('FILL '));
  assert.ok(fill, JSON.stringify(emitted));
  const g = PIPE.decodeAccount(fill!.d!);
  assert.ok(g.k === 'fill' && g.size / g.sizeScale === 3);
});

test('second venue: the mid printer follows pipe subscriptions and books', () => {
  const lines: string[] = [];
  const mp = new MidPrinter((l) => lines.push(l));
  const ev = (k: string, x: Record<string, unknown>, t: number) => ({ k, ...x, n: t, t }) as unknown as Event;
  mp.update(ev('boot', { v: 1, cfg: { mm: { venue: 'pipe' } } }, 1));
  mp.update(ev('out', { c: 'pipe-md-0', d: 'SUBSCRIBE 71' }, 2));
  mp.update(ev('in', { c: 'pipe-md-0', d: 'BOOK 1 71 1 S 4500@1 5500@1' }, 3));
  mp.update(ev('timer', {}, 4));
  assert.deepEqual(lines, ['4.000 71 0.45 0.55 0.5']);
});

// An unreadable account frame must change nothing in
// RecordedBooks (the old code returned before its prune; pruning there let an older accept re-add a closed order).
test('RecordedBooks: an unreadable account frame changes nothing, not even the prune', () => {
  const m = { ...mkt(9), yesToken: '1', noToken: '2' };
  const order = { order_id: 'o', order_hash: '0', token_id: '1', side: 'BUY', price: 40, price_scale: 100, size_scale: 1000 };
  const accepted = (seq: number, remaining_size: number) => JSON.stringify({ op: 'update', channel: 'account_events', sequence: seq, data: { kind: 'order_accepted', ...order, remaining_size, tif: 'GTC' } });
  const book = (seq: number) => JSON.stringify({ op: 'update', channel: 'orderbook', token_id: '1', sequence: seq, data: { kind: 'snapshot', bids: [[40, 3000]], asks: [], tick_size: 1, price_scale: 100, size_scale: 1000 } });
  const b = new RecordedBooks(true);
  b.setMarkets([m]);
  b.onMkt('agara-mkt-0', book(1));
  b.onAcct(1, accepted(1, 3000));
  b.onAcct(2, accepted(2, 0));
  b.onMkt('agara-mkt-0', book(2));
  assert.equal(b.onAcct(3, '{'), null);
  assert.equal(b.onAcct(4, accepted(1, 3000)), null);
  assert.deepEqual(b.foreign(m.id)!.bids, [{ price: 40, size: 3 }]); // as before the refactor
});

test('mid printer: each boot picks its venue afresh (a boot without one means the default)', () => {
  const lines: string[] = [];
  const mp = new MidPrinter((l) => lines.push(l));
  const ev = (k: string, x: Record<string, unknown>, t: number) => ({ k, ...x, n: t, t }) as unknown as Event;
  mp.update(ev('boot', { v: 1, cfg: { mm: { venue: 'pipe' } } }, 1));
  mp.update(ev('boot', { v: 1, cfg: { mm: {} } }, 2));
  mp.update(ev('out', { c: 'agara-mkt-0', d: JSON.stringify({ op: 'subscribe', channels: [{ name: 'orderbook', token_id: 'y' }] }) }, 3));
  mp.update(ev('in', { c: 'agara-mkt-0', d: JSON.stringify({ op: 'update', channel: 'orderbook', token_id: 'y', sequence: 1, data: { kind: 'snapshot', bids: [[45, 1]], asks: [[55, 1]], tick_size: 1, price_scale: 100, size_scale: 1000 } }) }, 4));
  mp.update(ev('timer', {}, 5));
  assert.deepEqual(lines, ['5.000 y 0.45 0.55 0.5']);
});

test('venue: a later boot naming another venue is refused loudly by the machine and the simulator', () => {
  const boot = (n: number, venue?: string) => ({ k: 'boot', v: 1, cfg: { mm: { profile: 'v2', ...(venue ? { venue } : {}) } }, n, t: T0 + n }) as unknown as Event;
  const m = new MakerMachine(V2_PROFILE, { cidPrefix: 'k' });
  m.update(boot(1));
  assert.throws(() => m.update(boot(2, 'pipe')), /names venue pipe/);
  assert.throws(() => new MakerSim({ latencyMs: 1, jitterMs: 0, seed: 1 }).run([boot(1, 'pipe'), boot(2)]), /later boot event names venue agara/);
});
