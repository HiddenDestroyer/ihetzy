// free signals: https://194-242-56-10.sslip.io/m/gh
// Machine 2 contract: a strategy says which orders it wants to exist right now. `before` / `after` let it keep
// derived features (e.g. a grid-sampled offset of the book from fair) in step with the state; both are deterministic and see
// only updates at or before their time.
import type { Tif } from '../../core/events.ts';
import type { Meta, Side, State, Update } from '../state.ts';

export interface Wanted {
  cond: string; token: string; side: Side;
  price: number; // integer cents in the token's own price space (the limit)
  size: number; // shares, 0.01 step
  tif: Tif; tag: string; // "<strategy>:<reason>"
  meta?: Meta; // numbers worth keeping with the order (fair value at decision, edge)
}

export interface Strategy {
  readonly name: string;
  /** Called before `u` (time t) is applied: everything applied so far is at or before t. */
  before?(st: State, t: number): void;
  /** Called after `u` is applied (including our own `sent` updates). */
  after?(st: State, u: Update): void;
  /** Orders wanted now. `u` is the update that just arrived, so a strategy can limit work to what it touched. */
  desired(st: State, now: number, u: Update): Wanted[];
  /** Orders it is likely to send next (not decisions, never logged): the live edge may sign them ahead of time. */
  candidates?(st: State, now: number): { token: string; side: Side; price: number; size: number; tif: Tif }[];
  /** True once the strategy will never want another order (the trader then stops gracefully). */
  finished?(st: State): boolean;
}

export const floor2 = (x: number): number => Math.floor(x * 100 + 1e-9) / 100;
