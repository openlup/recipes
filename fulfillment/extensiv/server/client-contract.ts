import {
  createHardenedFetch,
  createOAuth2TokenManager,
  HardenedFetchError,
  OAuth2TokenError,
  type OAuth2TokenCache,
} from "@openlup/platform/adapter-kit";

export type ExtensivFetchLike = typeof fetch;

export const EXTENSIV_ORIGIN = "https://secure-wms.com" as const;
export const EXTENSIV_TOKEN_URL = `${EXTENSIV_ORIGIN}/AuthServer/api/Token` as const;

export type ExtensivAuthConfig =
  | {
      readonly kind: "oauth2";
      readonly clientId: string;
      readonly clientSecret: string;
      readonly tplGuid: string;
      readonly userLoginId: string;
      readonly cache?: OAuth2TokenCache;
      readonly clock?: () => number;
    }
  | {
      readonly kind: "bearer";
      readonly token: string | (() => string | Promise<string>);
    };

export interface ExtensivCreateOrderPayload {
  readonly customerIdentifier: { readonly id: number };
  readonly facilityIdentifier: { readonly id: number };
  readonly referenceNum: string;
  readonly poNum?: string;
  readonly routingInfo?: {
    readonly carrier?: string;
    readonly mode?: string;
  };
  readonly shipTo: {
    readonly name: string;
    readonly address1: string;
    readonly address2?: string;
    readonly city: string;
    readonly state?: string;
    readonly zip: string;
    readonly country: string;
    readonly emailAddress?: string;
    readonly phoneNumber?: string;
  };
  readonly orderItems: readonly {
    readonly itemIdentifier: { readonly sku: string };
    readonly qty: number;
  }[];
}

export interface ExtensivOrderRecord {
  readonly orderId: number;
  readonly referenceNum?: string | undefined;
  readonly poNum?: string | undefined;
  readonly status: string;
  readonly shipmentStatus?: string | undefined;
  readonly trackingNumber?: string | undefined;
  readonly carrier?: string | undefined;
  readonly mode?: string | undefined;
  readonly trackingUrl?: string | undefined;
  readonly creationDate?: string | undefined;
  readonly lastModifiedDate?: string | undefined;
}

export interface ExtensivClient {
  readonly customerId: number;
  readonly facilityId: number;
  createOrder(payload: ExtensivCreateOrderPayload): Promise<ExtensivOrderRecord | null>;
  cancelOrder(orderId: string): Promise<{ readonly cancelled: true; readonly orderId: string }>;
  getOrder(orderId: string): Promise<ExtensivOrderRecord | null>;
  listOrders(input: {
    readonly page: number;
    readonly limit: number;
  }): Promise<readonly ExtensivOrderRecord[]>;
}

export interface ExtensivHttpClientOptions {
  readonly customerId: number;
  readonly facilityId: number;
  readonly auth: ExtensivAuthConfig;
  readonly fetchImpl: ExtensivFetchLike;
  readonly timeoutMs?: number;
  readonly maxBodyBytes?: number;
}

export class ExtensivTransportError extends Error {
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
    this.name = "ExtensivTransportError";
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
const SAFE_ORDER_ID_REGEX = /^[0-9]{1,20}$/u;

export function assertSafeExtensivOrderId(orderId: string): string {
  if (typeof orderId !== "string" || !SAFE_ORDER_ID_REGEX.test(orderId)) {
    throw new ExtensivTransportError({
      code: "EXTENSIV_INVALID_ORDER_ID",
      status: null,
      retryable: false,
      submissionAttempted: false,
      mayHaveSucceeded: false,
      responseBodyRead: false,
    });
  }
  return orderId;
}

function assertPositiveInt(value: number, code: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw new ExtensivTransportError({
      code,
      status: null,
      retryable: false,
      submissionAttempted: false,
      mayHaveSucceeded: false,
      responseBodyRead: false,
    });
  }
  return value;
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

function mapNumericStatusCode(code: number): string {
  switch (code) {
    case 0:
      return "Open";
    case 1:
      return "Complete";
    case 2:
      return "Closed";
    case 3:
      return "Cancelled";
    default:
      return `Status_${code}`;
  }
}

function normalizeOrderRecord(raw: unknown): ExtensivOrderRecord | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const readOnly =
    obj["readOnly"] && typeof obj["readOnly"] === "object"
      ? (obj["readOnly"] as Record<string, unknown>)
      : obj;
  const routingInfo =
    obj["routingInfo"] && typeof obj["routingInfo"] === "object"
      ? (obj["routingInfo"] as Record<string, unknown>)
      : null;

