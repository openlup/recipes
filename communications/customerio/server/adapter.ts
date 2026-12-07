/**
 * Customer.io Track API v2 adapters implementing OpenLup Tier 1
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
  createCustomerIoHttpClient,
  CUSTOMERIO_API_VERSION,
  CustomerIoTransportError,
  type CustomerIoClient,
  type CustomerIoRegion,
  type CustomerIoTrackEntityPayload,
} from "./client-contract.js";

export const CUSTOMERIO_PROVIDER_KIND = "customerio" as const;
const CONTROL_CHAR_PATTERN = /[\r\n\p{Cc}\p{Cf}]/u;

export interface CustomerIoStaticCapabilities {
  readonly providerKind: typeof CUSTOMERIO_PROVIDER_KIND;
  readonly apiVersion: typeof CUSTOMERIO_API_VERSION;
  readonly regions: readonly ["us", "eu"];
  readonly ecommerceEvents: true;
  readonly consentPushChannels: readonly ["email", "sms"];
  readonly webhookAuth: "hmac-sha256-canonical";
  readonly egressGuarded: true;
}

export const customerIoStaticCapabilities: CustomerIoStaticCapabilities = Object.freeze({
  providerKind: CUSTOMERIO_PROVIDER_KIND,
  apiVersion: CUSTOMERIO_API_VERSION,
  regions: ["us", "eu"] as const,
  ecommerceEvents: true,
  consentPushChannels: ["email", "sms"] as const,
  webhookAuth: "hmac-sha256-canonical",
  egressGuarded: true,
});

export function projectCustomerIoStaticCapabilities(): CustomerIoStaticCapabilities {
  return customerIoStaticCapabilities;
}

export interface CreateCustomerIoEcommerceEventsPortOptions {
  readonly client?: CustomerIoClient;
  readonly siteId?: string;
  readonly apiKey?: string;
  readonly region?: CustomerIoRegion;
  readonly fetchImpl?: typeof fetch;
  readonly clock?: () => number;
  readonly binding: SyncBinding;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
}

export interface CreateCustomerIoConsentPushPortOptions {
  readonly client?: CustomerIoClient;
  readonly siteId?: string;
  readonly apiKey?: string;
  readonly region?: CustomerIoRegion;
  readonly fetchImpl?: typeof fetch;
  readonly clock?: () => number;
  readonly binding: SyncBinding;
  readonly audience: Extract<SyncAudience, { readonly kind: "audience" }>;
  readonly evidenceReference?: string;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
}

function resolveClient(options: {
  readonly client?: CustomerIoClient;
  readonly siteId?: string;
  readonly apiKey?: string;
  readonly region?: CustomerIoRegion;
  readonly fetchImpl?: typeof fetch;
  readonly clock?: () => number;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
}): CustomerIoClient {
  if (options.client) return options.client;
  if (!options.fetchImpl) {
    throw new TypeError("Customer.io adapter requires either client or fetchImpl with siteId and apiKey");
  }
  return createCustomerIoHttpClient({
    siteId: options.siteId ?? "",
    apiKey: options.apiKey ?? "",
    ...(options.region ? { region: options.region } : {}),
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

function mapEcommerceEventToCustomerIo(
  request: EcommerceEventExportRequest,
): CustomerIoTrackEntityPayload {
  const event: EcommerceEvent = request.event;
  const parsedTs = Date.parse(event.occurredAt);
  const timestamp = Number.isFinite(parsedTs) ? Math.floor(parsedTs / 1000) : undefined;
  const exponent = request.currencyExponent ?? 2;

  let dataAttrs: Record<string, unknown>;
  switch (event.sourceType) {
    case "order.paid":
      dataAttrs = {
        order_id: event.data.orderId,
        settlement_intent_id: event.data.settlementIntentId,
        purchase_kind: event.data.purchaseKind,
        amount_minor: event.data.amountMinor,
        amount: Math.round(event.data.amountMinor) / 10 ** exponent,
        currency: event.data.currency,
        lines: event.data.lines.map((line) => ({
          sku: line.sku,
          quantity: line.quantity,
          amount_minor: line.amountMinor,
        })),
      };
      break;
    case "order.refund_status_changed":
      dataAttrs = {
        order_id: event.data.orderId,
        refund_status: event.data.status,
      };
      break;
    case "checkout.recovery_qualified":
      dataAttrs = {
        order_id: event.data.orderId,
        expires_at: event.data.expiresAt,
      };
      break;
    case "subscription.created":
    case "subscription.paused":
    case "subscription.resumed":
    case "subscription.cancelled":
      dataAttrs = {
        subscription_id: event.data.subscriptionId,
      };
      break;
  }

  return {
    type: "person",
    identifiers: { id: request.profileId },
    action: "event",
    name: event.sourceType,
    ...(timestamp !== undefined ? { timestamp } : {}),
    attributes: {
      ...dataAttrs,
      source_id: event.sourceId,
      classification: request.classification,
      generation: request.generation,
      authority_reference: request.authorityReference,
    },
  };
}

export function createCustomerIoEcommerceEventsPort(
  options: CreateCustomerIoEcommerceEventsPortOptions,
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

      const payload = mapEcommerceEventToCustomerIo(request);
      try {
        await client.sendEntity(payload, request.event.sourceId, context?.signal);
        return { kind: "accepted" };
      } catch (error) {
        if (error instanceof CustomerIoTransportError) {
          if (error.httpStatus === 429) {
            return {
              kind: "retryable",
              reason: error.code === "customerio_rate_limited_cooldown" ? "cooling" : "provider",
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

export function createCustomerIoConsentPushPort(
  options: CreateCustomerIoConsentPushPortOptions,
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
        evidenceReference: options.evidenceReference ?? "customerio:track-v2:consent",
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
      const granted = request.payload.action === "grant";
      const payload: CustomerIoTrackEntityPayload = {
        type: "person",
        identifiers: { id: request.subjectReference },
        action: "identify",
        attributes: {
          ...(request.audience.kind === "account-wide" && !granted ? { unsubscribed: true } : {}),
          [`openlup_${channel}_consent`]: granted ? "subscribed" : "unsubscribed",
          openlup_consent_evidence: request.payload.consentEvidenceReference,
          ...(request.audience.kind === "audience"
            ? { openlup_audience: request.audience.reference }
            : {}),
        },
      };

      try {
        await client.sendEntity(payload, request.requestId);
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
        if (error instanceof CustomerIoTransportError) {
          if (error.httpStatus === 429) {
            return {
              ...base,
              kind: "retryable",
              reason: error.code === "customerio_rate_limited_cooldown" ? "cooling" : "provider",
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
