/**
 * Inert server entry point for the OpenLup Square Payments API (REST v2) Provider Recipe.
 * Importing this file executes zero network I/O, reads zero environment
 * variables, and registers no routes or schedules (provider recipe contract).
 */

export {
  createSquarePaymentAdapter,
  projectSquareStaticCapabilities,
  squarePaymentCapabilities,
} from "./adapter.js";
export type { SquarePaymentAdapterConfig } from "./adapter.js";

export {
  SQUARE_API_ORIGINS,
  SQUARE_API_VERSION,
  SquareTransportError,
  assertSafeSquareId,
  assertValidSquareAccessToken,
  createSquareHttpClient,
  isSupportedIsoCurrency,
  toSafeSquareDiagnosticCode,
} from "./client-contract.js";
export type {
  SquareCardDetails,
  SquareClient,
  SquareCreatePaymentLinkRequest,
  SquareCreatePaymentRequest,
  SquareFetchLike,
  SquareHttpClientConfig,
  SquareMode,
  SquareMoney,
  SquarePaymentLinkResource,
  SquarePaymentResource,
  SquarePaymentStatus,
  SquareRefundStatus,
  SquareRequestOptions,
} from "./client-contract.js";

export {
  computeSquareWebhookSignature,
  createSquareWebhookVerifier,
  deriveSquareFailureHints,
  mapSquareRefusal,
  parseStrictSquareMoney,
  verifySquareWebhookSignature,
} from "./webhook.js";
export type { SquareWebhookVerifierConfig } from "./webhook.js";
