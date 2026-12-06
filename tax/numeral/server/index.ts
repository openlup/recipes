/**
 * Inert server entry point for the OpenLup Numeral US Sales Tax (REST v1) Provider Recipe.
 * Importing this file executes zero network I/O, reads zero environment
 * variables, and registers no routes or schedules (provider recipe contract).
 */

export {
  DEFAULT_NUMERAL_CALCULATION_LIFETIME_MS,
  NUMERAL_ADAPTER_NAME,
  NUMERAL_ADAPTER_VERSION,
  createNumeralTaxAdapter,
  numeralStaticTaxCapabilities,
  projectNumeralTaxStaticCapabilities,
  type CreateNumeralTaxAdapterOptions,
  type NumeralFeeBinding,
  type NumeralJurisdictionBinding,
  type NumeralMarketPack,
  type NumeralRegistrationRecord,
  type NumeralStaticTaxCapabilities,
} from "./adapter.js";

export {
  NUMERAL_API_VERSION,
  NUMERAL_ORIGINS,
  NumeralTransportError,
  assertSafeNumeralPathSegment,
  createNumeralHttpClient,
  resolvePinnedNumeralOrigin,
  type NumeralCalculationRequest,
  type NumeralCalculationResponse,
  type NumeralClient,
  type NumeralCommitTransactionRequest,
  type NumeralEnvironment,
  type NumeralFetchLike,
  type NumeralHttpClientOptions,
  type NumeralJurisdictionTax,
  type NumeralLineItemInput,
  type NumeralLineItemResponse,
  type NumeralRefundRequest,
  type NumeralTransactionResponse,
  type NumeralUsAddress,
} from "./client-contract.js";

export {
  buildNumeralCommitReference,
  buildNumeralReversalReference,
  computeEvidenceDigest,
  computeFiscalDigest,
  computeResolutionDigest,
  fractionalRateToPercentString,
  getCurrencyExponent,
  taxTaggedDigest,
} from "./digests.js";