  const rawId = readOnly["orderId"] ?? obj["orderId"] ?? obj["id"];
  const orderId =
    typeof rawId === "number" && Number.isSafeInteger(rawId) && rawId > 0
      ? rawId
      : typeof rawId === "string" && SAFE_ORDER_ID_REGEX.test(rawId)
        ? Number(rawId)
        : null;
  if (orderId === null) return null;

  const rawStatus = readOnly["status"] ?? obj["status"];
  const status =
    typeof rawStatus === "string" && rawStatus.trim()
      ? rawStatus.trim()
      : typeof rawStatus === "number" && Number.isSafeInteger(rawStatus)
        ? mapNumericStatusCode(rawStatus)
        : "";
  if (!status) return null;

  return {
    orderId,
    referenceNum: typeof obj["referenceNum"] === "string" ? obj["referenceNum"].trim() : undefined,
    poNum: typeof obj["poNum"] === "string" ? obj["poNum"].trim() : undefined,
    status,
    shipmentStatus:
      typeof obj["shipmentStatus"] === "string"
        ? obj["shipmentStatus"].trim()
        : typeof readOnly["shipmentStatus"] === "string"
          ? readOnly["shipmentStatus"].trim()
          : undefined,
    trackingNumber:
      typeof routingInfo?.["trackingNumber"] === "string"
        ? routingInfo["trackingNumber"]
        : typeof obj["trackingNumber"] === "string"
          ? obj["trackingNumber"]
          : undefined,
    carrier: typeof routingInfo?.["carrier"] === "string" ? routingInfo["carrier"] : undefined,
    mode: typeof routingInfo?.["mode"] === "string" ? routingInfo["mode"] : undefined,
    trackingUrl: typeof routingInfo?.["trackingUrl"] === "string" ? routingInfo["trackingUrl"] : undefined,
    creationDate:
      typeof readOnly["creationDate"] === "string"
        ? readOnly["creationDate"]
        : typeof obj["creationDate"] === "string"
          ? obj["creationDate"]
          : undefined,
    lastModifiedDate:
      typeof readOnly["lastModifiedDate"] === "string"
        ? readOnly["lastModifiedDate"]
        : typeof obj["lastModifiedDate"] === "string"
          ? obj["lastModifiedDate"]
          : undefined,
  };
}

function extractOrdersArray(payload: unknown): readonly unknown[] | null {
  if (Array.isArray(payload)) return payload;
  if (payload && typeof payload === "object") {
    const obj = payload as Record<string, unknown>;
    if (Array.isArray(obj["resourceList"])) return obj["resourceList"];
    const embedded = obj["_embedded"];
    if (embedded && typeof embedded === "object") {
      const embObj = embedded as Record<string, unknown>;
      for (const val of Object.values(embObj)) {
        if (Array.isArray(val)) return val;
      }
    }
  }
  return null;
}

/**
 * Zero-SDK Extensiv 3PL Central REST client built on `@openlup/platform/adapter-kit`'s
 * `createHardenedFetch` and `createOAuth2TokenManager` targeting `https://secure-wms.com`.
 */
