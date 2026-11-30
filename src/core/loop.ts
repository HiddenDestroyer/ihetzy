// The shared recorder loop, venue-neutral: network -> log.append -> queue -> machine.update -> actions -> log (`act`)
// -> executor. Every in-process recorder (a venue adapter's `recording.start`) is this loop plus the venue's own
// sources: Agara's is startCapture in src/venue-api/agara-recorder.ts (re-exported by src/core/capture.ts).
//
//   startRecorder(o, (io) => { open sockets / pollers that call io.emit(...); return { stop } })
//
// The loop owns: the boot event (always the first event), the executor (built after the boot event, started before any
// source opens), the one-second decision timer (or its UTC-phase-aligned variant), the request-id counter shared by
// every HTTP client of the log, and the order of shutdown (timer, then the sources, then the executor).
// Every event reaches the machine through one synchronous queue in exactly log order, so
// `node src/core/replay.ts <dir>` reproduces the machine's output byte for byte.
import type { Action, Event } from './events.ts';
import { NoneExecutor, type Executor } from './exec.ts';
import type { EventInput } from './log.ts';
import { counter } from './net/http.ts';
import type { Recorder, RecordingOptions } from '../venue-api/types.ts';

/** What a venue's sources get from the loop. */
export interface SourceIO {
  /** The only way anything enters the log. The machine sees the event before emit returns. */
  emit: (e: EventInput) => void;
  /** One request-id sequence for every HTTP client of this log. */
  nextReqId: () => number;
  /** The recorder options as given (base already stripped of trailing slashes). */
  o: RecordingOptions;
}

/** The venue's open feeds; `stop` closes them (the loop has already stopped the timer). Return a promise only when
 * something must be awaited, and return it directly (a plain function, not `async`): the loop awaits it once. */
export interface Sources { stop(): void | Promise<void> }

export function startRecorder(opts: RecordingOptions, open: (io: SourceIO) => Sources): Recorder {
  const o: RecordingOptions = { ...opts, base: opts.base.replace(/\/+$/, '') };
  const queue: Event[] = [];
  let draining = false;
  let executor: Executor = new NoneExecutor();
  const nextReqId = counter();

  const emit = (body: EventInput): void => {
    const e = o.log.append(body);
    executor.observe?.(e);
    queue.push(e);
    if (!draining) drain();
  };
  function drain(): void {
    draining = true;
    try {
      for (let e = queue.shift(); e; e = queue.shift()) {
        let acts: Action[] = [];
        try { acts = o.machine.update(e); } catch (err) { console.error(`machine failed on event ${e.n}:`, err); }
        for (const a of acts) {
          emit({ k: 'act', a });
          // TradingMachine already reserved accepted placements; a persistence error prevents sending.
          // Cancellation must remain possible when persistence fails.
          if (a.type === 'place') o.beforePlace?.();
          execute(a);
        }
      }
    } finally {
      draining = false;
    }
    o.afterDrain?.();
  }

  // Account stream and order sending live in the executor (src/core/exec.ts): the action is logged above
  // BEFORE the executor sees it; the executor logs its own requests (redacted) before sending them.
  function execute(a: Action): void {
    try { executor.execute(a); } catch (err) { console.error(`executor failed on ${a.type} ${a.cid}:`, err); }
  }

  emit({ k: 'boot', v: 1, cfg: { base: o.base, node: process.version, ...o.cfg } });
  if (o.executor) { executor = o.executor({ emit, nextReqId }); executor.start?.(); }

  // the decision timer (set up before any source starts, as the Agara capture always did: the phase-aligned timer's
  // first delay is computed from this moment): every second, or at a fixed UTC phase of the second
  let interval: ReturnType<typeof setInterval> | undefined;
  let alignedTimer: ReturnType<typeof setTimeout> | undefined;
  let timerStopped = false;
  if (o.timerPhaseMs === undefined) interval = setInterval(() => emit({ k: 'timer' }), 1_000);
  else {
    const scheduleTimer = () => {
      if (timerStopped) return;
      // Recompute the UTC phase after every callback so lateness does not accumulate.
      const delay = (o.timerPhaseMs! - Date.now() % 1000 + 1000) % 1000 || 1000;
      alignedTimer = setTimeout(() => {
        alignedTimer = undefined;
        if (timerStopped) return;
        emit({ k: 'timer' });
        scheduleTimer();
      }, delay);
    };
    scheduleTimer();
  }
  const sources = open({ emit, nextReqId, o });

  return {
    emit, executor, nextReqId,
    async stop() {
      timerStopped = true;
      clearTimeout(alignedTimer);
      clearInterval(interval);
      // await only a returned promise: an extra await hop would reorder events still pending at shutdown
      const p = sources.stop();
      if (p) await p;
      await executor.stop?.();
    },
  };
}
