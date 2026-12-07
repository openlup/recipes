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
  PostHogClientError,
  type PostHogClient,
  type PostHogEventProperties,
  type PostHogEventRecord,
} from "./client-contract.js";

export const POSTHOG_PROVIDER_KIND = "posthog" as const;
export const DEFAULT_POSTHOG_MAX_BATCH_SIZE = 1000;
const MAX_DEDUP_CACHE_SIZE = 10_000;

export const POSTHOG_SUPPORTED_EVENTS: readonly ConversionEventName[] = Object.freeze([
  "add_to_cart",
  "begin_checkout",
  "custom",
  "lead",
  "purchase",
  "refund",
  "subscribe",
  "view_item",
]);

export const POSTHOG_STATIC_CAPABILITIES: ConversionEventCapabilities = Object.freeze({
  providerKind: POSTHOG_PROVIDER_KIND,
  supportedEvents: POSTHOG_SUPPORTED_EVENTS,
  supportsBatch: true,
  maxBatchSize: DEFAULT_POSTHOG_MAX_BATCH_SIZE,
  supportsDeduplication: true,
  requiresHashedIdentifiers: true,
});

export function projectPostHogStaticCapabilities(
  capabilities: ConversionEventCapabilities = POSTHOG_STATIC_CAPABILITIES,
): ConversionEventCapabilities {
  return projectConversionEventStaticCapabilities(capabilities);
}

export interface CreatePostHogConversionAdapterOptions {
  readonly client: PostHogClient;
  readonly maxBatchSize?: number;
}

function derivePrivacyRespectingDistinctId(
  payload: ConversionEventPayload,
  hashed: ReturnType<typeof hashConversionUserIdentifiers>,
): string {
  if (hashed.externalId !== undefined) return hashed.externalId;
  if (hashed.emailSha256 !== undefined) return `sha256:em:${hashed.emailSha256}`;
  if (hashed.phoneSha256 !== undefined) return `sha256:ph:${hashed.phoneSha256}`;
  return `anon:${payload.eventId}`;
}

export function mapConversionEventToPostHogRecord(
  payload: ConversionEventPayload,
): PostHogEventRecord {
  const consent = evaluateConversionConsent(payload.consent);
  const hashed = hashConversionUserIdentifiers(payload.user);

  const items = payload.items?.map((item) => ({
    item_id: item.itemId,
    ...(item.itemName !== undefined ? { item_name: item.itemName } : {}),
    ...(item.itemVariant !== undefined ? { item_variant: item.itemVariant } : {}),
    quantity: item.quantity,
    ...(item.unitPriceMinor !== undefined ? { unit_price_minor: item.unitPriceMinor } : {}),
  }));

  const properties: PostHogEventProperties = {
    ...(payload.customData ?? {}),
    $insert_id: payload.eventId,
    $lib: "openlup-recipe-posthog",
    action_source: payload.actionSource,
    ...(payload.currency !== undefined ? { currency: payload.currency } : {}),
    ...(payload.valueMinor !== undefined
      ? { value_minor: payload.valueMinor, value: payload.valueMinor / 100 }
      : {}),
    ...(payload.orderId !== undefined ? { order_id: payload.orderId } : {}),
    ...(payload.subscriptionId !== undefined ? { subscription_id: payload.subscriptionId } : {}),
    ...(items !== undefined && items.length > 0 ? { items } : {}),
    ...(hashed.emailSha256 !== undefined ? { email_sha256: hashed.emailSha256 } : {}),
    ...(hashed.phoneSha256 !== undefined ? { phone_sha256: hashed.phoneSha256 } : {}),
    ...(hashed.firstNameSha256 !== undefined ? { first_name_sha256: hashed.firstNameSha256 } : {}),
    ...(hashed.lastNameSha256 !== undefined ? { last_name_sha256: hashed.lastNameSha256 } : {}),
    ...(hashed.postalCodeSha256 !== undefined ? { postal_code_sha256: hashed.postalCodeSha256 } : {}),
    ...(hashed.countryCode !== undefined ? { country_code: hashed.countryCode } : {}),
    consent_ad_user_data: consent.allowed && consent.adUserData,
    consent_ad_personalization: consent.allowed && consent.adPersonalization,
  };

  const event =
    payload.eventName === "custom"
      ? payload.customEventName?.trim() || "custom_event"
      : payload.eventName;

  return {
    event,
    distinct_id: derivePrivacyRespectingDistinctId(payload, hashed),
    timestamp: payload.eventTimeIso,
    properties,
  };
}

