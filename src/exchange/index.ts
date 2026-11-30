// 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
// Public surface of the AGARA exchange layer.

export * from './units.ts';
export {
  DOMAIN_NAME,
  DOMAIN_VERSION,
  ORDER_TYPES,
  OrderSigner,
  isResendable,
  orderDigest,
  orderRequestBody,
  randomSalt,
  signedTimestamp,
} from './signing.ts';
export type { EngineDomain, LimitOrderParams, OrderMessage, OrderSignerConfig, SignedOrder, SignedOrderEntry, TimestampOptions } from './signing.ts';
export {
  AgaraError,
  INTERNAL_FAILURE,
  RETRYABLE_PROBLEM_CODES,
  errorFromResponse,
  normalizeResponseContracts,
  parseProblemDetails,
  parsePublicFailure,
  parseRecovery,
  parseRetryAfter,
  recoveryIsRetryable,
} from './errors.ts';
export type { ErrorKind, ProblemDetails, PublicFailure, Recovery } from './errors.ts';
export { AgaraRestClient, DEFAULT_RETRY_POLICY, backoffMs, foundResult, parseOpenOrder, parseOrderbook, parsePosition } from './rest.ts';
export type {
  BatchPlacementResponse,
  BookLevel,
  CancelAllResult,
  CancelResult,
  CashSummary,
  OpenOrder,
  Orderbook,
  Page,
  PlacementOutcome,
  PlacementResult,
  Position,
  RestConfig,
  RetryPolicy,
} from './rest.ts';
export { eventEnds, parseLpTerms, parseMarket, parseRealizedCheckpoint, parseResolution } from './markets.ts';
export type { LpMarketTerms, LpTerms, MarketInfo, MarketResolution, RealizedCheckpoint } from './markets.ts';
export { decodeFrame, isAccountEvent, parseJsonLossless } from './frames.ts';
export type { AccountEvent, ControlFrame, Frame, Level, MarketFrame } from './frames.ts';
export { AgaraStream, MAX_SUBSCRIPTIONS_PER_CONNECTION, channels, wsUrl } from './stream.ts';
export type { Channel, Endpoint, StreamGap, StreamOptions } from './stream.ts';
export { PythPriceStream, parsePythPayload } from './prices.ts';
export type { PricePoint, PriceStreamOptions } from './prices.ts';
export { VENUES, loadExchangeEnv } from './config.ts';
export type { ExchangeEnv, Venue, VenueName } from './config.ts';
