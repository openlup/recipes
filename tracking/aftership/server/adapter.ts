import {
  createRetryAfterCooldown,
  verifyHmacSha256,
  type RetryAfterCooldown,
} from "@openlup/platform/adapter-kit";
import type {
  CarrierTrackingCapabilities,
  CarrierTrackingCheckpoint,
  CarrierTrackingLookupRequest,
  CarrierTrackingPort,
  CarrierTrackingRegisterRequest,
  CarrierTrackingResult,
  CarrierTrackingSnapshot,
  CarrierTrackingStatus,
} from "@openlup/platform/shipping";
import {
  AfterShipClientError,
  AFTERSHIP_WEBHOOK_SIGNATURE_HEADER,
  createAfterShipHttpClient,
  type AfterShipCheckpointPayload,
  type AfterShipClient,
  type AfterShipFetchLike,
  type AfterShipTrackingPayload,
} from "./client-contract.js";

export const AFTERSHIP_PROVIDER_KIND = "aftership" as const;

export const AFTERSHIP_STATIC_CAPABILITIES: CarrierTrackingCapabilities = Object.freeze({
  registerTracking: true,
  lookupTracking: true,
  webhookNormalization: true,
});

export function projectAfterShipStaticCapabilities(
  capabilities: CarrierTrackingCapabilities = AFTERSHIP_STATIC_CAPABILITIES,
): CarrierTrackingCapabilities {
  return {
    registerTracking: capabilities.registerTracking,
    lookupTracking: capabilities.lookupTracking,
    webhookNormalization: capabilities.webhookNormalization,
  };
}

export type AfterShipCarrierTrackingAdapterOptions =
  | {
      readonly client: AfterShipClient;
      readonly clock?: () => number;
      readonly maxCooldownSeconds?: number;
    }
  | {
      readonly apiKey: string;
      readonly fetchImpl: AfterShipFetchLike;
      readonly timeoutMs?: number;
      readonly maxResponseBytes?: number;
      readonly clock?: () => number;
      readonly maxCooldownSeconds?: number;
    };

const ISO_COUNTRY_PATTERN = /^[A-Z]{2}$/u;
const ISO_8601_WITH_TZ_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u;
const ISO_DATE_ONLY_PATTERN = /^\d{4}-\d{2}-\d{2}$/u;
const ISO_DATETIME_NAIVE_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?$/u;

export function mapAfterShipTagToStatus(
  tag: string | undefined,
  subtag?: string,
): CarrierTrackingStatus {
  if (typeof subtag === "string") {
    const normalizedSubtag = subtag.trim().toLowerCase();
    if (
      normalizedSubtag.includes("return") ||
      normalizedSubtag === "exception_010" ||
      normalizedSubtag === "exception_011"
    ) {
      return "return_to_sender";
    }
  }
  switch (tag?.trim()) {
    case "Pending":
    case "InfoReceived":
      return "pre_transit";
    case "InTransit":
      return "in_transit";
    case "OutForDelivery":
      return "out_for_delivery";
    case "AttemptFail":
      return "delivery_attempted";
    case "Delivered":
      return "delivered";
    case "AvailableForPickup":
      return "available_for_pickup";
    case "Exception":
      return "exception";
    case "Expired":
      return "expired";
    default:
      return "unknown";
  }
}

function normalizeIsoTimestamp(raw: string | null | undefined): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return undefined;
  if (ISO_8601_WITH_TZ_PATTERN.test(trimmed) && !Number.isNaN(Date.parse(trimmed))) {
    return trimmed;
  }
  if (ISO_DATETIME_NAIVE_PATTERN.test(trimmed)) {
    const withUtc = `${trimmed}Z`;
    if (!Number.isNaN(Date.parse(withUtc))) return withUtc;
  }
  if (ISO_DATE_ONLY_PATTERN.test(trimmed)) {
    const withMidnightUtc = `${trimmed}T00:00:00Z`;
    if (!Number.isNaN(Date.parse(withMidnightUtc))) return withMidnightUtc;
  }
  const parsedMs = Date.parse(trimmed);
  if (!Number.isNaN(parsedMs)) {
    return new Date(parsedMs).toISOString();
  }
  return undefined;
}

function trimOptional(value: string | null | undefined, maxLength: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;
  return trimmed.length <= maxLength ? trimmed : trimmed.slice(0, maxLength);
}

