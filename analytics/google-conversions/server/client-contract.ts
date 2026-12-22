import {
  createHardenedFetch,
  createRetryAfterCooldown,
  HardenedFetchError,
  sanitizeDiagnosticCode,
  type RetryAfterCooldown,
} from "@openlup/platform/adapter-kit";

export const GOOGLE_CONVERSIONS_ORIGIN = "https://www.google-analytics.com" as const;
export const GOOGLE_MEASUREMENT_ID_PATTERN = /^G-[A-Z0-9]{6,20}$/u;

const DEFAULT_TIMEOUT_MS = 5_000;
const DEFAULT_MAX_RESPONSE_BYTES = 262_144;
const CONTROL_CHARS_PATTERN = /[\r\n\p{Cc}\p{Cf}]/u;

export type FetchLike = typeof fetch;

export interface GoogleGa4UserAddress {
  readonly sha256_first_name?: string;
  readonly sha256_last_name?: string;
  readonly postal_code?: string;
  readonly country?: string;
}

export interface GoogleGa4UserData {
  readonly sha256_email_address?: readonly string[];
  readonly sha256_phone_number?: readonly string[];
  readonly address?: readonly GoogleGa4UserAddress[];
}

export interface GoogleGa4Consent {
  readonly ad_user_data: "GRANTED" | "DENIED";
  readonly ad_personalization: "GRANTED" | "DENIED";
}

export interface GoogleGa4Item {
  readonly item_id: string;
  readonly item_name?: string;
  readonly item_variant?: string;
  readonly quantity: number;
  readonly price?: number;
}

export interface GoogleGa4Event {
  readonly name: string;
  readonly params: Readonly<Record<string, unknown>>;
}

export interface GoogleGa4RequestBody {
  readonly client_id: string;
  readonly user_id?: string;
  readonly timestamp_micros?: string;
  readonly consent: GoogleGa4Consent;
  readonly user_data?: GoogleGa4UserData;
  readonly events: readonly GoogleGa4Event[];
}

export interface GoogleGa4CollectResponse {
  readonly status: number;
  readonly validationMessages?: readonly string[];
}

export interface GoogleConversionsClient {
  collect(body: GoogleGa4RequestBody, signal?: AbortSignal): Promise<GoogleGa4CollectResponse>;
  readonly cooldown: RetryAfterCooldown;
}

export interface GoogleConversionsHttpClientOptions {
  readonly measurementId: string;
  readonly apiSecret: string;
  readonly debugMode?: boolean;
  readonly fetchImpl: FetchLike;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
  readonly clock?: () => number;
}

export class GoogleConversionsClientError extends Error {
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
    readonly kind: GoogleConversionsClientError["kind"];
    readonly diagnosticCode: string;
    readonly retryable: boolean;
    readonly status?: number | undefined;
    readonly retryAfterSeconds?: number | undefined;
  }) {
    const safeCode = sanitizeDiagnosticCode(params.diagnosticCode, "GOOGLE_CONVERSIONS_ERROR");
    super(safeCode);
    this.name = "GoogleConversionsClientError";
    this.kind = params.kind;
    this.diagnosticCode = safeCode;
    this.retryable = params.retryable;
    if (params.status !== undefined) this.status = params.status;
    if (params.retryAfterSeconds !== undefined) this.retryAfterSeconds = params.retryAfterSeconds;
  }
}

export function assertValidGoogleMeasurementId(measurementId: string): string {
  if (typeof measurementId !== "string" || !GOOGLE_MEASUREMENT_ID_PATTERN.test(measurementId.trim())) {
    throw new GoogleConversionsClientError({
      kind: "config_error",
      diagnosticCode: "GOOGLE_CONVERSIONS_INVALID_MEASUREMENT_ID",
      retryable: false,
    });
  }
  return measurementId.trim();
}

export function assertValidGoogleApiSecret(apiSecret: string): string {
  if (typeof apiSecret !== "string") {
    throw new GoogleConversionsClientError({
      kind: "config_error",
      diagnosticCode: "GOOGLE_CONVERSIONS_INVALID_API_SECRET",
      retryable: false,
    });
  }
  const trimmed = apiSecret.trim();
  if (trimmed.length === 0 || CONTROL_CHARS_PATTERN.test(trimmed)) {
    throw new GoogleConversionsClientError({
      kind: "config_error",
      diagnosticCode: "GOOGLE_CONVERSIONS_INVALID_API_SECRET",
      retryable: false,
    });
  }
  return trimmed;
}

