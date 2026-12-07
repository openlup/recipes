/**
 * Inert server entry point for the OpenLup Braintree GraphQL API Provider Recipe.
 * Importing this file executes zero network I/O, reads zero environment
 * variables, and registers no routes or schedules (provider recipe contract).
 */

export {
  braintreePaymentCapabilities,
  createBraintreePaymentAdapter,
  projectBraintreeStaticCapabilities,
} from "./adapter.js";
export type { BraintreePaymentAdapterConfig } from "./adapter.js";

export {
  BRAINTREE_API_ORIGINS,
  BRAINTREE_API_VERSION,
  BraintreeTransportError,
  assertSafeBraintreeId,
  assertValidBraintreeCredentials,
  braintreeAmountToMinor,
  createBraintreeHttpClient,
  minorToBraintreeAmount,
  resolveBraintreeCurrencyExponent,
  toSafeBraintreeDiagnosticCode,
} from "./client-contract.js";
export type {
  BraintreeCaptureTransactionRequest,
  BraintreeChargePaymentMethodRequest,
  BraintreeChargeUsBankAccountRequest,
  BraintreeClient,
  BraintreeClientTokenResource,
  BraintreeCreateClientTokenRequest,
  BraintreeCredentials,
  BraintreeDisputeNode,
  BraintreeFetchLike,
  BraintreeHttpClientConfig,
  BraintreeMode,
  BraintreeMoney,
  BraintreeRefundNode,
  BraintreeRefundTransactionRequest,
  BraintreeRequestOptions,
  BraintreeTransactionResource,
  BraintreeTransactionStatus,
} from "./client-contract.js";

export {
  createBraintreeWebhookVerifier,
  deriveBraintreeFailureHints,
  mapBraintreeRefusal,
  parseStrictBraintreeMoney,
} from "./webhook.js";
export type { BraintreeWebhookVerifierConfig } from "./webhook.js";