/**
 * Inert server entry point for the OpenLup Klarna Payments & Order Management API (v1) Provider Recipe.
 * Importing this file executes zero network I/O, reads zero environment
 * variables, and registers no routes or schedules (provider recipe contract).
 */

export {
  createKlarnaPaymentAdapter,
  klarnaPaymentCapabilities,
  projectKlarnaStaticCapabilities,
} from "./adapter.js";
export type { KlarnaPaymentAdapterConfig } from "./adapter.js";

export {
  KLARNA_API_ORIGINS,
  KLARNA_API_VERSION,
  KlarnaTransportError,
  assertSafeKlarnaId,
  assertValidKlarnaCredentials,
  createKlarnaHttpClient,
  isValidKlarnaCurrency,
  toSafeKlarnaDiagnosticCode,
} from "./client-contract.js";
export type {
  KlarnaCaptureOrderRequest,
  KlarnaCaptureOrderResponse,
  KlarnaCaptureResource,
  KlarnaClient,
  KlarnaCreateSessionRequest,
  KlarnaCreateTokenOrderRequest,
  KlarnaCredentials,
  KlarnaFetchLike,
  KlarnaFraudStatus,
  KlarnaHttpClientConfig,
  KlarnaMode,
  KlarnaOrderResource,
  KlarnaOrderStatus,
  KlarnaRefundOrderRequest,
  KlarnaRefundOrderResponse,
  KlarnaRefundResource,
  KlarnaRegion,
  KlarnaRequestOptions,
  KlarnaSessionResource,
  KlarnaTokenOrderResource,
} from "./client-contract.js";

export {
  createKlarnaWebhookVerifier,
  deriveKlarnaFailureHints,
  mapKlarnaRefusal,
  parseStrictKlarnaMoney,
} from "./webhook.js";
export type { KlarnaWebhookVerifierConfig } from "./webhook.js";
