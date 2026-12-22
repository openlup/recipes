import {
  createHardenedFetch,
  HardenedFetchError,
  sanitizeDiagnosticCode,
} from "@openlup/platform/adapter-kit";

export type ShipHeroFetchLike = typeof fetch;

export type ShipHeroTokenSupplier = string | (() => string | Promise<string>);

export const SHIPHERO_ORIGIN = "https://public-api.shiphero.com" as const;
export const SHIPHERO_GRAPHQL_URL = `${SHIPHERO_ORIGIN}/graphql` as const;

export interface ShipHeroShippingAddress {
  readonly first_name: string;
  readonly last_name: string;
  readonly address1: string;
  readonly address2?: string;
  readonly city: string;
  readonly state?: string;
  readonly zip: string;
  readonly country: string;
  readonly email?: string;
  readonly phone?: string;
}

export interface ShipHeroLineItemInput {
  readonly sku: string;
  readonly partner_line_item_id: string;
  readonly quantity: number;
  readonly price: string;
}

export interface ShipHeroCreateOrderInput {
  readonly order_number: string;
  readonly shop_name: string;
  readonly fulfillment_status: string;
  readonly order_date: string;
  readonly shipping_lines?: {
    readonly title: string;
    readonly price: string;
    readonly carrier?: string;
    readonly method?: string;
  };
  readonly shipping_address: ShipHeroShippingAddress;
  readonly line_items: readonly ShipHeroLineItemInput[];
}

export interface ShipHeroShipmentLabel {
  readonly tracking_number?: string | undefined;
  readonly carrier?: string | undefined;
  readonly shipping_method?: string | undefined;
  readonly tracking_url?: string | undefined;
}

export interface ShipHeroShipmentRecord {
  readonly id?: string | undefined;
  readonly status?: string | undefined;
  readonly created_date?: string | undefined;
  readonly shipping_labels?: readonly ShipHeroShipmentLabel[];
}

export interface ShipHeroOrderRecord {
  readonly id: string;
  readonly legacy_id?: number | null;
  readonly order_number?: string | undefined;
  readonly fulfillment_status: string;
  readonly order_date?: string | undefined;
  readonly updated_at?: string | undefined;
  readonly shipments?: readonly ShipHeroShipmentRecord[];
}

export interface ShipHeroClient {
  createOrder(input: ShipHeroCreateOrderInput): Promise<ShipHeroOrderRecord | null>;
  cancelOrder(orderId: string): Promise<{ readonly cancelled: true; readonly orderId: string }>;
  getOrder(orderId: string): Promise<ShipHeroOrderRecord | null>;
  getOrderByNumber(orderNumber: string): Promise<ShipHeroOrderRecord | null>;
  listOrders(input: {
    readonly page: number;
    readonly limit: number;
  }): Promise<readonly ShipHeroOrderRecord[]>;
}

export interface ShipHeroGraphQlClientOptions {
  readonly token: ShipHeroTokenSupplier;
  readonly fetchImpl: ShipHeroFetchLike;
  readonly timeoutMs?: number;
  readonly maxBodyBytes?: number;
}

