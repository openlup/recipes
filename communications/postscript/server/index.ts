export {
  POSTSCRIPT_API_ORIGIN,
  POSTSCRIPT_API_VERSION,
  POSTSCRIPT_MESSAGES_ENDPOINT,
  POSTSCRIPT_SUBSCRIBERS_ENDPOINT,
  POSTSCRIPT_UNSUBSCRIBE_ENDPOINT,
  PostscriptTransportError,
  createPostscriptHttpClient,
} from "./client-contract.js";
export type {
  PostscriptClient,
  PostscriptConsentMutationInput,
  PostscriptHttpClientOptions,
  PostscriptSendMessageInput,
  PostscriptSendMessageResponse,
} from "./client-contract.js";

export {
  POSTSCRIPT_PROVIDER_KIND,
  POSTSCRIPT_SMS_CAPABILITIES,
  createPostscriptConsentPushPort,
  createPostscriptSmsTransport,
  postscriptStaticCapabilities,
  projectPostscriptStaticCapabilities,
} from "./adapter.js";
export type {
  CreatePostscriptConsentPushPortOptions,
  CreatePostscriptSmsTransportOptions,
  PostscriptStaticCapabilities,
} from "./adapter.js";

export {
  createPostscriptWebhookHandler,
  verifyPostscriptWebhookSignature,
} from "./webhook.js";
export type {
  PostscriptWebhookEvent,
  PostscriptWebhookHandlerOptions,
  PostscriptWebhookRequest,
  PostscriptWebhookResponse,
} from "./webhook.js";
