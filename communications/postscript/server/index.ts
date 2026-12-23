export {
  POSTSCRIPT_API_ORIGIN,
  POSTSCRIPT_API_VERSION,
  POSTSCRIPT_MESSAGES_ENDPOINT,
  POSTSCRIPT_SUBSCRIBERS_ENDPOINT,
  POSTSCRIPT_UNSUBSCRIBE_ENDPOINT,
  PostscriptTransportError,
  createPostscriptHttpClient,
} from "./client-contract.ts";
export type {
  PostscriptClient,
  PostscriptConsentMutationInput,
  PostscriptHttpClientOptions,
  PostscriptSendMessageInput,
  PostscriptSendMessageResponse,
} from "./client-contract.ts";

export {
  POSTSCRIPT_PROVIDER_KIND,
  POSTSCRIPT_SMS_CAPABILITIES,
  createPostscriptConsentPushPort,
  createPostscriptSmsTransport,
  postscriptStaticCapabilities,
  projectPostscriptStaticCapabilities,
} from "./adapter.ts";
export type {
  CreatePostscriptConsentPushPortOptions,
  CreatePostscriptSmsTransportOptions,
  PostscriptStaticCapabilities,
} from "./adapter.ts";

export {
  createPostscriptWebhookHandler,
  verifyPostscriptWebhookSignature,
} from "./webhook.ts";
export type {
  PostscriptWebhookEvent,
  PostscriptWebhookHandlerOptions,
  PostscriptWebhookRequest,
  PostscriptWebhookResponse,
} from "./webhook.ts";
