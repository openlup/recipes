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
  TikTokEventsClientError,
  type TikTokContentItem,
  type TikTokEventProperties,
  type TikTokEventRecord,
  type TikTokEventsClient,
  type TikTokUserData,
} from "./client-contract.js";

export const TIKTOK_EVENTS_PROVIDER_KIND = "tiktok_events" as const;
export const DEFAULT_TIKTOK_EVENTS_MAX_BATCH_SIZE = 1000;
const MAX_DEDUP_CACHE_SIZE = 10_000;

export const TIKTOK_EVENTS_SUPPORTED_EVENTS: readonly ConversionEventName[] = Object.freeze([
  "add_to_cart",
  "begin_checkout",
  "custom",
  "lead",
  "purchase",
  "refund",
  "subscribe",
  "view_item",
]);

export const TIKTOK_EVENTS_STATIC_CAPABILITIES: ConversionEventCapabilities = Object.freeze({
  providerKind: TIKTOK_EVENTS_PROVIDER_KIND,
  supportedEvents: TIKTOK_EVENTS_SUPPORTED_EVENTS,
  supportsBatch: true,
  maxBatchSize: DEFAULT_TIKTOK_EVENTS_MAX_BATCH_SIZE,
  supportsDeduplication: true,
  requiresHashedIdentifiers: true,
});

export function projectTikTokEventsStaticCapabilities(
  capabilities: ConversionEventCapabilities = TIKTOK_EVENTS_STATIC_CAPABILITIES,
): ConversionEventCapabilities {
  return projectConversionEventStaticCapabilities(capabilities);
}

export interface CreateTikTokEventsAdapterOptions {
  readonly client: TikTokEventsClient;
  readonly maxBatchSize?: number;
}

const TIKTOK_EVENT_NAME_MAP: Readonly<Record<Exclude<ConversionEventName, "custom">, string>> = {
  purchase: "CompletePayment",
  begin_checkout: "InitiateCheckout",
  add_to_cart: "AddToCart",
  view_item: "ViewContent",
  lead: "SubmitForm",
  subscribe: "Subscribe",
  refund: "Refund",
};

export function mapConversionEventToTikTokRecord(
  payload: ConversionEventPayload,
): TikTokEventRecord {
  const consent = evaluateConversionConsent(payload.consent);
  const hashed = hashConversionUserIdentifiers(payload.user);

  const user: TikTokUserData = {
    ...(hashed.emailSha256 !== undefined ? { email: hashed.emailSha256 } : {}),
    ...(hashed.phoneSha256 !== undefined ? { phone: hashed.phoneSha256 } : {}),
    ...(hashed.externalId !== undefined ? { external_id: hashed.externalId } : {}),
    ...(hashed.clientIpAddress !== undefined ? { ip: hashed.clientIpAddress } : {}),
    ...(hashed.clientUserAgent !== undefined ? { user_agent: hashed.clientUserAgent } : {}),
  };

  const contents: readonly TikTokContentItem[] | undefined = payload.items?.map((item) => ({
    content_id: item.itemId,
    ...(item.itemName !== undefined ? { content_name: item.itemName } : {}),
    quantity: item.quantity,
    ...(item.unitPriceMinor !== undefined ? { price: item.unitPriceMinor / 100 } : {}),
  }));

  const properties: Record<string, unknown> = {
    ...(payload.customData ?? {}),
    ...(payload.currency !== undefined ? { currency: payload.currency } : {}),
    ...(payload.valueMinor !== undefined ? { value: payload.valueMinor / 100 } : {}),
    ...(payload.orderId !== undefined ? { order_id: payload.orderId } : {}),
    ...(payload.subscriptionId !== undefined ? { subscription_id: payload.subscriptionId } : {}),
    ...(contents !== undefined && contents.length > 0 ? { contents } : {}),
  };

  const event =
    payload.eventName === "custom"
      ? payload.customEventName?.trim() || "CustomEvent"
      : TIKTOK_EVENT_NAME_MAP[payload.eventName];

  const limitedDataUse = consent.allowed && !consent.adPersonalization;

  return {
    event,
    event_id: payload.eventId,
    event_time: Math.floor(Date.parse(payload.eventTimeIso) / 1000),
    ...(limitedDataUse ? { limited_data_use: true } : {}),
    user,
    ...(Object.keys(properties).length > 0 ? { properties: properties as TikTokEventProperties } : {}),
  };
}