export class ShipHeroTransportError extends Error {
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
    this.name = "ShipHeroTransportError";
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
const SAFE_ORDER_ID_REGEX = /^[A-Za-z0-9][A-Za-z0-9._:=/-]{0,127}$/u;

const ORDER_CREATE_MUTATION = `mutation OrderCreate($data: CreateOrderInput!) {
  order_create(data: $data) {
    request_id
    order {
      id
      legacy_id
      order_number
      fulfillment_status
      order_date
    }
  }
}`;

const ORDER_CANCEL_MUTATION = `mutation OrderCancel($data: CancelOrderInput!) {
  order_cancel(data: $data) {
    request_id
    order {
      id
      order_number
      fulfillment_status
    }
  }
}`;

const ORDER_QUERY = `query GetOrder($id: String!) {
  order(id: $id) {
    request_id
    data {
      id
      legacy_id
      order_number
      fulfillment_status
      order_date
      shipments {
        id
        status
        created_date
        shipping_labels {
          tracking_number
          carrier
          shipping_method
          tracking_url
        }
      }
    }
  }
}`;

const ORDERS_BY_NUMBER_QUERY = `query GetOrderByNumber($order_number: String!) {
  orders(order_number: $order_number) {
    request_id
    data(first: 5) {
      edges {
        node {
          id
          legacy_id
          order_number
          fulfillment_status
          order_date
          shipments {
            id
            status
            created_date
            shipping_labels {
              tracking_number
              carrier
              shipping_method
              tracking_url
            }
          }
        }
      }
    }
  }
}`;

const ORDERS_LIST_QUERY = `query ListOrders($first: Int!, $after: String) {
  orders {
    request_id
    data(first: $first, after: $after) {
      edges {
        node {
          id
          legacy_id
          order_number
          fulfillment_status
          order_date
          shipments {
            id
            status
            created_date
            shipping_labels {
              tracking_number
              carrier
              shipping_method
              tracking_url
            }
          }
        }
      }
    }
  }
}`;

export function assertSafeShipHeroOrderId(orderId: string): string {
  if (
    typeof orderId !== "string" ||
    orderId.length === 0 ||
    orderId.length > 128 ||
    /[\s\p{Cc}\p{Cf}]/u.test(orderId) ||
    orderId === "." ||
    orderId === ".." ||
    orderId.includes("\\") ||
    orderId.includes("..") ||
    !SAFE_ORDER_ID_REGEX.test(orderId)
  ) {
    throw new ShipHeroTransportError({
      code: "shiphero_invalid_order_id",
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

function normalizeLabel(raw: unknown): ShipHeroShipmentLabel | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const trackingNumber =
    typeof obj["tracking_number"] === "string" ? obj["tracking_number"] : undefined;
  const carrier = typeof obj["carrier"] === "string" ? obj["carrier"] : undefined;
  const shippingMethod =
    typeof obj["shipping_method"] === "string" ? obj["shipping_method"] : undefined;
  const trackingUrl = typeof obj["tracking_url"] === "string" ? obj["tracking_url"] : undefined;
  if (trackingNumber === undefined && carrier === undefined && trackingUrl === undefined) {
    return null;
  }
  return {
    tracking_number: trackingNumber,
    carrier,
    shipping_method: shippingMethod,
    tracking_url: trackingUrl,
  };
}

function normalizeShipment(raw: unknown): ShipHeroShipmentRecord | null {
  if (!raw || typeof raw !== "object") return null;
  const s = raw as Record<string, unknown>;
  const labels = Array.isArray(s["shipping_labels"])
    ? s["shipping_labels"]
        .map((l) => normalizeLabel(l))
        .filter((l): l is ShipHeroShipmentLabel => l !== null)
    : [];
  return {
    id: typeof s["id"] === "string" ? s["id"] : undefined,
    status: typeof s["status"] === "string" ? s["status"] : undefined,
    created_date: typeof s["created_date"] === "string" ? s["created_date"] : undefined,
    shipping_labels: labels,
  };
}

function normalizeOrderRecord(raw: unknown): ShipHeroOrderRecord | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const id = typeof obj["id"] === "string" ? obj["id"].trim() : "";
  const status = typeof obj["fulfillment_status"] === "string" ? obj["fulfillment_status"].trim() : "";
  if (!id || !status) return null;

  const shipments = Array.isArray(obj["shipments"])
    ? obj["shipments"]
        .map((entry) => normalizeShipment(entry))
        .filter((entry): entry is ShipHeroShipmentRecord => entry !== null)
    : [];

  return {
    id,
    legacy_id:
      typeof obj["legacy_id"] === "number" && Number.isSafeInteger(obj["legacy_id"])
        ? obj["legacy_id"]
        : null,
    order_number: typeof obj["order_number"] === "string" ? obj["order_number"].trim() : undefined,
    fulfillment_status: status,
    order_date: typeof obj["order_date"] === "string" ? obj["order_date"] : undefined,
    updated_at: typeof obj["updated_at"] === "string" ? obj["updated_at"] : undefined,
    shipments,
  };
}

function extractGraphQlErrorCode(errors: readonly unknown[]): {
  readonly code: string;
  readonly retryable: boolean;
} {
  const first = errors[0];
  if (first && typeof first === "object") {
    const obj = first as Record<string, unknown>;
    const numericCode = typeof obj["code"] === "number" ? obj["code"] : null;
    if (numericCode === 30) {
      return { code: "SHIPHERO_GRAPHQL_RATE_LIMITED", retryable: true };
    }
    if (numericCode !== null) {
      return {
        code: sanitizeDiagnosticCode(`SHIPHERO_GRAPHQL_CODE_${numericCode}`, "SHIPHERO_GRAPHQL_ERROR"),
        retryable: numericCode >= 500,
      };
    }
    const extensions =
      obj["extensions"] && typeof obj["extensions"] === "object"
        ? (obj["extensions"] as Record<string, unknown>)
        : null;
    if (extensions && typeof extensions["code"] === "string") {
      const normalizedExt = extensions["code"].trim().toUpperCase().replace(/[^A-Z0-9_]+/gu, "_");
      const extCode = sanitizeDiagnosticCode(
        `SHIPHERO_GRAPHQL_${normalizedExt}`,
        "SHIPHERO_GRAPHQL_ERROR",
      );
      return { code: extCode, retryable: extCode.includes("UNAVAILABLE") || extCode.includes("THROTTLE") };
    }
  }
  return { code: "SHIPHERO_GRAPHQL_ERROR", retryable: false };
}

/**
 * Zero-SDK ShipHero Public GraphQL API client built on `@openlup/platform/adapter-kit`'s
 * `createHardenedFetch` with pinned origin, bounded responses, and strict error classification.
 */
export function createShipHeroGraphQlClient(options: ShipHeroGraphQlClientOptions): ShipHeroClient {
  const hardened = createHardenedFetch({
    allowedOrigins: [SHIPHERO_ORIGIN],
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

  async function resolveToken(): Promise<string> {
    let rawToken: unknown;
    try {
      rawToken = typeof options.token === "function" ? await options.token() : options.token;
    } catch (error) {
      if (error instanceof ShipHeroTransportError) throw error;
      const before = isBeforeSubmissionError(error);
      throw new ShipHeroTransportError({
        code: before ? "SHIPHERO_TRANSPORT_BEFORE_SUBMISSION" : "SHIPHERO_CREDENTIALS_UNAVAILABLE",
        status: null,
        retryable: true,
        submissionAttempted: false,
        mayHaveSucceeded: false,
        responseBodyRead: false,
      });
    }
    if (typeof rawToken !== "string" || !rawToken.trim() || /[\r\n\p{Cc}\p{Cf}]/u.test(rawToken)) {
      throw new ShipHeroTransportError({
        code: "SHIPHERO_TOKEN_INVALID",
        status: null,
        retryable: false,
        submissionAttempted: false,
        mayHaveSucceeded: false,
        responseBodyRead: false,
      });
    }
    return rawToken.trim();
  }

  async function executeGraphQl<TData>(params: {
    readonly query: string;
    readonly variables: Record<string, unknown>;
    readonly isMutation: boolean;
  }): Promise<TData> {
    const bearer = await resolveToken();
    try {
      const response = await hardened.fetchJson<{
        readonly data?: TData | null;
        readonly errors?: readonly unknown[];
      }>(SHIPHERO_GRAPHQL_URL, {
        method: "POST",
        headers: {
          authorization: `Bearer ${bearer}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          query: params.query,
          variables: params.variables,
        }),
      });

      const payload = response.data;
      if (!payload || typeof payload !== "object") {
        throw new ShipHeroTransportError({
          code: "shiphero_malformed_response",
          status: response.status,
          retryable: params.isMutation,
          submissionAttempted: true,
          mayHaveSucceeded: params.isMutation,
          responseBodyRead: true,
        });
      }

      if (Array.isArray(payload.errors) && payload.errors.length > 0) {
        const classified = extractGraphQlErrorCode(payload.errors);
        throw new ShipHeroTransportError({
          code: classified.code,
          status: response.status,
          retryable: classified.retryable,
          submissionAttempted: true,
          mayHaveSucceeded: params.isMutation && classified.retryable,
          responseBodyRead: true,
        });
      }

      if (payload.data === undefined || payload.data === null) {
        throw new ShipHeroTransportError({
          code: "shiphero_malformed_response",
          status: response.status,
          retryable: params.isMutation,
          submissionAttempted: true,
          mayHaveSucceeded: params.isMutation,
          responseBodyRead: true,
        });
      }
      return payload.data;
    } catch (error) {
      if (error instanceof ShipHeroTransportError) {
        throw error;
      }
      if (isBeforeSubmissionError(error)) {
        throw new ShipHeroTransportError({
          code: "SHIPHERO_TRANSPORT_BEFORE_SUBMISSION",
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
          const uncertain = status === 408 || status === 409 || status === 429 || status >= 500;
          throw new ShipHeroTransportError({
            code: `SHIPHERO_HTTP_${status}`,
            status,
            retryable: uncertain,
            submissionAttempted: true,
            mayHaveSucceeded: params.isMutation && uncertain,
            responseBodyRead: false,
          });
        }
        if (error.kind === "timeout") {
          throw new ShipHeroTransportError({
            code: "SHIPHERO_TIMEOUT",
            status: null,
            retryable: true,
            submissionAttempted: true,
            mayHaveSucceeded: params.isMutation,
            responseBodyRead: false,
          });
        }
        if (error.kind === "body_too_large") {
          throw new ShipHeroTransportError({
            code: "SHIPHERO_RESPONSE_TOO_LARGE",
            status: error.status ?? null,
            retryable: false,
            submissionAttempted: true,
            mayHaveSucceeded: params.isMutation,
            responseBodyRead: false,
          });
        }
        if (error.kind === "malformed_json") {
          throw new ShipHeroTransportError({
            code: "SHIPHERO_INVALID_JSON",
            status: error.status ?? null,
            retryable: params.isMutation,
            submissionAttempted: true,
            mayHaveSucceeded: params.isMutation,
            responseBodyRead: true,
          });
        }
        if (error.kind === "origin_rejected") {
          throw new ShipHeroTransportError({
            code: "SHIPHERO_ORIGIN_MISMATCH",
            status: null,
            retryable: false,
            submissionAttempted: false,
            mayHaveSucceeded: false,
            responseBodyRead: false,
          });
        }
      }
      throw new ShipHeroTransportError({
        code: "SHIPHERO_TRANSPORT_ERROR",
        status: null,
        retryable: true,
        submissionAttempted: true,
        mayHaveSucceeded: params.isMutation,
        responseBodyRead: false,
      });
    }
  }

  return {
    async createOrder(input: ShipHeroCreateOrderInput): Promise<ShipHeroOrderRecord | null> {
      const data = await executeGraphQl<{
        readonly order_create?: { readonly order?: unknown } | null;
      }>({
        query: ORDER_CREATE_MUTATION,
        variables: { data: input },
        isMutation: true,
      });
      const normalized = normalizeOrderRecord(data.order_create?.order);
      if (!normalized) {
        throw new ShipHeroTransportError({
          code: "shiphero_malformed_response",
          status: 200,
          retryable: true,
          submissionAttempted: true,
          mayHaveSucceeded: true,
          responseBodyRead: true,
        });
      }
      return normalized;
    },

    async cancelOrder(orderId: string): Promise<{ readonly cancelled: true; readonly orderId: string }> {
      const safeId = assertSafeShipHeroOrderId(orderId);
      await executeGraphQl<{
        readonly order_cancel?: { readonly order?: unknown } | null;
      }>({
        query: ORDER_CANCEL_MUTATION,
        variables: { data: { order_id: safeId } },
        isMutation: true,
      });
      return { cancelled: true, orderId: safeId };
    },

    async getOrder(orderId: string): Promise<ShipHeroOrderRecord | null> {
      const safeId = assertSafeShipHeroOrderId(orderId);
      const data = await executeGraphQl<{
        readonly order?: { readonly data?: unknown } | null;
      }>({
        query: ORDER_QUERY,
        variables: { id: safeId },
        isMutation: false,
      });
      if (!data.order?.data) return null;
      return normalizeOrderRecord(data.order.data);
    },

    async getOrderByNumber(orderNumber: string): Promise<ShipHeroOrderRecord | null> {
      const safeNum = assertSafeShipHeroOrderId(orderNumber);
      const data = await executeGraphQl<{
        readonly orders?: {
          readonly data?: { readonly edges?: readonly { readonly node?: unknown }[] } | null;
        } | null;
      }>({
        query: ORDERS_BY_NUMBER_QUERY,
        variables: { order_number: safeNum },
        isMutation: false,
      });
      const edges = data.orders?.data?.edges ?? [];
      for (const edge of edges) {
        const normalized = normalizeOrderRecord(edge?.node);
        if (normalized && normalized.order_number === safeNum) {
          return normalized;
        }
      }
      return null;
    },

    async listOrders(input: {
      readonly page: number;
      readonly limit: number;
    }): Promise<readonly ShipHeroOrderRecord[]> {
      if (
        !Number.isSafeInteger(input.page) ||
        input.page < 0 ||
        !Number.isSafeInteger(input.limit) ||
        input.limit < 1
      ) {
        throw new ShipHeroTransportError({
          code: "shiphero_invalid_pagination",
          status: null,
          retryable: false,
          submissionAttempted: false,
          mayHaveSucceeded: false,
          responseBodyRead: false,
        });
      }
      const after = input.page > 0 ? Buffer.from(`page:${input.page}`, "utf8").toString("base64") : null;
      const data = await executeGraphQl<{
        readonly orders?: {
          readonly data?: { readonly edges?: readonly { readonly node?: unknown }[] } | null;
        } | null;
      }>({
        query: ORDERS_LIST_QUERY,
        variables: { first: input.limit, after },
        isMutation: false,
      });
      const edges = data.orders?.data?.edges;
      if (!Array.isArray(edges)) {
        throw new ShipHeroTransportError({
          code: "shiphero_malformed_response",
          status: 200,
          retryable: true,
          submissionAttempted: true,
          mayHaveSucceeded: false,
          responseBodyRead: true,
        });
      }
      return edges
        .map((edge) => normalizeOrderRecord(edge?.node))
        .filter((entry): entry is ShipHeroOrderRecord => entry !== null);
    },
  };
}
