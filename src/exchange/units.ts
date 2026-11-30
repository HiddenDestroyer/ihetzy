// 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
// Units, ids and the integer arithmetic the venue uses. Everything on the wire is an integer:
// prices and sizes in micro units (1e-6 USDC / 1e-6 shares) as decimal strings, engine
// integers (`price_scale` / `size_scale`) on streams. Nothing here touches floats except the
// two explicit float bridges at the bottom (REST orderbook levels and Pyth prices).

export const MICRO = 1_000_000n;
export const MICRO_NUMBER = 1_000_000;

/** Minimum order notional the venue accepts: 0.10 USDC (100_000 micro). Max 100_000 USDC. */
export const MIN_ORDER_NOTIONAL_MICRO = 100_000n;
export const MAX_ORDER_NOTIONAL_MICRO = 100_000_000_000n;
/** Signed batch cap on both order routes. */
export const MAX_BATCH_ORDERS = 32;
/** GTD expiries closer than this are rejected (`order_expiration_too_soon`). */
export const MIN_GTD_LEAD_SECONDS = 30;

export const ZERO_BYTES32 = `0x${'00'.repeat(32)}` as const;
export const UINT256_MAX = (1n << 256n) - 1n;

export type Side = 'BUY' | 'SELL';
export type TimeInForce = 'GTC' | 'GTD' | 'FAK' | 'FOK';
export type OrderRoute = 'trade_v1' | 'order_v1';
export type Hex = `0x${string}`;

const DECIMAL = /^(0|[1-9][0-9]*)$/;
const SIGNED_DECIMAL = /^-?(0|[1-9][0-9]*)$/;
const HEX32 = /^0x[0-9a-fA-F]{64}$/;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

/** Token ids are decimal u256 strings; a few early Agara test markets used 0x-hex. */
export function tokenIdToBigInt(tokenId: string): bigint {
  const s = tokenId.trim();
  const value = /^0x[0-9a-f]+$/i.test(s) ? BigInt(s) : DECIMAL.test(s) ? BigInt(s) : null;
  if (value === null || value > UINT256_MAX) throw new RangeError(`invalid token id: ${tokenId}`);
  return value;
}

/** Strict parse of a non-negative decimal micro string (as the REST API returns them). */
export function parseMicro(value: unknown, field = 'value'): bigint {
  if (typeof value === 'string' && DECIMAL.test(value)) return BigInt(value);
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  throw new TypeError(`${field} must be a non-negative integer micro amount, got ${JSON.stringify(value)}`);
}

/** Like parseMicro but allows a leading minus (P&L, unrealized values). */
export function parseSignedMicro(value: unknown, field = 'value'): bigint {
  if (typeof value === 'string' && SIGNED_DECIMAL.test(value)) return BigInt(value);
  if (typeof value === 'number' && Number.isSafeInteger(value)) return BigInt(value);
  throw new TypeError(`${field} must be an integer micro amount, got ${JSON.stringify(value)}`);
}

export function parseOptionalMicro(value: unknown, field = 'value'): bigint | null {
  return value === null || value === undefined ? null : parseSignedMicro(value, field);
}

export function isBytes32(value: unknown): value is Hex {
  return typeof value === 'string' && HEX32.test(value);
}

export function isAddressLike(value: unknown): value is Hex {
  return typeof value === 'string' && ADDRESS.test(value);
}

/** floor(price * shares / 1e6): the collateral leg of a LIMIT order, exactly as the SDK. */
export function collateralMicro(priceMicro: bigint, sharesMicro: bigint): bigint {
  return (priceMicro * sharesMicro) / MICRO;
}

/** maker/taker amounts of the signed envelope. BUY offers USDC for shares; SELL the reverse. */
export function orderAmounts(side: Side, priceMicro: bigint, sharesMicro: bigint): { makerAmount: bigint; takerAmount: bigint } {
  const collateral = collateralMicro(priceMicro, sharesMicro);
  return side === 'BUY'
    ? { makerAmount: collateral, takerAmount: sharesMicro }
    : { makerAmount: sharesMicro, takerAmount: collateral };
}

