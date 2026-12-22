import {
  createHardenedFetch,
  createOAuth2TokenManager,
  HardenedFetchError,
  OAuth2TokenError,
  type OAuth2TokenCache,
} from "@openlup/platform/adapter-kit";

export type FlexportFetchLike = typeof fetch;

export type FlexportEnvironment = "live" | "sandbox";

export type FlexportAuthConfig =
  | {
      readonly kind: "oauth2";
      readonly clientId: string;
      readonly clientSecret: string;
      readonly scope?: string;
      readonly cache?: OAuth2TokenCache;
      readonly clock?: () => number;
    }
  | {
      readonly kind: "bearer";
      readonly token: string | (() => string | Promise<string>);
    };

export const FLEXPORT_ORIGINS: Readonly<Record<FlexportEnvironment, string>> = Object.freeze({
  live: "https://api.flexport.com",
  sandbox: "https://sandbox.flexport.com",
});

export interface FlexportCreateOrderPayload {
  readonly external_order_id: string;
  readonly order_number: string;
  readonly shipping_method?: string;
  readonly shipping_address: {
    readonly name: string;
    readonly street1: string;
    readonly street2?: string;
    readonly city: string;
    readonly state?: string;
    readonly postcode: string;
    readonly country_code: string;
    readonly email?: string;
    readonly phone?: string;
  };
  readonly line_items: readonly {
    readonly sku: string;
    readonly quantity: number;
  }[];
}

export interface FlexportShipmentRecord {
  readonly id?: string | undefined;
  readonly status?: string | undefined;
  readonly tracking_number?: string | undefined;
  readonly carrier?: string | undefined;
  readonly service?: string | undefined;
  readonly tracking_url?: string | undefined;
  readonly updated_at?: string | undefined;
}

export interface FlexportOrderRecord {
  readonly id: string;
  readonly external_order_id?: string | undefined;
  readonly order_number?: string | undefined;
  readonly status: string;
  readonly created_at?: string | undefined;
  readonly updated_at?: string | undefined;
  readonly shipments?: readonly FlexportShipmentRecord[];
}

export interface FlexportClient {
  createOrder(payload: FlexportCreateOrderPayload): Promise<FlexportOrderRecord | null>;
  cancelOrder(orderId: string): Promise<{ readonly cancelled: true; readonly orderId: string }>;
  getOrder(orderId: string): Promise<FlexportOrderRecord | null>;
  listOrders(input: {
    readonly page: number;
    readonly limit: number;
  }): Promise<readonly FlexportOrderRecord[]>;
}

export interface FlexportHttpClientOptions {
  readonly environment: FlexportEnvironment;
  readonly auth: FlexportAuthConfig;
  readonly fetchImpl: FlexportFetchLike;
  readonly timeoutMs?: number;
  readonly maxBodyBytes?: number;
}

export class FlexportTransportError extends Error {
  readonly code: string;
  readonly status: number | null;
  readonly retryable: boolean;
  readonly submissionAttempted: boolean;
  readonly mayHaveSucceeded: boolean;
  readonly responseBodyRead: boolean;

  constructor(params: {
    readonly code: string;
    readonly status: number | null;
    readonly retryable: boolean;
    readonly submissionAttempted: boolean;
    readonly mayHaveSucceeded: boolean;
    readonly responseBodyRead: boolean;
  }) {
    super(params.code);
    this.name = "FlexportTransportError";
    this.code = params.code;
    this.status = params.status;
    this.retryable = params.retryable;
    this.submissionAttempted = params.submissionAttempted;
    this.mayHaveSucceeded = params.mayHaveSucceeded;
    this.responseBodyRead = params.responseBodyRead;
  }
}

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_BODY_BYTES = 2 * 1024 * 1024;
const SAFE_ORDER_ID_REGEX = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;

export function resolvePinnedFlexportOrigin(environment: FlexportEnvironment): string {
  if (!Object.hasOwn(FLEXPORT_ORIGINS, environment)) {
    throw new FlexportTransportError({
      code: "FLEXPORT_UNSUPPORTED_ENVIRONMENT",
      status: null,
      retryable: false,
      submissionAttempted: false,
      mayHaveSucceeded: false,
      responseBodyRead: false,
    });
  }
  return FLEXPORT_ORIGINS[environment];
}

