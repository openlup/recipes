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
  GoogleConversionsClientError,
  type GoogleConversionsClient,
  type GoogleGa4Event,
  type GoogleGa4Item,
  type GoogleGa4RequestBody,
  type GoogleGa4UserAddress,
  type GoogleGa4UserData,
} from "./client-contract.js";

export const GOOGLE_CONVERSIONS_PROVIDER_KIND = "google_conversions" as const;
export const DEFAULT_GOOGLE_CONVERSIONS_MAX_BATCH_SIZE = 25;
const MAX_DEDUP_CACHE_SIZE = 10_000;

export const GOOGLE_CONVERSIONS_SUPPORTED_EVENTS: readonly ConversionEventName[] = Object.freeze([
  "add_to_cart",
  "begin_checkout",
  "custom",
  "lead",
  "purchase",
  "refund",
  "subscribe",
  "view_item",
]);

export const GOOGLE_CONVERSIONS_STATIC_CAPABILITIES: ConversionEventCapabilities = Object.freeze({
  providerKind: GOOGLE_CONVERSIONS_PROVIDER_KIND,
  supportedEvents: GOOGLE_CONVERSIONS_SUPPORTED_EVENTS,
  supportsBatch: true,
  maxBatchSize: DEFAULT_GOOGLE_CONVERSIONS_MAX_BATCH_SIZE,
  supportsDeduplication: true,
  requiresHashedIdentifiers: true,
});

export function projectGoogleConversionsStaticCapabilities(
  capabilities: ConversionEventCapabilities = GOOGLE_CONVERSIONS_STATIC_CAPABILITIES,
): ConversionEventCapabilities {
  return projectConversionEventStaticCapabilities(capabilities);
}

export interface CreateGoogleConversionsAdapterOptions {
  readonly client: GoogleConversionsClient;
  readonly maxBatchSize?: number;
}

const GA4_EVENT_NAME_MAP: Readonly<Record<Exclude<ConversionEventName, "custom">, string>> = {
  purchase: "purchase",
  begin_checkout: "begin_checkout",
  add_to_cart: "add_to_cart",
  view_item: "view_item",
  lead: "generate_lead",
  subscribe: "subscribe",
  refund: "refund",
};

function sanitizeCustomEventName(name: string | undefined): string {
  const cleaned = (name ?? "custom_event").trim().replace(/[^A-Za-z0-9_]/gu, "_");
  if (cleaned.length === 0) return "custom_event";
  return /^[A-Za-z]/u.test(cleaned) ? cleaned.slice(0, 40) : `ev_${cleaned}`.slice(0, 40);
}

function deriveClientId(
  payload: ConversionEventPayload,
  hashed: ReturnType<typeof hashConversionUserIdentifiers>,
): string {
  if (hashed.externalId !== undefined) return `ext.${hashed.externalId}`;
  if (hashed.emailSha256 !== undefined) return `em.${hashed.emailSha256.slice(0, 32)}`;
  if (hashed.phoneSha256 !== undefined) return `ph.${hashed.phoneSha256.slice(0, 32)}`;
  return `evt.${payload.eventId}`;
}

export function mapConversionEventToGoogleGa4Event(payload: ConversionEventPayload): GoogleGa4Event {
  const items: readonly GoogleGa4Item[] | undefined = payload.items?.map((item) => ({
    item_id: item.itemId,
    ...(item.itemName !== undefined ? { item_name: item.itemName } : {}),
    ...(item.itemVariant !== undefined ? { item_variant: item.itemVariant } : {}),
    quantity: item.quantity,
    ...(item.unitPriceMinor !== undefined ? { price: item.unitPriceMinor / 100 } : {}),
  }));

  const params: Record<string, unknown> = {
    ...(payload.customData ?? {}),
    event_id: payload.eventId,
    transaction_id: payload.orderId ?? payload.eventId,
    action_source: payload.actionSource,
    ...(payload.currency !== undefined ? { currency: payload.currency } : {}),
    ...(payload.valueMinor !== undefined ? { value: payload.valueMinor / 100 } : {}),
    ...(payload.subscriptionId !== undefined ? { subscription_id: payload.subscriptionId } : {}),
    ...(items !== undefined && items.length > 0 ? { items } : {}),
  };

  const name =
    payload.eventName === "custom"
      ? sanitizeCustomEventName(payload.customEventName)
      : GA4_EVENT_NAME_MAP[payload.eventName];

  return { name, params };
}

export function buildGoogleGa4RequestBody(
  anchorPayload: ConversionEventPayload,
  events: readonly GoogleGa4Event[],
): GoogleGa4RequestBody {
  const consentDecision = evaluateConversionConsent(anchorPayload.consent);
  const hashed = hashConversionUserIdentifiers(anchorPayload.user);

  const address: GoogleGa4UserAddress = {
    ...(hashed.firstNameSha256 !== undefined ? { sha256_first_name: hashed.firstNameSha256 } : {}),
    ...(hashed.lastNameSha256 !== undefined ? { sha256_last_name: hashed.lastNameSha256 } : {}),
    ...(hashed.postalCodeSha256 !== undefined ? { postal_code: hashed.postalCodeSha256 } : {}),
    ...(hashed.countryCode !== undefined ? { country: hashed.countryCode } : {}),
  };

  const userData: GoogleGa4UserData = {
    ...(hashed.emailSha256 !== undefined ? { sha256_email_address: [hashed.emailSha256] } : {}),
    ...(hashed.phoneSha256 !== undefined ? { sha256_phone_number: [hashed.phoneSha256] } : {}),
    ...(Object.keys(address).length > 0 ? { address: [address] } : {}),
  };

  const timestampMicros = String(Date.parse(anchorPayload.eventTimeIso) * 1000);

  return {
    client_id: deriveClientId(anchorPayload, hashed),
    ...(hashed.externalId !== undefined ? { user_id: hashed.externalId } : {}),
    timestamp_micros: timestampMicros,
    consent: {
      ad_user_data: consentDecision.allowed && consentDecision.adUserData ? "GRANTED" : "DENIED",
      ad_personalization:
        consentDecision.allowed && consentDecision.adPersonalization ? "GRANTED" : "DENIED",
    },
    ...(Object.keys(userData).length > 0 ? { user_data: userData } : {}),
    events,
  };
}

