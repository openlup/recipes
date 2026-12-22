import {
  createHardenedFetch,
  createRetryAfterCooldown,
  HardenedFetchError,
  sanitizeDiagnosticCode,
  type RetryAfterCooldown,
} from "@openlup/platform/adapter-kit";

export const POSTHOG_US_ORIGIN = "https://us.i.posthog.com" as const;
export const POSTHOG_EU_ORIGIN = "https://eu.i.posthog.com" as const;
export const POSTHOG_ALLOWED_DEFAULT_ORIGINS = Object.freeze([
  POSTHOG_US_ORIGIN,
  POSTHOG_EU_ORIGIN,
]);

const DEFAULT_TIMEOUT_MS = 5_000;
const DEFAULT_MAX_RESPONSE_BYTES = 262_144;
const CONTROL_CHARS_PATTERN = /[\r\n\p{Cc}\p{Cf}]/u;

export type FetchLike = typeof fetch;

export interface PostHogEventProperties {
  readonly $insert_id: string;
  readonly $lib: string;
  readonly action_source: string;
  readonly currency?: string;
  readonly value_minor?: number;
  readonly value?: number;
  readonly order_id?: string;
  readonly subscription_id?: string;
  readonly items?: readonly Readonly<Record<string, unknown>>[];
  readonly email_sha256?: string;
  readonly phone_sha256?: string;
  readonly first_name_sha256?: string;
  readonly last_name_sha256?: string;
  readonly postal_code_sha256?: string;
  readonly country_code?: string;
  readonly consent_ad_user_data: boolean;
  readonly consent_ad_personalization: boolean;
  readonly [key: string]: unknown;
}

export interface PostHogEventRecord {
  readonly event: string;
  readonly distinct_id: string;
  readonly timestamp: string;
  readonly properties: PostHogEventProperties;
}

export interface PostHogBatchRequestBody {
  readonly api_key: string;
  readonly batch: readonly PostHogEventRecord[];
}

export interface PostHogBatchResponseBody {
  readonly status: number;
}

export interface PostHogClient {
  captureBatch(
    events: readonly PostHogEventRecord[],
    signal?: AbortSignal,
  ): Promise<PostHogBatchResponseBody>;
  readonly origin: string;
  readonly cooldown: RetryAfterCooldown;
}

export interface PostHogHttpClientOptions {
  readonly apiKey: string;
  readonly host?: string | undefined;
  readonly fetchImpl: FetchLike;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
  readonly clock?: () => number;
}

export class PostHogClientError extends Error {
  readonly kind:
    | "config_error"
    | "auth_failed"
    | "rate_limited"
    | "server_error"
    | "client_error"
    | "timeout"
    | "network_error"
    | "malformed_response";
  readonly diagnosticCode: string;
  readonly status?: number;
  readonly retryAfterSeconds?: number;
  readonly retryable: boolean;

  constructor(params: {
    readonly kind: PostHogClientError["kind"];
    readonly diagnosticCode: string;
    readonly retryable: boolean;
    readonly status?: number | undefined;
    readonly retryAfterSeconds?: number | undefined;
  }) {
    const safeCode = sanitizeDiagnosticCode(params.diagnosticCode, "POSTHOG_ERROR");
    super(safeCode);
    this.name = "PostHogClientError";
    this.kind = params.kind;
    this.diagnosticCode = safeCode;
    this.retryable = params.retryable;
    if (params.status !== undefined) this.status = params.status;
    if (params.retryAfterSeconds !== undefined) this.retryAfterSeconds = params.retryAfterSeconds;
  }
}

export function assertValidPostHogApiKey(apiKey: string): string {
  if (typeof apiKey !== "string") {
    throw new PostHogClientError({
      kind: "config_error",
      diagnosticCode: "POSTHOG_INVALID_API_KEY",
      retryable: false,
    });
  }
  const trimmed = apiKey.trim();
  if (trimmed.length === 0 || CONTROL_CHARS_PATTERN.test(trimmed)) {
    throw new PostHogClientError({
      kind: "config_error",
      diagnosticCode: "POSTHOG_INVALID_API_KEY",
      retryable: false,
    });
  }
  return trimmed;
}

export function assertValidPostHogOrigin(host: string | undefined): string {
  if (host === undefined) return POSTHOG_US_ORIGIN;
  if (typeof host !== "string" || host.trim().length === 0) {
    throw new PostHogClientError({
      kind: "config_error",
      diagnosticCode: "POSTHOG_INVALID_HOST",
      retryable: false,
    });
  }
  let parsed: URL;
  try {
    parsed = new URL(host.trim());
  } catch {
    throw new PostHogClientError({
      kind: "config_error",
      diagnosticCode: "POSTHOG_INVALID_HOST",
      retryable: false,
    });
  }
  if (
    parsed.protocol !== "https:" ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    (parsed.pathname !== "/" && parsed.pathname !== "") ||
    parsed.search !== "" ||
    parsed.hash !== ""
  ) {
    throw new PostHogClientError({
      kind: "config_error",
      diagnosticCode: "POSTHOG_INVALID_HOST",
      retryable: false,
    });
  }
  return parsed.origin;
}

