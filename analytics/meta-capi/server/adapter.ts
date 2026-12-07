import { HardenedFetchError } from "@openlup/platform/adapter-kit";
import {
  evaluateConversionConsent,
  projectConversionEventStaticCapabilities,
  summarizeConversionEventBatch,
  validateConversionEventPayload,
} from "@openlup/platform/marketing";
import type {
  ConversionEventBatchResult,
  ConversionEventCapabilities,
  ConversionEventName,
  ConversionEventPayload,
  ConversionEventPort,
  ConversionEventRefusalReason,
  ConversionEventResult,
} from "@openlup/platform/marketing/contracts";
import { hashConversionUserIdentifiers } from "@openlup/platform/marketing/server";
import {
  MetaCapiClientError,
  type MetaCapiClient,
  type MetaCapiContentItem,
  type MetaCapiCustomData,
  type MetaCapiEventPayload,
  type MetaCapiUserData,
} from "./client-contract.js";

export const META_CAPI_PROVIDER_KIND = "meta_capi" as const;
export const DEFAULT_META_CAPI_MAX_BATCH_SIZE = 1000;
const MAX_DEDUP_CACHE_SIZE = 10_000;

export const META_CAPI_SUPPORTED_EVENTS: readonly ConversionEventName[] = Object.freeze([
  "add_to_cart",
  "begin_checkout",
  "custom",
  "lead",
  "purchase",
  "refund",
  "subscribe",
  "view_item",
]);

export const META_CAPI_STATIC_CAPABILITIES: ConversionEventCapabilities = Object.freeze({
  providerKind: META_CAPI_PROVIDER_KIND,
  supportedEvents: META_CAPI_SUPPORTED_EVENTS,
  supportsBatch: true,
  maxBatchSize: DEFAULT_META_CAPI_MAX_BATCH_SIZE,
  supportsDeduplication: true,
  requiresHashedIdentifiers: true,
});

export function projectMetaCapiStaticCapabilities(
  capabilities: ConversionEventCapabilities = META_CAPI_STATIC_CAPABILITIES,
): ConversionEventCapabilities {
  return projectConversionEventStaticCapabilities(capabilities);
}

export interface CreateMetaCapiConversionAdapterOptions {
  readonly client: MetaCapiClient;
  readonly maxBatchSize?: number;
}

const META_EVENT_NAME_MAP: Readonly<Record<Exclude<ConversionEventName, "custom">, string>> = {
  purchase: "Purchase",
  begin_checkout: "InitiateCheckout",
  add_to_cart: "AddToCart",
  view_item: "ViewContent",
  lead: "Lead",
  subscribe: "Subscribe",
  refund: "Refund",
};

export function mapConversionEventToMetaCapiPayload(
  payload: ConversionEventPayload,
): MetaCapiEventPayload {
  const consent = evaluateConversionConsent(payload.consent);
  const hashed = hashConversionUserIdentifiers(payload.user);

  const userData: MetaCapiUserData = {
    ...(hashed.emailSha256 !== undefined ? { em: [hashed.emailSha256] } : {}),
    ...(hashed.phoneSha256 !== undefined ? { ph: [hashed.phoneSha256] } : {}),
    ...(hashed.firstNameSha256 !== undefined ? { fn: [hashed.firstNameSha256] } : {}),
    ...(hashed.lastNameSha256 !== undefined ? { ln: [hashed.lastNameSha256] } : {}),
    ...(hashed.postalCodeSha256 !== undefined ? { zp: [hashed.postalCodeSha256] } : {}),
    ...(hashed.countryCode !== undefined ? { country: [hashed.countryCode.toLowerCase()] } : {}),
    ...(hashed.externalId !== undefined ? { external_id: [hashed.externalId] } : {}),
    ...(hashed.clientIpAddress !== undefined ? { client_ip_address: hashed.clientIpAddress } : {}),
    ...(hashed.clientUserAgent !== undefined ? { client_user_agent: hashed.clientUserAgent } : {}),
  };

  const contents: readonly MetaCapiContentItem[] | undefined = payload.items?.map((item) => ({
    id: item.itemId,
    quantity: item.quantity,
    ...(item.unitPriceMinor !== undefined ? { item_price: item.unitPriceMinor / 100 } : {}),
  }));

  const customData: Record<string, unknown> = {
    ...(payload.customData ?? {}),
    ...(payload.currency !== undefined ? { currency: payload.currency } : {}),
    ...(payload.valueMinor !== undefined ? { value: payload.valueMinor / 100 } : {}),
    ...(payload.orderId !== undefined ? { order_id: payload.orderId } : {}),
    ...(payload.subscriptionId !== undefined ? { subscription_id: payload.subscriptionId } : {}),
    ...(contents !== undefined && contents.length > 0 ? { contents } : {}),
  };

  const eventName =
    payload.eventName === "custom"
      ? payload.customEventName?.trim() || "CustomEvent"
      : META_EVENT_NAME_MAP[payload.eventName];

  const actionSource: MetaCapiEventPayload["action_source"] =
    payload.actionSource === "server" ? "system_generated" : payload.actionSource;

  const lduRequired = consent.allowed && !consent.adPersonalization;

  return {
    event_name: eventName,
    event_time: Math.floor(Date.parse(payload.eventTimeIso) / 1000),
    event_id: payload.eventId,
    action_source: actionSource,
    user_data: userData,
    ...(Object.keys(customData).length > 0 ? { custom_data: customData as MetaCapiCustomData } : {}),
    ...(lduRequired
      ? {
          data_processing_options: ["LDU"],
          data_processing_options_country: 0,
          data_processing_options_state: 0,
        }
      : {}),
  };
}

