export {
  CUSTOMERIO_API_VERSION,
  CUSTOMERIO_APP_API_ORIGIN,
  CUSTOMERIO_TRACK_EU_ORIGIN,
  CUSTOMERIO_TRACK_US_ORIGIN,
  CustomerIoTransportError,
  createCustomerIoHttpClient,
  resolveCustomerIoTrackOrigin,
} from "./client-contract.ts";
export type {
  CustomerIoClient,
  CustomerIoHttpClientOptions,
  CustomerIoRegion,
  CustomerIoTrackEntityPayload,
} from "./client-contract.ts";

export {
  CUSTOMERIO_PROVIDER_KIND,
  createCustomerIoConsentPushPort,
  createCustomerIoEcommerceEventsPort,
  customerIoStaticCapabilities,
  projectCustomerIoStaticCapabilities,
} from "./adapter.ts";
export type {
  CreateCustomerIoConsentPushPortOptions,
  CreateCustomerIoEcommerceEventsPortOptions,
  CustomerIoStaticCapabilities,
} from "./adapter.ts";

export {
  createCustomerIoWebhookHandler,
  verifyCustomerIoWebhookSignature,
} from "./webhook.ts";
export type {
  CustomerIoWebhookEvent,
  CustomerIoWebhookHandlerOptions,
  CustomerIoWebhookRequest,
  CustomerIoWebhookResponse,
} from "./webhook.ts";
