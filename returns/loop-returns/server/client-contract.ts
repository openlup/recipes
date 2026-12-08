import {
  createHardenedFetch,
  HardenedFetchError,
  sanitizeDiagnosticCode,
  type HardenedFetchClient,
} from "@openlup/platform/adapter-kit";

/**
 * Narrow structural client contract and zero-SDK hardened HTTP client for
 * Loop Returns API (v1): zero vendor SDK, zero ambient environment reads,
 * zero ambient fetch, strict HTTPS origin pinning, and `redirect: "error"`.
 */

export type LoopReturnsFetchLike = (
  input: string | URL,
  init?: RequestInit,
) => Promise<Response>;

export const LOOP_RETURNS_API_ORIGIN = "https://api.loopreturns.com" as const;
export const LOOP_RETURNS_API_VERSION = "v1" as const;
export const LOOP_RETURNS_BASE_PATH = `/api/${LOOP_RETURNS_API_VERSION}/returns` as const;
export const LOOP_RETURNS_WEBHOOK_SIGNATURE_HEADER = "x-loop-signature" as const;

export interface LoopReturnsLineItemPayload {
  readonly sku: string;
  readonly quantity: number;
  readonly return_reason: string;
  readonly note?: string;
  readonly exchange_sku?: string;
}

export interface LoopReturnsCreatePayload {
  readonly order_name: string;
  readonly line_items: readonly LoopReturnsLineItemPayload[];
  readonly country_code?: string;
  readonly customer_email?: string;
  readonly outcome?: string;
}

export interface LoopReturnsRecordPayload {
  readonly id?: string;
  readonly rma_number?: string;
  readonly state?: string;
  readonly status?: string;
  readonly label_url?: string | null;
  readonly portal_url?: string | null;
  readonly status_page_url?: string | null;
  readonly updated_at?: string | null;
  readonly created_at?: string | null;
}

export interface LoopReturnsCreateParams {
  readonly payload: LoopReturnsCreatePayload;
  readonly idempotencyKey: string;
  readonly signal?: AbortSignal;
}

export interface LoopReturnsGetStatusParams {
  readonly rmaReference: string;
  readonly signal?: AbortSignal;
}

export interface LoopReturnsCancelParams {
  readonly rmaReference: string;
  readonly idempotencyKey: string;
  readonly reason?: string;
  readonly signal?: AbortSignal;
}

export interface LoopReturnsClient {
  createReturn(params: LoopReturnsCreateParams): Promise<LoopReturnsRecordPayload>;
  getReturnStatus(params: LoopReturnsGetStatusParams): Promise<LoopReturnsRecordPayload | null>;
  cancelReturn(params: LoopReturnsCancelParams): Promise<LoopReturnsRecordPayload>;
}

export type LoopReturnsClientErrorKind =
  | "invalid_config"
  | "auth_failed"
  | "not_found"
  | "already_exists"
  | "not_cancellable"
  | "rate_limited"
  | "timeout"
  | "provider_rejected"
  | "provider_unavailable"
  | "malformed_response";

export class LoopReturnsClientError extends Error {
  readonly kind: LoopReturnsClientErrorKind;
  readonly diagnosticCode: string;
  readonly retryable: boolean;
  readonly status?: number;
  readonly retryAfterSeconds?: number;

  constructor(
    kind: LoopReturnsClientErrorKind,
    diagnosticCode: string,
    options: {
      readonly retryable: boolean;
      readonly status?: number;
      readonly retryAfterSeconds?: number;
    },
  ) {
    const safeCode = sanitizeDiagnosticCode(diagnosticCode, "LOOP_RETURNS_CLIENT_ERROR");
    super(`loop_returns:${kind}:${safeCode}`);
    this.name = "LoopReturnsClientError";
    this.kind = kind;
    this.diagnosticCode = safeCode;
    this.retryable = options.retryable;
    if (options.status !== undefined) this.status = options.status;
    if (options.retryAfterSeconds !== undefined) {
      this.retryAfterSeconds = options.retryAfterSeconds;
    }
  }
}

export interface CreateLoopReturnsHttpClientOptions {
  readonly apiKey: string;
  readonly fetchImpl: LoopReturnsFetchLike;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
  readonly clock?: () => number;
}

const CONTROL_CHAR_PATTERN = /[\r\n\u0000-\u001f\u007f]/u;

