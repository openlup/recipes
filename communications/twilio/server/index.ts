export {
  TWILIO_API_ORIGIN,
  TWILIO_API_VERSION,
  TWILIO_IDEMPOTENCY_HEADER,
  TwilioTransportError,
  buildTwilioMessagesEndpoint,
  createTwilioHttpClient,
  isValidTwilioAccountSid,
} from "./client-contract.js";
export type {
  TwilioClient,
  TwilioHttpClientOptions,
  TwilioMessageResponse,
  TwilioSendMessageInput,
} from "./client-contract.js";

export {
  TWILIO_PROVIDER_KIND,
  TWILIO_SMS_CAPABILITIES,
  createTwilioSmsTransport,
  projectTwilioStaticCapabilities,
  twilioStaticCapabilities,
} from "./adapter.js";
export type {
  CreateTwilioSmsTransportOptions,
  TwilioStaticCapabilities,
} from "./adapter.js";

export {
  computeTwilioSignature,
  createTwilioWebhookHandler,
  verifyTwilioSignature,
} from "./webhook.js";
export type {
  TwilioWebhookEvent,
  TwilioWebhookHandlerOptions,
  TwilioWebhookRequest,
  TwilioWebhookResponse,
  VerifyTwilioSignatureInput,
} from "./webhook.js";
