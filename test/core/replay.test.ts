import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventLog, readEvents, type EventInput } from '../../src/core/log.ts';
import { replay } from '../../src/core/replay.ts';
import { MidPrinter } from '../../src/core/machines/mid-printer.ts';
import type { Action, Event, Machine } from '../../src/core/events.ts';

const T0 = Date.UTC(2026, 10, 14, 7, 0, 0, 0);
const sub = (op: string, token: string) => JSON.stringify({ op, channels: [{ name: 'orderbook', token_id: token }, { name: 'trades', condition_id: '0xc' + token }] });
const book = (kind: string, token: string, seq: number, bids: number[][], asks: number[][]) =>
  JSON.stringify({ op: 'update', channel: 'orderbook', token_id: token, sequence: seq, data: { kind, bids, asks, tick_size: 10, price_scale: 1000, size_scale: 1000 } });

/** A synthetic session; `run` plays it the way capture does (append, then the machine sees it). */
function session(): EventInput[] {
  return [
    { k: 'boot', v: 1, cfg: {} },
    { k: 'open', c: 'agara-mkt-0', url: 'wss://x/trade/v1/market-stream' },
    { k: 'out', c: 'agara-mkt-0', d: sub('subscribe', '7') },
    { k: 'out', c: 'agara-mkt-0', d: sub('subscribe', '99999999999999999999999999') },
    { k: 'in', c: 'agara-mkt-0', d: book('snapshot', '7', 1, [[450, 1000], [440, 5]], [[470, 2000]]) },
    { k: 'in', c: 'bybit', d: '{"topic":"orderbook.1.BTCUSDT"}' },
    { k: 'timer' },
    { k: 'in', c: 'agara-mkt-0', d: book('delta', '7', 2, [[450, 0]], [[460, 10]]) },
    { k: 'in', c: 'agara-mkt-0', d: book('snapshot', '99999999999999999999999999', 18446744073709551615, [[120, 1]], []) },
    { k: 'timer' },
    { k: 'close', c: 'agara-mkt-0', code: 1006 },
    { k: 'timer' },
    { k: 'open', c: 'agara-mkt-0', url: 'wss://x/trade/v1/market-stream' },
    { k: 'out', c: 'agara-mkt-0', d: sub('subscribe', '7') }, // reconnect replays the subscription set
    { k: 'out', c: 'agara-mkt-0', d: sub('subscribe', '99999999999999999999999999') },
    { k: 'timer' },
    { k: 'in', c: 'agara-mkt-0', d: book('snapshot', '7', 3, [[300, 1]], [[310, 1]]) },
    { k: 'out', c: 'agara-mkt-0', d: sub('unsubscribe', '99999999999999999999999999') },
    { k: 'timer' },
  ];
}

/** Places one order per timer; its cid depends only on event data. */
class TimerMachine implements Machine {
  update(e: Event): Action[] {
    return e.k === 'timer' ? [{ type: 'place', cid: `c${e.n}`, market: 'm', token: '7', side: 'BUY', price: 45, size: 5, tif: 'FAK', tag: 'timer' }] : [];
  }
}

async function live(dir: string, machine: Machine): Promise<void> {
  const log = new EventLog(dir);
  const queue: Event[] = [];
  let t = T0;
  for (const body of session()) {
    queue.push(log.append(body, (t += 0.25 + Math.random())));
    for (let e = queue.shift(); e; e = queue.shift()) for (const a of machine.update(e)) queue.push(log.append({ k: 'act', a }, (t += 0.001)));
  }
  await log.close();
}

test('replaying the log reproduces the live machine output byte for byte', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'replay-'));
  let liveOut = '';
  await live(dir, new MidPrinter((l) => (liveOut += l + '\n')));
  let replayOut = '';
  const r = replay(readEvents(dir), new MidPrinter((l) => (replayOut += l + '\n')));
  assert.equal(replayOut, liveOut);
  assert.equal(r.mismatches, 0);
  const lines = liveOut.trim().split('\n').map((l) => l.split(' ').slice(1));
  assert.deepEqual(lines, [
    ['7', '0.45', '0.47', '0.46'],
    ['99999999999999999999999999', '-', '-', '-'],
    ['7', '0.44', '0.46', '0.45'],
    ['99999999999999999999999999', '0.12', '-', '-'],
    // connection closed: nothing followed until the reconnect resubscribes, then no book yet
    ['7', '-', '-', '-'],
    ['99999999999999999999999999', '-', '-', '-'],
    ['7', '0.3', '0.31', '0.305'],
  ]);
});

test('logged actions are checked against the replayed machine', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'replay-'));
  await live(dir, new TimerMachine());
  const ok = replay(readEvents(dir), new TimerMachine());
  assert.deepEqual(ok, { events: session().length + 5, acts: 5, mismatches: 0 });
  const other = replay(readEvents(dir), { update: (e) => (e.k === 'timer' ? [{ type: 'cancel', cid: 'x' }] : []) });
  assert.equal(other.mismatches, 5);
  // the right action at the wrong event: logged at the 1st timer, produced at the boot instead
  const evs = [...readEvents(dir)];
  const firstAct = evs.find((e) => e.k === 'act') as Extract<Event, { k: 'act' }>;
  let done = false;
  const early = replay(evs, { update: (e) => (e.k === 'boot' && !done ? ((done = true), [firstAct.a]) : []) });
  assert.ok(early.mismatches >= 1);
});
