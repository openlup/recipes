import {
  createHardenedFetch,
  createRetryAfterCooldown,
  HardenedFetchError,
  sanitizeDiagnosticCode,
  type RetryAfterCooldown,
} from "@openlup/platform/adapter-kit";

export const TIKTOK_EVENTS_ORIGIN = "https://business-api.tiktok.com" as const;
export const TIKTOK_EVENTS_API_VERSION = "v1.3" as const;
export const TIKTOK_PIXEL_CODE_PATTERN = /^[A-Za-z0-9_-]{6,64}$/u;
export const TIKTOK_TEST_EVENT_CODE_PATTERN = /^[A-Za-z0-9_-]{1,64}$/u;

const DEFAULT_TIMEOUT_MS = 5_000;
const DEFAULT_MAX_RESPONSE_BYTES = 262_144;
const CONTROL_CHARS_PATTERN = /[\r\n\p{Cc}\p{Cf}]/u;

export type FetchLike = typeof fetch;

export interface TikTokUserData {
  readonly email?: string;
  readonly phone?: string;
  readonly external_id?: string;
  readonly ip?: string;
  readonly user_agent?: string;
}

export interface TikTokContentItem {
  readonly content_id: string;
  readonly content_name?: string;
  readonly quantity: number;
  readonly price?: number;
}

export interface TikTokEventProperties {
  readonly currency?: string;
  readonly value?: number;
  readonly order_id?: string;
  readonly subscription_id?: string;
  readonly contents?: readonly TikTokContentItem[];
  readonly [key: string]: unknown;
}

export interface TikTokEventRecord {
  readonly event: string;
  readonly event_id: string;
  readonly event_time: number;
  readonly limited_data_use?: boolean;
  readonly user: TikTokUserData;
  readonly properties?: TikTokEventProperties;
}

export interface TikTokEventsRequestBody {
  readonly event_source: "web";
  readonly event_source_id: string;
  readonly test_event_code?: string;
  readonly data: readonly TikTokEventRecord[];
}

export interface TikTokEventsResponseBody {
  readonly code: number;
  readonly message: string;
  readonly request_id?: string;
}

export interface TikTokEventsClient {
  trackEvents(
    events: readonly TikTokEventRecord[],
    signal?: AbortSignal,
  ): Promise<TikTokEventsResponseBody>;
  readonly cooldown: RetryAfterCooldown;
}

export interface TikTokEventsHttpClientOptions {
  readonly pixelCode: string;
  readonly accessToken: string;
  readonly testEventCode?: string | undefined;
  readonly fetchImpl: FetchLike;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
  readonly clock?: () => number;
}

export class TikTokEventsClientError extends Error {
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
    readonly kind: TikTokEventsClientError["kind"];
    readonly diagnosticCode: string;
    readonly retryable: boolean;
    readonly status?: number | undefined;
    readonly retryAfterSeconds?: number | undefined;
  }) {
    const safeCode = sanitizeDiagnosticCode(params.diagnosticCode, "TIKTOK_EVENTS_ERROR");
    super(safeCode);
    this.name = "TikTokEventsClientError";
    this.kind = params.kind;
    this.diagnosticCode = safeCode;
    this.retryable = params.retryable;
    if (params.status !== undefined) this.status = params.status;
    if (params.retryAfterSeconds !== undefined) this.retryAfterSeconds = params.retryAfterSeconds;
  }
}

export function assertValidTikTokPixelCode(pixelCode: string): string {
  if (typeof pixelCode !== "string" || !TIKTOK_PIXEL_CODE_PATTERN.test(pixelCode.trim())) {
    throw new TikTokEventsClientError({
      kind: "config_error",
      diagnosticCode: "TIKTOK_INVALID_PIXEL_CODE",
      retryable: false,
    });
  }
  return pixelCode.trim();
}

