export {
  GORGIAS_API_VERSION,
  GORGIAS_CUSTOMERS_PATH,
  GORGIAS_TICKETS_PATH,
  GORGIAS_WEBHOOK_SIGNATURE_HEADER,
  GorgiasClientError,
  assertValidGorgiasCredentials,
  assertValidGorgiasSubdomain,
  buildGorgiasOrigin,
  createGorgiasHttpClient,
} from "./client-contract.js";
export type {
  CreateGorgiasHttpClientOptions,
  GorgiasClient,
  GorgiasClientErrorKind,
  GorgiasCreateTicketParams,
  GorgiasCreateTicketPayload,
  GorgiasCustomerContextPayload,
  GorgiasCustomerPayload,
  GorgiasFetchLike,
  GorgiasGetTicketParams,
  GorgiasSyncCustomerParams,
  GorgiasTicketMessagePayload,
  GorgiasTicketPayload,
} from "./client-contract.js";
export {
  GORGIAS_PROVIDER_KIND,
  GORGIAS_STATIC_CAPABILITIES,
  createGorgiasHelpdeskAdapter,
  mapGorgiasStatus,
  projectGorgiasStaticCapabilities,
  verifyGorgiasWebhook,
} from "./adapter.js";
export type {
  GorgiasHelpdeskAdapterOptions,
  VerifyGorgiasWebhookInput,
} from "./adapter.js";
