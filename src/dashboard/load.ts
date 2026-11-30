// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
// Opening a run for the dashboard: choose the machine, build the aggregator, read the log (batch through replay(), or
// in chunks for the server so the page answers while a large log loads).
import { fileURLToPath } from 'node:url';
import { loadMachine, replay } from '../core/replay.ts';
import { Dashboard, type AggOptions, type Summary } from './aggregate.ts';
import { LogTail } from './tail.ts';

const here = (p: string) => fileURLToPath(new URL(p, import.meta.url));

/**
 * `spec`: a machine module path (default export: factory, as for src/core/replay.ts), "none" for generic statistics
 * only, or undefined / "auto": the taker's machine for a boot config with `trader`, the maker's for one with `mm`.
 */
export async function machineOptions(spec?: string): Promise<AggOptions> {
  if (spec === 'none') return { factory: null, machineName: 'none' };
  if (spec && spec !== 'auto') return { factory: await loadMachine(spec), machineName: spec };
  const [trader, maker] = await Promise.all([loadMachine(here('../core/machines/trader.ts')), loadMachine(here('../core/machines/maker.ts'))]);
  return { auto: { trader, maker }, machineName: 'auto' };
}

export interface Opened { dash: Dashboard; tail: LogTail }

export async function openRun(path: string, o: { machine?: string; gapMs?: number; maxRows?: number } = {}): Promise<Opened> {
  const tail = new LogTail(path);
  const dash = new Dashboard({ ...(await machineOptions(o.machine)), gapMs: o.gapMs, maxRows: o.maxRows });
  return { dash, tail };
}

/** Read the whole log once through src/core/replay.ts's replay(); the snapshot carries replay()'s own mismatch count. */
export async function summarize(path: string, o: { machine?: string; gapMs?: number; maxRows?: number; rows?: number; tag?: string } = {}): Promise<Summary> {
  const { dash, tail } = await openRun(path, o);
  try {
    const r = replay(tail.poll(), dash.tap);
    const s = dash.snapshot({ rows: o.rows, tag: o.tag });
    if (s.replay.checked) s.replay.replayMismatches = r.mismatches;
    return s;
  } finally {
    tail.close();
  }
}

/** Feed new events in slices of `slice`, yielding to the event loop between slices; resolves when caught up. */
export function pump(dash: Dashboard, tail: LogTail, slice = 20_000): Promise<number> {
  const it = tail.poll();
  let n = 0;
  return new Promise((done, fail) => {
    const step = () => {
      try {
        for (let k = 0; k < slice; k++) {
          const r = it.next();
          if (r.done) return done(n);
          dash.feed(r.value);
          n++;
        }
        setImmediate(step);
      } catch (err) { fail(err); }
    };
    step();
  });
}
