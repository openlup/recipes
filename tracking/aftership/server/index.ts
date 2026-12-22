export {
  AFTERSHIP_API_ORIGIN,
  AFTERSHIP_API_VERSION,
  AFTERSHIP_TRACKINGS_PATH,
  AFTERSHIP_WEBHOOK_SIGNATURE_HEADER,
  AfterShipClientError,
  assertValidAfterShipApiKey,
  createAfterShipHttpClient,
} from "./client-contract.ts";
export type {
  AfterShipCheckpointPayload,
  AfterShipClient,
  AfterShipClientErrorKind,
  AfterShipCreateTrackingParams,
  AfterShipCreateTrackingPayload,
  AfterShipEnvelope,
  AfterShipFetchLike,
  AfterShipLookupTrackingParams,
  AfterShipTrackingPayload,
  CreateAfterShipHttpClientOptions,
} from "./client-contract.ts";
export {
  AFTERSHIP_PROVIDER_KIND,
  AFTERSHIP_STATIC_CAPABILITIES,
  createAfterShipCarrierTrackingAdapter,
  mapAfterShipTagToStatus,
  normalizeAfterShipTrackingSnapshot,
  normalizeAfterShipWebhookEvent,
  projectAfterShipStaticCapabilities,
  verifyAfterShipWebhook,
} from "./adapter.ts";
export type {
  AfterShipCarrierTrackingAdapterOptions,
  AfterShipWebhookNormalizationResult,
  VerifyAfterShipWebhookInput,
} from "./adapter.ts";