function normalizeCountryCode(value: string | null | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const upper = value.trim().toUpperCase();
  return ISO_COUNTRY_PATTERN.test(upper) ? upper : undefined;
}

function normalizeCheckpoint(raw: AfterShipCheckpointPayload): CarrierTrackingCheckpoint | null {
  const occurredAtIso = normalizeIsoTimestamp(raw.checkpoint_time);
  if (!occurredAtIso) return null;

  const status = mapAfterShipTagToStatus(raw.tag, raw.subtag);
  const message =
    trimOptional(raw.message, 512) ??
    trimOptional(raw.subtag_message, 512) ??
    trimOptional(raw.tag, 512) ??
    "Tracking status updated";
  const city = trimOptional(raw.city, 160);
  const subdivision = trimOptional(raw.state, 64);
  const postalCode = trimOptional(raw.zip, 32);
  const countryCode = normalizeCountryCode(raw.country_iso2 ?? raw.country_region);
  const rawStatusCode = trimOptional(raw.subtag ?? raw.tag, 128);

  return {
    occurredAtIso,
    status,
    message,
    ...(city !== undefined ? { city } : {}),
    ...(subdivision !== undefined ? { subdivision } : {}),
    ...(postalCode !== undefined ? { postalCode } : {}),
    ...(countryCode !== undefined ? { countryCode } : {}),
    ...(rawStatusCode !== undefined ? { rawStatusCode } : {}),
  };
}

export function normalizeAfterShipTrackingSnapshot(
  payload: AfterShipTrackingPayload,
  fallbackTrackingNumber?: string,
  fallbackCarrierCode?: string,
): CarrierTrackingSnapshot | null {
  const trackingNumber =
    trimOptional(payload.tracking_number, 128) ?? trimOptional(fallbackTrackingNumber, 128);
  const carrierCode =
    trimOptional(payload.slug, 64) ?? trimOptional(fallbackCarrierCode, 64) ?? "unknown";
  if (!trackingNumber) return null;

  const status = mapAfterShipTagToStatus(payload.tag, payload.subtag);
  const checkpoints: CarrierTrackingCheckpoint[] = [];
  if (Array.isArray(payload.checkpoints)) {
    for (const rawCp of payload.checkpoints) {
      const normalized = normalizeCheckpoint(rawCp);
      if (normalized) checkpoints.push(normalized);
    }
  }
  checkpoints.sort((a, b) => Date.parse(a.occurredAtIso) - Date.parse(b.occurredAtIso));

  const deliveredCheckpoint =
    status === "delivered"
      ? [...checkpoints].reverse().find((cp) => cp.status === "delivered")
      : undefined;
  const deliveredAtIso =
    normalizeIsoTimestamp(payload.shipment_delivery_date) ?? deliveredCheckpoint?.occurredAtIso;
  const estimatedDeliveryAtIso =
    normalizeIsoTimestamp(payload.expected_delivery) ??
    normalizeIsoTimestamp(payload.courier_estimated_delivery_date?.estimated_delivery_date);
  const providerTrackingId = trimOptional(payload.id, 160);

  return {
    trackingNumber,
    carrierCode,
    status,
    ...(deliveredAtIso !== undefined ? { deliveredAtIso } : {}),
    ...(estimatedDeliveryAtIso !== undefined ? { estimatedDeliveryAtIso } : {}),
    checkpoints,
    ...(providerTrackingId !== undefined ? { providerTrackingId } : {}),
  };
}

function mapAdapterFailure(err: unknown, cooldown: RetryAfterCooldown): CarrierTrackingResult {
  if (err instanceof AfterShipClientError) {
    if (err.kind === "not_found") {
      return {
        ok: false,
        reason: "not_found",
        retryable: false,
        message: "Tracking record was not found.",
      };
    }
    if (err.kind === "rate_limited") {
      cooldown.recordRetryAfter(err.retryAfterSeconds);
      return {
        ok: false,
        reason: "rate_limited",
        retryable: true,
        message: "AfterShip API rate limit exceeded.",
      };
    }
    if (err.kind === "auth_failed" || err.kind === "invalid_config") {
      return {
        ok: false,
        reason: "configuration_error",
        retryable: false,
        message: "AfterShip adapter configuration or credentials were rejected.",
      };
    }
    return {
      ok: false,
      reason: "provider_rejected",
      retryable: err.retryable,
      message: err.retryable
        ? "AfterShip tracking service is temporarily unavailable."
        : "AfterShip rejected the tracking request.",
    };
  }
  return {
    ok: false,
    reason: "provider_rejected",
    retryable: true,
    message: "AfterShip tracking request failed.",
  };
}