export function assertSafeFlexportOrderId(orderId: string): string {
  if (
    typeof orderId !== "string" ||
    orderId.length === 0 ||
    orderId.length > 128 ||
    /[\s\p{Cc}\p{Cf}]/u.test(orderId) ||
    orderId === "." ||
    orderId === ".." ||
    orderId.includes("/") ||
    orderId.includes("\\") ||
    orderId.includes("..") ||
    !SAFE_ORDER_ID_REGEX.test(orderId)
  ) {
    throw new FlexportTransportError({
      code: "FLEXPORT_INVALID_ORDER_ID",
      status: null,
      retryable: false,
      submissionAttempted: false,
      mayHaveSucceeded: false,
      responseBodyRead: false,
    });
  }
  return orderId;
}

function isBeforeSubmissionError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const candidate = error as {
    readonly code?: unknown;
    readonly phase?: unknown;
    readonly submissionAttempted?: unknown;
  };
  if (candidate.submissionAttempted === false) return true;
  if (candidate.phase === "before-submission" || candidate.phase === "before_submission") return true;
  if (candidate.code === "transport-before-submission" || candidate.code === "transport_before_submission") {
    return true;
  }
  return false;
}

function normalizeShipment(raw: unknown): FlexportShipmentRecord | null {
  if (!raw || typeof raw !== "object") return null;
  const s = raw as Record<string, unknown>;
  return {
    id: typeof s["id"] === "string" ? s["id"] : undefined,
    status: typeof s["status"] === "string" ? s["status"] : undefined,
    tracking_number: typeof s["tracking_number"] === "string" ? s["tracking_number"] : undefined,
    carrier: typeof s["carrier"] === "string" ? s["carrier"] : undefined,
    service: typeof s["service"] === "string" ? s["service"] : undefined,
    tracking_url: typeof s["tracking_url"] === "string" ? s["tracking_url"] : undefined,
    updated_at: typeof s["updated_at"] === "string" ? s["updated_at"] : undefined,
  };
}

function normalizeOrderRecord(raw: unknown): FlexportOrderRecord | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const id = typeof obj["id"] === "string" ? obj["id"].trim() : "";
  const status = typeof obj["status"] === "string" ? obj["status"].trim() : "";
  if (!id || !status) return null;

  const shipments = Array.isArray(obj["shipments"])
    ? obj["shipments"]
        .map((entry) => normalizeShipment(entry))
        .filter((entry): entry is FlexportShipmentRecord => entry !== null)
    : [];

  return {
    id,
    external_order_id:
      typeof obj["external_order_id"] === "string" ? obj["external_order_id"].trim() : undefined,
    order_number: typeof obj["order_number"] === "string" ? obj["order_number"].trim() : undefined,
    status,
    created_at: typeof obj["created_at"] === "string" ? obj["created_at"] : undefined,
    updated_at: typeof obj["updated_at"] === "string" ? obj["updated_at"] : undefined,
    shipments,
  };
}

function extractOrdersArray(payload: unknown): readonly unknown[] | null {
  if (Array.isArray(payload)) return payload;
  if (payload && typeof payload === "object") {
    const obj = payload as Record<string, unknown>;
    if (Array.isArray(obj["orders"])) return obj["orders"];
    if (Array.isArray(obj["data"])) return obj["data"];
  }
  return null;
}

/**
 * Zero-SDK Flexport Logistics REST client built on `@openlup/platform/adapter-kit`'s
 * `createHardenedFetch` and `createOAuth2TokenManager`.
 */