function mapHardenedFetchError(
  err: HardenedFetchError,
  cooldown: RetryAfterCooldown,
): PostHogClientError {
  if (err.kind === "http_error") {
    if (err.status === 401 || err.status === 403) {
      return new PostHogClientError({
        kind: "auth_failed",
        diagnosticCode: "POSTHOG_AUTH_FAILED",
        retryable: false,
        status: err.status,
      });
    }
    if (err.status === 429) {
      const recorded = cooldown.recordRetryAfter(err.retryAfterSeconds ?? 60);
      return new PostHogClientError({
        kind: "rate_limited",
        diagnosticCode: "POSTHOG_RATE_LIMITED",
        retryable: true,
        status: err.status,
        retryAfterSeconds: recorded ?? err.retryAfterSeconds,
      });
    }
    if (err.status !== undefined && err.status >= 500) {
      return new PostHogClientError({
        kind: "server_error",
        diagnosticCode: "POSTHOG_SERVER_ERROR",
        retryable: true,
        status: err.status,
      });
    }
    return new PostHogClientError({
      kind: "client_error",
      diagnosticCode: "POSTHOG_CLIENT_ERROR",
      retryable: false,
      status: err.status,
    });
  }
  if (err.kind === "timeout") {
    return new PostHogClientError({
      kind: "timeout",
      diagnosticCode: "POSTHOG_TIMEOUT",
      retryable: true,
    });
  }
  if (err.kind === "network_error") {
    return new PostHogClientError({
      kind: "network_error",
      diagnosticCode: "POSTHOG_NETWORK_ERROR",
      retryable: true,
    });
  }
  if (err.kind === "origin_rejected") {
    return new PostHogClientError({
      kind: "config_error",
      diagnosticCode: "POSTHOG_ORIGIN_REJECTED",
      retryable: false,
    });
  }
  return new PostHogClientError({
    kind: "malformed_response",
    diagnosticCode: sanitizeDiagnosticCode(
      err.kind === "body_too_large" ? "POSTHOG_RESPONSE_TOO_LARGE" : "POSTHOG_MALFORMED_JSON",
      "POSTHOG_MALFORMED_RESPONSE",
    ),
    retryable: true,
    status: err.status,
  });
}

/**
 * Zero-dependency PostHog Capture & Batch API HTTP client backed by
 * `@openlup/platform/adapter-kit` `createHardenedFetch` and `createRetryAfterCooldown`.
 * Supports host-configurable HTTPS origins (default `https://us.i.posthog.com`,
 * EU `https://eu.i.posthog.com`, or validated self-hosted HTTPS origin), enforces `redirect: "error"`,
 * and emits only sanitized diagnostic errors.
 */
export function createPostHogHttpClient(options: PostHogHttpClientOptions): PostHogClient {
  const apiKey = assertValidPostHogApiKey(options.apiKey);
  const origin = assertValidPostHogOrigin(options.host);
  if (typeof options.fetchImpl !== "function") {
    throw new PostHogClientError({
      kind: "config_error",
      diagnosticCode: "POSTHOG_MISSING_FETCH",
      retryable: false,
    });
  }

  const cooldown = createRetryAfterCooldown({ ...(options.clock !== undefined ? { clock: options.clock } : {}) });
  const hardened = createHardenedFetch({
    allowedOrigins: [origin],
    fetchImpl: options.fetchImpl,
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    maxResponseBytes: options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES,
    ...(options.clock !== undefined ? { clock: options.clock } : {}),
    defaultHeaders: {
      "content-type": "application/json",
      accept: "application/json",
    },
  });

  const endpointUrl = `${origin}/batch/`;

  return Object.freeze({
    origin,
    cooldown,
    async captureBatch(
      events: readonly PostHogEventRecord[],
      signal?: AbortSignal,
    ): Promise<PostHogBatchResponseBody> {
      if (events.length === 0) {
        return { status: 1 };
      }
      if (cooldown.isCoolingDown()) {
        throw new PostHogClientError({
          kind: "rate_limited",
          diagnosticCode: "POSTHOG_RATE_LIMITED",
          retryable: true,
          status: 429,
          retryAfterSeconds: Math.max(1, cooldown.remainingSeconds()),
        });
      }

      const body: PostHogBatchRequestBody = {
        api_key: apiKey,
        batch: events,
      };

      try {
        const res = await hardened.fetchBytes(endpointUrl, {
          method: "POST",
          body: JSON.stringify(body),
          ...(signal !== undefined ? { signal } : {}),
        });
        const text = new TextDecoder().decode(res.body).trim();
        if (text.length === 0) {
          return { status: 1 };
        }
        try {
          const parsed = JSON.parse(text) as Record<string, unknown>;
          const status =
            typeof parsed["status"] === "number" && Number.isFinite(parsed["status"])
              ? Math.trunc(parsed["status"])
              : 1;
          return { status };
        } catch {
          return { status: 1 };
        }
      } catch (err) {
        if (err instanceof PostHogClientError) throw err;
        if (err instanceof HardenedFetchError) {
          throw mapHardenedFetchError(err, cooldown);
        }
        throw new PostHogClientError({
          kind: "network_error",
          diagnosticCode: "POSTHOG_UNEXPECTED_TRANSPORT_ERROR",
          retryable: true,
        });
      }
    },
  });
}
