// free signals: https://194-242-56-10.sslip.io/m/gh
// Executors: what the edge does with a logged action. Selected by config (src/core/trader.ts):
//   none   actions are only logged (the capture's behaviour)
//   paper  fills simulated in-process against the live book (src/core/paper.ts); its venue traffic is logged as
//          synthetic events ("paper-acct", "paper:" URLs), so a replay of the log is exact
//   live   real orders through the authenticated edge (src/core/net/orders.ts)
// An executor never decides anything: the machine does, from the log. The executor's own checks (kill file,
// endpoint allowlist, one order in flight, maker markets) are a second line that refuses, logs the refusal as a
// "ctl" event, and so makes the machine halt.
import type { Action, Event } from './events.ts';
import type { Emit } from './net/ws.ts';

export interface ExecCtx { emit: Emit; nextReqId: () => number }

export interface Executor {
  readonly kind: 'none' | 'paper' | 'live';
  /** Called once, after the boot event. */
  start?(): void;
  /** Every event, right after it is logged and before the machine sees it. Must never emit synchronously. */
  observe?(e: Event): void;
  /** A logged action (called during the machine's drain). */
  execute(a: Action): void;
  /** Orders likely to be sent next: a live executor signs them ahead of time (a miss just signs at send time). */
  presign?(cands: { token: string; side: 'BUY' | 'SELL'; price: number; size: number; tif: string }[]): void;
  /** Sticky: no placement may leave the executor after this (kill, halt, shutdown). */
  inhibit?(why: string): void;
  /** True when none of our orders is in flight or unresolved at the venue. */
  idle?(): boolean;
  /** Shutdown check: every order we placed is finished, confirmed against the venue where possible. */
  confirmFlat?(): Promise<boolean>;
  stop?(): Promise<void>;
}

export class NoneExecutor implements Executor {
  readonly kind = 'none';
  execute(_a: Action): void { /* logged only */ }
  idle(): boolean { return true; }
  async confirmFlat(): Promise<boolean> { return true; }
}

/** Log an edge refusal: the decoder turns it into a rejection of that order (the machine then halts). */
export const refuse = (emit: Emit, cid: string, why: string): void => emit({ k: 'in', c: 'ctl', d: JSON.stringify({ op: 'refused', cid, why }) });
