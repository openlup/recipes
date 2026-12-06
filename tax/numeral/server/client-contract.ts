import {
  createHardenedFetch,
  HardenedFetchError,
  sanitizeDiagnosticCode,
} from "@openlup/platform/adapter-kit";

/**
 * Narrow structural client contract and zero-SDK hardened HTTP client for
 * Numeral US Sales Tax REST API (v1).
 * Built on `@openlup/platform/adapter-kit` (`createHardenedFetch`), enforcing
 * strict HTTPS origin pinning, Bearer token auth, redirect: "error", and
 * redacted transport diagnostics.
 */

export type NumeralFetchLike = typeof fetch;

export type NumeralEnvironment = "sandbox" | "production";

export const NUMERAL_API_VERSION = "2025-01-01" as const;

export const NUMERAL_ORIGINS: Readonly<Record<NumeralEnvironment, string>> = Object.freeze({
  sandbox: "https://sandbox.api.numeralhq.com",
  production: "https://api.numeralhq.com",
});

export interface NumeralUsAddress {
  readonly line1: string;
  readonly line2?: string;
  readonly city: string;
  /** 2-letter US state/subdivision code (e.g. "CA", "CO", "NY"). */
  readonly state: string;
  /** 5-digit ZIP or ZIP+4 (e.g. "80202" or "80202-1234"). */
  readonly postal_code: string;
  readonly country: "US";
}

export interface NumeralLineItemInput {
  readonly reference_id: string;
  /** Integer minor units (cents). */
  readonly amount: number;
  readonly quantity: number;
  readonly tax_code: string;
  readonly item_code?: string;
  readonly tax_included: false;
}

export interface NumeralCalculationRequest {
  readonly reference_id?: string;
  readonly currency: string;
  readonly tax_date: string;
  readonly customer_reference: string;
  readonly ship_from: NumeralUsAddress;
  readonly ship_to: NumeralUsAddress;
  readonly line_items: readonly NumeralLineItemInput[];
}

export interface NumeralJurisdictionTax {
  readonly id?: string;
  readonly level: string;
  readonly name?: string;
  readonly country: string;
  readonly state?: string;
  readonly postal_code?: string;
  readonly tax_type: string;
  readonly rate: number;
  readonly taxable_amount: number;
  readonly tax_amount: number;
  readonly exempt_amount?: number;
  readonly non_taxable_amount?: number;
  readonly rule_id?: string;
}

export interface NumeralLineItemResponse {
  readonly reference_id: string;
  readonly amount: number;
  readonly taxable_amount: number;
  readonly tax_amount: number;
  readonly tax_included?: boolean;
  readonly jurisdictions: readonly NumeralJurisdictionTax[];
}

export interface NumeralCalculationResponse {
  readonly id: string;
  readonly status: string;
  readonly currency: string;
  readonly subtotal_amount: number;
  readonly total_tax_amount: number;
  readonly line_items: readonly NumeralLineItemResponse[];
}

export interface NumeralCommitTransactionRequest {
  readonly reference_id: string;
  readonly calculation_id?: string;
  readonly currency: string;
  readonly tax_date: string;
  readonly customer_reference: string;
  readonly ship_from: NumeralUsAddress;
  readonly ship_to: NumeralUsAddress;
  readonly line_items: readonly NumeralLineItemInput[];
}

export interface NumeralTransactionResponse {
  readonly id: string;
  readonly reference_id: string;
  readonly status: "committed" | "voided" | string;
  readonly currency: string;
  readonly subtotal_amount: number;
  readonly total_tax_amount: number;
}

export interface NumeralRefundRequest {
  readonly reference_id: string;
  readonly currency: string;
  readonly refund_date: string;
  readonly line_items: readonly NumeralLineItemInput[];
  readonly tax_amount_override?: number;
}

export interface NumeralClient {
  readonly environment: NumeralEnvironment;
  calculateTax(request: NumeralCalculationRequest): Promise<NumeralCalculationResponse>;
  commitTransaction(request: NumeralCommitTransactionRequest): Promise<NumeralTransactionResponse>;
  getTransaction(referenceId: string): Promise<NumeralTransactionResponse | null>;
  voidTransaction(referenceId: string, reason: string): Promise<{ readonly reference_id: string; readonly status: string }>;
  refundTransaction(originalReferenceId: string, request: NumeralRefundRequest): Promise<NumeralTransactionResponse>;
}

export interface NumeralHttpClientOptions {
  readonly environment: NumeralEnvironment;
  readonly fetchImpl: NumeralFetchLike;
  readonly apiKey: string | (() => Promise<string> | string);
  readonly timeoutMs?: number;
  readonly maxBodyBytes?: number;
}

export class NumeralTransportError extends Error {
  readonly code: string;
  readonly status: number | null;
  readonly retryable: boolean;
  readonly effect: "none" | "unknown";