function mapTransportFailure(
  eventId: string,
  err: unknown,
): Extract<ConversionEventResult, { readonly status: "refused" }> {
  if (err instanceof MetaCapiClientError) {
    let reason: ConversionEventRefusalReason = "provider_unavailable";
    if (err.kind === "auth_failed") reason = "authentication_failed";
    else if (err.kind === "rate_limited") reason = "rate_limited";
    else if (err.kind === "timeout") reason = "timeout";
    else if (err.kind === "client_error" || err.kind === "config_error") reason = "invalid_payload";

    return {
      status: "refused",
      eventId,
      providerKind: META_CAPI_PROVIDER_KIND,
      reason,
      retryable: err.retryable,
      ...(err.retryAfterSeconds !== undefined ? { retryAfterSeconds: err.retryAfterSeconds } : {}),
      message: err.diagnosticCode,
    };
  }
  if (err instanceof HardenedFetchError) {
    const reason: ConversionEventRefusalReason =
      err.kind === "timeout"
        ? "timeout"
        : err.status === 401 || err.status === 403
          ? "authentication_failed"
          : err.status === 429
            ? "rate_limited"
            : "provider_unavailable";
    return {
      status: "refused",
      eventId,
      providerKind: META_CAPI_PROVIDER_KIND,
      reason,
      retryable: reason === "timeout" || reason === "rate_limited" || reason === "provider_unavailable",
      ...(err.retryAfterSeconds !== undefined ? { retryAfterSeconds: err.retryAfterSeconds } : {}),
      message: err.diagnosticCode,
    };
  }
  return {
    status: "refused",
    eventId,
    providerKind: META_CAPI_PROVIDER_KIND,
    reason: "provider_unavailable",
    retryable: true,
    message: "META_CAPI_TRANSPORT_ERROR",
  };
}