function mapHardenedFetchError(
  err: HardenedFetchError,
  cooldown: RetryAfterCooldown,
): GoogleConversionsClientError {
  if (err.kind === "http_error") {
    if (err.status === 401 || err.status === 403) {
      return new GoogleConversionsClientError({
        kind: "auth_failed",
        diagnosticCode: "GOOGLE_CONVERSIONS_AUTH_FAILED",
        retryable: false,
        status: err.status,
      });
    }
    if (err.status === 429) {
      const recorded = cooldown.recordRetryAfter(err.retryAfterSeconds ?? 60);
      return new GoogleConversionsClientError({
        kind: "rate_limited",
        diagnosticCode: "GOOGLE_CONVERSIONS_RATE_LIMITED",
        retryable: true,
        status: err.status,
        retryAfterSeconds: recorded ?? err.retryAfterSeconds,
      });
    }
    if (err.status !== undefined && err.status >= 500) {
      return new GoogleConversionsClientError({
        kind: "server_error",
        diagnosticCode: "GOOGLE_CONVERSIONS_SERVER_ERROR",
        retryable: true,
        status: err.status,
      });
    }
    return new GoogleConversionsClientError({
      kind: "client_error",
      diagnosticCode: "GOOGLE_CONVERSIONS_CLIENT_ERROR",
      retryable: false,
      status: err.status,
    });
  }
  if (err.kind === "timeout") {
    return new GoogleConversionsClientError({
      kind: "timeout",
      diagnosticCode: "GOOGLE_CONVERSIONS_TIMEOUT",
      retryable: true,
    });
  }
  if (err.kind === "network_error") {
    return new GoogleConversionsClientError({
      kind: "network_error",
      diagnosticCode: "GOOGLE_CONVERSIONS_NETWORK_ERROR",
      retryable: true,
    });
  }
  if (err.kind === "origin_rejected") {
    return new GoogleConversionsClientError({
      kind: "config_error",
      diagnosticCode: "GOOGLE_CONVERSIONS_ORIGIN_REJECTED",
      retryable: false,
    });
  }
  return new GoogleConversionsClientError({
    kind: "malformed_response",
    diagnosticCode: sanitizeDiagnosticCode(
      err.kind === "body_too_large"
        ? "GOOGLE_CONVERSIONS_RESPONSE_TOO_LARGE"
        : "GOOGLE_CONVERSIONS_MALFORMED_JSON",
      "GOOGLE_CONVERSIONS_MALFORMED_RESPONSE",
    ),
    retryable: true,
    status: err.status,
  });
}

function parseCollectResponse(status: number, rawText: string): GoogleGa4CollectResponse {
  if (rawText.trim().length === 0) {
    return { status };
  }
  try {
    const parsed = JSON.parse(rawText) as Record<string, unknown>;
    if (parsed && typeof parsed === "object" && Array.isArray(parsed["validationMessages"])) {
      const validationMessages = parsed["validationMessages"]
        .filter((m): m is Record<string, unknown> => Boolean(m) && typeof m === "object")
        .slice(0, 16)
        .map((m) =>
          typeof m["description"] === "string"
            ? m["description"].slice(0, 128)
            : typeof m["validationCode"] === "string"
              ? m["validationCode"].slice(0, 64)
              : "validation_warning",
        );
      return { status, validationMessages };
    }
    return { status };
  } catch {
    return { status };
  }
}

/**
 * Zero-dependency Google GA4 Measurement Protocol v2 + Enhanced Conversions HTTP client
 * backed by `@openlup/platform/adapter-kit` `createHardenedFetch` and `createRetryAfterCooldown`.
 * Pins egress to `https://www.google-analytics.com`, enforces `redirect: "error"`,
 * handles HTTP 204 empty responses cleanly, and emits only sanitized diagnostic errors.
 */
export function createGoogleConversionsHttpClient(
  options: GoogleConversionsHttpClientOptions,
): GoogleConversionsClient {
  const measurementId = assertValidGoogleMeasurementId(options.measurementId);
  const apiSecret = assertValidGoogleApiSecret(options.apiSecret);
  if (typeof options.fetchImpl !== "function") {
    throw new GoogleConversionsClientError({
      kind: "config_error",
      diagnosticCode: "GOOGLE_CONVERSIONS_MISSING_FETCH",
      retryable: false,
    });
  }

  const cooldown = createRetryAfterCooldown({ ...(options.clock !== undefined ? { clock: options.clock } : {}) });
  const hardened = createHardenedFetch({
    allowedOrigins: [GOOGLE_CONVERSIONS_ORIGIN],
    fetchImpl: options.fetchImpl,
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    maxResponseBytes: options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES,
    ...(options.clock !== undefined ? { clock: options.clock } : {}),
    defaultHeaders: {
      "content-type": "application/json",
      accept: "application/json",
    },
  });

  const path = options.debugMode === true ? "/debug/mp/collect" : "/mp/collect";
  const endpointUrl =
    `${GOOGLE_CONVERSIONS_ORIGIN}${path}?measurement_id=${encodeURIComponent(measurementId)}` +
    `&api_secret=${encodeURIComponent(apiSecret)}`;

  return Object.freeze({
    cooldown,
    async collect(
      body: GoogleGa4RequestBody,
      signal?: AbortSignal,
    ): Promise<GoogleGa4CollectResponse> {
      if (body.events.length === 0) {
        return { status: 204 };
      }
      if (cooldown.isCoolingDown()) {
        throw new GoogleConversionsClientError({
          kind: "rate_limited",
          diagnosticCode: "GOOGLE_CONVERSIONS_RATE_LIMITED",
          retryable: true,
          status: 429,
          retryAfterSeconds: Math.max(1, cooldown.remainingSeconds()),
        });
      }

      try {
        const res = await hardened.fetchBytes(endpointUrl, {
          method: "POST",
          body: JSON.stringify(body),
          ...(signal !== undefined ? { signal } : {}),
        });
        const text = new TextDecoder().decode(res.body);
        return parseCollectResponse(res.status, text);
      } catch (err) {
        if (err instanceof GoogleConversionsClientError) throw err;
        if (err instanceof HardenedFetchError) {
          throw mapHardenedFetchError(err, cooldown);
        }
        throw new GoogleConversionsClientError({
          kind: "network_error",
          diagnosticCode: "GOOGLE_CONVERSIONS_UNEXPECTED_TRANSPORT_ERROR",
          retryable: true,
        });
      }
    },
  });
}
