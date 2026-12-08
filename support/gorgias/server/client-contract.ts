import { Buffer } from "node:buffer";
import {
  createHardenedFetch,
  HardenedFetchError,
  sanitizeDiagnosticCode,
  type HardenedFetchClient,
} from "@openlup/platform/adapter-kit";

/**
 * Narrow structural client contract and zero-SDK hardened HTTP client for
 * Gorgias REST API (v1): zero vendor SDK, zero ambient environment reads,
 * zero ambient fetch, strict per-tenant HTTPS subdomain pinning, and
 * `redirect: "error"`.
 */

export type GorgiasFetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

export const GORGIAS_API_VERSION = "v1" as const;
export const GORGIAS_TICKETS_PATH = "/api/tickets" as const;
export const GORGIAS_CUSTOMERS_PATH = "/api/customers" as const;
export const GORGIAS_WEBHOOK_SIGNATURE_HEADER = "x-gorgias-signature" as const;

export interface GorgiasTicketMessagePayload {
  readonly channel: string;
  readonly via: string;
  readonly from_agent: boolean;
  readonly body_text: string;
  readonly sender: {
    readonly email: string;
    readonly name?: string;
  };
}

export interface GorgiasCreateTicketPayload {
  readonly subject: string;
  readonly channel: string;
  readonly via: string;
  readonly priority?: string;
  readonly customer: {
    readonly email: string;
    readonly name?: string;
  };
  readonly messages: readonly GorgiasTicketMessagePayload[];
  readonly tags?: readonly { readonly name: string }[];
  readonly meta?: Readonly<Record<string, string>>;
  readonly external_id?: string;
}

export interface GorgiasTicketPayload {
  readonly id?: number | string;
  readonly subject?: string;
  readonly status?: string;
  readonly priority?: string | null;
  readonly customer?: {
    readonly email?: string;
    readonly name?: string;
  };
  readonly tags?: readonly (string | { readonly name?: string })[];
  readonly meta?: Readonly<Record<string, unknown>>;
  readonly uri?: string;
  readonly created_datetime?: string;
  readonly updated_datetime?: string;
}

export interface GorgiasCustomerContextPayload {
  readonly email: string;
  readonly name?: string;
  readonly external_id?: string;
  readonly language?: string;
  readonly data?: Readonly<Record<string, unknown>>;
}

export interface GorgiasCustomerPayload {
  readonly id?: number | string;
  readonly email?: string;
  readonly external_id?: string;
}

export interface GorgiasCreateTicketParams {
  readonly payload: GorgiasCreateTicketPayload;
  readonly idempotencyKey: string;
  readonly signal?: AbortSignal;
}

export interface GorgiasGetTicketParams {
  readonly ticketReference: string;
  readonly signal?: AbortSignal;
}

export interface GorgiasSyncCustomerParams {
  readonly payload: GorgiasCustomerContextPayload;
  readonly idempotencyKey: string;
  readonly signal?: AbortSignal;
}

export interface GorgiasClient {
  readonly origin: string;
  createTicket(params: GorgiasCreateTicketParams): Promise<GorgiasTicketPayload>;
  getTicket(params: GorgiasGetTicketParams): Promise<GorgiasTicketPayload | null>;
  syncCustomerContext(params: GorgiasSyncCustomerParams): Promise<GorgiasCustomerPayload>;
}

export type GorgiasClientErrorKind =
  | "invalid_config"
  | "auth_failed"
  | "not_found"
  | "rate_limited"
  | "timeout"
  | "provider_rejected"
  | "provider_unavailable"
  | "malformed_response";

export class GorgiasClientError extends Error {
  readonly kind: GorgiasClientErrorKind;
  readonly diagnosticCode: string;
  readonly retryable: boolean;
  readonly status?: number;
  readonly retryAfterSeconds?: number;

