/**
 * Narrow structural client contract and zero-SDK hardened HTTP client for
 * Omnisend REST API (`Omnisend-Version: 2026-03-15`, `https://api.omnisend.com`).
 *
 * Uses `X-API-KEY` header auth, pinned HTTPS origin, `redirect: "error"`,
 * streaming response cap, and Retry-After cooldown tracking.
 */

import {
  createHardenedFetch,
  createRetryAfterCooldown,
  HardenedFetchError,
  type HardenedFetchClient,
  type RetryAfterCooldown,
} from "@openlup/platform/adapter-kit";

export const OMNISEND_API_ORIGIN = "https://api.omnisend.com";
export const OMNISEND_API_VERSION = "2026-03-15";
export const OMNISEND_EVENTS_ENDPOINT = `${OMNISEND_API_ORIGIN}/v5/events`;
export const OMNISEND_CONTACTS_ENDPOINT = `${OMNISEND_API_ORIGIN}/v5/contacts`;

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_RESPONSE_BYTES = 262_144;
const CONTROL_CHAR_PATTERN = /[\r\n\p{Cc}\p{Cf}]/u;

export interface OmnisendEventPayload {
  readonly eventName: string;
  readonly eventID: string;
  readonly eventTime: string;
  readonly contact: Readonly<{ readonly id: string }>;
  readonly properties: Readonly<Record<string, unknown>>;
}

export interface OmnisendConsentPatchInput {
  readonly subjectReference: string;
  readonly channel: "email" | "sms";
  readonly status: "subscribed" | "unsubscribed";
  readonly consentEvidenceReference: string;
  readonly audienceReference?: string;
  readonly requestId: string;
  readonly signal?: AbortSignal;
}

export interface OmnisendClient {
  readonly cooldown: RetryAfterCooldown;
  sendEvent(payload: OmnisendEventPayload, signal?: AbortSignal): Promise<void>;
  patchContactConsent(input: OmnisendConsentPatchInput): Promise<void>;
}

export interface OmnisendHttpClientOptions {
  readonly apiKey: string;
  readonly fetchImpl: typeof fetch;
  readonly clock?: () => number;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
}

export class OmnisendTransportError extends Error {
  readonly code: string;
  readonly httpStatus: number;
  readonly retryable: boolean;
  readonly retryAfterSeconds: number | null;

  constructor(params: {
    readonly code: string;
    readonly httpStatus: number;
    readonly retryable: boolean;
    readonly retryAfterSeconds?: number | null;
  }) {
    super(params.code);
    this.name = "OmnisendTransportError";
    this.code = params.code;
    this.httpStatus = params.httpStatus;
    this.retryable = params.retryable;
    this.retryAfterSeconds = params.retryAfterSeconds ?? null;
  }
}

function assertValidApiKey(value: unknown): string {
  if (
    typeof value !== "string"
    || value.trim().length === 0
    || CONTROL_CHAR_PATTERN.test(value)
  ) {
    throw new OmnisendTransportError({
      code: "omnisend_invalid_api_key",
      httpStatus: 0,
      retryable: false,
    });
  }
  return value.trim();
}

export function createOmnisendHttpClient(
  options: OmnisendHttpClientOptions,
): OmnisendClient {
  if (typeof options.fetchImpl !== "function") {
    throw new TypeError("createOmnisendHttpClient requires an explicit fetchImpl");
  }
  const apiKey = assertValidApiKey(options.apiKey);
  const clock = options.clock ?? (() => Date.now());
  const cooldown = createRetryAfterCooldown({ clock });

  const hardenedFetch: HardenedFetchClient = createHardenedFetch({
    allowedOrigins: [OMNISEND_API_ORIGIN],
    fetchImpl: options.fetchImpl,
    clock,
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    maxResponseBytes: options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES,
    defaultHeaders: {
      "X-API-KEY": apiKey,
      "Omnisend-Version": OMNISEND_API_VERSION,
      Accept: "application/json",
      "Content-Type": "application/json",
    },
  });

  function mapError(error: unknown): never {
    if (error instanceof OmnisendTransportError) throw error;
    if (error instanceof HardenedFetchError) {
      if (error.status === 429) {
        const recorded = cooldown.recordRetryAfter(error.retryAfterSeconds ?? 60) ?? 60;
        throw new OmnisendTransportError({
          code: "omnisend_rate_limited",
          httpStatus: 429,
          retryable: true,
          retryAfterSeconds: recorded,
        });
      }
      if (error.status === 401 || error.status === 403) {
        throw new OmnisendTransportError({
          code: "omnisend_auth_failed",
          httpStatus: error.status,
          retryable: false,
        });
      }
      if (error.status !== undefined && error.status >= 400 && error.status < 500) {
        throw new OmnisendTransportError({
          code: `omnisend_http_${error.status}`,
          httpStatus: error.status,
          retryable: false,
        });
      }
      throw new OmnisendTransportError({
        code: `omnisend_${error.kind}`,
        httpStatus: error.status ?? 0,
        retryable: true,
      });
    }
    throw new OmnisendTransportError({
      code: "omnisend_transport_error",
      httpStatus: 0,
      retryable: true,
    });
  }

  return {
    cooldown,
    async sendEvent(payload: OmnisendEventPayload, signal?: AbortSignal): Promise<void> {
      if (cooldown.isCoolingDown()) {
        throw new OmnisendTransportError({
          code: "omnisend_rate_limited_cooldown",
          httpStatus: 429,
          retryable: true,
          retryAfterSeconds: cooldown.remainingSeconds(),
        });
      }
      try {
        await hardenedFetch.fetchBytes(OMNISEND_EVENTS_ENDPOINT, {
          method: "POST",
          headers: { "Idempotency-Key": payload.eventID },
          body: JSON.stringify(payload),
          ...(signal ? { signal } : {}),
        });
      } catch (error) {
        mapError(error);
      }
    },

    async patchContactConsent(input: OmnisendConsentPatchInput): Promise<void> {
      if (cooldown.isCoolingDown()) {
        throw new OmnisendTransportError({
          code: "omnisend_rate_limited_cooldown",
          httpStatus: 429,
          retryable: true,
          retryAfterSeconds: cooldown.remainingSeconds(),
        });
      }
      const contactUrl = `${OMNISEND_CONTACTS_ENDPOINT}/${encodeURIComponent(input.subjectReference)}`;
      const body: Record<string, unknown> = {
        identifiers: [
          {
            type: input.channel === "sms" ? "phone" : "email",
            id: input.subjectReference,
            channels: {
              [input.channel]: {
                status: input.status,
                statusDate: new Date(clock()).toISOString(),
              },
            },
          },
        ],
        customProperties: {
          openlup_consent_evidence: input.consentEvidenceReference,
          ...(input.audienceReference ? { openlup_audience: input.audienceReference } : {}),
        },
      };

      try {
        await hardenedFetch.fetchBytes(contactUrl, {
          method: "PATCH",
          headers: { "Idempotency-Key": input.requestId },
          body: JSON.stringify(body),
          ...(input.signal ? { signal: input.signal } : {}),
        });
      } catch (error) {
        mapError(error);
      }
    },
  };
}
