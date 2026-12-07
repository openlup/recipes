/**
 * Postscript SMS Marketing API v2 adapters implementing OpenLup Tier 1
 * `SmsTransport` and `ConsentPushPort` (US TCPA SMS subscriber opt-in/opt-out sync).
 */

import {
  createConsentPushReceipt,
  resolveConsentPushChannel,
  type ConsentPushPort,
  type ConsentPushRequest,
  type ConsentPushResult,
  type SyncAudience,
  type SyncBinding,
} from "@openlup/platform/communications";
import {
  guardSmsSendRequest,
  type SmsSendRequest,
  type SmsSendResult,
  type SmsTransport,
  type SmsTransportCapabilities,
} from "@openlup/platform/communications/contracts";
import {
  createPostscriptHttpClient,
  PostscriptTransportError,
  type PostscriptClient,
} from "./client-contract.js";

export const POSTSCRIPT_PROVIDER_KIND = "postscript" as const;

const CONTROL_CHAR_PATTERN = /[\r\n\p{Cc}\p{Cf}]/u;

export const POSTSCRIPT_SMS_CAPABILITIES: SmsTransportCapabilities = Object.freeze({
  transactional: true,
  marketing: true,
  otp: false,
  dunning: true,
  messagingServiceId: false,
  idempotencyKey: true,
});

export interface PostscriptStaticCapabilities {
  readonly providerKind: typeof POSTSCRIPT_PROVIDER_KIND;
  readonly transactional: boolean;
  readonly marketing: boolean;
  readonly otp: boolean;
  readonly dunning: boolean;
  readonly messagingServiceId: boolean;
  readonly idempotencyKey: boolean;
  readonly consentPushChannels: readonly ["sms"];
  readonly webhookAuth: "hmac-sha256-raw";
  readonly egressGuarded: true;
}

export const postscriptStaticCapabilities: PostscriptStaticCapabilities = Object.freeze({
  providerKind: POSTSCRIPT_PROVIDER_KIND,
  transactional: POSTSCRIPT_SMS_CAPABILITIES.transactional,
  marketing: POSTSCRIPT_SMS_CAPABILITIES.marketing,
  otp: POSTSCRIPT_SMS_CAPABILITIES.otp,
  dunning: POSTSCRIPT_SMS_CAPABILITIES.dunning,
  messagingServiceId: POSTSCRIPT_SMS_CAPABILITIES.messagingServiceId,
  idempotencyKey: POSTSCRIPT_SMS_CAPABILITIES.idempotencyKey,
  consentPushChannels: ["sms"] as const,
  webhookAuth: "hmac-sha256-raw",
  egressGuarded: true,
});

export function projectPostscriptStaticCapabilities(): PostscriptStaticCapabilities {
  return postscriptStaticCapabilities;
}

export interface CreatePostscriptSmsTransportOptions {
  readonly client?: PostscriptClient;
  readonly apiKey?: string;
  readonly fetchImpl?: typeof fetch;
  readonly clock?: () => number;
  readonly defaultKeywordId?: string;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
}

export interface CreatePostscriptConsentPushPortOptions {
  readonly client?: PostscriptClient;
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
  readonly client?: PostscriptClient;
  readonly apiKey?: string;
  readonly fetchImpl?: typeof fetch;
  readonly clock?: () => number;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
}): PostscriptClient {
  if (options.client) return options.client;
  if (!options.fetchImpl) {
    throw new TypeError("Postscript adapter requires either client or fetchImpl with apiKey");
  }
  return createPostscriptHttpClient({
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

export function createPostscriptSmsTransport(
  options: CreatePostscriptSmsTransportOptions,
): SmsTransport {
  const client = resolveClient(options);

  return {
    providerKind: POSTSCRIPT_PROVIDER_KIND,
    capabilities: POSTSCRIPT_SMS_CAPABILITIES,
    async send(request: SmsSendRequest): Promise<SmsSendResult> {
      const guardRefusal = guardSmsSendRequest(request);
      if (guardRefusal !== null) {
        return guardRefusal;
      }

      if (request.purpose === "otp") {
        return {
          ok: false,
          reason: "provider_rejected",
          retryable: false,
          message: "Postscript SMS transport does not support OTP sends.",
        };
      }

      if (
        typeof request.idempotencyKey !== "string"
        || request.idempotencyKey.trim().length === 0
        || CONTROL_CHAR_PATTERN.test(request.idempotencyKey)
      ) {
        return {
          ok: false,
          reason: "configuration_error",
          retryable: false,
          message: "SMS idempotencyKey must be a non-empty printable string.",
        };
      }

      if (typeof request.body !== "string" || request.body.trim().length === 0) {
        return {
          ok: false,
          reason: "provider_rejected",
          retryable: false,
          message: "SMS body must be non-empty.",
        };
      }

      try {
        const res = await client.sendMessage({
          toE164: request.toE164,
          body: request.body,
          purpose: request.purpose,
          idempotencyKey: request.idempotencyKey,
          ...(options.defaultKeywordId ? { keywordId: options.defaultKeywordId } : {}),
          ...(request.metadata ? { metadata: request.metadata } : {}),
        });
        return {
          ok: true,
          providerMessageId: res.id,
          status: res.status,
        };
      } catch (error) {
        if (error instanceof PostscriptTransportError) {
          if (error.httpStatus === 429) {
            return {
              ok: false,
              reason: "rate_limited",
              retryable: true,
              message: "Postscript rate limited the SMS request.",
            };
          }
          if (error.httpStatus === 401 || error.httpStatus === 403) {
            return {
              ok: false,
              reason: "configuration_error",
              retryable: false,
              message: `Postscript authentication failed (${error.code}).`,
            };
          }
          return {
            ok: false,
            reason: "provider_rejected",
            retryable: error.retryable,
            message: `Postscript SMS request failed (${error.code}).`,
          };
        }
        return {
          ok: false,
          reason: "provider_rejected",
          retryable: true,
          message: "Postscript SMS transport failed unexpectedly.",
        };
      }
    },
  };
}

export function createPostscriptConsentPushPort(
  options: CreatePostscriptConsentPushPortOptions,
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
        evidenceReference: options.evidenceReference ?? "postscript:v2:tcpa-sms",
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

      const channel = resolveConsentPushChannel(request);
      if (channel !== "sms") {
        return { ...base, kind: "refused", reason: "unsupported" };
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

      try {
        await client.pushConsent({
          action: request.payload.action,
          subjectReference: request.subjectReference,
          ...(request.audience.kind === "audience"
            ? { audienceReference: request.audience.reference }
            : {}),
          consentEvidenceReference: request.payload.consentEvidenceReference,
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
        if (error instanceof PostscriptTransportError) {
          if (error.httpStatus === 429) {
            return {
              ...base,
              kind: "retryable",
              reason: error.code === "postscript_rate_limited_cooldown" ? "cooling" : "provider",
              afterSeconds: error.retryAfterSeconds ?? 60,
            };
          }
          if (error.retryable) {
            return {
              ...base,
              kind: "retryable",
              reason: "provider",
              afterSeconds: 15,
            };
          }
          return {
            ...base,
            kind: "unknown",
            reason: "acceptance_ambiguous",
          };
        }
        return {
          ...base,
          kind: "unknown",
          reason: "dispatch_unresolved",
        };
      }
    },
  };
}
