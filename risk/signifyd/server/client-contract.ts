import {
  createHardenedFetch,
  HardenedFetchError,
  sanitizeDiagnosticCode,
  type HardenedFetchClient,
} from "@openlup/platform/adapter-kit";

/**
 * Narrow structural client contract and zero-SDK hardened HTTP client for
 * Signifyd Decision & Events API (v3): zero vendor SDK, zero ambient environment
 * reads, zero ambient fetch, strict HTTPS origin pinning, HTTP Basic auth
 * (`apiKey:`), and `redirect: "error"`.
 */

export type SignifydFetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

export const SIGNIFYD_API_ORIGIN = "https://api.signifyd.com" as const;
export const SIGNIFYD_API_VERSION = "v3" as const;
export const SIGNIFYD_CHECKOUTS_PATH = `/${SIGNIFYD_API_VERSION}/orders/events/checkouts` as const;
export const SIGNIFYD_SALES_PATH = `/${SIGNIFYD_API_VERSION}/orders/events/sales` as const;
export const SIGNIFYD_FULFILLMENTS_PATH =
  `/${SIGNIFYD_API_VERSION}/orders/events/fulfillments` as const;
export const SIGNIFYD_CANCELS_PATH = `/${SIGNIFYD_API_VERSION}/orders/events/cancels` as const;
export const SIGNIFYD_RETURNS_PATH = `/${SIGNIFYD_API_VERSION}/orders/events/returns` as const;
export const SIGNIFYD_TRANSACTIONS_PATH =
  `/${SIGNIFYD_API_VERSION}/orders/events/transactions` as const;
export const SIGNIFYD_WEBHOOK_SIGNATURE_HEADER = "x-signifyd-sec-hmac-sha256" as const;

export interface SignifydAddressPayload {
  readonly countryCode: string;
  readonly postalCode?: string;
  readonly city?: string;
  readonly provinceCode?: string;
}

export interface SignifydProductPayload {
  readonly itemId: string;
  readonly itemQuantity: number;
  readonly itemPrice: number;
  readonly itemCategory?: string;
}

export interface SignifydEvaluationPayload {
  readonly orderId: string;
  readonly purchase: {
    readonly totalPrice: number;
    readonly currency: string;
    readonly browserIpAddressHash?: string;
    readonly products?: readonly SignifydProductPayload[];
    readonly shipments?: readonly { readonly destination: { readonly address: SignifydAddressPayload } }[];
  };
  readonly userAccount?: {
    readonly username?: string;
    readonly emailHash?: string;
  };
  readonly transactions?: readonly {
    readonly paymentMethod?: string;
    readonly billingAddress?: SignifydAddressPayload;
  }[];
  readonly tags?: Readonly<Record<string, string | number | boolean>>;
}

export interface SignifydDecisionResponse {
  readonly signifydId?: string | number;
  readonly orderId?: string;
  readonly decision?: {
    readonly checkpointAction?: string;
    readonly checkpointActionReason?: string;
    readonly score?: number;
    readonly reasonCodes?: readonly string[];
  };
  readonly coverage?: {
    readonly fraudChargebacks?: {
      readonly amount?: number;
      readonly currency?: string;
    };
  };
  readonly guaranteeDisposition?: string;
}

export interface SignifydEvaluateParams {
  readonly phase: "pre_auth" | "post_auth";
  readonly idempotencyKey: string;
  readonly payload: SignifydEvaluationPayload;
  readonly signal?: AbortSignal;
}

export type SignifydOutcomeEndpoint = "fulfillments" | "cancels" | "returns" | "transactions";

export interface SignifydReportOutcomeParams {
  readonly endpoint: SignifydOutcomeEndpoint;
  readonly idempotencyKey: string;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly signal?: AbortSignal;
}

export interface SignifydClient {
  evaluateOrder(params: SignifydEvaluateParams): Promise<SignifydDecisionResponse>;
  reportOutcome(params: SignifydReportOutcomeParams): Promise<void>;
}

export type SignifydClientErrorKind =
  | "invalid_config"
  | "auth_failed"
  | "rate_limited"
  | "timeout"
  | "provider_rejected"
  | "provider_unavailable"
  | "malformed_response";

export class SignifydClientError extends Error {
  readonly kind: SignifydClientErrorKind;
  readonly diagnosticCode: string;
  readonly retryable: boolean;
  readonly status?: number;
  readonly retryAfterSeconds?: number;

  constructor(
    kind: SignifydClientErrorKind,
    diagnosticCode: string,
    options: {
      readonly retryable: boolean;
      readonly status?: number;
      readonly retryAfterSeconds?: number;
    },
  ) {
    const safeCode = sanitizeDiagnosticCode(diagnosticCode, "SIGNIFYD_CLIENT_ERROR");
    super(`signifyd:${kind}:${safeCode}`);
    this.name = "SignifydClientError";
    this.kind = kind;
    this.diagnosticCode = safeCode;
    this.retryable = options.retryable;
    if (options.status !== undefined) this.status = options.status;
    if (options.retryAfterSeconds !== undefined) {
      this.retryAfterSeconds = options.retryAfterSeconds;
    }
  }
}

