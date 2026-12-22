import {
  createHardenedFetch,
  HardenedFetchError,
  sanitizeDiagnosticCode,
} from "@openlup/platform/adapter-kit";

/**
 * Narrow structural client contract and zero-SDK hardened HTTP client for
 * Square Payments & Cards API (REST v2, Square-Version: 2025-01-23).
 * Zero vendor SDK, zero ambient environment reads, zero ambient fetch,
 * strict HTTPS origin pinning, redirect: "error".
 */

export type SquareFetchLike = typeof fetch;

export type SquareMode = "live" | "test";

export const SQUARE_API_VERSION = "2025-01-23" as const;

export const SQUARE_API_ORIGINS: Readonly<Record<SquareMode, string>> = Object.freeze({
  live: "https://connect.squareup.com",
  test: "https://connect.squareupsandbox.com",
});

export interface SquareMoney {
  /** Integer amount in the smallest denomination of the currency (e.g. cents for USD). */
  amount: number;
  /** 3-letter uppercase ISO-4217 currency code. */
  currency: string;
}

export type SquarePaymentStatus =
  | "APPROVED"
  | "PENDING"
  | "COMPLETED"
  | "CANCELED"
  | "FAILED";

export type SquareRefundStatus =
  | "PENDING"
  | "COMPLETED"
  | "REJECTED"
  | "FAILED";

export interface SquareCardDetails {
  status?: string;
  card?: {
    id?: string;
    card_brand?: string;
    last_4?: string;
  };
  errors?: readonly { category?: string; code?: string; detail?: string }[];
}

export interface SquarePaymentResource {
  id: string;
  status: SquarePaymentStatus;
  amount_money: SquareMoney;
  refunded_money?: SquareMoney | null;
  source_type?: string | null;
  source_id?: string | null;
  location_id?: string | null;
  customer_id?: string | null;
  order_id?: string | null;
  reference_id?: string | null;
  note?: string | null;
  created_at?: string | null;
  updated_at?: string | null;
  card_details?: SquareCardDetails | null;
}

export interface SquareCreatePaymentRequest {
  idempotency_key: string;
  source_id: string;
  amount_money: SquareMoney;
  location_id: string;
  autocomplete?: boolean;
  customer_id?: string;
  reference_id?: string;
  note?: string;
}

export interface SquareCreatePaymentLinkRequest {
  idempotency_key: string;
  quick_pay: {
    name: string;
    price_money: SquareMoney;
    location_id: string;
  };
  checkout_options?: {
    redirect_url?: string;
  };
  payment_note?: string;
}

export interface SquarePaymentLinkResource {
  id: string;
  url: string;
  order_id?: string | null;
  created_at?: string | null;
}

export interface SquareRequestOptions {
  signal?: AbortSignal;
}

/** Narrow structural client contract consumed by createSquarePaymentAdapter. */
export interface SquareClient {
  createPayment(
    request: SquareCreatePaymentRequest,
    options?: SquareRequestOptions,
  ): Promise<SquarePaymentResource>;
  createPaymentLink(
    request: SquareCreatePaymentLinkRequest,
    options?: SquareRequestOptions,
  ): Promise<SquarePaymentLinkResource>;
  getPayment(
    paymentId: string,
    options?: SquareRequestOptions,
  ): Promise<SquarePaymentResource>;
  cancelPayment(
    paymentId: string,
    options?: SquareRequestOptions,
  ): Promise<SquarePaymentResource>;
}

export interface SquareHttpClientConfig {
  mode: SquareMode;
  /** Static Square access token or per-call resolver. */
  accessToken: string | (() => string);
  /** Explicitly injected fetch implementation (never ambient global fetch). */
  fetchImpl: SquareFetchLike;
  timeoutMs?: number;
  maxResponseBytes?: number;
}

const SAFE_SQUARE_ID = /^[A-Za-z0-9_-]{1,192}$/u;
const CURRENCY_CODE_PATTERN = /^[A-Z]{3}$/u;
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_RESPONSE_BYTES = 262_144;
const MIN_ACCESS_TOKEN_LENGTH = 10;

const SUPPORTED_ISO_CURRENCIES: ReadonlySet<string> = new Set(
  Intl.supportedValuesOf("currency"),
);

