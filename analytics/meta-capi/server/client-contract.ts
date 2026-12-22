import {
  createHardenedFetch,
  createRetryAfterCooldown,
  HardenedFetchError,
  sanitizeDiagnosticCode,
  type RetryAfterCooldown,
} from "@openlup/platform/adapter-kit";

export const META_CAPI_ORIGIN = "https://graph.facebook.com" as const;
export const META_CAPI_API_VERSION = "v21.0" as const;
export const META_PIXEL_ID_PATTERN = /^[0-9]{5,32}$/u;
export const META_TEST_EVENT_CODE_PATTERN = /^[A-Za-z0-9_-]{1,64}$/u;

const DEFAULT_TIMEOUT_MS = 5_000;
const DEFAULT_MAX_RESPONSE_BYTES = 262_144;
const CONTROL_CHARS_PATTERN = /[\r\n\p{Cc}\p{Cf}]/u;

export type FetchLike = typeof fetch;

export interface MetaCapiUserData {
  readonly em?: readonly string[];
  readonly ph?: readonly string[];
  readonly fn?: readonly string[];
  readonly ln?: readonly string[];
  readonly zp?: readonly string[];
  readonly country?: readonly string[];
  readonly external_id?: readonly string[];
  readonly client_ip_address?: string;
  readonly client_user_agent?: string;
}

export interface MetaCapiContentItem {
  readonly id: string;
  readonly quantity: number;
  readonly item_price?: number;
}

export interface MetaCapiCustomData {
  readonly currency?: string;
  readonly value?: number;
  readonly order_id?: string;
  readonly subscription_id?: string;
  readonly contents?: readonly MetaCapiContentItem[];
  readonly [key: string]: unknown;
}

export interface MetaCapiEventPayload {
  readonly event_name: string;
  readonly event_time: number;
  readonly event_id: string;
  readonly action_source: "website" | "app" | "system_generated";
  readonly user_data: MetaCapiUserData;
  readonly custom_data?: MetaCapiCustomData;
  readonly data_processing_options?: readonly string[];
  readonly data_processing_options_country?: number;
  readonly data_processing_options_state?: number;
}

export interface MetaCapiRequestBody {
  readonly data: readonly MetaCapiEventPayload[];
  readonly test_event_code?: string;
}

export interface MetaCapiResponseBody {
  readonly events_received: number;
  readonly fbtrace_id?: string;
  readonly messages?: readonly string[];
}

export interface MetaCapiClient {
  sendEvents(
    events: readonly MetaCapiEventPayload[],
    signal?: AbortSignal,
  ): Promise<MetaCapiResponseBody>;
  readonly cooldown: RetryAfterCooldown;
}

export interface MetaCapiHttpClientOptions {
  readonly pixelId: string;
  readonly accessToken: string;
  readonly testEventCode?: string | undefined;
  readonly fetchImpl: FetchLike;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
  readonly clock?: () => number;
}

export class MetaCapiClientError extends Error {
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
    readonly kind: MetaCapiClientError["kind"];
    readonly diagnosticCode: string;
    readonly retryable: boolean;
    readonly status?: number | undefined;
    readonly retryAfterSeconds?: number | undefined;
  }) {
    const safeCode = sanitizeDiagnosticCode(params.diagnosticCode, "META_CAPI_ERROR");
    super(safeCode);
    this.name = "MetaCapiClientError";
    this.kind = params.kind;
    this.diagnosticCode = safeCode;
    this.retryable = params.retryable;
    if (params.status !== undefined) this.status = params.status;
    if (params.retryAfterSeconds !== undefined) this.retryAfterSeconds = params.retryAfterSeconds;
  }
}

export function assertValidMetaPixelId(pixelId: string): string {
  if (typeof pixelId !== "string" || !META_PIXEL_ID_PATTERN.test(pixelId.trim())) {
    throw new MetaCapiClientError({
      kind: "config_error",
      diagnosticCode: "META_CAPI_INVALID_PIXEL_ID",
      retryable: false,
    });
  }
  return pixelId.trim();
}

