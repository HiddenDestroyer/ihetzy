// EIP-712 order signing, byte-compatible with agara_sdk/signing.py (proved by test/exchange/vectors.json).
//
// Domain ("Agara CTF Exchange", "1", chainId, verifyingContract = exchange). Nine-field Order with no
// signer / signatureType. `maker` is the DEPOSIT WALLET (the AgaraAccount that holds cash and
// shares); the signature is made by the holder's EOA key over the EIP-712 digest and verified
// on-chain through the deposit wallet's ERC-1271 `isValidSignature` (flat ecrecover == holder).
// So: signer address != maker address, and that is correct.

import { hashTypedData } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import type { PrivateKeyAccount } from 'viem/accounts';
import {
  MICRO,
  MIN_GTD_LEAD_SECONDS,
  UINT256_MAX,
  ZERO_BYTES32,
  isAddressLike,
  orderAmounts,
  tokenIdToBigInt,
} from './units.ts';
import type { Hex, OrderRoute, Side, TimeInForce } from './units.ts';

export const DOMAIN_NAME = 'Agara CTF Exchange';
export const DOMAIN_VERSION = '1';
export const SIDE_BUY = 0;
export const SIDE_SELL = 1;

export const ORDER_TYPES = {
  Order: [
    { name: 'salt', type: 'uint256' },
    { name: 'maker', type: 'address' },
    { name: 'tokenId', type: 'uint256' },
    { name: 'makerAmount', type: 'uint256' },
    { name: 'takerAmount', type: 'uint256' },
    { name: 'side', type: 'uint8' },
    { name: 'timestamp', type: 'uint256' },
    { name: 'metadata', type: 'bytes32' },
    { name: 'builder', type: 'bytes32' },
  ],
} as const;

export interface EngineDomain {
  chainId: number;
  exchangeContract: Hex;
}

export interface OrderMessage {
  salt: bigint;
  maker: Hex;
  tokenId: bigint;
  makerAmount: bigint;
  takerAmount: bigint;
  side: number;
  timestamp: bigint;
  metadata: Hex;
  builder: Hex;
}

export interface SignedOrder {
  orderHash: Hex; // EIP-712 digest; the venue's order identity and dedup key
  signature: Hex; // 65-byte r||s||v, v in {27,28}
  salt: bigint;
  maker: Hex; // deposit wallet, spelled exactly as configured
  tokenId: bigint;
  makerAmount: bigint;
  takerAmount: bigint;
  side: number;
  timestamp: bigint;
  metadata: Hex;
  builder: Hex;
}

/** A signed order plus the per-order request fields; one element of a (batch) placement. */
export interface SignedOrderEntry {
  signed: SignedOrder;
  tokenId: string; // human/router token id string (decimal or 0x-hex), echoed as `token_id`
  side: Side;
  priceMicro: bigint;
  sharesMicro: bigint;
  timeInForce: TimeInForce;
  postOnly: boolean;
  expirationUnixSeconds: number | null;
}

export interface LimitOrderParams {
  tokenId: string;
  side: Side;
  priceMicro: bigint;
  sharesMicro: bigint;
  salt?: bigint;
  timestamp: bigint;
}

export function orderDigest(domain: EngineDomain, message: OrderMessage): Hex {
  return hashTypedData({
    domain: { name: DOMAIN_NAME, version: DOMAIN_VERSION, chainId: domain.chainId, verifyingContract: domain.exchangeContract },
    types: ORDER_TYPES,
    primaryType: 'Order',
    message,
  });
}

/** Random u128 salt, the SDK default (uuid4().int & (2^128-1)); never zero. */
export function randomSalt(): bigint {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  let salt = 0n;
  for (const b of bytes) salt = (salt << 8n) | BigInt(b);
  return salt === 0n ? 1n : salt;
}

export interface TimestampOptions {
  /** Unix seconds "now". */
  nowSeconds: number;
  /**
   * GTD rule on /order/v1. `now` (default) = current prod behaviour.
   * `expiry` = the documented rule (timestamp == expiration_unix_seconds), which prod enforced for a short
   * period and a sandbox deployment may still use. See docs/AGARA.md.
   */
  gtdRule?: 'now' | 'expiry';
}

/**
 * The signed `timestamp` value for a route:
 *  - trade_v1: 0 (legacy; what the prod router path signs). Observed: sandbox /trade/v1 rejects 0.
 *  - order_v1: current Unix seconds; the service admits now-65min <= ts <= now+5min and re-checks on
 *    every resend, so an envelope older than ~60 min must be re-signed (new hash), never resent.
 */
export function signedTimestamp(route: OrderRoute, tif: TimeInForce, expiration: number | null, opts: TimestampOptions): bigint {
  if (route === 'trade_v1') return 0n;
  if (tif === 'GTD' && opts.gtdRule === 'expiry') {
    if (expiration === null) throw new Error('GTD requires expirationUnixSeconds');
    return BigInt(expiration);
  }
  return BigInt(Math.floor(opts.nowSeconds));
}

export interface OrderSignerConfig {
  privateKey: Hex; // holder EOA key (AGARA_PRIVATE_KEY)
  depositWallet: Hex; // maker on the envelope (AgaraAccount)
  domain: EngineDomain;
}

export class OrderSigner {
  readonly domain: EngineDomain;
  readonly depositWallet: Hex;
  readonly #account: PrivateKeyAccount;

  constructor(cfg: OrderSignerConfig) {
    if (!isAddressLike(cfg.depositWallet)) throw new Error('depositWallet must be a 0x address');
    if (!isAddressLike(cfg.domain.exchangeContract)) throw new Error('exchangeContract must be a 0x address');
    this.domain = cfg.domain;
    this.depositWallet = cfg.depositWallet;
    this.#account = privateKeyToAccount(cfg.privateKey);
  }

