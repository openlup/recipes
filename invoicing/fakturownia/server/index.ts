export {
  FAKTUROWNIA_PROVIDER_REF,
  createFakturowniaInvoiceProvider,
  fakturowniaInvoiceCapabilities,
  projectFakturowniaStaticCapabilities,
  type FakturowniaInvoiceProviderOptions,
} from "./adapter.js";
export {
  FAKTUROWNIA_DEFAULT_PER_PAGE,
  FakturowniaTransportError,
  createFakturowniaHttpClient,
  minorToDecimalString,
  resolveFakturowniaOrigin,
  type FakturowniaCreateInvoicePayload,
  type FakturowniaFetchLike,
  type FakturowniaHttpClientOptions,
  type FakturowniaInvoiceClient,
  type FakturowniaInvoicePositionPayload,
  type FakturowniaInvoiceRecord,
  type FakturowniaTransportErrorKind,
} from "./client-contract.js";
