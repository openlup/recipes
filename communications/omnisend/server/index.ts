export {
  OMNISEND_API_ORIGIN,
  OMNISEND_API_VERSION,
  OMNISEND_CONTACTS_ENDPOINT,
  OMNISEND_EVENTS_ENDPOINT,
  OmnisendTransportError,
  createOmnisendHttpClient,
} from "./client-contract.ts";
export type {
  OmnisendClient,
  OmnisendConsentPatchInput,
  OmnisendEventPayload,
  OmnisendHttpClientOptions,
} from "./client-contract.ts";

export {
  OMNISEND_PROVIDER_KIND,
  createOmnisendConsentPushPort,
  createOmnisendEcommerceEventsPort,
  omnisendStaticCapabilities,
  projectOmnisendStaticCapabilities,
} from "./adapter.ts";
export type {
  CreateOmnisendConsentPushPortOptions,
  CreateOmnisendEcommerceEventsPortOptions,
  OmnisendStaticCapabilities,
} from "./adapter.ts";

export {
  createOmnisendWebhookHandler,
  verifyOmnisendWebhookSignature,
} from "./webhook.ts";
export type {
  OmnisendWebhookEvent,
  OmnisendWebhookHandlerOptions,
  OmnisendWebhookRequest,
  OmnisendWebhookResponse,
} from "./webhook.ts";