export function assertValidMetaAccessToken(accessToken: string): string {
  if (typeof accessToken !== "string") {
    throw new MetaCapiClientError({
      kind: "config_error",
      diagnosticCode: "META_CAPI_INVALID_ACCESS_TOKEN",
      retryable: false,
    });
  }
  const trimmed = accessToken.trim();
  if (trimmed.length === 0 || CONTROL_CHARS_PATTERN.test(trimmed)) {
    throw new MetaCapiClientError({
      kind: "config_error",
      diagnosticCode: "META_CAPI_INVALID_ACCESS_TOKEN",
      retryable: false,
    });
  }
  return trimmed;
}

export function assertValidMetaTestEventCode(testEventCode: string | undefined): string | undefined {
  if (testEventCode === undefined) return undefined;
  if (typeof testEventCode !== "string" || !META_TEST_EVENT_CODE_PATTERN.test(testEventCode.trim())) {
    throw new MetaCapiClientError({
      kind: "config_error",
      diagnosticCode: "META_CAPI_INVALID_TEST_EVENT_CODE",
      retryable: false,
    });
  }
  return testEventCode.trim();
}

function mapHardenedFetchError(
  err: HardenedFetchError,
  cooldown: RetryAfterCooldown,
): MetaCapiClientError {
  if (err.kind === "http_error") {
    if (err.status === 401 || err.status === 403) {
      return new MetaCapiClientError({
        kind: "auth_failed",
        diagnosticCode: "META_CAPI_AUTH_FAILED",
        retryable: false,
        status: err.status,
      });
    }
    if (err.status === 429) {
      const recorded = cooldown.recordRetryAfter(err.retryAfterSeconds ?? 60);
      return new MetaCapiClientError({
        kind: "rate_limited",
        diagnosticCode: "META_CAPI_RATE_LIMITED",
        retryable: true,
        status: err.status,
        retryAfterSeconds: recorded ?? err.retryAfterSeconds,
      });
    }
    if (err.status !== undefined && err.status >= 500) {
      return new MetaCapiClientError({
        kind: "server_error",
        diagnosticCode: "META_CAPI_SERVER_ERROR",
        retryable: true,
        status: err.status,
      });
    }
    return new MetaCapiClientError({
      kind: "client_error",
      diagnosticCode: "META_CAPI_CLIENT_ERROR",
      retryable: false,
      status: err.status,
    });
  }
  if (err.kind === "timeout") {
    return new MetaCapiClientError({
      kind: "timeout",
      diagnosticCode: "META_CAPI_TIMEOUT",
      retryable: true,
    });
  }
  if (err.kind === "network_error") {
    return new MetaCapiClientError({
      kind: "network_error",
      diagnosticCode: "META_CAPI_NETWORK_ERROR",
      retryable: true,
    });
  }
  if (err.kind === "origin_rejected") {
    return new MetaCapiClientError({
      kind: "config_error",
      diagnosticCode: "META_CAPI_ORIGIN_REJECTED",
      retryable: false,
    });
  }
  return new MetaCapiClientError({
    kind: "malformed_response",
    diagnosticCode: sanitizeDiagnosticCode(
      err.kind === "body_too_large" ? "META_CAPI_RESPONSE_TOO_LARGE" : "META_CAPI_MALFORMED_JSON",
      "META_CAPI_MALFORMED_RESPONSE",
    ),
    retryable: true,
    status: err.status,
  });
}