  constructor(params: {
    readonly code: string;
    readonly status: number | null;
    readonly retryable: boolean;
    readonly effect: "none" | "unknown";
  }) {
    const safeCode = sanitizeDiagnosticCode(params.code, "NUMERAL_TRANSPORT_ERROR");
    super(safeCode);
    this.name = "NumeralTransportError";
    this.code = safeCode;
    this.status = params.status;
    this.retryable = params.retryable;
    this.effect = params.effect;
  }
}

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_BODY_BYTES = 2 * 1024 * 1024;
const SAFE_SEGMENT_REGEX = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
const MIN_API_KEY_LENGTH = 8;

function hasWhitespaceOrControlChar(value: string): boolean {
  if (/\s/u.test(value)) return true;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export function resolvePinnedNumeralOrigin(environment: NumeralEnvironment): string {
  if (!Object.hasOwn(NUMERAL_ORIGINS, environment)) {
    throw new NumeralTransportError({
      code: "NUMERAL_UNSUPPORTED_ENVIRONMENT",
      status: null,
      retryable: false,
      effect: "none",
    });
  }
  return NUMERAL_ORIGINS[environment];
}

export function assertSafeNumeralPathSegment(value: string, label: string): string {
  if (typeof value !== "string") {
    throw new NumeralTransportError({
      code: `NUMERAL_INVALID_${label}`,
      status: null,
      retryable: false,
      effect: "none",
    });
  }
  const trimmed = value.trim();
  if (
    !trimmed
    || trimmed === "."
    || trimmed === ".."
    || trimmed.includes("..")
    || trimmed.includes("/")
    || trimmed.includes("\\")
    || !SAFE_SEGMENT_REGEX.test(trimmed)
  ) {
    throw new NumeralTransportError({
      code: `NUMERAL_INVALID_${label}`,
      status: null,
      retryable: false,
      effect: "none",
    });
  }
  return trimmed;
}

function mapHardenedError(error: unknown, mutating: boolean): NumeralTransportError {
  if (error instanceof NumeralTransportError) {
    return error;
  }
  if (error instanceof HardenedFetchError) {
    const status = error.status ?? null;
    if (error.kind === "timeout") {
      return new NumeralTransportError({
        code: "NUMERAL_TIMEOUT",
        status,
        retryable: true,
        effect: mutating ? "unknown" : "none",
      });
    }
    if (error.kind === "body_too_large") {
      return new NumeralTransportError({
        code: "NUMERAL_RESPONSE_TOO_LARGE",
        status,
        retryable: false,
        effect: mutating ? "unknown" : "none",
      });
    }
    if (error.kind === "origin_rejected") {
      return new NumeralTransportError({
        code: "NUMERAL_ORIGIN_MISMATCH",
        status: null,
        retryable: false,
        effect: "none",
      });
    }
    if (error.kind === "malformed_json") {
      return new NumeralTransportError({
        code: "NUMERAL_INVALID_JSON",
        status,
        retryable: mutating,
        effect: mutating ? "unknown" : "none",
      });
    }
    if (error.kind === "http_error" && status !== null) {
      const retryable = status === 408 || status === 429 || status >= 500;
      const effect: "none" | "unknown" =
        !mutating ? "none" : status === 401 || status === 403 || status === 400 || status === 422 ? "none" : "unknown";
      return new NumeralTransportError({
        code: `NUMERAL_HTTP_${status}`,
        status,
        retryable,
        effect,
      });
    }
    return new NumeralTransportError({
      code: "NUMERAL_NETWORK_ERROR",
      status,
      retryable: true,
      effect: mutating ? "unknown" : "none",
    });
  }
  return new NumeralTransportError({
    code: "NUMERAL_TRANSPORT_ERROR",
    status: null,
    retryable: true,
    effect: mutating ? "unknown" : "none",
  });
}

/**
 * Zero-SDK Numeral US Sales Tax REST v1 HTTP client built on
 * `@openlup/platform/adapter-kit` (`createHardenedFetch`).
 */
export function createNumeralHttpClient(options: NumeralHttpClientOptions): NumeralClient {
  const origin = resolvePinnedNumeralOrigin(options.environment);
  if (typeof options.fetchImpl !== "function") {
    throw new Error("Numeral HTTP client requires an explicit fetchImpl");
  }
  const timeoutMs =
    options.timeoutMs && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? options.timeoutMs
      : DEFAULT_TIMEOUT_MS;
  const maxBodyBytes =
    options.maxBodyBytes && Number.isFinite(options.maxBodyBytes) && options.maxBodyBytes > 0
      ? options.maxBodyBytes
      : DEFAULT_MAX_BODY_BYTES;

  const hardened = createHardenedFetch({
    allowedOrigins: [origin],
    fetchImpl: options.fetchImpl,
    timeoutMs,
    maxResponseBytes: maxBodyBytes,
    defaultHeaders: {
      "x-api-version": NUMERAL_API_VERSION,
      accept: "application/json",
    },
  });

  async function readApiKey(): Promise<string> {
    let raw: string;
    try {
      raw = typeof options.apiKey === "function" ? await options.apiKey() : options.apiKey;
    } catch {
      throw new NumeralTransportError({
        code: "NUMERAL_CREDENTIALS_UNAVAILABLE",
        status: null,
        retryable: true,
        effect: "none",
      });
    }
    if (
      typeof raw !== "string"
      || raw.length < MIN_API_KEY_LENGTH
      || hasWhitespaceOrControlChar(raw)
    ) {
      throw new NumeralTransportError({
        code: "NUMERAL_CREDENTIALS_MISSING",
        status: null,
        retryable: false,
        effect: "none",
      });
    }
    return raw;
  }

  async function requestJson<T>(params: {
    readonly method: "GET" | "POST";
    readonly path: string;
    readonly body?: unknown;
    readonly mutating: boolean;
    readonly allowNotFound?: boolean;
  }): Promise<T | null> {
    const key = await readApiKey();
    const headers: Record<string, string> = {
      authorization: `Bearer ${key}`,
      "x-api-version": NUMERAL_API_VERSION,
      accept: "application/json",
    };
    if (params.body !== undefined) {
      headers["content-type"] = "application/json";
    }
    try {
      const res = await hardened.fetchJson<T>(`${origin}${params.path}`, {
        method: params.method,
        headers,
        ...(params.body !== undefined ? { body: JSON.stringify(params.body) } : {}),
      });
      if (!res.data || typeof res.data !== "object" || Array.isArray(res.data)) {
        throw new NumeralTransportError({
          code: "NUMERAL_INVALID_RESPONSE",
          status: res.status,
          retryable: false,
          effect: params.mutating ? "unknown" : "none",
        });
      }
      return res.data;
    } catch (error) {
      if (params.allowNotFound && error instanceof HardenedFetchError && error.status === 404) {
        return null;
      }
      throw mapHardenedError(error, params.mutating);
    }
  }

  return {
    environment: options.environment,

    async calculateTax(request) {
      const data = await requestJson<NumeralCalculationResponse>({
        method: "POST",
        path: "/v1/tax/calculations",
        body: request,
        mutating: false,
      });
      if (!data || typeof data.id !== "string" || !Array.isArray(data.line_items)) {
        throw new NumeralTransportError({
          code: "NUMERAL_INVALID_RESPONSE",
          status: 200,
          retryable: false,
          effect: "none",
        });
      }
      return data;
    },

    async commitTransaction(request) {
      const data = await requestJson<NumeralTransactionResponse>({
        method: "POST",
        path: "/v1/tax/transactions",
        body: request,
        mutating: true,
      });
      if (!data || typeof data.reference_id !== "string" || typeof data.status !== "string") {
        throw new NumeralTransportError({
          code: "NUMERAL_INVALID_RESPONSE",
          status: 200,
          retryable: false,
          effect: "unknown",
        });
      }
      return data;
    },

    async getTransaction(referenceId) {
      const safeRef = assertSafeNumeralPathSegment(referenceId, "TRANSACTION_REF");
      return requestJson<NumeralTransactionResponse>({
        method: "GET",
        path: `/v1/tax/transactions/${encodeURIComponent(safeRef)}`,
        mutating: false,
        allowNotFound: true,
      });
    },

    async voidTransaction(referenceId, reason) {
      const safeRef = assertSafeNumeralPathSegment(referenceId, "TRANSACTION_REF");
      const data = await requestJson<{ reference_id: string; status: string }>({
        method: "POST",
        path: `/v1/tax/transactions/${encodeURIComponent(safeRef)}/void`,
        body: { reason },
        mutating: true,
      });
      if (!data || typeof data.reference_id !== "string" || typeof data.status !== "string") {
        throw new NumeralTransportError({
          code: "NUMERAL_INVALID_VOID_RESPONSE",
          status: 200,
          retryable: false,
          effect: "unknown",
        });
      }
      return data;
    },

    async refundTransaction(originalReferenceId, request) {
      const safeRef = assertSafeNumeralPathSegment(originalReferenceId, "TRANSACTION_REF");
      const data = await requestJson<NumeralTransactionResponse>({
        method: "POST",
        path: `/v1/tax/transactions/${encodeURIComponent(safeRef)}/refunds`,
        body: request,
        mutating: true,
      });
      if (!data || typeof data.reference_id !== "string" || typeof data.status !== "string") {
        throw new NumeralTransportError({
          code: "NUMERAL_INVALID_REFUND_RESPONSE",
          status: 200,
          retryable: false,
          effect: "unknown",
        });
      }
      return data;
    },
  };
}