export function assertValidTikTokAccessToken(accessToken: string): string {
  if (typeof accessToken !== "string") {
    throw new TikTokEventsClientError({
      kind: "config_error",
      diagnosticCode: "TIKTOK_INVALID_ACCESS_TOKEN",
      retryable: false,
    });
  }
  const trimmed = accessToken.trim();
  if (trimmed.length === 0 || CONTROL_CHARS_PATTERN.test(trimmed)) {
    throw new TikTokEventsClientError({
      kind: "config_error",
      diagnosticCode: "TIKTOK_INVALID_ACCESS_TOKEN",
      retryable: false,
    });
  }
  return trimmed;
}

export function assertValidTikTokTestEventCode(
  testEventCode: string | undefined,
): string | undefined {
  if (testEventCode === undefined) return undefined;
  if (
    typeof testEventCode !== "string" ||
    !TIKTOK_TEST_EVENT_CODE_PATTERN.test(testEventCode.trim())
  ) {
    throw new TikTokEventsClientError({
      kind: "config_error",
      diagnosticCode: "TIKTOK_INVALID_TEST_EVENT_CODE",
      retryable: false,
    });
  }
  return testEventCode.trim();
}

function mapHardenedFetchError(
  err: HardenedFetchError,
  cooldown: RetryAfterCooldown,
): TikTokEventsClientError {
  if (err.kind === "http_error") {
    if (err.status === 401 || err.status === 403) {
      return new TikTokEventsClientError({
        kind: "auth_failed",
        diagnosticCode: "TIKTOK_AUTH_FAILED",
        retryable: false,
        status: err.status,
      });
    }
    if (err.status === 429) {
      const recorded = cooldown.recordRetryAfter(err.retryAfterSeconds ?? 60);
      return new TikTokEventsClientError({
        kind: "rate_limited",
        diagnosticCode: "TIKTOK_RATE_LIMITED",
        retryable: true,
        status: err.status,
        retryAfterSeconds: recorded ?? err.retryAfterSeconds,
      });
    }
    if (err.status !== undefined && err.status >= 500) {
      return new TikTokEventsClientError({
        kind: "server_error",
        diagnosticCode: "TIKTOK_SERVER_ERROR",
        retryable: true,
        status: err.status,
      });
    }
    return new TikTokEventsClientError({
      kind: "client_error",
      diagnosticCode: "TIKTOK_CLIENT_ERROR",
      retryable: false,
      status: err.status,
    });
  }
  if (err.kind === "timeout") {
    return new TikTokEventsClientError({
      kind: "timeout",
      diagnosticCode: "TIKTOK_TIMEOUT",
      retryable: true,
    });
  }
  if (err.kind === "network_error") {
    return new TikTokEventsClientError({
      kind: "network_error",
      diagnosticCode: "TIKTOK_NETWORK_ERROR",
      retryable: true,
    });
  }
  if (err.kind === "origin_rejected") {
    return new TikTokEventsClientError({
      kind: "config_error",
      diagnosticCode: "TIKTOK_ORIGIN_REJECTED",
      retryable: false,
    });
  }
  return new TikTokEventsClientError({
    kind: "malformed_response",
    diagnosticCode: sanitizeDiagnosticCode(
      err.kind === "body_too_large" ? "TIKTOK_RESPONSE_TOO_LARGE" : "TIKTOK_MALFORMED_JSON",
      "TIKTOK_MALFORMED_RESPONSE",
    ),
    retryable: true,
    status: err.status,
  });
}

