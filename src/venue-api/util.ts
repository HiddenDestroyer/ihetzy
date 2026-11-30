// 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
// Venue-neutral helpers every adapter can use: tick rounding, a pre-trade check driven by the capability table,
// a structural validator for decoded Updates, and connection-spec lookup. Pure functions, no venue names.

import type { Src, StateConfig, Update } from '../sm/state.ts';
import type { RiskConfig } from '../sm/machine.ts';
import type { ConnSpec, Place, VenueCapabilities } from './types.ts';

/** The core feed slots by role (venue, account, settlement, lead); see src/sm/state.ts. Use these, not the literals. */
export { SLOT } from '../sm/state.ts';

/** Every core feed slot. Kept in step with `Src` in src/sm/state.ts by the type check below. */
export const SRC_SLOTS = ['agara', 'acct', 'pyth', 'bybit', 'stk-bybit', 'stk-binance'] as const satisfies readonly Src[];
type _AllSrc = Src extends (typeof SRC_SLOTS)[number] ? true : never;
export const _allSrc: _AllSrc = true;

/** The StateConfig fields that come straight from a capability table: the gate's price grid, range and size step.
 * An adapter's stateDefaults() can spread this (plus refAuthority, lead maps and its crypto symbol prefixes). */
export function stateFromCaps(caps: VenueCapabilities): Pick<StateConfig, 'priceTick' | 'minPrice' | 'maxPrice' | 'sizeStep' | 'refAuthority'> {
  return { priceTick: caps.price.orderTick, minPrice: caps.price.min, maxPrice: caps.price.max, sizeStep: caps.size.step, refAuthority: caps.settlement.reference };
}

/** The RiskConfig fields that come straight from a capability table: no fee halt for a fee-charging venue, its minimum
 * order value. An adapter's riskDefaults() can return this. */
export function riskFromCaps(caps: VenueCapabilities): Pick<RiskConfig, 'haltOnFee' | 'minNotionalUsd'> {
  return { haltOnFee: caps.fee.kind === 'zero', minNotionalUsd: caps.size.minNotionalUsd ?? 0 };
}

/** Snap away binary float noise (0.1 * 3 = 0.30000000000000004) to 6 decimals. */
const clean = (x: number): number => Math.round(x * 1e6) / 1e6;

/** Round `p` (cents) onto a `tick` grid, clamped to [min, max] (both on the grid). */
export function roundToTick(p: number, tick: number, mode: 'down' | 'up' | 'nearest', min: number, max: number): number {
  if (!Number.isFinite(p)) return NaN;
  const k = clean(p / tick); // grid index, noise removed before floor/ceil
  const i = mode === 'down' ? Math.floor(k) : mode === 'up' ? Math.ceil(k) : Math.round(k);
  return Math.min(max, Math.max(min, clean(i * tick)));
}

/** True when `p` sits on the `tick` grid (to 1e-6). */
export const onGrid = (p: number, tick: number): boolean => Math.abs(p / tick - Math.round(p / tick)) < 1e-6;

/** A place action checked against the capability table only (venue rules, not risk). null = acceptable. */
export function checkPlace(caps: VenueCapabilities, a: Place): string | null {
  const { price, size, orders } = caps;
  if (!orders.tifs.includes(a.tif)) return `tif_unsupported:${a.tif}`;
  if (a.postOnly && orders.postOnly === 'none') return 'post_only_unsupported';
  if (a.postOnly && orders.postOnly === 'gtc-only' && a.tif !== 'GTC') return 'post_only_needs_gtc';
  if (a.expiresAt !== undefined && a.tif !== 'GTD') return 'expiry_without_gtd';
  if (!(a.price >= price.min - 1e-9 && a.price <= price.max + 1e-9)) return 'price_out_of_range';
  if (!onGrid(a.price, price.orderTick)) return 'price_off_tick';
  if (!(a.size > 0) || !onGrid(a.size, size.step)) return 'size_off_step';
  if (size.minShares !== null && a.size < size.minShares - 1e-9) return 'size_below_min';
  const notional = (a.price * a.size) / 100;
  if (size.minNotionalUsd !== null && notional < size.minNotionalUsd - 1e-9) return 'notional_below_min';
  if (size.maxNotionalUsd !== null && notional > size.maxNotionalUsd + 1e-9) return 'notional_above_max';
  return null;
}

