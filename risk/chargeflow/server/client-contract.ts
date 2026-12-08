import {
  createHardenedFetch,
  HardenedFetchError,
  sanitizeDiagnosticCode,
  type HardenedFetchClient,
} from "@openlup/platform/adapter-kit";

/**
 * Narrow structural client contract and zero-SDK hardened HTTP client for
 * Chargeflow Disputes API (v1): zero vendor SDK, zero ambient environment
 * reads, zero ambient fetch, strict HTTPS origin pinning, and `redirect: "error"`.
 */

export type ChargeflowFetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

export const CHARGEFLOW_API_ORIGIN = "https://api.chargeflow.io" as const;
export const CHARGEFLOW_API_VERSION = "v1" as const;
export const CHARGEFLOW_DISPUTES_PATH = `/${CHARGEFLOW_API_VERSION}/disputes` as const;
export const CHARGEFLOW_WEBHOOK_SIGNATURE_HEADER = "x-chargeflow-signature" as const;

export interface ChargeflowEvidencePayload {
  readonly kind: string;
  readonly description: string;
  readonly content_reference?: string;
}

export interface ChargeflowSubmitDisputePayload {
  readonly order_id: string;
  readonly payment_dispute_id: string;
  readonly amount_minor: number;
  readonly currency_code: string;
  readonly reason_code: string;
  readonly due_by?: string;
  readonly evidence?: readonly ChargeflowEvidencePayload[];
}

export interface ChargeflowDisputeRecord {
  readonly id?: string;
  readonly dispute_id?: string;
  readonly status?: string;
  readonly updated_at?: string;
  readonly replayed?: boolean;
}

export interface ChargeflowSubmitDisputeParams {
  readonly payload: ChargeflowSubmitDisputePayload;
  readonly idempotencyKey: string;
  readonly signal?: AbortSignal;
}

export interface ChargeflowGetDisputeStatusParams {
  readonly disputeReference: string;
  readonly signal?: AbortSignal;
}

export interface ChargeflowFindByPaymentDisputeParams {
  readonly paymentDisputeId: string;
  readonly signal?: AbortSignal;
}

export interface ChargeflowClient {
  submitDispute(params: ChargeflowSubmitDisputeParams): Promise<ChargeflowDisputeRecord>;
  getDisputeStatus(params: ChargeflowGetDisputeStatusParams): Promise<ChargeflowDisputeRecord | null>;
  findByPaymentDisputeId?(
    params: ChargeflowFindByPaymentDisputeParams,
  ): Promise<ChargeflowDisputeRecord | null>;
}

export type ChargeflowClientErrorKind =
  | "invalid_config"
  | "auth_failed"
  | "not_found"
  | "already_exists"
  | "rate_limited"
  | "timeout"
  | "provider_rejected"
  | "provider_unavailable"
  | "malformed_response";

export class ChargeflowClientError extends Error {
  readonly kind: ChargeflowClientErrorKind;
  readonly diagnosticCode: string;
  readonly retryable: boolean;
  readonly status?: number;
  readonly retryAfterSeconds?: number;

  constructor(
    kind: ChargeflowClientErrorKind,
    diagnosticCode: string,
    options: {
      readonly retryable: boolean;
      readonly status?: number;
      readonly retryAfterSeconds?: number;
    },
  ) {
    const safeCode = sanitizeDiagnosticCode(diagnosticCode, "CHARGEFLOW_CLIENT_ERROR");
    super(`chargeflow:${kind}:${safeCode}`);
    this.name = "ChargeflowClientError";
    this.kind = kind;
    this.diagnosticCode = safeCode;
    this.retryable = options.retryable;
    if (options.status !== undefined) this.status = options.status;
    if (options.retryAfterSeconds !== undefined) {
      this.retryAfterSeconds = options.retryAfterSeconds;
    }
  }
}

export interface CreateChargeflowHttpClientOptions {
  readonly apiKey: string;
  readonly fetchImpl: ChargeflowFetchLike;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
  readonly clock?: () => number;
}

const CONTROL_CHAR_PATTERN = /[\r\n\u0000-\u001f\u007f]/u;