export function createAfterShipCarrierTrackingAdapter(
  options: AfterShipCarrierTrackingAdapterOptions,
): CarrierTrackingPort {
  const client: AfterShipClient =
    "client" in options
      ? options.client
      : createAfterShipHttpClient({
          apiKey: options.apiKey,
          fetchImpl: options.fetchImpl,
          ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
          ...(options.maxResponseBytes !== undefined
            ? { maxResponseBytes: options.maxResponseBytes }
            : {}),
          ...(options.clock !== undefined ? { clock: options.clock } : {}),
        });

  const cooldown = createRetryAfterCooldown({
    ...(options.clock !== undefined ? { clock: options.clock } : {}),
    ...(options.maxCooldownSeconds !== undefined
      ? { maxCooldownSeconds: options.maxCooldownSeconds }
      : {}),
  });

  const capabilities = AFTERSHIP_STATIC_CAPABILITIES;

  return Object.freeze({
    providerKind: AFTERSHIP_PROVIDER_KIND,
    capabilities,

    async lookupTracking(request: CarrierTrackingLookupRequest): Promise<CarrierTrackingResult> {
      const trackingNumber =
        typeof request.trackingNumber === "string" ? request.trackingNumber.trim() : "";
      if (trackingNumber.length === 0) {
        return {
          ok: false,
          reason: "invalid_tracking_number",
          retryable: false,
          message: "Tracking number must be non-blank.",
        };
      }
      if (cooldown.isCoolingDown()) {
        return {
          ok: false,
          reason: "rate_limited",
          retryable: true,
          message: "AfterShip adapter is cooling down after a rate limit response.",
        };
      }

      try {
        const payload = await client.getTracking({
          trackingNumber,
          ...(request.carrierCode !== undefined ? { carrierCode: request.carrierCode } : {}),
          ...(request.providerTrackingId !== undefined
            ? { providerTrackingId: request.providerTrackingId }
            : {}),
          ...(request.signal !== undefined ? { signal: request.signal } : {}),
        });
        if (!payload) {
          return {
            ok: false,
            reason: "not_found",
            retryable: false,
            message: "Tracking record was not found.",
          };
        }
        const snapshot = normalizeAfterShipTrackingSnapshot(
          payload,
          trackingNumber,
          request.carrierCode,
        );
        if (!snapshot) {
          return {
            ok: false,
            reason: "provider_rejected",
            retryable: true,
            message: "AfterShip returned a malformed tracking snapshot.",
          };
        }
        return { ok: true, snapshot };
      } catch (err) {
        return mapAdapterFailure(err, cooldown);
      }
    },

    async registerTracking(request: CarrierTrackingRegisterRequest): Promise<CarrierTrackingResult> {
      const trackingNumber =
        typeof request.trackingNumber === "string" ? request.trackingNumber.trim() : "";
      if (trackingNumber.length === 0) {
        return {
          ok: false,
          reason: "invalid_tracking_number",
          retryable: false,
          message: "Tracking number must be non-blank.",
        };
      }
      if (cooldown.isCoolingDown()) {
        return {
          ok: false,
          reason: "rate_limited",
          retryable: true,
          message: "AfterShip adapter is cooling down after a rate limit response.",
        };
      }

      const carrierCode = trimOptional(request.carrierCode, 64)?.toLowerCase();
      const orderId = trimOptional(request.orderRef, 128);
      const destinationCountry = normalizeCountryCode(request.destinationCountryCode);
      const destinationPostalCode = trimOptional(request.destinationPostalCode, 32);

      try {
        const created = await client.createTracking({
          payload: {
            tracking_number: trackingNumber,
            ...(carrierCode !== undefined ? { slug: carrierCode } : {}),
            ...(orderId !== undefined ? { order_id: orderId } : {}),
            ...(destinationCountry !== undefined
              ? { destination_country_region: destinationCountry }
              : {}),
            ...(destinationPostalCode !== undefined
              ? { destination_postal_code: destinationPostalCode }
              : {}),
          },
          ...(request.idempotencyKey !== undefined
            ? { idempotencyKey: request.idempotencyKey }
            : {}),
          ...(request.signal !== undefined ? { signal: request.signal } : {}),
        });
        const snapshot = normalizeAfterShipTrackingSnapshot(created, trackingNumber, carrierCode);
        if (!snapshot) {
          return {
            ok: false,
            reason: "provider_rejected",
            retryable: true,
            message: "AfterShip returned a malformed tracking snapshot.",
          };
        }
        return { ok: true, snapshot };
      } catch (err) {
        if (err instanceof AfterShipClientError && err.kind === "already_exists") {
          try {
            const existing = await client.getTracking({
              trackingNumber,
              ...(carrierCode !== undefined ? { carrierCode } : {}),
              ...(request.signal !== undefined ? { signal: request.signal } : {}),
            });
            if (existing) {
              const snapshot = normalizeAfterShipTrackingSnapshot(
                existing,
                trackingNumber,
                carrierCode,
              );
              if (snapshot) {
                return { ok: true, snapshot };
              }
            }
          } catch (readbackErr) {
            return mapAdapterFailure(readbackErr, cooldown);
          }
        }
        return mapAdapterFailure(err, cooldown);
      }
    },
  });
}