/** Price in the YES book that is equivalent to `priceMicro` in the NO book (and vice versa). */
export function complementPriceMicro(priceMicro: bigint): bigint {
  return MICRO - priceMicro;
}

// ── engine integer units (markets' engine_config, stream frames) ─────────────────────────

export interface EngineConfig {
  tickSize: number; // in price_scale units
  priceScale: number; // price units per 1 USDC
  sizeScale: number; // size units per 1 share
  minPrice: number; // price_scale units, inclusive
  maxPrice: number; // price_scale units, inclusive
}

/** Engine price units -> micro. Exact only when priceScale divides 1e6 * units (true on AGARA). */
export function engineToMicroPrice(units: number | bigint, priceScale: number | bigint): bigint {
  const n = BigInt(units) * MICRO;
  const d = BigInt(priceScale);
  if (n % d !== 0n) throw new RangeError(`price ${units}/${priceScale} is not representable in micro`);
  return n / d;
}

export function microToEnginePrice(priceMicro: bigint, priceScale: number | bigint): bigint {
  return (priceMicro * BigInt(priceScale)) / MICRO; // floor
}

export function engineToMicroSize(units: number | bigint, sizeScale: number | bigint): bigint {
  const n = BigInt(units) * MICRO;
  const d = BigInt(sizeScale);
  if (n % d !== 0n) throw new RangeError(`size ${units}/${sizeScale} is not representable in micro`);
  return n / d;
}

export type PriceCheck = 'ok' | 'out_of_range' | 'off_tick';

/** Venue preflight on an engine price: within [minPrice, maxPrice] and on the tick grid. */
export function checkEnginePrice(units: number, cfg: EngineConfig): PriceCheck {
  if (!Number.isInteger(units) || units < cfg.minPrice || units > cfg.maxPrice) return 'out_of_range';
  return units % cfg.tickSize === 0 ? 'ok' : 'off_tick';
}

/** Round a micro price onto the tick grid. `down` for bids, `up` for asks. */
export function roundPriceMicroToTick(priceMicro: bigint, cfg: EngineConfig, mode: 'down' | 'up'): bigint {
  const tickMicro = engineToMicroPrice(cfg.tickSize, cfg.priceScale);
  const q = priceMicro / tickMicro;
  const r = priceMicro % tickMicro;
  return (mode === 'up' && r !== 0n ? q + 1n : q) * tickMicro;
}

/** Notional (floor collateral) clears the venue minimum of 0.10 USDC. */
export function meetsMinNotional(priceMicro: bigint, sharesMicro: bigint): boolean {
  return collateralMicro(priceMicro, sharesMicro) >= MIN_ORDER_NOTIONAL_MICRO;
}

/** Smallest share size (micro, whole-share-unit aligned to `stepMicro`) that clears min notional. */
export function minSharesForNotional(priceMicro: bigint, stepMicro = 1n): bigint {
  if (priceMicro <= 0n) throw new RangeError('price must be > 0');
  let shares = (MIN_ORDER_NOTIONAL_MICRO * MICRO + priceMicro - 1n) / priceMicro; // ceil
  if (shares % stepMicro !== 0n) shares += stepMicro - (shares % stepMicro);
  while (!meetsMinNotional(priceMicro, shares)) shares += stepMicro;
  return shares;
}

// ── float bridges (the only two places a float enters) ───────────────────────────────────

/** REST `/trade/v1/orderbook/{token}` levels are JSON doubles (dollars, shares). */
export function floatToMicro(value: number): bigint {
  if (!Number.isFinite(value) || value < 0) throw new RangeError(`invalid level value ${value}`);
  return BigInt(Math.round(value * MICRO_NUMBER));
}

export function microToNumber(value: bigint): number {
  return Number(value) / MICRO_NUMBER;
}
