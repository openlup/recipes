import { createHash, createHmac } from "node:crypto";
import { verifyHmacSha256 } from "@openlup/platform/adapter-kit";
import type {
  CanonicalLocalFulfillmentStatus,
  FulfillmentObservation,
  FulfillmentObservationCodecs,
  FulfillmentObservationPort,
  FulfillmentTrackingReference,
} from "@openlup/platform/fulfillment/contracts";

export const SHIPHERO_PROVIDER_REF = "shiphero" as const;
export const SHIPHERO_MAPPER_VERSION = "shiphero-graphql-v1" as const;

const DEFAULT_MAX_BODY_BYTES = 2 * 1024 * 1024;
const SAFE_REF_REGEX = /^[A-Za-z0-9][A-Za-z0-9._:=/-]{0,127}$/u;
const RFC3339_OFFSET_REGEX =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/u;

export interface ShipHeroWebhookVerifierOptions {
  /** One or more ShipHero API secrets for base64 `x-shiphero-hmac-sha256` verification and rotation. */
  readonly webhookSigningSecrets: readonly string[];
  /** Optional carrier tracking URL approval predicate matching host policy. */
  readonly approveTrackingUrl?: ((url: string) => boolean) | undefined;
  /** Optional explicit observation codecs matching host policy. */
  readonly observationCodecs?: FulfillmentObservationCodecs | undefined;
  /** Optional maximum raw webhook body size in bytes (defaults to 2 MiB). */
  readonly maxBodyBytes?: number | undefined;
}

export interface MappedShipHeroStatus {
  readonly canonicalStatus: CanonicalLocalFulfillmentStatus;
  readonly eventKind: FulfillmentObservation["eventKind"];
  readonly recovery: "provider_recovered" | "delivery_only" | "manual" | null;
}

