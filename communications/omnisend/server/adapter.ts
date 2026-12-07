/**
 * Omnisend REST API (`2026-03-15`) adapters implementing OpenLup Tier 1
 * `EcommerceEventsPort` and `ConsentPushPort`.
 */

import {
  createConsentPushReceipt,
  resolveConsentPushChannel,
  type ConsentPushPort,
  type ConsentPushRequest,
  type ConsentPushResult,
  type EcommerceEvent,
  type EcommerceEventExportRequest,
  type EcommerceEventExportResult,
  type EcommerceEventsPort,
  type SyncAudience,
  type SyncBinding,
} from "@openlup/platform/communications";
import {
  createOmnisendHttpClient,
  OMNISEND_API_VERSION,
  OmnisendTransportError,
  type OmnisendClient,
  type OmnisendEventPayload,
} from "./client-contract.js";

export const OMNISEND_PROVIDER_KIND = "omnisend" as const;
const CONTROL_CHAR_PATTERN = /[\r\n\p{Cc}\p{Cf}]/u;

export interface OmnisendStaticCapabilities {
  readonly providerKind: typeof OMNISEND_PROVIDER_KIND;
  readonly apiVersion: typeof OMNISEND_API_VERSION;
  readonly ecommerceEvents: true;
  readonly consentPushChannels: readonly ["email", "sms"];
  readonly webhookAuth: "hmac-sha256-raw";
  readonly egressGuarded: true;
}

export const omnisendStaticCapabilities: OmnisendStaticCapabilities = Object.freeze({
  providerKind: OMNISEND_PROVIDER_KIND,
  apiVersion: OMNISEND_API_VERSION,
  ecommerceEvents: true,
  consentPushChannels: ["email", "sms"] as const,
  webhookAuth: "hmac-sha256-raw",
  egressGuarded: true,
});

export function projectOmnisendStaticCapabilities(): OmnisendStaticCapabilities {
  return omnisendStaticCapabilities;
}

export interface CreateOmnisendEcommerceEventsPortOptions {
  readonly client?: OmnisendClient;
  readonly apiKey?: string;
  readonly fetchImpl?: typeof fetch;
  readonly clock?: () => number;
  readonly binding: SyncBinding;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
}

export interface CreateOmnisendConsentPushPortOptions {
  readonly client?: OmnisendClient;
  readonly apiKey?: string;
  readonly fetchImpl?: typeof fetch;
  readonly clock?: () => number;
  readonly binding: SyncBinding;
  readonly audience: Extract<SyncAudience, { readonly kind: "audience" }>;
  readonly evidenceReference?: string;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
}

function resolveClient(options: {
  readonly client?: OmnisendClient;
  readonly apiKey?: string;
  readonly fetchImpl?: typeof fetch;
  readonly clock?: () => number;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
}): OmnisendClient {
  if (options.client) return options.client;
  if (!options.fetchImpl) {
    throw new TypeError("Omnisend adapter requires either client or fetchImpl with apiKey");
  }
  return createOmnisendHttpClient({
    apiKey: options.apiKey ?? "",
    fetchImpl: options.fetchImpl,
    ...(options.clock ? { clock: options.clock } : {}),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.maxResponseBytes !== undefined
      ? { maxResponseBytes: options.maxResponseBytes }
      : {}),
  });
}

function sameBinding(a: SyncBinding, b: SyncBinding): boolean {
  return (
    a.account === b.account
    && a.environment === b.environment
    && a.namespace === b.namespace
    && a.mappingVersion === b.mappingVersion
  );
}

function sameAudience(a: SyncAudience, b: SyncAudience): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === "audience" && b.kind === "audience") {
    return a.reference === b.reference;
  }
  return true;
}

function minorToDecimalNumber(amountMinor: number, exponent: number): number {
  const factor = 10 ** exponent;
  return Math.round(amountMinor) / factor;
}

function mapEcommerceEventToOmnisend(
  request: EcommerceEventExportRequest,
): OmnisendEventPayload {
  const event: EcommerceEvent = request.event;
  const exponent = request.currencyExponent ?? 2;

  let properties: Record<string, unknown>;
  switch (event.sourceType) {
    case "order.paid":
      properties = {
        orderID: event.data.orderId,
        settlementIntentId: event.data.settlementIntentId,
        purchaseKind: event.data.purchaseKind,
        currency: event.data.currency,
        totalPrice: minorToDecimalNumber(event.data.amountMinor, exponent),
        lineItems: event.data.lines.map((line) => ({
          productSKU: line.sku,
          quantity: line.quantity,
          price: minorToDecimalNumber(line.amountMinor, exponent),
        })),
      };
      break;
    case "order.refund_status_changed":
      properties = {
        orderID: event.data.orderId,
        refundStatus: event.data.status,
      };
      break;
    case "checkout.recovery_qualified":
      properties = {
        orderID: event.data.orderId,
        expiresAt: event.data.expiresAt,
      };
      break;
    case "subscription.created":
    case "subscription.paused":
    case "subscription.resumed":
    case "subscription.cancelled":
      properties = {
        subscriptionID: event.data.subscriptionId,
      };
      break;
  }

  return {
    eventName: `openlup.${event.sourceType}`,
    eventID: event.sourceId,
    eventTime: event.occurredAt,
    contact: { id: request.profileId },
    properties: {
      ...properties,
      classification: request.classification,
      generation: request.generation,
      authorityReference: request.authorityReference,
    },
  };
}