function parseMetaCapiResponse(raw: unknown, expectedCount: number): MetaCapiResponseBody {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new MetaCapiClientError({
      kind: "malformed_response",
      diagnosticCode: "META_CAPI_MALFORMED_JSON",
      retryable: true,
    });
  }
  const obj = raw as Record<string, unknown>;
  const eventsReceived =
    typeof obj["events_received"] === "number" &&
    Number.isFinite(obj["events_received"]) &&
    obj["events_received"] >= 0
      ? Math.trunc(obj["events_received"])
      : expectedCount;
  const fbtraceId =
    typeof obj["fbtrace_id"] === "string" && obj["fbtrace_id"].trim().length > 0
      ? obj["fbtrace_id"].trim()
      : undefined;
  const messages = Array.isArray(obj["messages"])
    ? obj["messages"]
        .filter((item): item is string => typeof item === "string")
        .slice(0, 16)
        .map((msg) => msg.slice(0, 128))
    : undefined;
  return {
    events_received: eventsReceived,
    ...(fbtraceId !== undefined ? { fbtrace_id: fbtraceId } : {}),
    ...(messages && messages.length > 0 ? { messages } : {}),
  };
}

/**
 * Zero-dependency Meta Conversions API (Graph API v21.0) HTTP client backed by
 * `@openlup/platform/adapter-kit` `createHardenedFetch` and `createRetryAfterCooldown`.
 * Pins egress to `https://graph.facebook.com`, authenticates via Bearer header,
 * enforces `redirect: "error"`, and emits only sanitized diagnostic errors.
 */
export function createMetaCapiHttpClient(options: MetaCapiHttpClientOptions): MetaCapiClient {
  const pixelId = assertValidMetaPixelId(options.pixelId);
  const accessToken = assertValidMetaAccessToken(options.accessToken);
  const testEventCode = assertValidMetaTestEventCode(options.testEventCode);
  if (typeof options.fetchImpl !== "function") {
    throw new MetaCapiClientError({
      kind: "config_error",
      diagnosticCode: "META_CAPI_MISSING_FETCH",
      retryable: false,
    });
  }

  const cooldown = createRetryAfterCooldown({ ...(options.clock !== undefined ? { clock: options.clock } : {}) });
  const hardened = createHardenedFetch({
    allowedOrigins: [META_CAPI_ORIGIN],
    fetchImpl: options.fetchImpl,
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    maxResponseBytes: options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES,
    ...(options.clock !== undefined ? { clock: options.clock } : {}),
    defaultHeaders: {
      authorization: `Bearer ${accessToken}`,
      "content-type": "application/json",
      accept: "application/json",
    },
  });

  const endpointUrl = `${META_CAPI_ORIGIN}/${META_CAPI_API_VERSION}/${encodeURIComponent(pixelId)}/events`;

  return Object.freeze({
    cooldown,
    async sendEvents(
      events: readonly MetaCapiEventPayload[],
      signal?: AbortSignal,
    ): Promise<MetaCapiResponseBody> {
      if (events.length === 0) {
        return { events_received: 0 };
      }
      if (cooldown.isCoolingDown()) {
        throw new MetaCapiClientError({
          kind: "rate_limited",
          diagnosticCode: "META_CAPI_RATE_LIMITED",
          retryable: true,
          status: 429,
          retryAfterSeconds: Math.max(1, cooldown.remainingSeconds()),
        });
      }

      const body: MetaCapiRequestBody = {
        data: events,
        ...(testEventCode !== undefined ? { test_event_code: testEventCode } : {}),
      };

      try {
        const res = await hardened.fetchJson<unknown>(endpointUrl, {
          method: "POST",
          body: JSON.stringify(body),
          ...(signal !== undefined ? { signal } : {}),
        });
        return parseMetaCapiResponse(res.data, events.length);
      } catch (err) {
        if (err instanceof MetaCapiClientError) throw err;
        if (err instanceof HardenedFetchError) {
          throw mapHardenedFetchError(err, cooldown);
        }
        throw new MetaCapiClientError({
          kind: "network_error",
          diagnosticCode: "META_CAPI_UNEXPECTED_TRANSPORT_ERROR",
          retryable: true,
        });
      }
    },
  });
}
