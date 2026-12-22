/**
 * Inert server entry point for the OpenLup Klarna Payments & Order Management API (v1) Provider Recipe.
 * Importing this file executes zero network I/O, reads zero environment
 * variables, and registers no routes or schedules (provider recipe contract).
 */

export {
  createKlarnaPaymentAdapter,
  klarnaPaymentCapabilities,
  projectKlarnaStaticCapabilities,
} from "./adapter.ts";
export type { KlarnaPaymentAdapterConfig } from "./adapter.ts";

export {
  KLARNA_API_ORIGINS,
  KLARNA_API_VERSION,
  KlarnaTransportError,
  assertSafeKlarnaId,
  assertValidKlarnaCredentials,
  createKlarnaHttpClient,
  isValidKlarnaCurrency,
  toSafeKlarnaDiagnosticCode,
} from "./client-contract.ts";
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
} from "./client-contract.ts";

export {
  createKlarnaWebhookVerifier,
  deriveKlarnaFailureHints,
  mapKlarnaRefusal,
  parseStrictKlarnaMoney,
} from "./webhook.ts";
export type { KlarnaWebhookVerifierConfig } from "./webhook.ts";