export function createFlexportHttpClient(options: FlexportHttpClientOptions): FlexportClient {
  const origin = resolvePinnedFlexportOrigin(options.environment);
  const timeoutMs =
    options.timeoutMs !== undefined && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? options.timeoutMs
      : DEFAULT_TIMEOUT_MS;
  const maxBodyBytes =
    options.maxBodyBytes !== undefined && Number.isFinite(options.maxBodyBytes) && options.maxBodyBytes > 0
      ? options.maxBodyBytes
      : DEFAULT_MAX_BODY_BYTES;

  const hardened = createHardenedFetch({
    allowedOrigins: [origin],
    fetchImpl: options.fetchImpl,
    timeoutMs,
    maxResponseBytes: maxBodyBytes,
    defaultHeaders: { accept: "application/json" },
  });

  const tokenManager =
    options.auth.kind === "oauth2"
      ? createOAuth2TokenManager({
          tokenUrl: `${origin}/oauth/token`,
          grant: {
            type: "client_credentials",
            clientId: options.auth.clientId,
            clientSecret: options.auth.clientSecret,
            ...(options.auth.scope ? { scope: options.auth.scope } : {}),
          },
          fetchImpl: options.fetchImpl,
          authMethod: "body",
          contentType: "json",
          timeoutMs,
          maxResponseBytes: maxBodyBytes,
          ...(options.auth.cache ? { cache: options.auth.cache } : {}),
          ...(options.auth.clock ? { clock: options.auth.clock } : {}),
        })
      : null;

  async function resolveAccessToken(): Promise<string> {
    if (tokenManager) {
      try {
        return await tokenManager.getAccessToken();
      } catch (error) {
        if (isBeforeSubmissionError(error)) {
          throw new FlexportTransportError({
            code: "FLEXPORT_TRANSPORT_BEFORE_SUBMISSION",
            status: null,
            retryable: true,
            submissionAttempted: false,
            mayHaveSucceeded: false,
            responseBodyRead: false,
          });
        }
        if (error instanceof OAuth2TokenError) {
          throw new FlexportTransportError({
            code: `FLEXPORT_OAUTH_${error.kind.toUpperCase()}`,
            status: error.status ?? null,
            retryable: error.kind === "rate_limited" || error.kind === "provider_unavailable" || error.kind === "timeout",
            submissionAttempted: false,
            mayHaveSucceeded: false,
            responseBodyRead: false,
          });
        }
        throw new FlexportTransportError({
          code: "FLEXPORT_CREDENTIALS_UNAVAILABLE",
          status: null,
          retryable: true,
          submissionAttempted: false,
          mayHaveSucceeded: false,
          responseBodyRead: false,
        });
      }
    }

    const auth = options.auth as Extract<FlexportAuthConfig, { kind: "bearer" }>;
    let rawToken: unknown;
    try {
      rawToken = typeof auth.token === "function" ? await auth.token() : auth.token;
    } catch (error) {
      if (isBeforeSubmissionError(error)) {
        throw new FlexportTransportError({
          code: "FLEXPORT_TRANSPORT_BEFORE_SUBMISSION",
          status: null,
          retryable: true,
          submissionAttempted: false,
          mayHaveSucceeded: false,
          responseBodyRead: false,
        });
      }
      throw new FlexportTransportError({
        code: "FLEXPORT_CREDENTIALS_UNAVAILABLE",
        status: null,
        retryable: true,
        submissionAttempted: false,
        mayHaveSucceeded: false,
        responseBodyRead: false,
      });
    }
    if (typeof rawToken !== "string" || !rawToken.trim() || /[\r\n\p{Cc}\p{Cf}]/u.test(rawToken)) {
      throw new FlexportTransportError({
        code: "FLEXPORT_TOKEN_INVALID",
        status: null,
        retryable: false,
        submissionAttempted: false,
        mayHaveSucceeded: false,
        responseBodyRead: false,
      });
    }
    return rawToken.trim();
  }

  async function requestJson(params: {
    readonly method: "GET" | "POST";
    readonly pathAndQuery: string;
    readonly body?: unknown;
    readonly allowNotFound?: boolean;
  }): Promise<{ readonly status: number; readonly payload: unknown }> {
    const isMutating = params.method === "POST";
    const bearer = await resolveAccessToken();
    const url = new URL(params.pathAndQuery, origin);

    const headers: Record<string, string> = {
      authorization: `Bearer ${bearer}`,
    };
    if (isMutating && params.body !== undefined) {
      headers["content-type"] = "application/json";
    }

    try {
      const response = await hardened.fetchJson<unknown>(url.href, {
        method: params.method,
        headers,
        ...(isMutating && params.body !== undefined ? { body: JSON.stringify(params.body) } : {}),
      });
      return { status: response.status, payload: response.data };
    } catch (error) {
      if (error instanceof FlexportTransportError) throw error;
      if (isBeforeSubmissionError(error)) {
        throw new FlexportTransportError({
          code: "FLEXPORT_TRANSPORT_BEFORE_SUBMISSION",
          status: null,
          retryable: true,
          submissionAttempted: false,
          mayHaveSucceeded: false,
          responseBodyRead: false,
        });
      }
      if (error instanceof HardenedFetchError) {
        if (error.kind === "http_error") {
          const status = error.status ?? 500;
          if (params.allowNotFound && status === 404) return { status: 404, payload: null };
          const uncertain = status === 408 || status === 409 || status === 429 || status >= 500;
          throw new FlexportTransportError({
            code: `FLEXPORT_HTTP_${status}`,
            status,
            retryable: uncertain,
            submissionAttempted: true,
            mayHaveSucceeded: isMutating && uncertain,
            responseBodyRead: false,
          });
        }
        if (error.kind === "timeout") {
          throw new FlexportTransportError({
            code: "FLEXPORT_TIMEOUT",
            status: null,
            retryable: true,
            submissionAttempted: true,
            mayHaveSucceeded: isMutating,
            responseBodyRead: false,
          });
        }
        if (error.kind === "body_too_large") {
          throw new FlexportTransportError({
            code: "FLEXPORT_RESPONSE_TOO_LARGE",
            status: error.status ?? null,
            retryable: false,
            submissionAttempted: true,
            mayHaveSucceeded: isMutating,
            responseBodyRead: false,
          });
        }
        if (error.kind === "malformed_json") {
          throw new FlexportTransportError({
            code: "FLEXPORT_INVALID_JSON",
            status: error.status ?? null,
            retryable: isMutating,
            submissionAttempted: true,
            mayHaveSucceeded: isMutating,
            responseBodyRead: true,
          });
        }
      }
      throw new FlexportTransportError({
        code: "FLEXPORT_TRANSPORT_ERROR",
        status: null,
        retryable: true,
        submissionAttempted: true,
        mayHaveSucceeded: isMutating,
        responseBodyRead: false,
      });
    }
  }

  return {
    async createOrder(payload: FlexportCreateOrderPayload): Promise<FlexportOrderRecord | null> {
      const result = await requestJson({ method: "POST", pathAndQuery: "/orders", body: payload });
      const normalized = normalizeOrderRecord(result.payload);
      if (!normalized) {
        throw new FlexportTransportError({
          code: "FLEXPORT_MALFORMED_RESPONSE",
          status: result.status,
          retryable: true,
          submissionAttempted: true,
          mayHaveSucceeded: true,
          responseBodyRead: true,
        });
      }
      return normalized;
    },

    async cancelOrder(orderId: string): Promise<{ readonly cancelled: true; readonly orderId: string }> {
      const safeId = assertSafeFlexportOrderId(orderId);
      await requestJson({
        method: "POST",
        pathAndQuery: `/orders/${encodeURIComponent(safeId)}/cancel`,
        body: {},
      });
      return { cancelled: true, orderId: safeId };
    },

    async getOrder(orderId: string): Promise<FlexportOrderRecord | null> {
      const safeId = assertSafeFlexportOrderId(orderId);
      const result = await requestJson({
        method: "GET",
        pathAndQuery: `/orders/${encodeURIComponent(safeId)}`,
        allowNotFound: true,
      });
      if (result.status === 404 || result.payload === null) return null;
      return normalizeOrderRecord(result.payload);
    },

    async listOrders(input: {
      readonly page: number;
      readonly limit: number;
    }): Promise<readonly FlexportOrderRecord[]> {
      if (
        !Number.isSafeInteger(input.page) ||
        input.page < 1 ||
        !Number.isSafeInteger(input.limit) ||
        input.limit < 1
      ) {
        throw new FlexportTransportError({
          code: "FLEXPORT_INVALID_PAGINATION",
          status: null,
          retryable: false,
          submissionAttempted: false,
          mayHaveSucceeded: false,
          responseBodyRead: false,
        });
      }
      const query = new URLSearchParams({
        page: String(input.page),
        per_page: String(input.limit),
      });
      const result = await requestJson({
        method: "GET",
        pathAndQuery: `/orders?${query.toString()}`,
      });
      const rawOrders = extractOrdersArray(result.payload);
      if (rawOrders === null) {
        throw new FlexportTransportError({
          code: "FLEXPORT_MALFORMED_RESPONSE",
          status: result.status,
          retryable: true,
          submissionAttempted: true,
          mayHaveSucceeded: false,
          responseBodyRead: true,
        });
      }
      return rawOrders
        .map((entry) => normalizeOrderRecord(entry))
        .filter((entry): entry is FlexportOrderRecord => entry !== null);
    },
  };
}
