import {
  createHardenedFetch,
  createRetryAfterCooldown,
  HardenedFetchError,
  sanitizeDiagnosticCode,
  type RetryAfterCooldown,
} from "@openlup/platform/adapter-kit";

/**
 * Narrow structural client contract and zero-SDK hardened REST HTTP client
 * for Klarna Payments & Order Management API (v1).
 * Zero vendor SDK, zero ambient environment reads, zero ambient fetch,
 * strict regional HTTPS origin pinning, Basic Auth (username:password),
 * Retry-After cooldown, and redirect: "error".
 */

export type KlarnaFetchLike = typeof fetch;

export type KlarnaMode = "live" | "test";
export type KlarnaRegion = "EU" | "NA";

export const KLARNA_API_VERSION = "v1" as const;

export const KLARNA_API_ORIGINS: Readonly<
  Record<KlarnaMode, Readonly<Record<KlarnaRegion, string>>>
> = Object.freeze({
  live: Object.freeze({
    EU: "https://api.klarna.com",
    NA: "https://api-na.klarna.com",
  }),
  test: Object.freeze({
    EU: "https://api.playground.klarna.com",
    NA: "https://api-na.playground.klarna.com",
  }),
});

export type KlarnaOrderStatus =
  | "AUTHORIZED"
  | "PART_CAPTURED"
  | "CAPTURED"
  | "CANCELLED"
  | "EXPIRED"
  | "CLOSED";

export type KlarnaFraudStatus = "ACCEPTED" | "PENDING" | "REJECTED";

export interface KlarnaCaptureResource {
  capture_id: string;
  captured_amount: number;
  captured_at?: string | null;
}

export interface KlarnaRefundResource {
  refund_id: string;
  refunded_amount: number;
  created_at?: string | null;
  description?: string | null;
}

export interface KlarnaOrderResource {
  order_id: string;
  status: KlarnaOrderStatus;
  fraud_status?: KlarnaFraudStatus | null;
  order_amount: number;
  captured_amount?: number | null;
  refunded_amount?: number | null;
  remaining_authorized_amount?: number | null;
  purchase_currency: string;
  merchant_reference1?: string | null;
  merchant_reference2?: string | null;
  created_at?: string | null;
  expires_at?: string | null;
  last_modified_at?: string | null;
  captures?: readonly KlarnaCaptureResource[] | null;
  refunds?: readonly KlarnaRefundResource[] | null;
  initial_payment_method?: {
    type?: string | null;
  } | null;
  customer_token?: string | null;
  disputed?: boolean | null;
  disputed_amount?: number | null;
}

export interface KlarnaCreateSessionRequest {
  intent: "buy" | "tokenize" | "buy_and_tokenize";
  purchaseCountry: string;
  purchaseCurrency: string;
  locale: string;
  orderAmountMinor: number;
  merchantReference1: string;
  merchantReference2: string;
}

export interface KlarnaSessionResource {
  session_id: string;
  client_token: string;
}

export interface KlarnaCreateTokenOrderRequest {
  customerToken: string;
  purchaseCurrency: string;
  orderAmountMinor: number;
  merchantReference1: string;
  merchantReference2: string;
  idempotencyKey: string;
  autoCapture?: boolean;
}

export interface KlarnaTokenOrderResource {
  order_id: string;
  fraud_status: KlarnaFraudStatus;
  authorized_payment_method?: {
    type?: string | null;
  } | null;
}

export interface KlarnaCaptureOrderRequest {
  orderId: string;
  capturedAmountMinor: number;
  idempotencyKey: string;
  description?: string;
}

export interface KlarnaCaptureOrderResponse {
  capture_id: string;
  captured_amount: number;
}

export interface KlarnaRefundOrderRequest {
  orderId: string;
  refundedAmountMinor: number;
  idempotencyKey: string;
  description?: string;
}

export interface KlarnaRefundOrderResponse {
  refund_id: string;
  refunded_amount: number;
}

export interface KlarnaRequestOptions {
  signal?: AbortSignal;
}

