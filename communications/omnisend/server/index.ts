export {
  OMNISEND_API_ORIGIN,
  OMNISEND_API_VERSION,
  OMNISEND_CONTACTS_ENDPOINT,
  OMNISEND_EVENTS_ENDPOINT,
  OmnisendTransportError,
  createOmnisendHttpClient,
} from "./client-contract.js";
export type {
  OmnisendClient,
  OmnisendConsentPatchInput,
  OmnisendEventPayload,
  OmnisendHttpClientOptions,
} from "./client-contract.js";

export {
  OMNISEND_PROVIDER_KIND,
  createOmnisendConsentPushPort,
  createOmnisendEcommerceEventsPort,
  omnisendStaticCapabilities,
  projectOmnisendStaticCapabilities,
} from "./adapter.js";
export type {
  CreateOmnisendConsentPushPortOptions,
  CreateOmnisendEcommerceEventsPortOptions,
  OmnisendStaticCapabilities,
} from "./adapter.js";

export {
  createOmnisendWebhookHandler,
  verifyOmnisendWebhookSignature,
} from "./webhook.js";
export type {
  OmnisendWebhookEvent,
  OmnisendWebhookHandlerOptions,
  OmnisendWebhookRequest,
  OmnisendWebhookResponse,
} from "./webhook.js";
