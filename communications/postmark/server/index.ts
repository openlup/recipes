export {
  POSTMARK_API_ORIGIN,
  POSTMARK_EMAIL_ENDPOINT,
  PostmarkTransportError,
  createPostmarkHttpClient,
  parseRetryAfterSeconds,
  sanitizePostmarkText,
} from "./client-contract.ts";
export type {
  PostmarkAttachment,
  PostmarkClient,
  PostmarkEmailHeader,
  PostmarkFetchLike,
  PostmarkHttpClientOptions,
  PostmarkSendEmailInput,
  PostmarkSendResponse,
} from "./client-contract.ts";

export {
  POSTMARK_OBSERVATION_EVENTS,
  POSTMARK_PROVIDER_KIND,
  createPostmarkEmailTransport,
  postmarkStaticCapabilities,
  projectPostmarkStaticCapabilities,
} from "./adapter.ts";
export type {
  CreatePostmarkEmailTransportOptions,
  PostmarkObservationEvent,
  PostmarkStaticCapabilities,
} from "./adapter.ts";

export {
  createPostmarkWebhookHandler,
  verifyPostmarkBasicAuth,
} from "./webhook.ts";
export type {
  PostmarkWebhookHandlerOptions,
  PostmarkWebhookRequest,
  PostmarkWebhookResponse,
  VerifyPostmarkBasicAuthInput,
} from "./webhook.ts";
