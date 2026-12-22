import {
  createHardenedFetch,
  createRetryAfterCooldown,
  HardenedFetchError,
  sanitizeDiagnosticCode,
  type RetryAfterCooldown,
} from "@openlup/platform/adapter-kit";

export const SEGMENT_US_ORIGIN = "https://api.segment.io" as const;
export const SEGMENT_EU_ORIGIN = "https://events.eu1.segmentapis.com" as const;
export const SEGMENT_ALLOWED_DEFAULT_ORIGINS = Object.freeze([
  SEGMENT_US_ORIGIN,
  SEGMENT_EU_ORIGIN,
]);

const DEFAULT_TIMEOUT_MS = 5_000;
const DEFAULT_MAX_RESPONSE_BYTES = 262_144;
const CONTROL_CHARS_PATTERN = /[\r\n\p{Cc}\p{Cf}]/u;

export type FetchLike = typeof fetch;

export interface SegmentContextTraits {
  readonly email_sha256?: string;
  readonly phone_sha256?: string;
  readonly first_name_sha256?: string;
  readonly last_name_sha256?: string;
  readonly postal_code_sha256?: string;
  readonly country_code?: string;
}

export interface SegmentTrackContext {
  readonly library: {
    readonly name: string;
    readonly version: string;
  };
  readonly consent: {
    readonly categoryPreferences: {
      readonly marketingAnalytics: boolean;
      readonly adUserData: boolean;
      readonly adPersonalization: boolean;
    };
  };
  readonly traits?: SegmentContextTraits;
}

export interface SegmentTrackProperties {
  readonly action_source: string;
  readonly currency?: string;
  readonly value_minor?: number;
  readonly value?: number;
  readonly revenue?: number;
  readonly order_id?: string;
  readonly subscription_id?: string;
  readonly products?: readonly Readonly<Record<string, unknown>>[];
  readonly [key: string]: unknown;
}

export interface SegmentTrackRecord {
  readonly type: "track";
  readonly messageId: string;
  readonly event: string;
  readonly userId?: string;
  readonly anonymousId?: string;
  readonly timestamp: string;
  readonly context: SegmentTrackContext;
  readonly properties: SegmentTrackProperties;
}

export interface SegmentBatchRequestBody {
  readonly batch: readonly SegmentTrackRecord[];
  readonly sentAt: string;
}

export interface SegmentBatchResponseBody {
  readonly success: boolean;
}

export interface SegmentClient {
  sendBatch(
    events: readonly SegmentTrackRecord[],
    signal?: AbortSignal,
  ): Promise<SegmentBatchResponseBody>;
  readonly origin: string;
  readonly cooldown: RetryAfterCooldown;
}

export interface SegmentHttpClientOptions {
  readonly writeKey: string;
  readonly host?: string | undefined;
  readonly fetchImpl: FetchLike;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
  readonly clock?: () => number;
}

export class SegmentClientError extends Error {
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
    readonly kind: SegmentClientError["kind"];
    readonly diagnosticCode: string;
    readonly retryable: boolean;
    readonly status?: number | undefined;
    readonly retryAfterSeconds?: number | undefined;
  }) {
    const safeCode = sanitizeDiagnosticCode(params.diagnosticCode, "SEGMENT_ERROR");
    super(safeCode);
    this.name = "SegmentClientError";
    this.kind = params.kind;
    this.diagnosticCode = safeCode;
    this.retryable = params.retryable;
    if (params.status !== undefined) this.status = params.status;
    if (params.retryAfterSeconds !== undefined) this.retryAfterSeconds = params.retryAfterSeconds;
  }
}

export function assertValidSegmentWriteKey(writeKey: string): string {
  if (typeof writeKey !== "string") {
    throw new SegmentClientError({
      kind: "config_error",
      diagnosticCode: "SEGMENT_INVALID_WRITE_KEY",
      retryable: false,
    });
  }
  const trimmed = writeKey.trim();
  if (trimmed.length === 0 || trimmed.includes(":") || CONTROL_CHARS_PATTERN.test(trimmed)) {
    throw new SegmentClientError({
      kind: "config_error",
      diagnosticCode: "SEGMENT_INVALID_WRITE_KEY",
      retryable: false,
    });
  }
  return trimmed;
}

