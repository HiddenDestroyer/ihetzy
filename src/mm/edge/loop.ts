// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
// The maker's single queue (the same loop as src/core/capture.ts, which opens the taker's feeds and so does not fit):
//   emit(e) -> log.append -> executor.observe -> queue -> machine.update -> each action logged as `act`, then handed
//   to `dispatch` -> the machine's notes to the operator log -> afterDrain.
// Every event reaches the machine in exactly log order, so `replay()` (src/core/replay.ts) over the log reproduces
// every action. Nothing here decides anything.
import type { Action, Event } from '../../core/events.ts';
import type { EventInput } from '../../core/log.ts';
import type { MmAction, MakerMachineLike, Note } from '../types.ts';

export interface LoopOptions {
  log: { append(e: EventInput): Event };
  machine: MakerMachineLike;
  /** Sees every event right after it is logged, before the machine (the paper venue reads the book here). Must not emit synchronously. */
  observe?: (e: Event) => void;
  /** Carries out a logged action. */
  dispatch: (a: MmAction) => void;
  /** Operator log line for each note (src/log.ts). */
  note: (n: Note) => void;
  afterDrain?: () => void;
  /** Where failures go (the process passes its scrubbed operator log). Without it only `what` (fixed text, event
   * numbers, action ids) reaches stderr: an error text can carry a credential, so it is never printed raw. */
  onError?: (what: string, err: unknown) => void;
}

export interface Loop { emit(e: EventInput): void; ctl(body: unknown): void }

export function startLoop(o: LoopOptions): Loop {
  const queue: Event[] = [];
  let draining = false;
  const fail = o.onError ?? ((what: string) => void process.stderr.write(`maker loop error: ${what}\n`));

  const emit = (body: EventInput): void => {
    const e = o.log.append(body);
    try { o.observe?.(e); } catch (err) { fail(`observe failed on event ${e.n}`, err); }
    queue.push(e);
    if (!draining) drain();
  };

  function drain(): void {
    draining = true;
    try {
      for (let e = queue.shift(); e; e = queue.shift()) {
        let acts: MmAction[] = [];
        try { acts = o.machine.update(e); } catch (err) { fail(`machine failed on event ${e.n}`, err); }
        // All of an event's actions are logged before the first is carried out: an executor may answer one synchronously
        // (a refusal), and that answer must not sit between two actions of the same event (replay compares in order).
        // events.ts types `act` with the core Action; the maker's actions add cancel_all and resync.
        for (const a of acts) emit({ k: 'act', a: a as unknown as Action });
        for (const a of acts) try { o.dispatch(a); } catch (err) { fail(`dispatch failed on ${a.type} ${a.cid}`, err); }
        let notes: Note[] = [];
        try { notes = o.machine.drainNotes(); } catch (err) { fail('drainNotes failed', err); }
        for (const n of notes) try { o.note(n); } catch (err) { fail('note failed', err); }
      }
    } finally {
      draining = false;
    }
    try { o.afterDrain?.(); } catch (err) { fail('afterDrain failed', err); }
  }

  return { emit, ctl: (body) => emit({ k: 'in', c: 'ctl', d: JSON.stringify(body) }) };
}