export function createExtensivHttpClient(options: ExtensivHttpClientOptions): ExtensivClient {
  const customerId = assertPositiveInt(options.customerId, "EXTENSIV_INVALID_CUSTOMER_ID");
  const facilityId = assertPositiveInt(options.facilityId, "EXTENSIV_INVALID_FACILITY_ID");
  const timeoutMs =
    options.timeoutMs !== undefined && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? options.timeoutMs
      : DEFAULT_TIMEOUT_MS;
  const maxBodyBytes =
    options.maxBodyBytes !== undefined && Number.isFinite(options.maxBodyBytes) && options.maxBodyBytes > 0
      ? options.maxBodyBytes
      : DEFAULT_MAX_BODY_BYTES;

  const hardened = createHardenedFetch({
    allowedOrigins: [EXTENSIV_ORIGIN],
    fetchImpl: options.fetchImpl,
    timeoutMs,
    maxResponseBytes: maxBodyBytes,
    defaultHeaders: { accept: "application/hal+json, application/json" },
  });

  const tokenManager =
    options.auth.kind === "oauth2"
      ? createOAuth2TokenManager({
          tokenUrl: EXTENSIV_TOKEN_URL,
          grant: {
            type: "client_credentials",
            clientId: options.auth.clientId,
            clientSecret: options.auth.clientSecret,
          },
          fetchImpl: options.fetchImpl,
          authMethod: "basic",
          contentType: "json",
          extraBodyParams: {
            tpl: options.auth.tplGuid,
            user_login_id: options.auth.userLoginId,
          },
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
          throw new ExtensivTransportError({
            code: "EXTENSIV_TRANSPORT_BEFORE_SUBMISSION",
            status: null,
            retryable: true,
            submissionAttempted: false,
            mayHaveSucceeded: false,
            responseBodyRead: false,
          });
        }
        if (error instanceof OAuth2TokenError) {
          throw new ExtensivTransportError({
            code: `EXTENSIV_OAUTH_${error.kind.toUpperCase()}`,
            status: error.status ?? null,
            retryable: error.kind === "rate_limited" || error.kind === "provider_unavailable" || error.kind === "timeout",
            submissionAttempted: false,
            mayHaveSucceeded: false,
            responseBodyRead: false,
          });
        }
        throw new ExtensivTransportError({
          code: "EXTENSIV_CREDENTIALS_UNAVAILABLE",
          status: null,
          retryable: true,
          submissionAttempted: false,
          mayHaveSucceeded: false,
          responseBodyRead: false,
        });
      }
    }

    const auth = options.auth as Extract<ExtensivAuthConfig, { kind: "bearer" }>;
    let rawToken: unknown;
    try {
      rawToken = typeof auth.token === "function" ? await auth.token() : auth.token;
    } catch (error) {
      if (isBeforeSubmissionError(error)) {
        throw new ExtensivTransportError({
          code: "EXTENSIV_TRANSPORT_BEFORE_SUBMISSION",
          status: null,
          retryable: true,
          submissionAttempted: false,
          mayHaveSucceeded: false,
          responseBodyRead: false,
        });
      }
      throw new ExtensivTransportError({
        code: "EXTENSIV_CREDENTIALS_UNAVAILABLE",
        status: null,
        retryable: true,
        submissionAttempted: false,
        mayHaveSucceeded: false,
        responseBodyRead: false,
      });
    }
    if (typeof rawToken !== "string" || !rawToken.trim() || /[\r\n\p{Cc}\p{Cf}]/u.test(rawToken)) {
      throw new ExtensivTransportError({
        code: "EXTENSIV_TOKEN_INVALID",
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
    const url = new URL(params.pathAndQuery, EXTENSIV_ORIGIN);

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
      if (error instanceof ExtensivTransportError) throw error;
      if (isBeforeSubmissionError(error)) {
        throw new ExtensivTransportError({
          code: "EXTENSIV_TRANSPORT_BEFORE_SUBMISSION",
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
          throw new ExtensivTransportError({
            code: `EXTENSIV_HTTP_${status}`,
            status,
            retryable: uncertain,
            submissionAttempted: true,
            mayHaveSucceeded: isMutating && uncertain,
            responseBodyRead: false,
          });
        }
        if (error.kind === "timeout") {
          throw new ExtensivTransportError({
            code: "EXTENSIV_TIMEOUT",
            status: null,
            retryable: true,
            submissionAttempted: true,
            mayHaveSucceeded: isMutating,
            responseBodyRead: false,
          });
        }
        if (error.kind === "body_too_large") {
          throw new ExtensivTransportError({
            code: "EXTENSIV_RESPONSE_TOO_LARGE",
            status: error.status ?? null,
            retryable: false,
            submissionAttempted: true,
            mayHaveSucceeded: isMutating,
            responseBodyRead: false,
          });
        }
        if (error.kind === "malformed_json") {
          throw new ExtensivTransportError({
            code: "EXTENSIV_INVALID_JSON",
            status: error.status ?? null,
            retryable: isMutating,
            submissionAttempted: true,
            mayHaveSucceeded: isMutating,
            responseBodyRead: true,
          });
        }
      }
      throw new ExtensivTransportError({
        code: "EXTENSIV_TRANSPORT_ERROR",
        status: null,
        retryable: true,
        submissionAttempted: true,
        mayHaveSucceeded: isMutating,
        responseBodyRead: false,
      });
    }
  }

  return {
    customerId,
    facilityId,

    async createOrder(payload: ExtensivCreateOrderPayload): Promise<ExtensivOrderRecord | null> {
      const scopedPayload: ExtensivCreateOrderPayload = {
        ...payload,
        customerIdentifier: { id: customerId },
        facilityIdentifier: { id: facilityId },
      };
      const result = await requestJson({ method: "POST", pathAndQuery: "/orders", body: scopedPayload });
      const normalized = normalizeOrderRecord(result.payload);
      if (!normalized) {
        throw new ExtensivTransportError({
          code: "EXTENSIV_MALFORMED_RESPONSE",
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
      const safeId = assertSafeExtensivOrderId(orderId);
      await requestJson({
        method: "POST",
        pathAndQuery: `/orders/${encodeURIComponent(safeId)}/canceler`,
        body: { reason: "merchant_requested" },
      });
      return { cancelled: true, orderId: safeId };
    },

    async getOrder(orderId: string): Promise<ExtensivOrderRecord | null> {
      const safeId = assertSafeExtensivOrderId(orderId);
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
    }): Promise<readonly ExtensivOrderRecord[]> {
      if (
        !Number.isSafeInteger(input.page) ||
        input.page < 1 ||
        !Number.isSafeInteger(input.limit) ||
        input.limit < 1
      ) {
        throw new ExtensivTransportError({
          code: "EXTENSIV_INVALID_PAGINATION",
          status: null,
          retryable: false,
          submissionAttempted: false,
          mayHaveSucceeded: false,
          responseBodyRead: false,
        });
      }
      const query = new URLSearchParams({
        pgnum: String(input.page),
        pgsiz: String(input.limit),
        rql: `customerId==${customerId};facilityId==${facilityId}`,
      });
      const result = await requestJson({
        method: "GET",
        pathAndQuery: `/orders?${query.toString()}`,
      });
      const rawOrders = extractOrdersArray(result.payload);
      if (rawOrders === null) {
        throw new ExtensivTransportError({
          code: "EXTENSIV_MALFORMED_RESPONSE",
          status: result.status,
          retryable: true,
          submissionAttempted: true,
          mayHaveSucceeded: false,
          responseBodyRead: true,
        });
      }
      return rawOrders
        .map((entry) => normalizeOrderRecord(entry))
        .filter((entry): entry is ExtensivOrderRecord => entry !== null);
    },
  };
}