function parseTikTokResponse(
  raw: unknown,
  cooldown: RetryAfterCooldown,
): TikTokEventsResponseBody {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new TikTokEventsClientError({
      kind: "malformed_response",
      diagnosticCode: "TIKTOK_MALFORMED_JSON",
      retryable: true,
    });
  }
  const obj = raw as Record<string, unknown>;
  const code = typeof obj["code"] === "number" && Number.isFinite(obj["code"]) ? Math.trunc(obj["code"]) : 0;
  const message = typeof obj["message"] === "string" ? obj["message"].slice(0, 128) : "OK";
  const requestId =
    typeof obj["request_id"] === "string" && obj["request_id"].trim().length > 0
      ? obj["request_id"].trim()
      : undefined;

  if (code !== 0) {
    if (code === 40001 || code === 40105) {
      throw new TikTokEventsClientError({
        kind: "auth_failed",
        diagnosticCode: "TIKTOK_AUTH_FAILED",
        retryable: false,
      });
    }
    if (code === 40100) {
      const recorded = cooldown.recordRetryAfter(60);
      throw new TikTokEventsClientError({
        kind: "rate_limited",
        diagnosticCode: "TIKTOK_RATE_LIMITED",
        retryable: true,
        retryAfterSeconds: recorded ?? 60,
      });
    }
    if (code >= 50000) {
      throw new TikTokEventsClientError({
        kind: "server_error",
        diagnosticCode: "TIKTOK_SERVER_ERROR",
        retryable: true,
      });
    }
    throw new TikTokEventsClientError({
      kind: "client_error",
      diagnosticCode: "TIKTOK_CLIENT_ERROR",
      retryable: false,
    });
  }

  return {
    code,
    message,
    ...(requestId !== undefined ? { request_id: requestId } : {}),
  };
}

/**
 * Zero-dependency TikTok Events API v1.3 HTTP client backed by
 * `@openlup/platform/adapter-kit` `createHardenedFetch` and `createRetryAfterCooldown`.
 * Pins egress to `https://business-api.tiktok.com`, authenticates via `Access-Token` header,
 * enforces `redirect: "error"`, and emits only sanitized diagnostic errors.
 */
export function createTikTokEventsHttpClient(
  options: TikTokEventsHttpClientOptions,
): TikTokEventsClient {
  const pixelCode = assertValidTikTokPixelCode(options.pixelCode);
  const accessToken = assertValidTikTokAccessToken(options.accessToken);
  const testEventCode = assertValidTikTokTestEventCode(options.testEventCode);
  if (typeof options.fetchImpl !== "function") {
    throw new TikTokEventsClientError({
      kind: "config_error",
      diagnosticCode: "TIKTOK_MISSING_FETCH",
      retryable: false,
    });
  }

  const cooldown = createRetryAfterCooldown({ ...(options.clock !== undefined ? { clock: options.clock } : {}) });
  const hardened = createHardenedFetch({
    allowedOrigins: [TIKTOK_EVENTS_ORIGIN],
    fetchImpl: options.fetchImpl,
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    maxResponseBytes: options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES,
    ...(options.clock !== undefined ? { clock: options.clock } : {}),
    defaultHeaders: {
      "access-token": accessToken,
      "content-type": "application/json",
      accept: "application/json",
    },
  });

  const endpointUrl = `${TIKTOK_EVENTS_ORIGIN}/open_api/${TIKTOK_EVENTS_API_VERSION}/event/track/`;

  return Object.freeze({
    cooldown,
    async trackEvents(
      events: readonly TikTokEventRecord[],
      signal?: AbortSignal,
    ): Promise<TikTokEventsResponseBody> {
      if (events.length === 0) {
        return { code: 0, message: "OK" };
      }
      if (cooldown.isCoolingDown()) {
        throw new TikTokEventsClientError({
          kind: "rate_limited",
          diagnosticCode: "TIKTOK_RATE_LIMITED",
          retryable: true,
          status: 429,
          retryAfterSeconds: Math.max(1, cooldown.remainingSeconds()),
        });
      }

      const body: TikTokEventsRequestBody = {
        event_source: "web",
        event_source_id: pixelCode,
        ...(testEventCode !== undefined ? { test_event_code: testEventCode } : {}),
        data: events,
      };

      try {
        const res = await hardened.fetchJson<unknown>(endpointUrl, {
          method: "POST",
          body: JSON.stringify(body),
          ...(signal !== undefined ? { signal } : {}),
        });
        return parseTikTokResponse(res.data, cooldown);
      } catch (err) {
        if (err instanceof TikTokEventsClientError) throw err;
        if (err instanceof HardenedFetchError) {
          throw mapHardenedFetchError(err, cooldown);
        }
        throw new TikTokEventsClientError({
          kind: "network_error",
          diagnosticCode: "TIKTOK_UNEXPECTED_TRANSPORT_ERROR",
          retryable: true,
        });
      }
    },
  });
}
