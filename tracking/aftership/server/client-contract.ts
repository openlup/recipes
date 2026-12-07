import {
  createHardenedFetch,
  HardenedFetchError,
  sanitizeDiagnosticCode,
  type HardenedFetchClient,
} from "@openlup/platform/adapter-kit";

/**
 * Narrow structural client contract and zero-SDK hardened HTTP client for
 * AfterShip Tracking API (2024-10): zero vendor SDK, zero ambient environment
 * reads, zero ambient fetch, strict HTTPS origin pinning, and `redirect: "error"`.
 */

export type AfterShipFetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

export const AFTERSHIP_API_ORIGIN = "https://api.aftership.com" as const;
export const AFTERSHIP_API_VERSION = "2024-10" as const;
export const AFTERSHIP_TRACKINGS_PATH = `/tracking/${AFTERSHIP_API_VERSION}/trackings` as const;
export const AFTERSHIP_WEBHOOK_SIGNATURE_HEADER = "aftership-hmac-sha256" as const;

export interface AfterShipCheckpointPayload {
  readonly slug?: string;
  readonly checkpoint_time?: string;
  readonly location?: string | null;
  readonly city?: string | null;
  readonly state?: string | null;
  readonly zip?: string | null;
  readonly country_iso2?: string | null;
  readonly country_region?: string | null;
  readonly tag?: string;
  readonly subtag?: string;
  readonly subtag_message?: string;
  readonly message?: string;
}

export interface AfterShipTrackingPayload {
  readonly id?: string;
  readonly tracking_number?: string;
  readonly slug?: string;
  readonly tag?: string;
  readonly subtag?: string;
  readonly subtag_message?: string;
  readonly shipment_delivery_date?: string | null;
  readonly expected_delivery?: string | null;
  readonly courier_estimated_delivery_date?: {
    readonly estimated_delivery_date?: string | null;
  } | null;
  readonly checkpoints?: readonly AfterShipCheckpointPayload[];
}

export interface AfterShipEnvelope<TData> {
  readonly meta?: {
    readonly code?: number;
    readonly message?: string;
    readonly type?: string;
  };
  readonly data?: TData;
}

export interface AfterShipCreateTrackingPayload {
  readonly tracking_number: string;
  readonly slug?: string;
  readonly order_id?: string;
  readonly destination_country_region?: string;
  readonly destination_postal_code?: string;
}

export interface AfterShipLookupTrackingParams {
  readonly trackingNumber: string;
  readonly carrierCode?: string;
  readonly providerTrackingId?: string;
  readonly signal?: AbortSignal;
}

export interface AfterShipCreateTrackingParams {
  readonly payload: AfterShipCreateTrackingPayload;
  readonly idempotencyKey?: string;
  readonly signal?: AbortSignal;
}

export interface AfterShipClient {
  getTracking(params: AfterShipLookupTrackingParams): Promise<AfterShipTrackingPayload | null>;
  createTracking(params: AfterShipCreateTrackingParams): Promise<AfterShipTrackingPayload>;
}

export type AfterShipClientErrorKind =
  | "invalid_config"
  | "auth_failed"
  | "not_found"
  | "already_exists"
  | "rate_limited"
  | "timeout"
  | "provider_rejected"
  | "provider_unavailable"
  | "malformed_response";

export class AfterShipClientError extends Error {
  readonly kind: AfterShipClientErrorKind;
  readonly diagnosticCode: string;
  readonly retryable: boolean;
  readonly status?: number;
  readonly retryAfterSeconds?: number;