function hasWhitespaceOrControlChar(value: string): boolean {
  if (/\s/u.test(value)) return true;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export function isSupportedIsoCurrency(currency: string): boolean {
  return typeof currency === "string"
    && CURRENCY_CODE_PATTERN.test(currency)
    && SUPPORTED_ISO_CURRENCIES.has(currency);
}

export function toSafeSquareDiagnosticCode(raw: string, fallback: string): string {
  return sanitizeDiagnosticCode(raw, fallback);
}

/**
 * Redacted transport error carrying only allowlisted diagnostic codes.
 * Raw HTTP bodies, headers, and credentials never enter Error.message.
 */
export class SquareTransportError extends Error {
  readonly diagnosticCode: string;
  readonly httpStatus: number | null;
  readonly phase: "before-dispatch" | "unknown";

  constructor(input: {
    diagnosticCode: string;
    httpStatus: number | null;
    phase: "before-dispatch" | "unknown";
  }) {
    const safeCode = toSafeSquareDiagnosticCode(input.diagnosticCode, "SQUARE_TRANSPORT_ERROR");
    super(`Square transport error: ${safeCode}`);
    this.name = "SquareTransportError";
    this.diagnosticCode = safeCode;
    this.httpStatus = input.httpStatus;
    this.phase = input.phase;
  }
}

export function assertSafeSquareId(id: string, label = "PAYMENT_ID"): string {
  if (typeof id !== "string" || !SAFE_SQUARE_ID.test(id)) {
    throw new SquareTransportError({
      diagnosticCode: `SQUARE_INVALID_${label}`,
      httpStatus: null,
      phase: "before-dispatch",
    });
  }
  return id;
}

export function assertValidSquareAccessToken(token: unknown): string {
  if (
    typeof token !== "string"
    || token.length < MIN_ACCESS_TOKEN_LENGTH
    || hasWhitespaceOrControlChar(token)
  ) {
    throw new SquareTransportError({
      diagnosticCode: "SQUARE_CREDENTIALS_MISSING",
      httpStatus: null,
      phase: "before-dispatch",
    });
  }
  return token;
}

function mapHardenedError(error: unknown): SquareTransportError {
  if (error instanceof SquareTransportError) {
    return error;
  }
  if (error instanceof HardenedFetchError) {
    const status = error.status ?? null;
    if (error.kind === "timeout") {
      return new SquareTransportError({
        diagnosticCode: "SQUARE_REQUEST_TIMEOUT",
        httpStatus: status,
        phase: "unknown",
      });
    }
    if (error.kind === "body_too_large") {
      return new SquareTransportError({
        diagnosticCode: "SQUARE_RESPONSE_TOO_LARGE",
        httpStatus: status,
        phase: "unknown",
      });
    }
    if (error.kind === "origin_rejected") {
      return new SquareTransportError({
        diagnosticCode: "SQUARE_ORIGIN_REJECTED",
        httpStatus: null,
        phase: "before-dispatch",
      });
    }
    if (error.kind === "malformed_json") {
      return new SquareTransportError({
        diagnosticCode: "SQUARE_MALFORMED_RESPONSE",
        httpStatus: status,
        phase: "unknown",
      });
    }
    if (error.kind === "http_error" && status !== null) {
      const phase: "before-dispatch" | "unknown" =
        status === 400 || status === 401 || status === 403 || status === 422
          ? "before-dispatch"
          : "unknown";
      return new SquareTransportError({
        diagnosticCode: `SQUARE_HTTP_${status}`,
        httpStatus: status,
        phase,
      });
    }
    return new SquareTransportError({
      diagnosticCode: "SQUARE_NETWORK_ERROR",
      httpStatus: status,
      phase: "unknown",
    });
  }
  return new SquareTransportError({
    diagnosticCode: "SQUARE_NETWORK_ERROR",
    httpStatus: null,
    phase: "unknown",
  });
}

/**
 * Zero-SDK hardened HTTP client for Square REST v2 (`Square-Version: 2025-01-23`).
 * Built on `@openlup/platform/adapter-kit` (`createHardenedFetch`).
 */
export function createSquareHttpClient(config: SquareHttpClientConfig): SquareClient {
  if (config.mode !== "live" && config.mode !== "test") {
    throw new Error("Invalid Square mode");
  }
  if (typeof config.fetchImpl !== "function") {
    throw new Error("Square HTTP client requires an explicit fetchImpl");
  }
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxResponseBytes = config.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error("Invalid Square timeoutMs");
  }
  if (!Number.isSafeInteger(maxResponseBytes) || maxResponseBytes <= 0) {
    throw new Error("Invalid Square maxResponseBytes");
  }

  if (typeof config.accessToken !== "function") {
    assertValidSquareAccessToken(config.accessToken);
  }

  const origin = SQUARE_API_ORIGINS[config.mode];
  const hardened = createHardenedFetch({
    allowedOrigins: [origin],
    fetchImpl: config.fetchImpl,
    timeoutMs,
    maxResponseBytes,
    defaultHeaders: {
      "square-version": SQUARE_API_VERSION,
      accept: "application/json",
    },
  });

  const readToken = (): string => {
    const raw = typeof config.accessToken === "function" ? config.accessToken() : config.accessToken;
    return assertValidSquareAccessToken(raw);
  };

  async function requestJson<TResponse>(input: {
    method: "GET" | "POST";
    path: string;
    body?: unknown;
    signal?: AbortSignal | undefined;
  }): Promise<TResponse> {
    const token = readToken();
    const headers: Record<string, string> = {
      authorization: `Bearer ${token}`,
      "square-version": SQUARE_API_VERSION,
      accept: "application/json",
    };
    if (input.body !== undefined) {
      headers["content-type"] = "application/json";
    }
    try {
      const res = await hardened.fetchJson<TResponse>(`${origin}${input.path}`, {
        method: input.method,
        headers,
        ...(input.body !== undefined ? { body: JSON.stringify(input.body) } : {}),
        ...(input.signal !== undefined ? { signal: input.signal } : {}),
      });
      if (!res.data || typeof res.data !== "object" || Array.isArray(res.data)) {
        throw new SquareTransportError({
          diagnosticCode: "SQUARE_MALFORMED_RESPONSE",
          httpStatus: res.status,
          phase: "unknown",
        });
      }
      return res.data;
    } catch (error) {
      throw mapHardenedError(error);
    }
  }

  return {
    async createPayment(request, options) {
      const data = await requestJson<{ payment?: SquarePaymentResource }>({
        method: "POST",
        path: "/v2/payments",
        body: request,
        signal: options?.signal,
      });
      if (!data.payment || typeof data.payment.id !== "string") {
        throw new SquareTransportError({
          diagnosticCode: "SQUARE_MALFORMED_RESPONSE",
          httpStatus: 200,
          phase: "unknown",
        });
      }
      return data.payment;
    },

    async createPaymentLink(request, options) {
      const data = await requestJson<{ payment_link?: SquarePaymentLinkResource }>({
        method: "POST",
        path: "/v2/online-checkout/payment-links",
        body: request,
        signal: options?.signal,
      });
      if (!data.payment_link || typeof data.payment_link.id !== "string") {
        throw new SquareTransportError({
          diagnosticCode: "SQUARE_MALFORMED_RESPONSE",
          httpStatus: 200,
          phase: "unknown",
        });
      }
      return data.payment_link;
    },

    async getPayment(paymentId, options) {
      const safeId = assertSafeSquareId(paymentId);
      const data = await requestJson<{ payment?: SquarePaymentResource }>({
        method: "GET",
        path: `/v2/payments/${encodeURIComponent(safeId)}`,
        signal: options?.signal,
      });
      if (!data.payment || typeof data.payment.id !== "string") {
        throw new SquareTransportError({
          diagnosticCode: "SQUARE_MALFORMED_RESPONSE",
          httpStatus: 200,
          phase: "unknown",
        });
      }
      return data.payment;
    },

    async cancelPayment(paymentId, options) {
      const safeId = assertSafeSquareId(paymentId);
      const data = await requestJson<{ payment?: SquarePaymentResource }>({
        method: "POST",
        path: `/v2/payments/${encodeURIComponent(safeId)}/cancel`,
        body: {},
        signal: options?.signal,
      });
      if (!data.payment || typeof data.payment.id !== "string") {
        throw new SquareTransportError({
          diagnosticCode: "SQUARE_MALFORMED_RESPONSE",
          httpStatus: 200,
          phase: "unknown",
        });
      }
      return data.payment;
    },
  };
}