  /** EOA that signs (not the maker). Safe to log. */
  get signerAddress(): Hex {
    return this.#account.address;
  }

  /** Sign a LIMIT order. Mirrors sign_limit_order's validation and amount rules exactly. */
  async signLimitOrder(p: LimitOrderParams): Promise<SignedOrder> {
    if (p.side !== 'BUY' && p.side !== 'SELL') throw new Error("side must be 'BUY' or 'SELL'");
    if (p.priceMicro <= 0n || p.priceMicro >= MICRO) throw new RangeError('priceMicro must be in (0, 1_000_000)');
    if (p.sharesMicro <= 0n) throw new RangeError('sharesMicro must be > 0');
    if (p.timestamp < 0n || p.timestamp > UINT256_MAX) throw new RangeError('timestamp must be a uint256');
    const { makerAmount, takerAmount } = orderAmounts(p.side, p.priceMicro, p.sharesMicro);
    if ((p.side === 'BUY' ? makerAmount : takerAmount) <= 0n) throw new RangeError('collateral rounds to zero — order too small');
    const salt = p.salt ?? randomSalt();
    if (salt < 0n || salt > UINT256_MAX) throw new RangeError('salt must be a uint256');
    const message: OrderMessage = {
      salt,
      maker: this.depositWallet,
      tokenId: tokenIdToBigInt(p.tokenId),
      makerAmount,
      takerAmount,
      side: p.side === 'BUY' ? SIDE_BUY : SIDE_SELL,
      timestamp: p.timestamp,
      metadata: ZERO_BYTES32,
      builder: ZERO_BYTES32,
    };
    const typed = {
      domain: { name: DOMAIN_NAME, version: DOMAIN_VERSION, chainId: this.domain.chainId, verifyingContract: this.domain.exchangeContract },
      types: ORDER_TYPES,
      primaryType: 'Order' as const,
      message,
    };
    const orderHash = hashTypedData(typed);
    const signature = await this.#account.signTypedData(typed);
    return { orderHash, signature, ...message };
  }

  /** Sign and wrap as a placement entry, applying the route's timestamp rule. */
  async signEntry(
    p: Omit<LimitOrderParams, 'timestamp'> & {
      timeInForce: TimeInForce;
      postOnly: boolean;
      expirationUnixSeconds?: number | null;
      route: OrderRoute;
      nowSeconds?: number;
      gtdRule?: 'now' | 'expiry';
    },
  ): Promise<SignedOrderEntry> {
    const expiration = p.expirationUnixSeconds ?? null;
    const now = p.nowSeconds ?? Math.floor(Date.now() / 1000);
    validateTif(p.timeInForce, p.postOnly, expiration, now);
    const timestamp = signedTimestamp(p.route, p.timeInForce, expiration, { nowSeconds: now, gtdRule: p.gtdRule });
    const signed = await this.signLimitOrder({ ...p, timestamp });
    return {
      signed,
      tokenId: p.tokenId,
      side: p.side,
      priceMicro: p.priceMicro,
      sharesMicro: p.sharesMicro,
      timeInForce: p.timeInForce,
      postOnly: p.postOnly,
      expirationUnixSeconds: expiration,
    };
  }
}

function validateTif(tif: TimeInForce, postOnly: boolean, expiration: number | null, now: number): void {
  if (postOnly && tif !== 'GTC' && tif !== 'GTD') throw new Error('post_only is only valid with GTC/GTD');
  if (tif === 'GTD') {
    if (expiration === null || !Number.isInteger(expiration)) throw new Error('GTD requires integer expirationUnixSeconds');
    if (expiration < now + MIN_GTD_LEAD_SECONDS) throw new Error(`GTD expiry needs >= ${MIN_GTD_LEAD_SECONDS}s lead`);
  } else if (expiration !== null) {
    throw new Error('expirationUnixSeconds is only valid with GTD');
  }
}

/**
 * JSON body for one signed order, identical (fields, order, string/number encoding) to
 * SignedOrder.to_request_body in the Python SDK. Same shape on /trade/v1 and /order/v1.
 */
export function orderRequestBody(e: SignedOrderEntry): Record<string, unknown> {
  const s = e.signed;
  const body: Record<string, unknown> = {
    token_id: e.tokenId,
    side: e.side,
    type: 'LIMIT',
    time_in_force: e.timeInForce,
    price_micro: e.priceMicro.toString(),
    shares_micro: e.sharesMicro.toString(),
    post_only: e.postOnly,
    order_hash: s.orderHash,
    signature: s.signature,
    salt: s.salt.toString(),
    maker: s.maker,
    chain_token_id: s.tokenId.toString(),
    maker_amount: s.makerAmount.toString(),
    taker_amount: s.takerAmount.toString(),
    side_u8: s.side,
    timestamp: s.timestamp.toString(),
    metadata: s.metadata,
    builder: s.builder,
  };
  if (e.expirationUnixSeconds !== null) body.expiration_unix_seconds = e.expirationUnixSeconds;
  return body;
}

/** Can this exact envelope still be resent to /order/v1 (same hash) — the resend window. */
export function isResendable(e: SignedOrderEntry, nowSeconds: number): boolean {
  const ts = Number(e.signed.timestamp);
  if (e.timeInForce === 'GTD' && !(e.expirationUnixSeconds !== null && e.expirationUnixSeconds >= nowSeconds + 35)) return false;
  return ts > 0 && nowSeconds - 3600 <= ts && ts <= nowSeconds + 240;
}
