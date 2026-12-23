export {
  TWILIO_API_ORIGIN,
  TWILIO_API_VERSION,
  TWILIO_IDEMPOTENCY_HEADER,
  TwilioTransportError,
  buildTwilioMessagesEndpoint,
  createTwilioHttpClient,
  isValidTwilioAccountSid,
} from "./client-contract.ts";
export type {
  TwilioClient,
  TwilioHttpClientOptions,
  TwilioMessageResponse,
  TwilioSendMessageInput,
} from "./client-contract.ts";

export {
  TWILIO_PROVIDER_KIND,
  TWILIO_SMS_CAPABILITIES,
  createTwilioSmsTransport,
  projectTwilioStaticCapabilities,
  twilioStaticCapabilities,
} from "./adapter.ts";
export type {
  CreateTwilioSmsTransportOptions,
  TwilioStaticCapabilities,
} from "./adapter.ts";

export {
  computeTwilioSignature,
  createTwilioWebhookHandler,
  verifyTwilioSignature,
} from "./webhook.ts";
export type {
  TwilioWebhookEvent,
  TwilioWebhookHandlerOptions,
  TwilioWebhookRequest,
  TwilioWebhookResponse,
  VerifyTwilioSignatureInput,
} from "./webhook.ts";