function mapTransportFailure(
  eventId: string,
  err: unknown,
): Extract<ConversionEventResult, { readonly status: "refused" }> {
  if (err instanceof TikTokEventsClientError) {
    let reason: ConversionEventRefusalReason = "provider_unavailable";
    if (err.kind === "auth_failed") reason = "authentication_failed";
    else if (err.kind === "rate_limited") reason = "rate_limited";
    else if (err.kind === "timeout") reason = "timeout";
    else if (err.kind === "client_error" || err.kind === "config_error") reason = "invalid_payload";

    return {
      status: "refused",
      eventId,
      providerKind: TIKTOK_EVENTS_PROVIDER_KIND,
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
      providerKind: TIKTOK_EVENTS_PROVIDER_KIND,
      reason,
      retryable: reason === "timeout" || reason === "rate_limited" || reason === "provider_unavailable",
      ...(err.retryAfterSeconds !== undefined ? { retryAfterSeconds: err.retryAfterSeconds } : {}),
      message: err.diagnosticCode,
    };
  }
  return {
    status: "refused",
    eventId,
    providerKind: TIKTOK_EVENTS_PROVIDER_KIND,
    reason: "provider_unavailable",
    retryable: true,
    message: "TIKTOK_EVENTS_TRANSPORT_ERROR",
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
 * TikTok Events API v1.3 with deterministic `event_id` deduplication.
 */
export function createTikTokEventsAdapter(
  options: CreateTikTokEventsAdapterOptions,
): ConversionEventPort {
  const maxBatchSize =
    options.maxBatchSize !== undefined &&
    Number.isSafeInteger(options.maxBatchSize) &&
    options.maxBatchSize > 0 &&
    options.maxBatchSize <= DEFAULT_TIKTOK_EVENTS_MAX_BATCH_SIZE
      ? options.maxBatchSize
      : DEFAULT_TIKTOK_EVENTS_MAX_BATCH_SIZE;

  const capabilities: ConversionEventCapabilities = Object.freeze({
    ...TIKTOK_EVENTS_STATIC_CAPABILITIES,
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
        providerKind: TIKTOK_EVENTS_PROVIDER_KIND,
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
        providerKind: TIKTOK_EVENTS_PROVIDER_KIND,
        reason: consent.reason,
      };
    }

    if (sentEventIds.has(payload.eventId)) {
      return {
        status: "deduplicated",
        eventId: payload.eventId,
        providerKind: TIKTOK_EVENTS_PROVIDER_KIND,
        providerEventId: payload.eventId,
      };
    }

    const mapped = mapConversionEventToTikTokRecord(payload);
    try {
      const response = await options.client.trackEvents([mapped]);
      recordDedupId(sentEventIds, payload.eventId);
      return {
        status: "sent",
        eventId: payload.eventId,
        providerKind: TIKTOK_EVENTS_PROVIDER_KIND,
        providerEventId: response.request_id ?? payload.eventId,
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
      readonly mapped: TikTokEventRecord;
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
          providerKind: TIKTOK_EVENTS_PROVIDER_KIND,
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
          providerKind: TIKTOK_EVENTS_PROVIDER_KIND,
          reason: consent.reason,
        };
        continue;
      }

      if (sentEventIds.has(payload.eventId) || batchSeen.has(payload.eventId)) {
        results[i] = {
          status: "deduplicated",
          eventId: payload.eventId,
          providerKind: TIKTOK_EVENTS_PROVIDER_KIND,
          providerEventId: payload.eventId,
        };
        continue;
      }

      batchSeen.add(payload.eventId);
      dispatchQueue.push({
        index: i,
        eventId: payload.eventId,
        mapped: mapConversionEventToTikTokRecord(payload),
      });
    }

    for (let offset = 0; offset < dispatchQueue.length; offset += maxBatchSize) {
      const chunk = dispatchQueue.slice(offset, offset + maxBatchSize);
      try {
        const response = await options.client.trackEvents(chunk.map((entry) => entry.mapped));
        for (const entry of chunk) {
          recordDedupId(sentEventIds, entry.eventId);
          results[entry.index] = {
            status: "sent",
            eventId: entry.eventId,
            providerKind: TIKTOK_EVENTS_PROVIDER_KIND,
            providerEventId: response.request_id ?? entry.eventId,
          };
        }
      } catch (err) {
        for (const entry of chunk) {
          results[entry.index] = mapTransportFailure(entry.eventId, err);
        }
      }
    }

    return summarizeConversionEventBatch(TIKTOK_EVENTS_PROVIDER_KIND, results);
  }

  return Object.freeze({
    capabilities,
    sendEvent,
    sendBatch,
  });
}
