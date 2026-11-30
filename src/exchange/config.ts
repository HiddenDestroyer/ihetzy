// 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
// Venue constants (public, not secret) and credential loading from the environment.

import type { EngineDomain } from './signing.ts';
import type { Hex, OrderRoute } from './units.ts';
import { isAddressLike } from './units.ts';

export type VenueName = 'prod' | 'sandbox';

export interface Venue {
  name: VenueName;
  baseUrl: string; // trade API (/trade/v1, /order/v1, WS streams)
  apiUrl: string; // public catalog + Pyth relay (/api/v1)
  domain: EngineDomain; // EIP-712 verifying exchange + chain
  defaultOrderRoute: OrderRoute;
}

export const VENUES: Record<VenueName, Venue> = {
  prod: {
    name: 'prod',
    baseUrl: 'https://app.agara.xyz',
    apiUrl: 'https://app.agara.xyz',
    domain: { chainId: 8453, exchangeContract: '0xD06f3fA925D35077A11dB42c6614D684f10B2aD6' }, // Base mainnet
    defaultOrderRoute: 'order_v1', // prod order writes go through /order/v1
  },
  sandbox: {
    name: 'sandbox',
    baseUrl: 'https://app.sandbox.agara.xyz',
    apiUrl: 'https://app.sandbox.agara.xyz',
    // Base Sepolia.
    domain: { chainId: 84532, exchangeContract: '0x933740F87931741dEB8944E177C21b8F497dcDAd' },
    defaultOrderRoute: 'order_v1',
  },
};

export interface ExchangeCredentials {
  pat: string; // AGARA_PAT, agt_…
  privateKey: Hex; // AGARA_PRIVATE_KEY, holder EOA
  depositWallet: Hex; // AGARA_DEPOSIT_WALLET, maker on the envelope
}

export interface ExchangeEnv extends ExchangeCredentials {
  venue: Venue;
  orderRoute: OrderRoute;
}

/**
 * Read the exchange environment. Names only ever leave this function; values are never logged.
 *   AGARA_VENUE        prod | sandbox                (default sandbox)
 *   AGARA_ORDER_ROUTE  order_v1 | trade_v1           (default: venue default)
 *   AGARA_PAT          personal access token agt_…   (required)
 *   AGARA_PRIVATE_KEY  0x + 64 hex EOA key           (required for placing)
 *   AGARA_DEPOSIT_WALLET 0x address of the AgaraAccount (required for placing)
 */
export function loadExchangeEnv(env: Record<string, string | undefined> = process.env): ExchangeEnv {
  const venueName = (env.AGARA_VENUE ?? 'sandbox') as VenueName;
  const venue = VENUES[venueName];
  if (!venue) throw new Error('AGARA_VENUE must be "prod" or "sandbox"');
  const orderRoute = (env.AGARA_ORDER_ROUTE ?? venue.defaultOrderRoute) as OrderRoute;
  if (orderRoute !== 'order_v1' && orderRoute !== 'trade_v1') throw new Error('AGARA_ORDER_ROUTE must be "order_v1" or "trade_v1"');
  const pat = env.AGARA_PAT ?? '';
  if (!pat.startsWith('agt_')) throw new Error('AGARA_PAT missing or not an agt_ token');
  const privateKey = (env.AGARA_PRIVATE_KEY ?? '') as Hex;
  if (!/^0x[0-9a-fA-F]{64}$/.test(privateKey)) throw new Error('AGARA_PRIVATE_KEY missing or malformed');
  const depositWallet = (env.AGARA_DEPOSIT_WALLET ?? '') as Hex;
  if (!isAddressLike(depositWallet)) throw new Error('AGARA_DEPOSIT_WALLET missing or malformed');
  return { venue, orderRoute, pat, privateKey, depositWallet };
}