export function deterministicEvidenceReference(digestHex: string): `evidence:${string}` {
  const hex = digestHex.slice(0, 32).padEnd(32, "0");
  const variantNibble = ((parseInt(hex.slice(16, 17), 16) & 0x3) | 0x8).toString(16);
  return `evidence:${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${variantNibble}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** Compute base64 `x-shiphero-hmac-sha256` digest over raw body bytes. */
export function computeShipHeroWebhookSignature(
  rawBody: Uint8Array | string,
  secret: string,
): string {
  if (typeof secret !== "string" || secret.trim().length < 16) {
    throw new Error("shiphero_webhook_signing_secret_invalid");
  }
  const bodyBytes = typeof rawBody === "string" ? Buffer.from(rawBody, "utf8") : rawBody;
  return createHmac("sha256", secret).update(bodyBytes).digest("base64");
}

function normalizeToken(value: string | null | undefined): string {
  if (typeof value !== "string") return "";
  return value.trim().toUpperCase().replace(/[^A-Z0-9]+/gu, "");
}

export function mapShipHeroStatus(
  orderStatusRaw: string | null | undefined,
  shipmentStatusRaw?: string | null,
  webhookTypeRaw?: string | null,
): MappedShipHeroStatus | null {
  const order = normalizeToken(orderStatusRaw);
  const shipment = normalizeToken(shipmentStatusRaw);
  const topic = normalizeToken(webhookTypeRaw);

  const checkException = (token: string): MappedShipHeroStatus | null => {
    switch (token) {
      case "EXCEPTION":
      case "ONHOLD":
      case "HOLD":
      case "RETURNED":
      case "RETURNTOWMS":
        return { canonicalStatus: "exception", eventKind: "parcel.exception", recovery: "manual" };
      case "DELIVERYEXCEPTION":
      case "UNDELIVERABLE":
      case "LOST":
        return { canonicalStatus: "exception", eventKind: "parcel.exception", recovery: "delivery_only" };
      case "CANCELED":
      case "CANCELLED":
        return { canonicalStatus: "cancelled", eventKind: "parcel.cancelled", recovery: null };
      default:
        return null;
    }
  };

  const orderEx = checkException(order);
  if (orderEx) return orderEx;
  const shipEx = checkException(shipment);
  if (shipEx) return shipEx;
  if (topic === "ORDERCANCELED" || topic === "ORDERCANCELLED") {
    return { canonicalStatus: "cancelled", eventKind: "parcel.cancelled", recovery: null };
  }

  if (shipment === "DELIVERED" || order === "DELIVERED") {
    return { canonicalStatus: "delivered", eventKind: "order.delivered", recovery: null };
  }
  if (
    shipment === "SHIPPED" ||
    shipment === "FULFILLED" ||
    shipment === "INTRANSIT" ||
    order === "FULFILLED" ||
    order === "SHIPPED" ||
    topic === "SHIPMENTUPDATE"
  ) {
    return { canonicalStatus: "in_transit", eventKind: "order.shipped", recovery: null };
  }
  if (shipment === "PACKED" || order === "PACKED") {
    return { canonicalStatus: "packed", eventKind: "order.picked", recovery: null };
  }
  if (shipment === "PICKING" || order === "PICKING" || order === "PICKED") {
    return { canonicalStatus: "picking", eventKind: "order.processing_started", recovery: null };
  }
  if (order === "PENDING" || order === "PROCESSING" || order === "OPEN") {
    return { canonicalStatus: "provider_received", eventKind: "order.processing_started", recovery: null };
  }
  return null;
}

function getHeaderInsensitive(headers: Readonly<Record<string, string>>, target: string): string | null {
  const lowerTarget = target.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lowerTarget) return value;
  }
  return null;
}

function isValidRfc3339(value: unknown): value is string {
  return typeof value === "string" && RFC3339_OFFSET_REGEX.test(value) && Number.isFinite(Date.parse(value));
}

function safeRef(value: unknown, approveReference?: (v: string) => boolean): string | null {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) {
    return String(value);
  }
  if (typeof value !== "string") return null;
  if (/[\p{Cc}\p{Cf}]/u.test(value)) return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 256 || /[@]|[a-z][a-z0-9+.-]*:\/\//iu.test(trimmed)) return null;
  const admitted = approveReference ? approveReference(trimmed) : SAFE_REF_REGEX.test(trimmed);
  return admitted ? trimmed : null;
}

export function sanitizeTrackingUrl(
  rawUrl: string | null | undefined,
  approveTrackingUrl?: (url: string) => boolean,
  codec?: (url: string) => string | null,
): { readonly url: string | null; readonly rejected: boolean } {
  if (rawUrl == null || rawUrl === "") return { url: null, rejected: false };
  try {
    const candidate = codec ? codec(rawUrl) : rawUrl;
    if (!candidate) return { url: null, rejected: true };
    const parsed = new URL(candidate);
    const allowed =
      parsed.protocol === "https:" &&
      !parsed.username &&
      !parsed.password &&
      (Boolean(codec) || (!parsed.search && !parsed.hash)) &&
      Boolean(approveTrackingUrl?.(parsed.href));
    return allowed ? { url: parsed.href, rejected: false } : { url: null, rejected: true };
  } catch {
    return { url: null, rejected: true };
  }
}

export function buildNormalizedTrackingRefs(input: {
  readonly rawTracking: readonly {
    readonly trackingNumber?: unknown;
    readonly carrierCode?: unknown;
    readonly serviceRef?: unknown;
    readonly trackingUrl?: unknown;
  }[];
  readonly approveTrackingUrl?: ((url: string) => boolean) | undefined;
  readonly codecs?: FulfillmentObservationCodecs | undefined;
}): {
  readonly trackingRefs: readonly FulfillmentTrackingReference[];
  readonly rejectedTrackingRefs: number;
  readonly rejectedTrackingUrls: number;
  readonly redactedFieldCount: number;
} {
  const trackingRefs: FulfillmentTrackingReference[] = [];
  let rejectedTrackingRefs = 0;
  let rejectedTrackingUrls = 0;
  let redactedFieldCount = 0;

  for (const item of input.rawTracking) {
    if (item.trackingNumber == null) continue;
    const trackingNumber = safeRef(item.trackingNumber, input.codecs?.approveReference);
    if (!trackingNumber) {
      rejectedTrackingRefs += 1;
      redactedFieldCount += 1;
      continue;
    }

    let serviceRef: string | null = null;
    if (item.serviceRef != null) {
      serviceRef = safeRef(item.serviceRef, input.codecs?.approveReference);
      if (serviceRef === null) redactedFieldCount += 1;
    }

    let carrierRef: string | null = null;
    if (item.carrierCode != null) {
      const rawCarrier = typeof item.carrierCode === "string" ? item.carrierCode.trim() : "";
      const unsafe =
        !rawCarrier ||
        /[\p{Cc}\p{Cf}\s@]/u.test(rawCarrier) ||
        /[a-z][a-z0-9+.-]*:\/\//iu.test(rawCarrier);
      const lowered = unsafe ? "" : rawCarrier.toLowerCase();
      const admitted = lowered && SAFE_REF_REGEX.test(lowered) ? lowered : null;
      if (admitted === null) redactedFieldCount += 1;
      else carrierRef = admitted;
    }

    const urlCheck = sanitizeTrackingUrl(
      typeof item.trackingUrl === "string" ? item.trackingUrl : null,
      input.approveTrackingUrl,
      input.codecs?.trackingUrl,
    );
    if (urlCheck.rejected) {
      rejectedTrackingUrls += 1;
      redactedFieldCount += 1;
    }

    trackingRefs.push({
      trackingNumber,
      carrierRef,
      serviceRef,
      publicUrl: urlCheck.url,
    });
  }

  return { trackingRefs, rejectedTrackingRefs, rejectedTrackingUrls, redactedFieldCount };
}

/**
 * Auth-before-parse `FulfillmentObservationPort` for ShipHero webhooks signed with
 * base64 `x-shiphero-hmac-sha256` via `@openlup/platform/adapter-kit`'s `verifyHmacSha256`.
 */
export function createShipHeroWebhookVerifier(
  options: ShipHeroWebhookVerifierOptions,
): FulfillmentObservationPort {
  if (
    options.webhookSigningSecrets.length === 0 ||
    options.webhookSigningSecrets.some((s) => typeof s !== "string" || s.trim().length < 16)
  ) {
    throw new Error("shiphero_webhook_signing_secret_invalid");
  }
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  if (!Number.isFinite(maxBodyBytes) || maxBodyBytes <= 0) {
    throw new Error("shiphero_webhook_max_body_bytes_invalid");
  }
  const secrets = options.webhookSigningSecrets.map((s) => s);

  return {
    async verifyAndNormalize(input) {
      const signature = getHeaderInsensitive(input.headers, "x-shiphero-hmac-sha256")?.trim() ?? "";
      if (!signature) {
        return {
          kind: "refused",
          refusal: { reason: "untrusted", phase: "verify", retryable: false },
        };
      }
      if (input.rawBody.byteLength > maxBodyBytes) {
        return {
          kind: "refused",
          refusal: { reason: "malformed", phase: "verify", retryable: false },
        };
      }

      const authentic = verifyHmacSha256({
        payload: input.rawBody,
        signature,
        secrets,
        encoding: "base64",
      });
      if (!authentic) {
        return {
          kind: "refused",
          refusal: { reason: "untrusted", phase: "verify", retryable: false },
        };
      }

      if (!isValidRfc3339(input.receivedAt)) {
        return {
          kind: "refused",
          refusal: { reason: "malformed", phase: "normalize", retryable: false },
          diagnostics: { invalidTimestamp: true },
        };
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(new TextDecoder().decode(input.rawBody));
      } catch {
        return {
          kind: "refused",
          refusal: { reason: "malformed", phase: "normalize", retryable: false },
        };
      }

      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return {
          kind: "refused",
          refusal: { reason: "malformed", phase: "normalize", retryable: false },
        };
      }

      const envelope = parsed as Record<string, unknown>;
      const webhookType =
        typeof envelope["webhook_type"] === "string" ? envelope["webhook_type"].trim() : "";
      const fulfillment =
        envelope["fulfillment"] &&
        typeof envelope["fulfillment"] === "object" &&
        !Array.isArray(envelope["fulfillment"])
          ? (envelope["fulfillment"] as Record<string, unknown>)
          : envelope;

      const orderId = safeRef(
        fulfillment["order_id"] ?? envelope["order_id"],
        options.observationCodecs?.approveReference,
      );
      const orderNumber = safeRef(
        fulfillment["order_number"] ?? envelope["order_number"],
        options.observationCodecs?.approveReference,
      );
      const externalRef = orderId ?? orderNumber;
      if (!externalRef) {
        return {
          kind: "refused",
          refusal: { reason: "missing_correlation", phase: "normalize", retryable: false },
          diagnostics: { rejectedCorrelationRefs: 1 },
        };
      }

      const orderStatus =
        typeof fulfillment["fulfillment_status"] === "string"
          ? fulfillment["fulfillment_status"].trim()
          : typeof envelope["fulfillment_status"] === "string"
            ? envelope["fulfillment_status"].trim()
            : "";
      const shipmentStatus =
        typeof fulfillment["shipment_status"] === "string"
          ? fulfillment["shipment_status"].trim()
          : typeof fulfillment["status"] === "string"
            ? fulfillment["status"].trim()
            : null;

      const mapped = mapShipHeroStatus(orderStatus, shipmentStatus, webhookType);
      if (!mapped) {
        return {
          kind: "refused",
          refusal: { reason: "unsupported_event", phase: "normalize", retryable: false },
        };
      }

      const occurredAtRaw =
        fulfillment["created_at"] ?? envelope["created_at"] ?? envelope["occurred_at"];
      let occurredAt: string;
      if (occurredAtRaw !== undefined && occurredAtRaw !== null) {
        if (!isValidRfc3339(occurredAtRaw)) {
          return {
            kind: "refused",
            refusal: { reason: "malformed", phase: "normalize", retryable: false },
            diagnostics: { invalidTimestamp: true },
          };
        }
        occurredAt = new Date(Date.parse(occurredAtRaw)).toISOString();
      } else {
        occurredAt = new Date(Date.parse(input.receivedAt)).toISOString();
      }
      const receivedAt = new Date(Date.parse(input.receivedAt)).toISOString();

      const digest = createHash("sha256").update(input.rawBody).digest("hex");
      const rawRef = deterministicEvidenceReference(digest);

      const shipmentId = safeRef(
        fulfillment["shipment_id"] ?? fulfillment["shipment_uuid"],
        options.observationCodecs?.approveReference,
      );
      const occurrenceKey = shipmentId ?? `sh_${digest.slice(0, 24)}`;
      const eventKey = `shiphero:${externalRef}:${mapped.eventKind}:${mapped.canonicalStatus}:${occurredAt}:${occurrenceKey}`;
      const factId = `sh_fact_${createHash("sha256").update(eventKey).digest("hex").slice(0, 24)}`;

      const trackingEntries: {
        trackingNumber?: unknown;
        carrierCode?: unknown;
        serviceRef?: unknown;
        trackingUrl?: unknown;
      }[] = [];
      if (fulfillment["tracking_number"] !== undefined) {
        trackingEntries.push({
          trackingNumber: fulfillment["tracking_number"],
          carrierCode: fulfillment["shipping_carrier"] ?? fulfillment["carrier"],
          serviceRef: fulfillment["shipping_method"],
          trackingUrl: fulfillment["tracking_url"],
        });
      }

      const tracking = buildNormalizedTrackingRefs({
        rawTracking: trackingEntries,
        approveTrackingUrl: options.approveTrackingUrl,
        codecs: options.observationCodecs,
      });

      const diagnostics: NonNullable<FulfillmentObservation["diagnostics"]> = {};
      if (tracking.rejectedTrackingRefs > 0 || tracking.rejectedTrackingUrls > 0) {
        diagnostics.admission = {
          rejectedTrackingRefs: tracking.rejectedTrackingRefs,
          rejectedTrackingUrls: tracking.rejectedTrackingUrls,
        };
      }
      if (tracking.redactedFieldCount > 0) {
        diagnostics.redactedFieldCount = tracking.redactedFieldCount;
      }

      const observation: FulfillmentObservation = {
        eventKey,
        correlation: {
          orderRef: null,
          fulfillmentRef: null,
          externalRef,
          orderNumber,
          providerFulfillmentRef: shipmentId ?? externalRef,
          parcelRef: orderNumber,
        },
        providerStatus: {
          primary: safeRef(orderStatus) ?? safeRef(webhookType) ?? null,
          subStatus: safeRef(shipmentStatus),
        },
        fact: {
          schemaVersion: 1,
          mapperVersion: SHIPHERO_MAPPER_VERSION,
          factId,
          providerKind: SHIPHERO_PROVIDER_REF,
          fulfillmentReference: externalRef,
          canonicalStatus: mapped.canonicalStatus,
          provenance: {
            source: "provider_webhook",
            authority: "provider_asserted",
          },
          occurredAt,
          receivedAt,
          rawEvent: {
            reference: rawRef,
            digestAlgorithm: "sha256",
            digest,
          },
        },
        eventKind: mapped.eventKind,
        firstReceivedAt: receivedAt,
        trackingRefs: tracking.trackingRefs,
        intake: {
          occurredAt,
          occurrenceKey,
          recovery: mapped.recovery,
        },
        ...(Object.keys(diagnostics).length > 0 ? { diagnostics } : {}),
      };

      return { kind: "verified", observation };
    },
  };
}