export function assertValidLoopReturnsApiKey(apiKey: string): string {
  if (typeof apiKey !== "string" || apiKey.trim().length === 0 || CONTROL_CHAR_PATTERN.test(apiKey)) {
    throw new LoopReturnsClientError("invalid_config", "LOOP_RETURNS_INVALID_API_KEY", {
      retryable: false,
    });
  }
  return apiKey.trim();
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function extractReturnRecord(body: unknown): LoopReturnsRecordPayload | null {
  if (!isPlainRecord(body)) return null;
  if (isPlainRecord(body["return"])) {
    return body["return"] as LoopReturnsRecordPayload;
  }
  if (isPlainRecord(body["data"])) {
    const data = body["data"];
    if (isPlainRecord(data["return"])) {
      return data["return"] as LoopReturnsRecordPayload;
    }
    if (typeof data["id"] === "string" || typeof data["state"] === "string" || typeof data["status"] === "string") {
      return data as LoopReturnsRecordPayload;
    }
  }
  if (typeof body["id"] === "string" || typeof body["state"] === "string" || typeof body["status"] === "string") {
    return body as LoopReturnsRecordPayload;
  }
  return null;
}

function mapHardenedError(err: unknown, context: "create" | "get" | "cancel"): LoopReturnsClientError {
  if (err instanceof LoopReturnsClientError) return err;
  if (err instanceof HardenedFetchError) {
    if (err.kind === "origin_rejected") {
      return new LoopReturnsClientError("invalid_config", "LOOP_RETURNS_ORIGIN_REJECTED", {
        retryable: false,
      });
    }
    if (err.kind === "timeout") {
      return new LoopReturnsClientError("timeout", "LOOP_RETURNS_TIMEOUT", {
        retryable: true,
      });
    }
    if (err.kind === "network_error") {
      return new LoopReturnsClientError("provider_unavailable", "LOOP_RETURNS_NETWORK_ERROR", {
        retryable: true,
      });
    }
    if (err.kind === "malformed_json" || err.kind === "body_too_large") {
      return new LoopReturnsClientError("malformed_response", "LOOP_RETURNS_MALFORMED_RESPONSE", {
        retryable: true,
        ...(err.status !== undefined ? { status: err.status } : {}),
      });
    }
    if (err.kind === "http_error") {
      if (err.status === 401 || err.status === 403) {
        return new LoopReturnsClientError("auth_failed", "LOOP_RETURNS_AUTH_FAILED", {
          retryable: false,
          status: err.status,
        });
      }
      if (err.status === 404) {
        return new LoopReturnsClientError("not_found", "LOOP_RETURNS_NOT_FOUND", {
          retryable: false,
          status: 404,
        });
      }
      if (err.status === 409) {
        if (context === "cancel") {
          return new LoopReturnsClientError("not_cancellable", "LOOP_RETURNS_NOT_CANCELLABLE", {
            retryable: false,
            status: 409,
          });
        }
        return new LoopReturnsClientError("already_exists", "LOOP_RETURNS_ALREADY_EXISTS", {
          retryable: false,
          status: 409,
        });
      }
      if (err.status === 429) {
        return new LoopReturnsClientError("rate_limited", "LOOP_RETURNS_RATE_LIMITED", {
          retryable: true,
          status: 429,
          ...(err.retryAfterSeconds !== undefined
            ? { retryAfterSeconds: err.retryAfterSeconds }
            : {}),
        });
      }
      if (err.status !== undefined && err.status >= 500) {
        return new LoopReturnsClientError("provider_unavailable", "LOOP_RETURNS_SERVER_ERROR", {
          retryable: true,
          status: err.status,
        });
      }
      return new LoopReturnsClientError("provider_rejected", "LOOP_RETURNS_REQUEST_REJECTED", {
        retryable: false,
        ...(err.status !== undefined ? { status: err.status } : {}),
      });
    }
  }
  return new LoopReturnsClientError("provider_unavailable", "LOOP_RETURNS_UNEXPECTED_ERROR", {
    retryable: true,
  });
}

export function createLoopReturnsHttpClient(
  options: CreateLoopReturnsHttpClientOptions,
): LoopReturnsClient {
  const apiKey = assertValidLoopReturnsApiKey(options.apiKey);

  const http: HardenedFetchClient = createHardenedFetch({
    allowedOrigins: [LOOP_RETURNS_API_ORIGIN],
    fetchImpl: options.fetchImpl as typeof fetch,
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.maxResponseBytes !== undefined
      ? { maxResponseBytes: options.maxResponseBytes }
      : {}),
    ...(options.clock !== undefined ? { clock: options.clock } : {}),
    defaultHeaders: {
      "x-authorization": apiKey,
      accept: "application/json",
    },
  });

  return Object.freeze({
    async createReturn(params: LoopReturnsCreateParams): Promise<LoopReturnsRecordPayload> {
      try {
        const url = `${LOOP_RETURNS_API_ORIGIN}${LOOP_RETURNS_BASE_PATH}`;
        const res = await http.fetchJson<unknown>(url, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "idempotency-key": params.idempotencyKey.trim(),
          },
          body: JSON.stringify(params.payload),
          ...(params.signal !== undefined ? { signal: params.signal } : {}),
        });
        const record = extractReturnRecord(res.data);
        if (!record) {
          throw new LoopReturnsClientError("malformed_response", "LOOP_RETURNS_MISSING_RECORD", {
            retryable: true,
            status: res.status,
          });
        }
        return record;
      } catch (err) {
        throw mapHardenedError(err, "create");
      }
    },

    async getReturnStatus(
      params: LoopReturnsGetStatusParams,
    ): Promise<LoopReturnsRecordPayload | null> {
      try {
        const id = encodeURIComponent(params.rmaReference.trim());
        const url = `${LOOP_RETURNS_API_ORIGIN}${LOOP_RETURNS_BASE_PATH}/${id}`;
        const res = await http.fetchJson<unknown>(url, {
          method: "GET",
          ...(params.signal !== undefined ? { signal: params.signal } : {}),
        });
        return extractReturnRecord(res.data);
      } catch (err) {
        const mapped = mapHardenedError(err, "get");
        if (mapped.kind === "not_found") {
          return null;
        }
        throw mapped;
      }
    },

    async cancelReturn(params: LoopReturnsCancelParams): Promise<LoopReturnsRecordPayload> {
      try {
        const id = encodeURIComponent(params.rmaReference.trim());
        const url = `${LOOP_RETURNS_API_ORIGIN}${LOOP_RETURNS_BASE_PATH}/${id}/cancel`;
        const res = await http.fetchJson<unknown>(url, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "idempotency-key": params.idempotencyKey.trim(),
          },
          body: JSON.stringify(
            params.reason !== undefined && params.reason.trim().length > 0
              ? { reason: params.reason.trim() }
              : {},
          ),
          ...(params.signal !== undefined ? { signal: params.signal } : {}),
        });
        const record = extractReturnRecord(res.data);
        if (!record) {
          return { id: params.rmaReference.trim(), state: "cancelled" };
        }
        return record;
      } catch (err) {
        throw mapHardenedError(err, "cancel");
      }
    },
  });
}