/** The spec for connection `c` (exact match first, then the longest prefix), or undefined. */
export function connSpec(conns: readonly ConnSpec[], c: string): ConnSpec | undefined {
  const exact = conns.find((s) => s.match === 'exact' && s.name === c);
  if (exact) return exact;
  return conns.filter((s) => s.match === 'prefix' && c.startsWith(s.name)).sort((a, b) => b.name.length - a.name.length)[0];
}

const fin = (x: unknown): boolean => typeof x === 'number' && Number.isFinite(x);
const str = (x: unknown): boolean => typeof x === 'string' && x.length > 0;
const optStr = (x: unknown): boolean => x === undefined || typeof x === 'string';

/**
 * Structural check of one decoded Update: field types, prices inside (0, 100) cents, sizes >= 0, a known feed slot.
 * Returns null when valid, else the first problem. It does not judge meaning (a valid fill may still be someone else's).
 */
export function validateUpdate(u: Update): string | null {
  if (!fin(u.t)) return 'bad_time';
  const px = (p: unknown) => fin(p) && (p as number) > 0 && (p as number) < 100;
  switch (u.u) {
    case 'cycle': return str(u.cond) && str(u.up) && str(u.down) && u.up !== u.down && typeof u.series === 'string' && typeof u.sym === 'string' && fin(u.refAt) && fin(u.obsAt) && u.obsAt > u.refAt ? null : 'bad_cycle';
    case 'ref': return str(u.cond) && fin(u.ref) && u.ref > 0 ? null : 'bad_ref';
    case 'result': return str(u.cond) && (u.outcome === 'Up' || u.outcome === 'Down' || str(u.winner)) ? null : 'bad_result';
    case 'book': {
      if (!str(u.token) || typeof u.snap !== 'boolean' || !Array.isArray(u.bids) || !Array.isArray(u.asks)) return 'bad_book';
      for (const [p, s] of [...u.bids, ...u.asks]) if (!px(p) || !fin(s) || s < 0) return `bad_level:${p}x${s}`;
      return null;
    }
    case 'trade': return str(u.cond) && px(u.price) && fin(u.size) && u.size >= 0 ? null : 'bad_trade';
    case 'px': return str(u.sym) && fin(u.p) && u.p > 0 && fin(u.pt) ? null : 'bad_px';
    case 'bybit': return str(u.sym) && fin(u.b) && fin(u.a) && u.b > 0 && u.a >= u.b && (u.ts === undefined || fin(u.ts)) ? null : 'bad_lead_quote';
    case 'tick': return str(u.sym) ? null : 'bad_tick';
    case 'conn': return (SRC_SLOTS as readonly string[]).includes(u.src) && typeof u.up === 'boolean' ? null : 'bad_conn';
    case 'gap': return (SRC_SLOTS as readonly string[]).includes(u.src) && optStr(u.token) ? null : 'bad_gap';
    case 'ack': return str(u.cid) && str(u.oid) ? null : 'bad_ack';
    case 'hash': return str(u.cid) && str(u.hash) ? null : 'bad_hash';
    case 'accepted': return (str(u.cid) || str(u.oid)) && fin(u.remaining) && u.remaining >= 0 ? null : 'bad_accepted';
    case 'fill': return (str(u.cid) || str(u.oid)) && str(u.token) && (u.side === 'BUY' || u.side === 'SELL') && px(u.price) && fin(u.size) && u.size > 0 && fin(u.fee) && u.fee >= 0 ? null : 'bad_fill';
    case 'cancelled': return (str(u.cid) || str(u.oid)) && typeof u.reason === 'string' ? null : 'bad_cancelled';
    case 'rejected': return (str(u.cid) || str(u.oid)) && typeof u.reason === 'string' ? null : 'bad_rejected';
    case 'terminal': return str(u.cid) && str(u.status) ? null : 'bad_terminal';
    case 'resync': return Array.isArray(u.rows) && Array.isArray(u.scope) && fin(u.reqT) ? null : 'bad_resync';
    case 'ctl': return null;
    case 'sent': return null;
    case 'timer': return null;
    default: return `unknown_update:${(u as { u: string }).u}`;
  }
}
