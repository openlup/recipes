/**
 * Inert server entry point for the OpenLup Mollie Payments API v2 Provider Recipe.
 * Importing this file executes zero network I/O, reads zero environment
 * variables, and registers no routes or schedules (provider recipe contract).
 */

export {
  createMolliePaymentAdapter,
  molliePaymentCapabilities,
  projectMollieStaticCapabilities,
} from "./adapter.ts";
export type { MolliePaymentAdapterConfig } from "./adapter.ts";

export {
  MOLLIE_API_ORIGIN,
  MollieTransportError,
  assertMollieKeyMatchesMode,
  assertSafeMolliePaymentId,
  createMollieHttpClient,
  majorStringToMinor,
  minorToMajorString,
  resolveCurrencyExponent,
  toSafeDiagnosticCode,
} from "./client-contract.ts";
export type {
  MollieAmount,
  MollieClient,
  MollieCreatePaymentRequest,
  MollieCreateRefundRequest,
  MollieFetchLike,
  MollieHttpClientConfig,
  MolliePaymentLinks,
  MolliePaymentResource,
  MolliePaymentStatus,
  MollieRefundResource,
  MollieRequestOptions,
  MollieSequenceType,
} from "./client-contract.ts";

export {
  createMollieWebhookVerifier,
  deriveMollieFailureHints,
  mapMollieRefusal,
  parseStrictMollieMoney,
} from "./webhook.ts";
export type { MollieWebhookVerifierConfig } from "./webhook.ts";