/** Narrow structural client contract consumed by createKlarnaPaymentAdapter. */
export interface KlarnaClient {
  createSession(
    request: KlarnaCreateSessionRequest,
    options?: KlarnaRequestOptions,
  ): Promise<KlarnaSessionResource>;
  createCustomerTokenOrder(
    request: KlarnaCreateTokenOrderRequest,
    options?: KlarnaRequestOptions,
  ): Promise<KlarnaTokenOrderResource>;
  getOrder(
    orderId: string,
    options?: KlarnaRequestOptions,
  ): Promise<KlarnaOrderResource | null>;
  cancelOrder(
    orderId: string,
    options?: KlarnaRequestOptions,
  ): Promise<KlarnaOrderResource>;
  captureOrder(
    request: KlarnaCaptureOrderRequest,
    options?: KlarnaRequestOptions,
  ): Promise<KlarnaCaptureOrderResponse>;
  refundOrder(
    request: KlarnaRefundOrderRequest,
    options?: KlarnaRequestOptions,
  ): Promise<KlarnaRefundOrderResponse>;
}

export interface KlarnaCredentials {
  username: string;
  password: string;
}

export interface KlarnaHttpClientConfig {
  mode: KlarnaMode;
  region?: KlarnaRegion;
  /** Static credentials or per-call resolver. */
  credentials: KlarnaCredentials | (() => KlarnaCredentials);
  /** Explicitly injected fetch implementation (never ambient global fetch). */
  fetchImpl: KlarnaFetchLike;
  clock?: () => number;
  timeoutMs?: number;
  maxResponseBytes?: number;
}

const SAFE_KLARNA_ID = /^[A-Za-z0-9_.-]{1,192}$/u;
const CURRENCY_CODE_PATTERN = /^[A-Z]{3}$/u;
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_RESPONSE_BYTES = 262_144;
const MIN_CREDENTIAL_LENGTH = 6;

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

export function toSafeKlarnaDiagnosticCode(raw: string, fallback: string): string {
  return sanitizeDiagnosticCode(raw, fallback);
}

/**
 * Redacted transport error carrying only allowlisted diagnostic codes.
 * Raw HTTP bodies, headers, and credentials never enter Error.message.
 */
export class KlarnaTransportError extends Error {
  readonly diagnosticCode: string;
  readonly httpStatus: number | null;
  readonly phase: "before-dispatch" | "unknown";
  readonly retryAfterSeconds?: number;

  constructor(input: {
    diagnosticCode: string;
    httpStatus: number | null;
    phase: "before-dispatch" | "unknown";
    retryAfterSeconds?: number | undefined;
  }) {
    const safeCode = toSafeKlarnaDiagnosticCode(input.diagnosticCode, "KLARNA_TRANSPORT_ERROR");
    super(`Klarna transport error: ${safeCode}`);
    this.name = "KlarnaTransportError";
    this.diagnosticCode = safeCode;
    this.httpStatus = input.httpStatus;
    this.phase = input.phase;
    if (input.retryAfterSeconds !== undefined) {
      this.retryAfterSeconds = input.retryAfterSeconds;
    }
  }
}

export function assertSafeKlarnaId(id: string, label = "ORDER_ID"): string {
  if (
    typeof id !== "string"
    || !SAFE_KLARNA_ID.test(id)
    || id === "."
    || id === ".."
    || id.includes("..")
  ) {
    throw new KlarnaTransportError({
      diagnosticCode: `KLARNA_INVALID_${label}`,
      httpStatus: null,
      phase: "before-dispatch",
    });
  }
  return id;
}

export function assertValidKlarnaCredentials(creds: unknown): KlarnaCredentials {
  if (!creds || typeof creds !== "object" || Array.isArray(creds)) {
    throw new KlarnaTransportError({
      diagnosticCode: "KLARNA_CREDENTIALS_MISSING",
      httpStatus: null,
      phase: "before-dispatch",
    });
  }
  const { username, password } = creds as Record<string, unknown>;
  if (
    typeof username !== "string"
    || typeof password !== "string"
    || username.length < MIN_CREDENTIAL_LENGTH
    || password.length < MIN_CREDENTIAL_LENGTH
    || username.includes(":")
    || hasWhitespaceOrControlChar(username)
    || hasWhitespaceOrControlChar(password)
  ) {
    throw new KlarnaTransportError({
      diagnosticCode: "KLARNA_CREDENTIALS_MISSING",
      httpStatus: null,
      phase: "before-dispatch",
    });
  }
  return { username, password };
}

