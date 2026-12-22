/**
 * Inert server entry point for the OpenLup PayPal Orders API v2 Provider Recipe.
 * Importing this file executes zero network I/O, reads zero environment
 * variables, and registers no routes or schedules (provider recipe contract).
 */

export {
  createPayPalPaymentAdapter,
  paypalPaymentCapabilities,
  projectPayPalStaticCapabilities,
} from "./adapter.ts";
export type { PayPalPaymentAdapterConfig } from "./adapter.ts";

export {
  assertPayPalCredentials,
  assertSafePayPalOrderId,
  createPayPalHttpClient,
  majorStringToMinor,
  minorToMajorString,
  PAYPAL_API_ORIGINS,
  PayPalTransportError,
  resolveCurrencyExponent,
  toSafeDiagnosticCode,
} from "./client-contract.ts";
export type {
  PayPalAmount,
  PayPalCaptureResource,
  PayPalCaptureStatus,
  PayPalClient,
  PayPalCreateOrderRequest,
  PayPalCredentials,
  PayPalFetchLike,
  PayPalHttpClientConfig,
  PayPalLink,
  PayPalMode,
  PayPalOrderResource,
  PayPalOrderStatus,
  PayPalPurchaseUnit,
  PayPalRefundResource,
  PayPalRefundStatus,
  PayPalRequestOptions,
  PayPalWebhookSignatureVerificationRequest,
  PayPalWebhookSignatureVerificationResponse,
} from "./client-contract.ts";

export {
  createPayPalWebhookVerifier,
  derivePayPalFailureHints,
  mapPayPalRefusal,
  parseStrictPayPalMoney,
} from "./webhook.ts";
export type { PayPalWebhookVerifierConfig } from "./webhook.ts";
