import {
  createHardenedFetch,
  HardenedFetchError,
} from "@openlup/platform/adapter-kit";

export type ShipMonkFetchLike = typeof fetch;

export type ShipMonkEnvironment = "live" | "sandbox";

export type ShipMonkApiKeySupplier = string | (() => string | Promise<string>);

export const SHIPMONK_ORIGINS: Readonly<Record<ShipMonkEnvironment, string>> = Object.freeze({
  live: "https://api.shipmonk.com",
  sandbox: "https://sandbox-api.shipmonk.com",
});

export interface ShipMonkCreateOrderPayload {
  readonly order_key: string;
  readonly order_number: string;
  readonly store_id?: string;
  readonly shipping_service?: string;
  readonly shipping_address: {
    readonly name: string;
    readonly street1: string;
    readonly street2?: string;
    readonly city: string;
    readonly state?: string;
    readonly zip: string;
    readonly country_code: string;
    readonly email?: string;
    readonly phone?: string;
  };
  readonly items: readonly {
    readonly sku: string;
    readonly quantity: number;
  }[];
}

export interface ShipMonkShipmentRecord {
  readonly id?: string | undefined;
  readonly status?: string | undefined;
  readonly tracking_number?: string | undefined;
  readonly carrier?: string | undefined;
  readonly service?: string | undefined;
  readonly tracking_url?: string | undefined;
  readonly updated_at?: string | undefined;
}

export interface ShipMonkOrderRecord {
  readonly id: string;
  readonly order_key?: string | undefined;
  readonly order_number?: string | undefined;
  readonly status: string;
  readonly created_at?: string | undefined;
  readonly updated_at?: string | undefined;
  readonly shipments?: readonly ShipMonkShipmentRecord[];
}

export interface ShipMonkClient {
  createOrder(payload: ShipMonkCreateOrderPayload): Promise<ShipMonkOrderRecord | null>;
  cancelOrder(orderId: string): Promise<{ readonly cancelled: true; readonly orderId: string }>;
  getOrder(orderId: string): Promise<ShipMonkOrderRecord | null>;
  listOrders(input: {
    readonly page: number;
    readonly limit: number;
  }): Promise<readonly ShipMonkOrderRecord[]>;
}

export interface ShipMonkHttpClientOptions {
  readonly environment: ShipMonkEnvironment;
  readonly apiKey: ShipMonkApiKeySupplier;
  readonly storeId?: string;
  readonly fetchImpl: ShipMonkFetchLike;
  readonly timeoutMs?: number;
  readonly maxBodyBytes?: number;
}

