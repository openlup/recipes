/**
 * Narrow structural client contract and zero-SDK hardened HTTP client for
 * Postscript SMS Marketing API v2 (`https://api.postscript.io`).
 *
 * Bearer API key authentication, pinned HTTPS origin, `redirect: "error"`,
 * streaming response cap, and Retry-After cooldown tracking.
 */

import {
  createHardenedFetch,
  createRetryAfterCooldown,
  HardenedFetchError,
  type HardenedFetchClient,
  type RetryAfterCooldown,
} from "@openlup/platform/adapter-kit";

export const POSTSCRIPT_API_ORIGIN = "https://api.postscript.io";
export const POSTSCRIPT_API_VERSION = "v2";
export const POSTSCRIPT_MESSAGES_ENDPOINT = `${POSTSCRIPT_API_ORIGIN}/api/v2/messages`;
export const POSTSCRIPT_SUBSCRIBERS_ENDPOINT = `${POSTSCRIPT_API_ORIGIN}/api/v2/subscribers`;
export const POSTSCRIPT_UNSUBSCRIBE_ENDPOINT = `${POSTSCRIPT_API_ORIGIN}/api/v2/subscribers/unsubscribe`;

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_RESPONSE_BYTES = 262_144;
const CONTROL_CHAR_PATTERN = /[\r\n\p{Cc}\p{Cf}]/u;

export interface PostscriptSendMessageInput {
  readonly toE164: string;
  readonly body: string;
  readonly purpose: string;
  readonly idempotencyKey: string;
  readonly keywordId?: string;
  readonly metadata?: Readonly<Record<string, string>>;
  readonly signal?: AbortSignal;
}

export interface PostscriptSendMessageResponse {
  readonly id: string;
  readonly status: "queued" | "sent";
}

export interface PostscriptConsentMutationInput {
  readonly action: "grant" | "withdraw";
  readonly subjectReference: string;
  readonly audienceReference?: string;
  readonly consentEvidenceReference: string;
  readonly requestId: string;
  readonly signal?: AbortSignal;
}

export interface PostscriptClient {
  readonly cooldown: RetryAfterCooldown;
  sendMessage(input: PostscriptSendMessageInput): Promise<PostscriptSendMessageResponse>;
  pushConsent(input: PostscriptConsentMutationInput): Promise<{ readonly accepted: true }>;
}

export interface PostscriptHttpClientOptions {
  readonly apiKey: string;
  readonly fetchImpl: typeof fetch;
  readonly clock?: () => number;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
}

export class PostscriptTransportError extends Error {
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
    this.name = "PostscriptTransportError";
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
    throw new PostscriptTransportError({
      code: "postscript_invalid_api_key",
      httpStatus: 0,
      retryable: false,
    });
  }
  return value.trim();
}