export interface VerifyAfterShipWebhookInput {
  readonly rawBody: string | Uint8Array;
  readonly headers: Readonly<Record<string, string | string[] | undefined>> | Headers;
  readonly secrets: readonly string[];
}

function readHeaderCaseInsensitive(
  headers: Readonly<Record<string, string | string[] | undefined>> | Headers,
  name: string,
): string | undefined {
  if (headers instanceof Headers) {
    return headers.get(name) ?? undefined;
  }
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === target) {
      if (Array.isArray(value)) return value[0];
      return value;
    }
  }
  return undefined;
}

/**
 * Verifies an AfterShip webhook request using the `aftership-hmac-sha256`
 * base64-encoded HMAC-SHA256 signature over the raw request body.
 */
export function verifyAfterShipWebhook(input: VerifyAfterShipWebhookInput): boolean {
  const signature = readHeaderCaseInsensitive(input.headers, AFTERSHIP_WEBHOOK_SIGNATURE_HEADER);
  if (!signature || signature.trim().length === 0) {
    return false;
  }
  return verifyHmacSha256({
    payload: input.rawBody,
    signature: signature.trim(),
    secrets: input.secrets,
    encoding: "base64",
  });
}

export type AfterShipWebhookNormalizationResult =
  | {
      readonly ok: true;
      readonly eventId?: string;
      readonly eventType: string;
      readonly snapshot: CarrierTrackingSnapshot;
    }
  | {
      readonly ok: false;
      readonly reason: "invalid_signature" | "invalid_payload";
      readonly message: string;
    };

export function normalizeAfterShipWebhookEvent(
  input: VerifyAfterShipWebhookInput,
): AfterShipWebhookNormalizationResult {
  if (!verifyAfterShipWebhook(input)) {
    return {
      ok: false,
      reason: "invalid_signature",
      message: "AfterShip webhook signature verification failed.",
    };
  }
  const bodyText =
    typeof input.rawBody === "string"
      ? input.rawBody
      : new TextDecoder().decode(input.rawBody);

  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    return {
      ok: false,
      reason: "invalid_payload",
      message: "AfterShip webhook body is not valid JSON.",
    };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return {
      ok: false,
      reason: "invalid_payload",
      message: "AfterShip webhook payload must be a JSON object.",
    };
  }
  const record = parsed as Record<string, unknown>;
  const eventType = typeof record["event"] === "string" ? record["event"].trim() : "";
  const msg = record["msg"];
  if (!eventType || typeof msg !== "object" || msg === null || Array.isArray(msg)) {
    return {
      ok: false,
      reason: "invalid_payload",
      message: "AfterShip webhook payload is missing required event or msg fields.",
    };
  }
  const snapshot = normalizeAfterShipTrackingSnapshot(msg as AfterShipTrackingPayload);
  if (!snapshot) {
    return {
      ok: false,
      reason: "invalid_payload",
      message: "AfterShip webhook msg could not be normalized into a tracking snapshot.",
    };
  }
  const eventId = trimOptional(
    typeof record["event_id"] === "string" ? record["event_id"] : undefined,
    128,
  );
  return {
    ok: true,
    ...(eventId !== undefined ? { eventId } : {}),
    eventType,
    snapshot,
  };
}