  constructor(
    kind: GorgiasClientErrorKind,
    diagnosticCode: string,
    options: {
      readonly retryable: boolean;
      readonly status?: number;
      readonly retryAfterSeconds?: number;
    },
  ) {
    const safeCode = sanitizeDiagnosticCode(diagnosticCode, "GORGIAS_CLIENT_ERROR");
    super(`gorgias:${kind}:${safeCode}`);
    this.name = "GorgiasClientError";
    this.kind = kind;
    this.diagnosticCode = safeCode;
    this.retryable = options.retryable;
    if (options.status !== undefined) this.status = options.status;
    if (options.retryAfterSeconds !== undefined) {
      this.retryAfterSeconds = options.retryAfterSeconds;
    }
  }
}

export interface CreateGorgiasHttpClientOptions {
  readonly subdomain: string;
  readonly apiEmail: string;
  readonly apiKey: string;
  readonly fetchImpl: GorgiasFetchLike;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
  readonly clock?: () => number;
}

const SUBDOMAIN_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;
const CONTROL_CHAR_PATTERN = /[\r\n\u0000-\u001f\u007f]/u;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/u;

export function assertValidGorgiasSubdomain(subdomain: string): string {
  if (typeof subdomain !== "string") {
    throw new GorgiasClientError("invalid_config", "GORGIAS_INVALID_SUBDOMAIN", {
      retryable: false,
    });
  }
  const normalized = subdomain.trim().toLowerCase();
  if (!SUBDOMAIN_PATTERN.test(normalized)) {
    throw new GorgiasClientError("invalid_config", "GORGIAS_INVALID_SUBDOMAIN", {
      retryable: false,
    });
  }
  return normalized;
}

export function buildGorgiasOrigin(subdomain: string): string {
  const normalized = assertValidGorgiasSubdomain(subdomain);
  return `https://${normalized}.gorgias.com`;
}