export function createPostscriptHttpClient(
  options: PostscriptHttpClientOptions,
): PostscriptClient {
  if (typeof options.fetchImpl !== "function") {
    throw new TypeError("createPostscriptHttpClient requires an explicit fetchImpl");
  }
  const apiKey = assertValidApiKey(options.apiKey);
  const clock = options.clock ?? (() => Date.now());
  const cooldown = createRetryAfterCooldown({ clock });

  const hardenedFetch: HardenedFetchClient = createHardenedFetch({
    allowedOrigins: [POSTSCRIPT_API_ORIGIN],
    fetchImpl: options.fetchImpl,
    clock,
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    maxResponseBytes: options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES,
    defaultHeaders: {
      Authorization: `Bearer ${apiKey}`,
      Accept: "application/json",
      "Content-Type": "application/json",
    },
  });

  function mapError(error: unknown): never {
    if (error instanceof PostscriptTransportError) throw error;
    if (error instanceof HardenedFetchError) {
      if (error.status === 429) {
        const recorded = cooldown.recordRetryAfter(error.retryAfterSeconds ?? 60) ?? 60;
        throw new PostscriptTransportError({
          code: "postscript_rate_limited",
          httpStatus: 429,
          retryable: true,
          retryAfterSeconds: recorded,
        });
      }
      if (error.status === 401 || error.status === 403) {
        throw new PostscriptTransportError({
          code: "postscript_auth_failed",
          httpStatus: error.status,
          retryable: false,
        });
      }
      if (error.status !== undefined && error.status >= 400 && error.status < 500) {
        throw new PostscriptTransportError({
          code: `postscript_http_${error.status}`,
          httpStatus: error.status,
          retryable: false,
        });
      }
      throw new PostscriptTransportError({
        code: `postscript_${error.kind}`,
        httpStatus: error.status ?? 0,
        retryable: true,
      });
    }
    throw new PostscriptTransportError({
      code: "postscript_transport_error",
      httpStatus: 0,
      retryable: true,
    });
  }

  return {
    cooldown,
    async sendMessage(
      input: PostscriptSendMessageInput,
    ): Promise<PostscriptSendMessageResponse> {
      if (cooldown.isCoolingDown()) {
        throw new PostscriptTransportError({
          code: "postscript_rate_limited_cooldown",
          httpStatus: 429,
          retryable: true,
          retryAfterSeconds: cooldown.remainingSeconds(),
        });
      }

      const payload: Record<string, unknown> = {
        to: input.toE164,
        body: input.body,
        purpose: input.purpose,
        idempotency_key: input.idempotencyKey,
      };
      if (input.keywordId) payload["keyword_id"] = input.keywordId;
      if (input.metadata && Object.keys(input.metadata).length > 0) {
        payload["metadata"] = input.metadata;
      }

      try {
        const res = await hardenedFetch.fetchJson<Record<string, unknown>>(
          POSTSCRIPT_MESSAGES_ENDPOINT,
          {
            method: "POST",
            headers: { "Idempotency-Key": input.idempotencyKey },
            body: JSON.stringify(payload),
            ...(input.signal ? { signal: input.signal } : {}),
          },
        );
        const data = res.data;
        const id = typeof data?.["id"] === "string" ? data["id"].trim() : "";
        if (!id) {
          throw new PostscriptTransportError({
            code: "postscript_missing_message_id",
            httpStatus: res.status,
            retryable: false,
          });
        }
        const rawStatus = typeof data["status"] === "string" ? data["status"] : "queued";
        return {
          id,
          status: rawStatus === "sent" || rawStatus === "delivered" ? "sent" : "queued",
        };
      } catch (error) {
        mapError(error);
      }
    },

    async pushConsent(
      input: PostscriptConsentMutationInput,
    ): Promise<{ readonly accepted: true }> {
      if (cooldown.isCoolingDown()) {
        throw new PostscriptTransportError({
          code: "postscript_rate_limited_cooldown",
          httpStatus: 429,
          retryable: true,
          retryAfterSeconds: cooldown.remainingSeconds(),
        });
      }

      const url =
        input.action === "grant"
          ? POSTSCRIPT_SUBSCRIBERS_ENDPOINT
          : POSTSCRIPT_UNSUBSCRIBE_ENDPOINT;
      const payload: Record<string, unknown> =
        input.action === "grant"
          ? {
              external_id: input.subjectReference,
              keyword_id: input.audienceReference,
              origin: "api",
              consent_evidence_reference: input.consentEvidenceReference,
            }
          : {
              external_id: input.subjectReference,
              ...(input.audienceReference ? { keyword_id: input.audienceReference } : {}),
              consent_evidence_reference: input.consentEvidenceReference,
            };

      try {
        await hardenedFetch.fetchBytes(url, {
          method: "POST",
          headers: { "Idempotency-Key": input.requestId },
          body: JSON.stringify(payload),
          ...(input.signal ? { signal: input.signal } : {}),
        });
        return { accepted: true };
      } catch (error) {
        mapError(error);
      }
    },
  };
}
