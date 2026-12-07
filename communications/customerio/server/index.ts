export {
  CUSTOMERIO_API_VERSION,
  CUSTOMERIO_APP_API_ORIGIN,
  CUSTOMERIO_TRACK_EU_ORIGIN,
  CUSTOMERIO_TRACK_US_ORIGIN,
  CustomerIoTransportError,
  createCustomerIoHttpClient,
  resolveCustomerIoTrackOrigin,
} from "./client-contract.js";
export type {
  CustomerIoClient,
  CustomerIoHttpClientOptions,
  CustomerIoRegion,
  CustomerIoTrackEntityPayload,
} from "./client-contract.js";

export {
  CUSTOMERIO_PROVIDER_KIND,
  createCustomerIoConsentPushPort,
  createCustomerIoEcommerceEventsPort,
  customerIoStaticCapabilities,
  projectCustomerIoStaticCapabilities,
} from "./adapter.js";
export type {
  CreateCustomerIoConsentPushPortOptions,
  CreateCustomerIoEcommerceEventsPortOptions,
  CustomerIoStaticCapabilities,
} from "./adapter.js";

export {
  createCustomerIoWebhookHandler,
  verifyCustomerIoWebhookSignature,
} from "./webhook.js";
export type {
  CustomerIoWebhookEvent,
  CustomerIoWebhookHandlerOptions,
  CustomerIoWebhookRequest,
  CustomerIoWebhookResponse,
} from "./webhook.js";