export function assertValidGorgiasCredentials(apiEmail: string, apiKey: string): {
  readonly apiEmail: string;
  readonly apiKey: string;
} {
  if (
    typeof apiEmail !== "string" ||
    CONTROL_CHAR_PATTERN.test(apiEmail) ||
    !EMAIL_PATTERN.test(apiEmail.trim())
  ) {
    throw new GorgiasClientError("invalid_config", "GORGIAS_INVALID_API_EMAIL", {
      retryable: false,
    });
  }
  if (
    typeof apiKey !== "string" ||
    apiKey.trim().length === 0 ||
    CONTROL_CHAR_PATTERN.test(apiKey)
  ) {
    throw new GorgiasClientError("invalid_config", "GORGIAS_INVALID_API_KEY", {
      retryable: false,
    });
  }
  return {
    apiEmail: apiEmail.trim(),
    apiKey: apiKey.trim(),
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function mapHardenedError(err: unknown): GorgiasClientError {
  if (err instanceof GorgiasClientError) return err;
  if (err instanceof HardenedFetchError) {
    if (err.kind === "origin_rejected") {
      return new GorgiasClientError("invalid_config", "GORGIAS_ORIGIN_REJECTED", {
        retryable: false,
      });
    }
    if (err.kind === "timeout") {
      return new GorgiasClientError("timeout", "GORGIAS_TIMEOUT", {
        retryable: true,
      });
    }
    if (err.kind === "network_error") {
      return new GorgiasClientError("provider_unavailable", "GORGIAS_NETWORK_ERROR", {
        retryable: true,
      });
    }
    if (err.kind === "malformed_json" || err.kind === "body_too_large") {
      return new GorgiasClientError("malformed_response", "GORGIAS_MALFORMED_RESPONSE", {
        retryable: true,
        ...(err.status !== undefined ? { status: err.status } : {}),
      });
    }
    if (err.kind === "http_error") {
      if (err.status === 401 || err.status === 403) {
        return new GorgiasClientError("auth_failed", "GORGIAS_AUTH_FAILED", {
          retryable: false,
          status: err.status,
        });
      }
      if (err.status === 404) {
        return new GorgiasClientError("not_found", "GORGIAS_NOT_FOUND", {
          retryable: false,
          status: 404,
        });
      }
      if (err.status === 429) {
        return new GorgiasClientError("rate_limited", "GORGIAS_RATE_LIMITED", {
          retryable: true,
          status: 429,
          ...(err.retryAfterSeconds !== undefined
            ? { retryAfterSeconds: err.retryAfterSeconds }
            : {}),
        });
      }
      if (err.status !== undefined && err.status >= 500) {
        return new GorgiasClientError("provider_unavailable", "GORGIAS_SERVER_ERROR", {
          retryable: true,
          status: err.status,
        });
      }
      return new GorgiasClientError("provider_rejected", "GORGIAS_REQUEST_REJECTED", {
        retryable: false,
        ...(err.status !== undefined ? { status: err.status } : {}),
      });
    }
  }
  return new GorgiasClientError("provider_unavailable", "GORGIAS_UNEXPECTED_ERROR", {
    retryable: true,
  });
}

export function createGorgiasHttpClient(options: CreateGorgiasHttpClientOptions): GorgiasClient {
  const origin = buildGorgiasOrigin(options.subdomain);
  const { apiEmail, apiKey } = assertValidGorgiasCredentials(options.apiEmail, options.apiKey);
  const basicToken = Buffer.from(`${apiEmail}:${apiKey}`, "utf8").toString("base64");

  const http: HardenedFetchClient = createHardenedFetch({
    allowedOrigins: [origin],
    fetchImpl: options.fetchImpl as typeof fetch,
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.maxResponseBytes !== undefined
      ? { maxResponseBytes: options.maxResponseBytes }
      : {}),
    ...(options.clock !== undefined ? { clock: options.clock } : {}),
    defaultHeaders: {
      authorization: `Basic ${basicToken}`,
      accept: "application/json",
    },
  });

  return Object.freeze({
    origin,

    async createTicket(params: GorgiasCreateTicketParams): Promise<GorgiasTicketPayload> {
      try {
        const url = `${origin}${GORGIAS_TICKETS_PATH}`;
        const res = await http.fetchJson<unknown>(url, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "idempotency-key": params.idempotencyKey.trim(),
          },
          body: JSON.stringify(params.payload),
          ...(params.signal !== undefined ? { signal: params.signal } : {}),
        });
        if (!isPlainRecord(res.data)) {
          throw new GorgiasClientError("malformed_response", "GORGIAS_INVALID_TICKET_RESPONSE", {
            retryable: true,
            status: res.status,
          });
        }
        return res.data as GorgiasTicketPayload;
      } catch (err) {
        throw mapHardenedError(err);
      }
    },

    async getTicket(params: GorgiasGetTicketParams): Promise<GorgiasTicketPayload | null> {
      try {
        const id = encodeURIComponent(params.ticketReference.trim());
        const url = `${origin}${GORGIAS_TICKETS_PATH}/${id}`;
        const res = await http.fetchJson<unknown>(url, {
          method: "GET",
          ...(params.signal !== undefined ? { signal: params.signal } : {}),
        });
        if (!isPlainRecord(res.data)) {
          return null;
        }
        return res.data as GorgiasTicketPayload;
      } catch (err) {
        const mapped = mapHardenedError(err);
        if (mapped.kind === "not_found") {
          return null;
        }
        throw mapped;
      }
    },

    async syncCustomerContext(params: GorgiasSyncCustomerParams): Promise<GorgiasCustomerPayload> {
      try {
        const url = `${origin}${GORGIAS_CUSTOMERS_PATH}`;
        const res = await http.fetchJson<unknown>(url, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "idempotency-key": params.idempotencyKey.trim(),
          },
          body: JSON.stringify(params.payload),
          ...(params.signal !== undefined ? { signal: params.signal } : {}),
        });
        if (!isPlainRecord(res.data)) {
          throw new GorgiasClientError("malformed_response", "GORGIAS_INVALID_CUSTOMER_RESPONSE", {
            retryable: true,
            status: res.status,
          });
        }
        return res.data as GorgiasCustomerPayload;
      } catch (err) {
        throw mapHardenedError(err);
      }
    },
  });
}