export class ShipMonkTransportError extends Error {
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
    this.name = "ShipMonkTransportError";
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

export function resolvePinnedShipMonkOrigin(environment: ShipMonkEnvironment): string {
  if (!Object.hasOwn(SHIPMONK_ORIGINS, environment)) {
    throw new ShipMonkTransportError({
      code: "SHIPMONK_UNSUPPORTED_ENVIRONMENT",
      status: null,
      retryable: false,
      submissionAttempted: false,
      mayHaveSucceeded: false,
      responseBodyRead: false,
    });
  }
  return SHIPMONK_ORIGINS[environment];
}

export function assertSafeShipMonkOrderId(orderId: string): string {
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
    throw new ShipMonkTransportError({
      code: "SHIPMONK_INVALID_ORDER_ID",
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

function normalizeShipment(raw: unknown): ShipMonkShipmentRecord | null {
  if (!raw || typeof raw !== "object") return null;
  const s = raw as Record<string, unknown>;
  return {
    id:
      typeof s["id"] === "number" && Number.isSafeInteger(s["id"])
        ? String(s["id"])
        : typeof s["id"] === "string"
          ? s["id"]
          : undefined,
    status: typeof s["status"] === "string" ? s["status"] : undefined,
    tracking_number: typeof s["tracking_number"] === "string" ? s["tracking_number"] : undefined,
    carrier: typeof s["carrier"] === "string" ? s["carrier"] : undefined,
    service: typeof s["service"] === "string" ? s["service"] : undefined,
    tracking_url: typeof s["tracking_url"] === "string" ? s["tracking_url"] : undefined,
    updated_at: typeof s["updated_at"] === "string" ? s["updated_at"] : undefined,
  };
}

function normalizeOrderRecord(raw: unknown): ShipMonkOrderRecord | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const id =
    typeof obj["id"] === "number" && Number.isSafeInteger(obj["id"])
      ? String(obj["id"])
      : typeof obj["id"] === "string"
        ? obj["id"].trim()
        : "";
  const status = typeof obj["status"] === "string" ? obj["status"].trim() : "";
  if (!id || !status) return null;

  const shipments = Array.isArray(obj["shipments"])
    ? obj["shipments"]
        .map((entry) => normalizeShipment(entry))
        .filter((entry): entry is ShipMonkShipmentRecord => entry !== null)
    : [];

  return {
    id,
    order_key: typeof obj["order_key"] === "string" ? obj["order_key"].trim() : undefined,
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
 * Zero-SDK ShipMonk REST API v1 client built on `@openlup/platform/adapter-kit`'s
 * `createHardenedFetch` with pinned origin, Api-Key auth, and strict error classification.
 */
export function createShipMonkHttpClient(options: ShipMonkHttpClientOptions): ShipMonkClient {
  const origin = resolvePinnedShipMonkOrigin(options.environment);
  const hardened = createHardenedFetch({
    allowedOrigins: [origin],
    fetchImpl: options.fetchImpl,
    timeoutMs:
      options.timeoutMs !== undefined && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
        ? options.timeoutMs
        : DEFAULT_TIMEOUT_MS,
    maxResponseBytes:
      options.maxBodyBytes !== undefined && Number.isFinite(options.maxBodyBytes) && options.maxBodyBytes > 0
        ? options.maxBodyBytes
        : DEFAULT_MAX_BODY_BYTES,
    defaultHeaders: {
      accept: "application/json",
    },
  });

  async function resolveApiKey(): Promise<string> {
    let rawKey: unknown;
    try {
      rawKey = typeof options.apiKey === "function" ? await options.apiKey() : options.apiKey;
    } catch (error) {
      if (error instanceof ShipMonkTransportError) throw error;
      const before = isBeforeSubmissionError(error);
      throw new ShipMonkTransportError({
        code: before ? "SHIPMONK_TRANSPORT_BEFORE_SUBMISSION" : "SHIPMONK_CREDENTIALS_UNAVAILABLE",
        status: null,
        retryable: true,
        submissionAttempted: false,
        mayHaveSucceeded: false,
        responseBodyRead: false,
      });
    }
    if (typeof rawKey !== "string" || !rawKey.trim() || /[\r\n\p{Cc}\p{Cf}]/u.test(rawKey)) {
      throw new ShipMonkTransportError({
        code: "SHIPMONK_API_KEY_INVALID",
        status: null,
        retryable: false,
        submissionAttempted: false,
        mayHaveSucceeded: false,
        responseBodyRead: false,
      });
    }
    return rawKey.trim();
  }

  async function requestJson(params: {
    readonly method: "GET" | "POST";
    readonly pathAndQuery: string;
    readonly body?: unknown;
    readonly allowNotFound?: boolean;
  }): Promise<{ readonly status: number; readonly payload: unknown }> {
    const isMutating = params.method === "POST";
    const apiKey = await resolveApiKey();
    const url = new URL(params.pathAndQuery, origin);

    const headers: Record<string, string> = {
      "Api-Key": apiKey,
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
      if (error instanceof ShipMonkTransportError) throw error;
      if (isBeforeSubmissionError(error)) {
        throw new ShipMonkTransportError({
          code: "SHIPMONK_TRANSPORT_BEFORE_SUBMISSION",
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
          if (params.allowNotFound && status === 404) {
            return { status: 404, payload: null };
          }
          const uncertain = status === 408 || status === 409 || status === 429 || status >= 500;
          throw new ShipMonkTransportError({
            code: `SHIPMONK_HTTP_${status}`,
            status,
            retryable: uncertain,
            submissionAttempted: true,
            mayHaveSucceeded: isMutating && uncertain,
            responseBodyRead: false,
          });
        }
        if (error.kind === "timeout") {
          throw new ShipMonkTransportError({
            code: "SHIPMONK_TIMEOUT",
            status: null,
            retryable: true,
            submissionAttempted: true,
            mayHaveSucceeded: isMutating,
            responseBodyRead: false,
          });
        }
        if (error.kind === "body_too_large") {
          throw new ShipMonkTransportError({
            code: "SHIPMONK_RESPONSE_TOO_LARGE",
            status: error.status ?? null,
            retryable: false,
            submissionAttempted: true,
            mayHaveSucceeded: isMutating,
            responseBodyRead: false,
          });
        }
        if (error.kind === "malformed_json") {
          throw new ShipMonkTransportError({
            code: "SHIPMONK_INVALID_JSON",
            status: error.status ?? null,
            retryable: isMutating,
            submissionAttempted: true,
            mayHaveSucceeded: isMutating,
            responseBodyRead: true,
          });
        }
      }
      throw new ShipMonkTransportError({
        code: "SHIPMONK_TRANSPORT_ERROR",
        status: null,
        retryable: true,
        submissionAttempted: true,
        mayHaveSucceeded: isMutating,
        responseBodyRead: false,
      });
    }
  }

  return {
    async createOrder(payload: ShipMonkCreateOrderPayload): Promise<ShipMonkOrderRecord | null> {
      const withStore =
        options.storeId && !payload.store_id ? { ...payload, store_id: options.storeId } : payload;
      const result = await requestJson({
        method: "POST",
        pathAndQuery: "/v1/orders",
        body: withStore,
      });
      const normalized = normalizeOrderRecord(result.payload);
      if (!normalized) {
        throw new ShipMonkTransportError({
          code: "SHIPMONK_MALFORMED_RESPONSE",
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
      const safeId = assertSafeShipMonkOrderId(orderId);
      await requestJson({
        method: "POST",
        pathAndQuery: `/v1/orders/${encodeURIComponent(safeId)}/cancel`,
        body: {},
      });
      return { cancelled: true, orderId: safeId };
    },

    async getOrder(orderId: string): Promise<ShipMonkOrderRecord | null> {
      const safeId = assertSafeShipMonkOrderId(orderId);
      const result = await requestJson({
        method: "GET",
        pathAndQuery: `/v1/orders/${encodeURIComponent(safeId)}`,
        allowNotFound: true,
      });
      if (result.status === 404 || result.payload === null) return null;
      return normalizeOrderRecord(result.payload);
    },

    async listOrders(input: {
      readonly page: number;
      readonly limit: number;
    }): Promise<readonly ShipMonkOrderRecord[]> {
      if (
        !Number.isSafeInteger(input.page) ||
        input.page < 1 ||
        !Number.isSafeInteger(input.limit) ||
        input.limit < 1
      ) {
        throw new ShipMonkTransportError({
          code: "SHIPMONK_INVALID_PAGINATION",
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
        pathAndQuery: `/v1/orders?${query.toString()}`,
      });
      const rawOrders = extractOrdersArray(result.payload);
      if (rawOrders === null) {
        throw new ShipMonkTransportError({
          code: "SHIPMONK_MALFORMED_RESPONSE",
          status: result.status,
          retryable: true,
          submissionAttempted: true,
          mayHaveSucceeded: false,
          responseBodyRead: true,
        });
      }
      return rawOrders
        .map((entry) => normalizeOrderRecord(entry))
        .filter((entry): entry is ShipMonkOrderRecord => entry !== null);
    },
  };
}