export function assertValidChargeflowApiKey(apiKey: string): string {
  if (typeof apiKey !== "string" || apiKey.trim().length === 0 || CONTROL_CHAR_PATTERN.test(apiKey)) {
    throw new ChargeflowClientError("invalid_config", "CHARGEFLOW_INVALID_API_KEY", {
      retryable: false,
    });
  }
  return apiKey.trim();
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function extractDisputeRecord(body: unknown): ChargeflowDisputeRecord | null {
  if (!isPlainRecord(body)) return null;
  if (isPlainRecord(body["data"])) {
    const data = body["data"];
    if (isPlainRecord(data["dispute"])) {
      return data["dispute"] as ChargeflowDisputeRecord;
    }
    if (typeof data["id"] === "string" || typeof data["dispute_id"] === "string") {
      return data as ChargeflowDisputeRecord;
    }
    if (Array.isArray(data["disputes"]) && data["disputes"].length > 0 && isPlainRecord(data["disputes"][0])) {
      return data["disputes"][0] as ChargeflowDisputeRecord;
    }
  }
  if (isPlainRecord(body["dispute"])) {
    return body["dispute"] as ChargeflowDisputeRecord;
  }
  if (typeof body["id"] === "string" || typeof body["dispute_id"] === "string") {
    return body as ChargeflowDisputeRecord;
  }
  if (Array.isArray(body["disputes"]) && body["disputes"].length > 0 && isPlainRecord(body["disputes"][0])) {
    return body["disputes"][0] as ChargeflowDisputeRecord;
  }
  return null;
}

function mapHardenedError(err: unknown): ChargeflowClientError {
  if (err instanceof ChargeflowClientError) return err;
  if (err instanceof HardenedFetchError) {
    if (err.kind === "origin_rejected") {
      return new ChargeflowClientError("invalid_config", "CHARGEFLOW_ORIGIN_REJECTED", {
        retryable: false,
      });
    }
    if (err.kind === "timeout") {
      return new ChargeflowClientError("timeout", "CHARGEFLOW_TIMEOUT", {
        retryable: true,
      });
    }
    if (err.kind === "network_error") {
      return new ChargeflowClientError("provider_unavailable", "CHARGEFLOW_NETWORK_ERROR", {
        retryable: true,
      });
    }
    if (err.kind === "malformed_json" || err.kind === "body_too_large") {
      return new ChargeflowClientError("malformed_response", "CHARGEFLOW_MALFORMED_RESPONSE", {
        retryable: true,
        ...(err.status !== undefined ? { status: err.status } : {}),
      });
    }
    if (err.kind === "http_error") {
      if (err.status === 401 || err.status === 403) {
        return new ChargeflowClientError("auth_failed", "CHARGEFLOW_AUTH_FAILED", {
          retryable: false,
          status: err.status,
        });
      }
      if (err.status === 404) {
        return new ChargeflowClientError("not_found", "CHARGEFLOW_DISPUTE_NOT_FOUND", {
          retryable: false,
          status: 404,
        });
      }
      if (err.status === 409) {
        return new ChargeflowClientError("already_exists", "CHARGEFLOW_DISPUTE_EXISTS", {
          retryable: false,
          status: 409,
        });
      }
      if (err.status === 429) {
        return new ChargeflowClientError("rate_limited", "CHARGEFLOW_RATE_LIMITED", {
          retryable: true,
          status: 429,
          ...(err.retryAfterSeconds !== undefined
            ? { retryAfterSeconds: err.retryAfterSeconds }
            : {}),
        });
      }
      if (err.status !== undefined && err.status >= 500) {
        return new ChargeflowClientError("provider_unavailable", "CHARGEFLOW_SERVER_ERROR", {
          retryable: true,
          status: err.status,
        });
      }
      return new ChargeflowClientError("provider_rejected", "CHARGEFLOW_REQUEST_REJECTED", {
        retryable: false,
        ...(err.status !== undefined ? { status: err.status } : {}),
      });
    }
  }
  return new ChargeflowClientError("provider_unavailable", "CHARGEFLOW_UNEXPECTED_ERROR", {
    retryable: true,
  });
}

export function createChargeflowHttpClient(
  options: CreateChargeflowHttpClientOptions,
): ChargeflowClient {
  const apiKey = assertValidChargeflowApiKey(options.apiKey);

  const http: HardenedFetchClient = createHardenedFetch({
    allowedOrigins: [CHARGEFLOW_API_ORIGIN],
    fetchImpl: options.fetchImpl as typeof fetch,
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.maxResponseBytes !== undefined
      ? { maxResponseBytes: options.maxResponseBytes }
      : {}),
    ...(options.clock !== undefined ? { clock: options.clock } : {}),
    defaultHeaders: {
      "x-api-key": apiKey,
      accept: "application/json",
    },
  });

  return Object.freeze({
    async submitDispute(params: ChargeflowSubmitDisputeParams): Promise<ChargeflowDisputeRecord> {
      try {
        const url = `${CHARGEFLOW_API_ORIGIN}${CHARGEFLOW_DISPUTES_PATH}`;
        const res = await http.fetchJson<unknown>(url, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "idempotency-key": params.idempotencyKey.trim(),
          },
          body: JSON.stringify(params.payload),
          ...(params.signal !== undefined ? { signal: params.signal } : {}),
        });
        const record = extractDisputeRecord(res.data);
        if (!record) {
          throw new ChargeflowClientError("malformed_response", "CHARGEFLOW_MISSING_DISPUTE_DATA", {
            retryable: true,
            status: res.status,
          });
        }
        return record;
      } catch (err) {
        throw mapHardenedError(err);
      }
    },

    async getDisputeStatus(
      params: ChargeflowGetDisputeStatusParams,
    ): Promise<ChargeflowDisputeRecord | null> {
      try {
        const encodedRef = encodeURIComponent(params.disputeReference.trim());
        const url = `${CHARGEFLOW_API_ORIGIN}${CHARGEFLOW_DISPUTES_PATH}/${encodedRef}`;
        const res = await http.fetchJson<unknown>(url, {
          method: "GET",
          ...(params.signal !== undefined ? { signal: params.signal } : {}),
        });
        return extractDisputeRecord(res.data);
      } catch (err) {
        const mapped = mapHardenedError(err);
        if (mapped.kind === "not_found") {
          return null;
        }
        throw mapped;
      }
    },

    async findByPaymentDisputeId(
      params: ChargeflowFindByPaymentDisputeParams,
    ): Promise<ChargeflowDisputeRecord | null> {
      try {
        const query = new URLSearchParams();
        query.set("payment_dispute_id", params.paymentDisputeId.trim());
        const url = `${CHARGEFLOW_API_ORIGIN}${CHARGEFLOW_DISPUTES_PATH}?${query.toString()}`;
        const res = await http.fetchJson<unknown>(url, {
          method: "GET",
          ...(params.signal !== undefined ? { signal: params.signal } : {}),
        });
        return extractDisputeRecord(res.data);
      } catch (err) {
        const mapped = mapHardenedError(err);
        if (mapped.kind === "not_found") {
          return null;
        }
        throw mapped;
      }
    },
  });
}