export function createOmnisendEcommerceEventsPort(
  options: CreateOmnisendEcommerceEventsPortOptions,
): EcommerceEventsPort {
  const client = resolveClient(options);
  const clock = options.clock ?? (() => Date.now());
  const expectedBinding = Object.freeze({ ...options.binding });

  return {
    async exportEvent(
      request: EcommerceEventExportRequest,
      context?: Readonly<{ signal?: AbortSignal; deadlineMs?: number }>,
    ): Promise<EcommerceEventExportResult> {
      if (!sameBinding(request.binding, expectedBinding)) {
        return { kind: "refused", reason: "binding_mismatch" };
      }
      if (
        typeof request.profileId !== "string"
        || request.profileId.trim().length === 0
        || request.profileId.includes("@")
        || CONTROL_CHAR_PATTERN.test(request.profileId)
      ) {
        return { kind: "refused", reason: "invalid_profile_id" };
      }
      if (
        typeof request.authorityReference !== "string"
        || request.authorityReference.trim().length === 0
      ) {
        return { kind: "refused", reason: "missing_authority" };
      }
      if (context?.deadlineMs !== undefined && context.deadlineMs <= clock()) {
        return { kind: "refused", reason: "deadline_exceeded" };
      }
      if (context?.signal?.aborted) {
        return { kind: "retryable", reason: "host", afterSeconds: 1 };
      }

      const payload = mapEcommerceEventToOmnisend(request);
      try {
        await client.sendEvent(payload, context?.signal);
        return { kind: "accepted" };
      } catch (error) {
        if (error instanceof OmnisendTransportError) {
          if (error.httpStatus === 429) {
            return {
              kind: "retryable",
              reason: error.code === "omnisend_rate_limited_cooldown" ? "cooling" : "provider",
              afterSeconds: error.retryAfterSeconds ?? 60,
            };
          }
          if (error.retryable) {
            return { kind: "retryable", reason: "provider", afterSeconds: 15 };
          }
          return { kind: "unknown", reason: "acceptance_ambiguous" };
        }
        return { kind: "unknown", reason: "dispatch_unresolved" };
      }
    },
  };
}

export function createOmnisendConsentPushPort(
  options: CreateOmnisendConsentPushPortOptions,
): ConsentPushPort {
  const client = resolveClient(options);
  const clock = options.clock ?? (() => Date.now());
  const replayCache = new Map<string, ConsentPushResult>();

  const capabilities: ConsentPushPort["capabilities"] = Object.freeze({
    binding: Object.freeze({ ...options.binding }),
    audience: Object.freeze({ ...options.audience }),
    operations: Object.freeze({
      "profile.sync": Object.freeze({ state: "unsupported" as const }),
      "consent.read": Object.freeze({ state: "unsupported" as const }),
      "erasure.request": Object.freeze({ state: "unsupported" as const }),
      "erasure.read": Object.freeze({ state: "unsupported" as const }),
      "consent.push": Object.freeze({
        state: "supported" as const,
        evidenceReference: options.evidenceReference ?? `omnisend:${OMNISEND_API_VERSION}:consent`,
        maxRequestBytes: 65_536,
        maxFeedbackItems: 0,
        grantEffect: "audience" as const,
      }),
    }),
  });

  function identity(request: ConsentPushRequest) {
    return {
      binding: request.binding,
      operation: request.operation,
      subjectReference: request.subjectReference,
      requestId: request.requestId,
      generation: request.generation,
    } as const;
  }

  return {
    capabilities,
    async push(request: ConsentPushRequest): Promise<ConsentPushResult> {
      const base = identity(request);

      if (!sameBinding(request.binding, capabilities.binding)) {
        return { ...base, kind: "refused", reason: "binding" };
      }
      if (request.payload.action === "grant" && request.audience.kind === "account-wide") {
        return { ...base, kind: "refused", reason: "invalid_request" };
      }
      if (
        request.audience.kind === "audience"
        && !sameAudience(request.audience, capabilities.audience)
      ) {
        return { ...base, kind: "refused", reason: "invalid_request" };
      }
      if (request.deadlineMs <= clock()) {
        return { ...base, kind: "refused", reason: "deadline" };
      }
      if (
        !request.authorizationReference.trim()
        || !request.payload.consentEvidenceReference.trim()
      ) {
        return { ...base, kind: "refused", reason: "provenance" };
      }

      const cached = replayCache.get(request.requestId);
      if (cached) {
        return cached;
      }

      const channel = resolveConsentPushChannel(request);
      try {
        await client.patchContactConsent({
          subjectReference: request.subjectReference,
          channel,
          status: request.payload.action === "grant" ? "subscribed" : "unsubscribed",
          consentEvidenceReference: request.payload.consentEvidenceReference,
          ...(request.audience.kind === "audience"
            ? { audienceReference: request.audience.reference }
            : {}),
          requestId: request.requestId,
        });
        const accepted: ConsentPushResult = {
          ...base,
          kind: "accepted",
          receipt: createConsentPushReceipt(request),
          journal: "confirmed",
          reconcileRequired: false,
        };
        replayCache.set(request.requestId, accepted);
        return accepted;
      } catch (error) {
        if (error instanceof OmnisendTransportError) {
          if (error.httpStatus === 429) {
            return {
              ...base,
              kind: "retryable",
              reason: error.code === "omnisend_rate_limited_cooldown" ? "cooling" : "provider",
              afterSeconds: error.retryAfterSeconds ?? 60,
            };
          }
          if (error.retryable) {
            return { ...base, kind: "retryable", reason: "provider", afterSeconds: 15 };
          }
          return { ...base, kind: "unknown", reason: "acceptance_ambiguous" };
        }
        return { ...base, kind: "unknown", reason: "dispatch_unresolved" };
      }
    },
  };
}