function mapTransportFailure(
  eventId: string,
  err: unknown,
): Extract<ConversionEventResult, { readonly status: "refused" }> {
  if (err instanceof PostHogClientError) {
    let reason: ConversionEventRefusalReason = "provider_unavailable";
    if (err.kind === "auth_failed") reason = "authentication_failed";
    else if (err.kind === "rate_limited") reason = "rate_limited";
    else if (err.kind === "timeout") reason = "timeout";
    else if (err.kind === "client_error" || err.kind === "config_error") reason = "invalid_payload";

    return {
      status: "refused",
      eventId,
      providerKind: POSTHOG_PROVIDER_KIND,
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
      providerKind: POSTHOG_PROVIDER_KIND,
      reason,
      retryable: reason === "timeout" || reason === "rate_limited" || reason === "provider_unavailable",
      ...(err.retryAfterSeconds !== undefined ? { retryAfterSeconds: err.retryAfterSeconds } : {}),
      message: err.diagnosticCode,
    };
  }
  return {
    status: "refused",
    eventId,
    providerKind: POSTHOG_PROVIDER_KIND,
    reason: "provider_unavailable",
    retryable: true,
    message: "POSTHOG_TRANSPORT_ERROR",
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
 * Constructs a consent-gated, privacy-respecting `ConversionEventPort` backed by
 * PostHog Capture & Batch API with `$insert_id` deduplication and SHA-256 PII normalization.
 */
export function createPostHogConversionAdapter(
  options: CreatePostHogConversionAdapterOptions,
): ConversionEventPort {
  const maxBatchSize =
    options.maxBatchSize !== undefined &&
    Number.isSafeInteger(options.maxBatchSize) &&
    options.maxBatchSize > 0 &&
    options.maxBatchSize <= DEFAULT_POSTHOG_MAX_BATCH_SIZE
      ? options.maxBatchSize
      : DEFAULT_POSTHOG_MAX_BATCH_SIZE;

  const capabilities: ConversionEventCapabilities = Object.freeze({
    ...POSTHOG_STATIC_CAPABILITIES,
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
        providerKind: POSTHOG_PROVIDER_KIND,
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
        providerKind: POSTHOG_PROVIDER_KIND,
        reason: consent.reason,
      };
    }

    if (sentEventIds.has(payload.eventId)) {
      return {
        status: "deduplicated",
        eventId: payload.eventId,
        providerKind: POSTHOG_PROVIDER_KIND,
        providerEventId: payload.eventId,
      };
    }

    const mapped = mapConversionEventToPostHogRecord(payload);
    try {
      await options.client.captureBatch([mapped]);
      recordDedupId(sentEventIds, payload.eventId);
      return {
        status: "sent",
        eventId: payload.eventId,
        providerKind: POSTHOG_PROVIDER_KIND,
        providerEventId: payload.eventId,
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
      readonly mapped: PostHogEventRecord;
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
          providerKind: POSTHOG_PROVIDER_KIND,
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
          providerKind: POSTHOG_PROVIDER_KIND,
          reason: consent.reason,
        };
        continue;
      }

      if (sentEventIds.has(payload.eventId) || batchSeen.has(payload.eventId)) {
        results[i] = {
          status: "deduplicated",
          eventId: payload.eventId,
          providerKind: POSTHOG_PROVIDER_KIND,
          providerEventId: payload.eventId,
        };
        continue;
      }

      batchSeen.add(payload.eventId);
      dispatchQueue.push({
        index: i,
        eventId: payload.eventId,
        mapped: mapConversionEventToPostHogRecord(payload),
      });
    }

    for (let offset = 0; offset < dispatchQueue.length; offset += maxBatchSize) {
      const chunk = dispatchQueue.slice(offset, offset + maxBatchSize);
      try {
        await options.client.captureBatch(chunk.map((entry) => entry.mapped));
        for (const entry of chunk) {
          recordDedupId(sentEventIds, entry.eventId);
          results[entry.index] = {
            status: "sent",
            eventId: entry.eventId,
            providerKind: POSTHOG_PROVIDER_KIND,
            providerEventId: entry.eventId,
          };
        }
      } catch (err) {
        for (const entry of chunk) {
          results[entry.index] = mapTransportFailure(entry.eventId, err);
        }
      }
    }

    return summarizeConversionEventBatch(POSTHOG_PROVIDER_KIND, results);
  }

  return Object.freeze({
    capabilities,
    sendEvent,
    sendBatch,
  });
}