  constructor(
    kind: AfterShipClientErrorKind,
    diagnosticCode: string,
    options: {
      readonly retryable: boolean;
      readonly status?: number;
      readonly retryAfterSeconds?: number;
    },
  ) {
    const safeCode = sanitizeDiagnosticCode(diagnosticCode, "AFTERSHIP_CLIENT_ERROR");
    super(`aftership:${kind}:${safeCode}`);
    this.name = "AfterShipClientError";
    this.kind = kind;
    this.diagnosticCode = safeCode;
    this.retryable = options.retryable;
    if (options.status !== undefined) this.status = options.status;
    if (options.retryAfterSeconds !== undefined) {
      this.retryAfterSeconds = options.retryAfterSeconds;
    }
  }
}

export interface CreateAfterShipHttpClientOptions {
  readonly apiKey: string;
  readonly fetchImpl: AfterShipFetchLike;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
  readonly clock?: () => number;
}

const CONTROL_CHAR_PATTERN = /[\r\n\u0000-\u001f\u007f]/u;

export function assertValidAfterShipApiKey(apiKey: string): string {
  if (typeof apiKey !== "string" || apiKey.trim().length === 0 || CONTROL_CHAR_PATTERN.test(apiKey)) {
    throw new AfterShipClientError("invalid_config", "AFTERSHIP_INVALID_API_KEY", {
      retryable: false,
    });
  }
  return apiKey.trim();
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function extractSingleTracking(envelope: unknown): AfterShipTrackingPayload | null {
  if (!isPlainRecord(envelope)) return null;
  const data = envelope["data"];
  if (!isPlainRecord(data)) return null;
  if (isPlainRecord(data["tracking"])) {
    return data["tracking"] as AfterShipTrackingPayload;
  }
  if (typeof data["tracking_number"] === "string" || typeof data["id"] === "string") {
    return data as AfterShipTrackingPayload;
  }
  return null;
}

function extractFirstTrackingFromList(envelope: unknown): AfterShipTrackingPayload | null {
  if (!isPlainRecord(envelope)) return null;
  const data = envelope["data"];
  if (!isPlainRecord(data)) return null;
  const list = data["trackings"];
  if (!Array.isArray(list) || list.length === 0) return null;
  const first = list[0];
  return isPlainRecord(first) ? (first as AfterShipTrackingPayload) : null;
}

function mapHardenedError(err: unknown): AfterShipClientError {
  if (err instanceof AfterShipClientError) return err;
  if (err instanceof HardenedFetchError) {
    if (err.kind === "origin_rejected") {
      return new AfterShipClientError("invalid_config", "AFTERSHIP_ORIGIN_REJECTED", {
        retryable: false,
      });
    }
    if (err.kind === "timeout") {
      return new AfterShipClientError("timeout", "AFTERSHIP_TIMEOUT", {
        retryable: true,
      });
    }
    if (err.kind === "network_error") {
      return new AfterShipClientError("provider_unavailable", "AFTERSHIP_NETWORK_ERROR", {
        retryable: true,
      });
    }
    if (err.kind === "malformed_json" || err.kind === "body_too_large") {
      return new AfterShipClientError("malformed_response", "AFTERSHIP_MALFORMED_RESPONSE", {
        retryable: true,
        ...(err.status !== undefined ? { status: err.status } : {}),
      });
    }
    if (err.kind === "http_error") {
      if (err.status === 401 || err.status === 403) {
        return new AfterShipClientError("auth_failed", "AFTERSHIP_AUTH_FAILED", {
          retryable: false,
          status: err.status,
        });
      }
      if (err.status === 404) {
        return new AfterShipClientError("not_found", "AFTERSHIP_TRACKING_NOT_FOUND", {
          retryable: false,
          status: 404,
        });
      }
      if (err.status === 409) {
        return new AfterShipClientError("already_exists", "AFTERSHIP_TRACKING_EXISTS", {
          retryable: false,
          status: 409,
        });
      }
      if (err.status === 429) {
        return new AfterShipClientError("rate_limited", "AFTERSHIP_RATE_LIMITED", {
          retryable: true,
          status: 429,
          ...(err.retryAfterSeconds !== undefined
            ? { retryAfterSeconds: err.retryAfterSeconds }
            : {}),
        });
      }
      if (err.status !== undefined && err.status >= 500) {
        return new AfterShipClientError("provider_unavailable", "AFTERSHIP_SERVER_ERROR", {
          retryable: true,
          status: err.status,
        });
      }
      return new AfterShipClientError("provider_rejected", "AFTERSHIP_REQUEST_REJECTED", {
        retryable: false,
        ...(err.status !== undefined ? { status: err.status } : {}),
      });
    }
  }
  return new AfterShipClientError("provider_unavailable", "AFTERSHIP_UNEXPECTED_ERROR", {
    retryable: true,
  });
}

export function createAfterShipHttpClient(
  options: CreateAfterShipHttpClientOptions,
): AfterShipClient {
  const apiKey = assertValidAfterShipApiKey(options.apiKey);

  const http: HardenedFetchClient = createHardenedFetch({
    allowedOrigins: [AFTERSHIP_API_ORIGIN],
    fetchImpl: options.fetchImpl as typeof fetch,
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.maxResponseBytes !== undefined
      ? { maxResponseBytes: options.maxResponseBytes }
      : {}),
    ...(options.clock !== undefined ? { clock: options.clock } : {}),
    defaultHeaders: {
      "as-api-key": apiKey,
      accept: "application/json",
    },
  });

  return Object.freeze({
    async getTracking(params: AfterShipLookupTrackingParams): Promise<AfterShipTrackingPayload | null> {
      try {
        if (params.providerTrackingId && params.providerTrackingId.trim().length > 0) {
          const id = encodeURIComponent(params.providerTrackingId.trim());
          const url = `${AFTERSHIP_API_ORIGIN}${AFTERSHIP_TRACKINGS_PATH}/${id}`;
          const res = await http.fetchJson<AfterShipEnvelope<unknown>>(url, {
            method: "GET",
            ...(params.signal !== undefined ? { signal: params.signal } : {}),
          });
          return extractSingleTracking(res.data);
        }

        const query = new URLSearchParams();
        query.set("tracking_numbers", params.trackingNumber.trim());
        if (params.carrierCode && params.carrierCode.trim().length > 0) {
          query.set("slug", params.carrierCode.trim().toLowerCase());
        }
        const url = `${AFTERSHIP_API_ORIGIN}${AFTERSHIP_TRACKINGS_PATH}?${query.toString()}`;
        const res = await http.fetchJson<AfterShipEnvelope<unknown>>(url, {
          method: "GET",
          ...(params.signal !== undefined ? { signal: params.signal } : {}),
        });
        return extractFirstTrackingFromList(res.data) ?? extractSingleTracking(res.data);
      } catch (err) {
        const mapped = mapHardenedError(err);
        if (mapped.kind === "not_found") {
          return null;
        }
        throw mapped;
      }
    },

    async createTracking(params: AfterShipCreateTrackingParams): Promise<AfterShipTrackingPayload> {
      try {
        const url = `${AFTERSHIP_API_ORIGIN}${AFTERSHIP_TRACKINGS_PATH}`;
        const headers: Record<string, string> = {
          "content-type": "application/json",
        };
        if (params.idempotencyKey && params.idempotencyKey.trim().length > 0) {
          headers["idempotency-key"] = params.idempotencyKey.trim();
        }
        const res = await http.fetchJson<AfterShipEnvelope<unknown>>(url, {
          method: "POST",
          headers,
          body: JSON.stringify(params.payload),
          ...(params.signal !== undefined ? { signal: params.signal } : {}),
        });
        const tracking = extractSingleTracking(res.data);
        if (!tracking) {
          throw new AfterShipClientError("malformed_response", "AFTERSHIP_MISSING_TRACKING_DATA", {
            retryable: true,
            status: res.status,
          });
        }
        return tracking;
      } catch (err) {
        throw mapHardenedError(err);
      }
    },
  });
}