export interface CreateSignifydHttpClientOptions {
  readonly apiKey: string;
  readonly fetchImpl: SignifydFetchLike;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
  readonly clock?: () => number;
}

const CONTROL_CHAR_PATTERN = /[\r\n\u0000-\u001f\u007f]/u;

export function assertValidSignifydApiKey(apiKey: string): string {
  if (typeof apiKey !== "string" || apiKey.trim().length === 0 || CONTROL_CHAR_PATTERN.test(apiKey)) {
    throw new SignifydClientError("invalid_config", "SIGNIFYD_INVALID_API_KEY", {
      retryable: false,
    });
  }
  return apiKey.trim();
}

function encodeBasicAuthHeader(apiKey: string): string {
  return `Basic ${Buffer.from(`${apiKey}:`, "utf8").toString("base64")}`;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function resolveOutcomePath(endpoint: SignifydOutcomeEndpoint): string {
  switch (endpoint) {
    case "fulfillments":
      return SIGNIFYD_FULFILLMENTS_PATH;
    case "cancels":
      return SIGNIFYD_CANCELS_PATH;
    case "returns":
      return SIGNIFYD_RETURNS_PATH;
    case "transactions":
      return SIGNIFYD_TRANSACTIONS_PATH;
  }
}

function mapHardenedError(err: unknown): SignifydClientError {
  if (err instanceof SignifydClientError) return err;
  if (err instanceof HardenedFetchError) {
    if (err.kind === "origin_rejected") {
      return new SignifydClientError("invalid_config", "SIGNIFYD_ORIGIN_REJECTED", {
        retryable: false,
      });
    }
    if (err.kind === "timeout") {
      return new SignifydClientError("timeout", "SIGNIFYD_TIMEOUT", {
        retryable: true,
      });
    }
    if (err.kind === "network_error") {
      return new SignifydClientError("provider_unavailable", "SIGNIFYD_NETWORK_ERROR", {
        retryable: true,
      });
    }
    if (err.kind === "malformed_json" || err.kind === "body_too_large") {
      return new SignifydClientError("malformed_response", "SIGNIFYD_MALFORMED_RESPONSE", {
        retryable: true,
        ...(err.status !== undefined ? { status: err.status } : {}),
      });
    }
    if (err.kind === "http_error") {
      if (err.status === 401 || err.status === 403) {
        return new SignifydClientError("auth_failed", "SIGNIFYD_AUTH_FAILED", {
          retryable: false,
          status: err.status,
        });
      }
      if (err.status === 429) {
        return new SignifydClientError("rate_limited", "SIGNIFYD_RATE_LIMITED", {
          retryable: true,
          status: 429,
          ...(err.retryAfterSeconds !== undefined
            ? { retryAfterSeconds: err.retryAfterSeconds }
            : {}),
        });
      }
      if (err.status !== undefined && err.status >= 500) {
        return new SignifydClientError("provider_unavailable", "SIGNIFYD_SERVER_ERROR", {
          retryable: true,
          status: err.status,
        });
      }
      return new SignifydClientError("provider_rejected", "SIGNIFYD_REQUEST_REJECTED", {
        retryable: false,
        ...(err.status !== undefined ? { status: err.status } : {}),
      });
    }
  }
  return new SignifydClientError("provider_unavailable", "SIGNIFYD_UNEXPECTED_ERROR", {
    retryable: true,
  });
}

export function createSignifydHttpClient(
  options: CreateSignifydHttpClientOptions,
): SignifydClient {
  const apiKey = assertValidSignifydApiKey(options.apiKey);

  const http: HardenedFetchClient = createHardenedFetch({
    allowedOrigins: [SIGNIFYD_API_ORIGIN],
    fetchImpl: options.fetchImpl as typeof fetch,
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.maxResponseBytes !== undefined
      ? { maxResponseBytes: options.maxResponseBytes }
      : {}),
    ...(options.clock !== undefined ? { clock: options.clock } : {}),
    defaultHeaders: {
      authorization: encodeBasicAuthHeader(apiKey),
      accept: "application/json",
    },
  });

  return Object.freeze({
    async evaluateOrder(params: SignifydEvaluateParams): Promise<SignifydDecisionResponse> {
      try {
        const path =
          params.phase === "pre_auth" ? SIGNIFYD_CHECKOUTS_PATH : SIGNIFYD_SALES_PATH;
        const url = `${SIGNIFYD_API_ORIGIN}${path}`;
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
          throw new SignifydClientError("malformed_response", "SIGNIFYD_INVALID_RESPONSE_SHAPE", {
            retryable: true,
            status: res.status,
          });
        }
        return res.data as SignifydDecisionResponse;
      } catch (err) {
        throw mapHardenedError(err);
      }
    },

    async reportOutcome(params: SignifydReportOutcomeParams): Promise<void> {
      try {
        const url = `${SIGNIFYD_API_ORIGIN}${resolveOutcomePath(params.endpoint)}`;
        await http.fetchJson<unknown>(url, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "idempotency-key": params.idempotencyKey.trim(),
          },
          body: JSON.stringify(params.payload),
          ...(params.signal !== undefined ? { signal: params.signal } : {}),
        });
      } catch (err) {
        throw mapHardenedError(err);
      }
    },
  });
}