export function isValidKlarnaCurrency(currency: string): boolean {
  return (
    typeof currency === "string"
    && CURRENCY_CODE_PATTERN.test(currency)
    && SUPPORTED_ISO_CURRENCIES.has(currency)
  );
}

function mapHardenedError(
  error: unknown,
  cooldown: RetryAfterCooldown,
): KlarnaTransportError {
  if (error instanceof KlarnaTransportError) {
    return error;
  }
  if (error instanceof HardenedFetchError) {
    const status = error.status ?? null;
    if (error.kind === "timeout") {
      return new KlarnaTransportError({
        diagnosticCode: "KLARNA_REQUEST_TIMEOUT",
        httpStatus: status,
        phase: "unknown",
      });
    }
    if (error.kind === "body_too_large") {
      return new KlarnaTransportError({
        diagnosticCode: "KLARNA_RESPONSE_TOO_LARGE",
        httpStatus: status,
        phase: "unknown",
      });
    }
    if (error.kind === "origin_rejected") {
      return new KlarnaTransportError({
        diagnosticCode: "KLARNA_ORIGIN_REJECTED",
        httpStatus: null,
        phase: "before-dispatch",
      });
    }
    if (error.kind === "malformed_json") {
      return new KlarnaTransportError({
        diagnosticCode: "KLARNA_MALFORMED_RESPONSE",
        httpStatus: status,
        phase: "unknown",
      });
    }
    if (error.kind === "http_error" && status !== null) {
      if (status === 429) {
        const recorded = cooldown.recordRetryAfter(error.retryAfterSeconds ?? 60);
        return new KlarnaTransportError({
          diagnosticCode: "KLARNA_HTTP_429",
          httpStatus: 429,
          phase: "unknown",
          retryAfterSeconds: recorded ?? error.retryAfterSeconds,
        });
      }
      const phase: "before-dispatch" | "unknown" =
        status === 401 || status === 403 ? "before-dispatch" : "unknown";
      return new KlarnaTransportError({
        diagnosticCode: `KLARNA_HTTP_${status}`,
        httpStatus: status,
        phase,
      });
    }
    return new KlarnaTransportError({
      diagnosticCode: "KLARNA_NETWORK_ERROR",
      httpStatus: status,
      phase: "unknown",
    });
  }
  return new KlarnaTransportError({
    diagnosticCode: "KLARNA_NETWORK_ERROR",
    httpStatus: null,
    phase: "unknown",
  });
}

/**
 * Zero-SDK hardened REST HTTP client for Klarna Payments & Order Management API (v1).
 * Built on `@openlup/platform/adapter-kit` (`createHardenedFetch`, `createRetryAfterCooldown`).
 */