function mapTransportFailure(
  eventId: string,
  err: unknown,
): Extract<ConversionEventResult, { readonly status: "refused" }> {
  if (err instanceof GoogleConversionsClientError) {
    let reason: ConversionEventRefusalReason = "provider_unavailable";
    if (err.kind === "auth_failed") reason = "authentication_failed";
    else if (err.kind === "rate_limited") reason = "rate_limited";
    else if (err.kind === "timeout") reason = "timeout";
    else if (err.kind === "client_error" || err.kind === "config_error") reason = "invalid_payload";

    return {
      status: "refused",
      eventId,
      providerKind: GOOGLE_CONVERSIONS_PROVIDER_KIND,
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
      providerKind: GOOGLE_CONVERSIONS_PROVIDER_KIND,
      reason,
      retryable: reason === "timeout" || reason === "rate_limited" || reason === "provider_unavailable",
      ...(err.retryAfterSeconds !== undefined ? { retryAfterSeconds: err.retryAfterSeconds } : {}),
      message: err.diagnosticCode,
    };
  }
  return {
    status: "refused",
    eventId,
    providerKind: GOOGLE_CONVERSIONS_PROVIDER_KIND,
    reason: "provider_unavailable",
    retryable: true,
    message: "GOOGLE_CONVERSIONS_TRANSPORT_ERROR",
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
 * Constructs a consent-gated, SHA-256 Enhanced Conversions `ConversionEventPort`
 * backed by Google GA4 Measurement Protocol v2 with deterministic `transaction_id`/`event_id` deduplication.
 */
export function createGoogleConversionsAdapter(
  options: CreateGoogleConversionsAdapterOptions,
): ConversionEventPort {
  const maxBatchSize =
    options.maxBatchSize !== undefined &&
    Number.isSafeInteger(options.maxBatchSize) &&
    options.maxBatchSize > 0 &&
    options.maxBatchSize <= DEFAULT_GOOGLE_CONVERSIONS_MAX_BATCH_SIZE
      ? options.maxBatchSize
      : DEFAULT_GOOGLE_CONVERSIONS_MAX_BATCH_SIZE;

  const capabilities: ConversionEventCapabilities = Object.freeze({
    ...GOOGLE_CONVERSIONS_STATIC_CAPABILITIES,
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
        providerKind: GOOGLE_CONVERSIONS_PROVIDER_KIND,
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
        providerKind: GOOGLE_CONVERSIONS_PROVIDER_KIND,
        reason: consent.reason,
      };
    }

    if (sentEventIds.has(payload.eventId)) {
      return {
        status: "deduplicated",
        eventId: payload.eventId,
        providerKind: GOOGLE_CONVERSIONS_PROVIDER_KIND,
        providerEventId: payload.orderId ?? payload.eventId,
      };
    }

    const event = mapConversionEventToGoogleGa4Event(payload);
    const body = buildGoogleGa4RequestBody(payload, [event]);
    try {
      await options.client.collect(body);
      recordDedupId(sentEventIds, payload.eventId);
      return {
        status: "sent",
        eventId: payload.eventId,
        providerKind: GOOGLE_CONVERSIONS_PROVIDER_KIND,
        providerEventId: payload.orderId ?? payload.eventId,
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
      readonly payload: ConversionEventPayload;
      readonly mapped: GoogleGa4Event;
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
          providerKind: GOOGLE_CONVERSIONS_PROVIDER_KIND,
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
          providerKind: GOOGLE_CONVERSIONS_PROVIDER_KIND,
          reason: consent.reason,
        };
        continue;
      }

      if (sentEventIds.has(payload.eventId) || batchSeen.has(payload.eventId)) {
        results[i] = {
          status: "deduplicated",
          eventId: payload.eventId,
          providerKind: GOOGLE_CONVERSIONS_PROVIDER_KIND,
          providerEventId: payload.orderId ?? payload.eventId,
        };
        continue;
      }

      batchSeen.add(payload.eventId);
      dispatchQueue.push({
        index: i,
        payload,
        mapped: mapConversionEventToGoogleGa4Event(payload),
      });
    }

    for (let offset = 0; offset < dispatchQueue.length; offset += maxBatchSize) {
      const chunk = dispatchQueue.slice(offset, offset + maxBatchSize);
      const anchor = chunk[0]!.payload;
      const body = buildGoogleGa4RequestBody(
        anchor,
        chunk.map((entry) => entry.mapped),
      );
      try {
        await options.client.collect(body);
        for (const entry of chunk) {
          recordDedupId(sentEventIds, entry.payload.eventId);
          results[entry.index] = {
            status: "sent",
            eventId: entry.payload.eventId,
            providerKind: GOOGLE_CONVERSIONS_PROVIDER_KIND,
            providerEventId: entry.payload.orderId ?? entry.payload.eventId,
          };
        }
      } catch (err) {
        for (const entry of chunk) {
          results[entry.index] = mapTransportFailure(entry.payload.eventId, err);
        }
      }
    }

    return summarizeConversionEventBatch(GOOGLE_CONVERSIONS_PROVIDER_KIND, results);
  }

  return Object.freeze({
    capabilities,
    sendEvent,
    sendBatch,
  });
}