function recordDedupId(cache: Set<string>, eventId: string): void {
  if (cache.size >= MAX_DEDUP_CACHE_SIZE) {
    const oldest = cache.values().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.add(eventId);
}

/**
 * Constructs a consent-gated, SHA-256 PII-normalized `ConversionEventPort` backed by
 * Meta Conversions API (Graph API v21.0) with deterministic `event_id` deduplication.
 */
export function createMetaCapiConversionAdapter(
  options: CreateMetaCapiConversionAdapterOptions,
): ConversionEventPort {
  const maxBatchSize =
    options.maxBatchSize !== undefined &&
    Number.isSafeInteger(options.maxBatchSize) &&
    options.maxBatchSize > 0 &&
    options.maxBatchSize <= DEFAULT_META_CAPI_MAX_BATCH_SIZE
      ? options.maxBatchSize
      : DEFAULT_META_CAPI_MAX_BATCH_SIZE;

  const capabilities: ConversionEventCapabilities = Object.freeze({
    ...META_CAPI_STATIC_CAPABILITIES,
    maxBatchSize,
  });

  const sentEventIds = new Set<string>();

  async function sendEvent(payload: ConversionEventPayload): Promise<ConversionEventResult> {
    const eventId = typeof payload?.eventId === "string" ? payload.eventId : "";
    const validation = validateConversionEventPayload(payload);
    if (!validation.valid) {
      return {
        status: "refused",
        eventId,
        providerKind: META_CAPI_PROVIDER_KIND,
        reason: "invalid_payload",
        retryable: false,
        message: validation.reason,
      };
    }

    const consent = evaluateConversionConsent(payload.consent);
    if (!consent.allowed) {
      return {
        status: "skipped_no_consent",
        eventId: payload.eventId,
        providerKind: META_CAPI_PROVIDER_KIND,
        reason: consent.reason,
      };
    }

    if (sentEventIds.has(payload.eventId)) {
      return {
        status: "deduplicated",
        eventId: payload.eventId,
        providerKind: META_CAPI_PROVIDER_KIND,
        providerEventId: payload.eventId,
      };
    }

    const mapped = mapConversionEventToMetaCapiPayload(payload);
    try {
      const response = await options.client.sendEvents([mapped]);
      recordDedupId(sentEventIds, payload.eventId);
      return {
        status: "sent",
        eventId: payload.eventId,
        providerKind: META_CAPI_PROVIDER_KIND,
        providerEventId: response.fbtrace_id ?? payload.eventId,
      };
    } catch (err) {
      return mapTransportFailure(payload.eventId, err);
    }
  }

  async function sendBatch(
    payloads: readonly ConversionEventPayload[],
  ): Promise<ConversionEventBatchResult> {
    const results: ConversionEventResult[] = new Array(payloads.length);
    const dispatchQueue: Array<{
      readonly index: number;
      readonly eventId: string;
      readonly mapped: MetaCapiEventPayload;
    }> = [];
    const batchSeen = new Set<string>();

    for (let i = 0; i < payloads.length; i += 1) {
      const payload = payloads[i]!;
      const eventId = typeof payload?.eventId === "string" ? payload.eventId : "";
      const validation = validateConversionEventPayload(payload);
      if (!validation.valid) {
        results[i] = {
          status: "refused",
          eventId,
          providerKind: META_CAPI_PROVIDER_KIND,
          reason: "invalid_payload",
          retryable: false,
          message: validation.reason,
        };
        continue;
      }

      const consent = evaluateConversionConsent(payload.consent);
      if (!consent.allowed) {
        results[i] = {
          status: "skipped_no_consent",
          eventId: payload.eventId,
          providerKind: META_CAPI_PROVIDER_KIND,
          reason: consent.reason,
        };
        continue;
      }

      if (sentEventIds.has(payload.eventId) || batchSeen.has(payload.eventId)) {
        results[i] = {
          status: "deduplicated",
          eventId: payload.eventId,
          providerKind: META_CAPI_PROVIDER_KIND,
          providerEventId: payload.eventId,
        };
        continue;
      }

      batchSeen.add(payload.eventId);
      dispatchQueue.push({
        index: i,
        eventId: payload.eventId,
        mapped: mapConversionEventToMetaCapiPayload(payload),
      });
    }

    for (let offset = 0; offset < dispatchQueue.length; offset += maxBatchSize) {
      const chunk = dispatchQueue.slice(offset, offset + maxBatchSize);
      try {
        const response = await options.client.sendEvents(chunk.map((entry) => entry.mapped));
        for (const entry of chunk) {
          recordDedupId(sentEventIds, entry.eventId);
          results[entry.index] = {
            status: "sent",
            eventId: entry.eventId,
            providerKind: META_CAPI_PROVIDER_KIND,
            providerEventId: response.fbtrace_id ?? entry.eventId,
          };
        }
      } catch (err) {
        for (const entry of chunk) {
          results[entry.index] = mapTransportFailure(entry.eventId, err);
        }
      }
    }

    return summarizeConversionEventBatch(META_CAPI_PROVIDER_KIND, results);
  }

  return Object.freeze({
    capabilities,
    sendEvent,
    sendBatch,
  });
}