export function createKlarnaHttpClient(
  config: KlarnaHttpClientConfig,
): KlarnaClient & { readonly origin: string; readonly cooldown: RetryAfterCooldown } {
  if (config.mode !== "live" && config.mode !== "test") {
    throw new Error("Invalid Klarna mode");
  }
  const region: KlarnaRegion = config.region ?? "EU";
  if (region !== "EU" && region !== "NA") {
    throw new Error("Invalid Klarna region");
  }
  if (typeof config.fetchImpl !== "function") {
    throw new Error("Klarna HTTP client requires an explicit fetchImpl");
  }
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxResponseBytes = config.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error("Invalid Klarna timeoutMs");
  }
  if (!Number.isSafeInteger(maxResponseBytes) || maxResponseBytes <= 0) {
    throw new Error("Invalid Klarna maxResponseBytes");
  }

  if (typeof config.credentials !== "function") {
    assertValidKlarnaCredentials(config.credentials);
  }

  const origin = KLARNA_API_ORIGINS[config.mode][region];
  const cooldown = createRetryAfterCooldown({ ...(config.clock !== undefined ? { clock: config.clock } : {}) });
  const hardened = createHardenedFetch({
    allowedOrigins: [origin],
    fetchImpl: config.fetchImpl,
    timeoutMs,
    maxResponseBytes,
    ...(config.clock !== undefined ? { clock: config.clock } : {}),
    defaultHeaders: {
      accept: "application/json",
    },
  });

  const readAuthHeader = (): string => {
    const raw = typeof config.credentials === "function" ? config.credentials() : config.credentials;
    const { username, password } = assertValidKlarnaCredentials(raw);
    return `Basic ${Buffer.from(`${username}:${password}`, "utf8").toString("base64")}`;
  };

  function assertNotCoolingDown(): void {
    if (cooldown.isCoolingDown()) {
      throw new KlarnaTransportError({
        diagnosticCode: "KLARNA_HTTP_429",
        httpStatus: 429,
        phase: "before-dispatch",
        retryAfterSeconds: Math.max(1, cooldown.remainingSeconds()),
      });
    }
  }

  async function requestJson<TData>(input: {
    method: "GET" | "POST";
    path: string;
    body?: Record<string, unknown>;
    idempotencyKey?: string;
    signal?: AbortSignal | undefined;
    allow404Null?: boolean;
  }): Promise<{ data: TData | null; headers: Headers; status: number }> {
    assertNotCoolingDown();
    const authorization = readAuthHeader();
    const headers: Record<string, string> = {
      authorization,
      accept: "application/json",
      ...(input.body !== undefined ? { "content-type": "application/json" } : {}),
      ...(input.idempotencyKey ? { "klarna-idempotency-key": input.idempotencyKey } : {}),
    };

    try {
      const res = await hardened.fetchBytes(`${origin}${input.path}`, {
        method: input.method,
        headers,
        ...(input.body !== undefined ? { body: JSON.stringify(input.body) } : {}),
        ...(input.signal !== undefined ? { signal: input.signal } : {}),
      });
      const text = new TextDecoder().decode(res.body).trim();
      if (text.length === 0) {
        return { data: null, headers: res.headers, status: res.status };
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new KlarnaTransportError({
          diagnosticCode: "KLARNA_MALFORMED_RESPONSE",
          httpStatus: res.status,
          phase: "unknown",
        });
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new KlarnaTransportError({
          diagnosticCode: "KLARNA_MALFORMED_RESPONSE",
          httpStatus: res.status,
          phase: "unknown",
        });
      }
      return { data: parsed as TData, headers: res.headers, status: res.status };
    } catch (error) {
      if (
        input.allow404Null === true
        && error instanceof HardenedFetchError
        && error.kind === "http_error"
        && error.status === 404
      ) {
        return { data: null, headers: new Headers(), status: 404 };
      }
      throw mapHardenedError(error, cooldown);
    }
  }

  const client: KlarnaClient & { readonly origin: string; readonly cooldown: RetryAfterCooldown } = {
    origin,
    cooldown,

    async createSession(request, options) {
      const { data, status } = await requestJson<KlarnaSessionResource>({
        method: "POST",
        path: "/payments/v1/sessions",
        body: {
          intent: request.intent,
          purchase_country: request.purchaseCountry,
          purchase_currency: request.purchaseCurrency,
          locale: request.locale,
          order_amount: request.orderAmountMinor,
          order_tax_amount: 0,
          merchant_reference1: request.merchantReference1,
          merchant_reference2: request.merchantReference2,
          order_lines: [
            {
              name: "Order",
              quantity: 1,
              unit_price: request.orderAmountMinor,
              total_amount: request.orderAmountMinor,
            },
          ],
        },
        signal: options?.signal,
      });
      if (
        !data
        || typeof data.session_id !== "string"
        || data.session_id.length === 0
        || typeof data.client_token !== "string"
        || data.client_token.length === 0
      ) {
        throw new KlarnaTransportError({
          diagnosticCode: "KLARNA_MALFORMED_RESPONSE",
          httpStatus: status,
          phase: "unknown",
        });
      }
      return data;
    },

    async createCustomerTokenOrder(request, options) {
      const safeToken = assertSafeKlarnaId(request.customerToken, "CUSTOMER_TOKEN");
      const { data, status } = await requestJson<KlarnaTokenOrderResource>({
        method: "POST",
        path: `/customer-token/v1/tokens/${encodeURIComponent(safeToken)}/order`,
        idempotencyKey: request.idempotencyKey,
        body: {
          purchase_currency: request.purchaseCurrency,
          order_amount: request.orderAmountMinor,
          order_tax_amount: 0,
          merchant_reference1: request.merchantReference1,
          merchant_reference2: request.merchantReference2,
          auto_capture: request.autoCapture ?? false,
          order_lines: [
            {
              name: "Subscription renewal",
              quantity: 1,
              unit_price: request.orderAmountMinor,
              total_amount: request.orderAmountMinor,
            },
          ],
        },
        signal: options?.signal,
      });
      if (!data || typeof data.order_id !== "string" || data.order_id.length === 0) {
        throw new KlarnaTransportError({
          diagnosticCode: "KLARNA_MALFORMED_RESPONSE",
          httpStatus: status,
          phase: "unknown",
        });
      }
      return data;
    },

    async getOrder(orderId, options) {
      const safeId = assertSafeKlarnaId(orderId, "ORDER_ID");
      const { data, status } = await requestJson<KlarnaOrderResource>({
        method: "GET",
        path: `/ordermanagement/v1/orders/${encodeURIComponent(safeId)}`,
        signal: options?.signal,
        allow404Null: true,
      });
      if (data === null) {
        return null;
      }
      if (typeof data.order_id !== "string" || data.order_id.length === 0) {
        throw new KlarnaTransportError({
          diagnosticCode: "KLARNA_MALFORMED_RESPONSE",
          httpStatus: status,
          phase: "unknown",
        });
      }
      return data;
    },

    async cancelOrder(orderId, options) {
      const safeId = assertSafeKlarnaId(orderId, "ORDER_ID");
      await requestJson<Record<string, unknown>>({
        method: "POST",
        path: `/ordermanagement/v1/orders/${encodeURIComponent(safeId)}/cancel`,
        signal: options?.signal,
      });
      const updated = await this.getOrder(safeId, options);
      if (updated) {
        return updated;
      }
      return {
        order_id: safeId,
        status: "CANCELLED" as const,
        order_amount: 0,
        purchase_currency: "",
      };
    },

    async captureOrder(request, options) {
      const safeId = assertSafeKlarnaId(request.orderId, "ORDER_ID");
      const { data, headers, status } = await requestJson<{ capture_id?: string }>({
        method: "POST",
        path: `/ordermanagement/v1/orders/${encodeURIComponent(safeId)}/captures`,
        idempotencyKey: request.idempotencyKey,
        body: {
          captured_amount: request.capturedAmountMinor,
          ...(request.description ? { description: request.description.slice(0, 255) } : {}),
        },
        signal: options?.signal,
      });
      const captureId = (headers.get("capture-id") ?? data?.capture_id ?? "").trim();
      if (captureId.length === 0) {
        throw new KlarnaTransportError({
          diagnosticCode: "KLARNA_MALFORMED_RESPONSE",
          httpStatus: status,
          phase: "unknown",
        });
      }
      return {
        capture_id: captureId,
        captured_amount: request.capturedAmountMinor,
      };
    },

    async refundOrder(request, options) {
      const safeId = assertSafeKlarnaId(request.orderId, "ORDER_ID");
      const { data, headers, status } = await requestJson<{ refund_id?: string }>({
        method: "POST",
        path: `/ordermanagement/v1/orders/${encodeURIComponent(safeId)}/refunds`,
        idempotencyKey: request.idempotencyKey,
        body: {
          refunded_amount: request.refundedAmountMinor,
          ...(request.description ? { description: request.description.slice(0, 255) } : {}),
        },
        signal: options?.signal,
      });
      const refundId = (headers.get("refund-id") ?? data?.refund_id ?? "").trim();
      if (refundId.length === 0) {
        throw new KlarnaTransportError({
          diagnosticCode: "KLARNA_MALFORMED_RESPONSE",
          httpStatus: status,
          phase: "unknown",
        });
      }
      return {
        refund_id: refundId,
        refunded_amount: request.refundedAmountMinor,
      };
    },
  };

  return Object.freeze(client);
}