export function assertValidSegmentOrigin(host: string | undefined): string {
  if (host === undefined) return SEGMENT_US_ORIGIN;
  if (typeof host !== "string" || host.trim().length === 0) {
    throw new SegmentClientError({
      kind: "config_error",
      diagnosticCode: "SEGMENT_INVALID_HOST",
      retryable: false,
    });
  }
  let parsed: URL;
  try {
    parsed = new URL(host.trim());
  } catch {
    throw new SegmentClientError({
      kind: "config_error",
      diagnosticCode: "SEGMENT_INVALID_HOST",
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
    throw new SegmentClientError({
      kind: "config_error",
      diagnosticCode: "SEGMENT_INVALID_HOST",
      retryable: false,
    });
  }
  return parsed.origin;
}

function mapHardenedFetchError(
  err: HardenedFetchError,
  cooldown: RetryAfterCooldown,
): SegmentClientError {
  if (err.kind === "http_error") {
    if (err.status === 401 || err.status === 403) {
      return new SegmentClientError({
        kind: "auth_failed",
        diagnosticCode: "SEGMENT_AUTH_FAILED",
        retryable: false,
        status: err.status,
      });
    }
    if (err.status === 429) {
      const recorded = cooldown.recordRetryAfter(err.retryAfterSeconds ?? 60);
      return new SegmentClientError({
        kind: "rate_limited",
        diagnosticCode: "SEGMENT_RATE_LIMITED",
        retryable: true,
        status: err.status,
        retryAfterSeconds: recorded ?? err.retryAfterSeconds,
      });
    }
    if (err.status !== undefined && err.status >= 500) {
      return new SegmentClientError({
        kind: "server_error",
        diagnosticCode: "SEGMENT_SERVER_ERROR",
        retryable: true,
        status: err.status,
      });
    }
    return new SegmentClientError({
      kind: "client_error",
      diagnosticCode: "SEGMENT_CLIENT_ERROR",
      retryable: false,
      status: err.status,
    });
  }
  if (err.kind === "timeout") {
    return new SegmentClientError({
      kind: "timeout",
      diagnosticCode: "SEGMENT_TIMEOUT",
      retryable: true,
    });
  }
  if (err.kind === "network_error") {
    return new SegmentClientError({
      kind: "network_error",
      diagnosticCode: "SEGMENT_NETWORK_ERROR",
      retryable: true,
    });
  }
  if (err.kind === "origin_rejected") {
    return new SegmentClientError({
      kind: "config_error",
      diagnosticCode: "SEGMENT_ORIGIN_REJECTED",
      retryable: false,
    });
  }
  return new SegmentClientError({
    kind: "malformed_response",
    diagnosticCode: sanitizeDiagnosticCode(
      err.kind === "body_too_large" ? "SEGMENT_RESPONSE_TOO_LARGE" : "SEGMENT_MALFORMED_JSON",
      "SEGMENT_MALFORMED_RESPONSE",
    ),
    retryable: true,
    status: err.status,
  });
}

/**
 * Zero-dependency Segment HTTP Tracking API (v1) client backed by
 * `@openlup/platform/adapter-kit` `createHardenedFetch` and `createRetryAfterCooldown`.
 * Authenticates via HTTP Basic Auth (`writeKey:`), pins regional HTTPS origins
 * (default `https://api.segment.io`, EU `https://events.eu1.segmentapis.com`),
 * enforces `redirect: "error"`, and emits only sanitized diagnostic errors.
 */
export function createSegmentHttpClient(options: SegmentHttpClientOptions): SegmentClient {
  const writeKey = assertValidSegmentWriteKey(options.writeKey);
  const origin = assertValidSegmentOrigin(options.host);
  if (typeof options.fetchImpl !== "function") {
    throw new SegmentClientError({
      kind: "config_error",
      diagnosticCode: "SEGMENT_MISSING_FETCH",
      retryable: false,
    });
  }

  const clock = options.clock ?? Date.now;
  const cooldown = createRetryAfterCooldown({ clock });
  const authorization = `Basic ${Buffer.from(`${writeKey}:`, "utf8").toString("base64")}`;

  const hardened = createHardenedFetch({
    allowedOrigins: [origin],
    fetchImpl: options.fetchImpl,
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    maxResponseBytes: options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES,
    clock,
    defaultHeaders: {
      authorization,
      "content-type": "application/json",
      accept: "application/json",
    },
  });

  const endpointUrl = `${origin}/v1/batch`;

  return Object.freeze({
    origin,
    cooldown,
    async sendBatch(
      events: readonly SegmentTrackRecord[],
      signal?: AbortSignal,
    ): Promise<SegmentBatchResponseBody> {
      if (events.length === 0) {
        return { success: true };
      }
      if (cooldown.isCoolingDown()) {
        throw new SegmentClientError({
          kind: "rate_limited",
          diagnosticCode: "SEGMENT_RATE_LIMITED",
          retryable: true,
          status: 429,
          retryAfterSeconds: Math.max(1, cooldown.remainingSeconds()),
        });
      }

      const body: SegmentBatchRequestBody = {
        batch: events,
        sentAt: new Date(clock()).toISOString(),
      };

      try {
        const res = await hardened.fetchBytes(endpointUrl, {
          method: "POST",
          body: JSON.stringify(body),
          ...(signal !== undefined ? { signal } : {}),
        });
        const text = new TextDecoder().decode(res.body).trim();
        if (text.length === 0) {
          return { success: true };
        }
        try {
          const parsed = JSON.parse(text) as Record<string, unknown>;
          const success = typeof parsed["success"] === "boolean" ? parsed["success"] : true;
          return { success };
        } catch {
          return { success: true };
        }
      } catch (err) {
        if (err instanceof SegmentClientError) throw err;
        if (err instanceof HardenedFetchError) {
          throw mapHardenedFetchError(err, cooldown);
        }
        throw new SegmentClientError({
          kind: "network_error",
          diagnosticCode: "SEGMENT_UNEXPECTED_TRANSPORT_ERROR",
          retryable: true,
        });
      }
    },
  });
}
