import {
  createHardenedFetch,
  createOAuth2TokenManager,
  HardenedFetchError,
  OAuth2TokenError,
  type OAuth2TokenCache,
  type OAuth2TokenManager,
} from "@openlup/platform/adapter-kit";

export type ZohoBooksDataCenter = "us" | "eu" | "uk" | "in" | "au";
export type ZohoBooksResourceKind = "journals" | "invoices" | "creditnotes";

export interface ZohoBooksRegionOrigins {
  readonly apiOrigin: string;
  readonly accountsOrigin: string;
}

export const ZOHO_BOOKS_DATA_CENTERS: Readonly<Record<ZohoBooksDataCenter, ZohoBooksRegionOrigins>> =
  Object.freeze({
    us: Object.freeze({
      apiOrigin: "https://www.zohoapis.com",
      accountsOrigin: "https://accounts.zoho.com",
    }),
    eu: Object.freeze({
      apiOrigin: "https://www.zohoapis.eu",
      accountsOrigin: "https://accounts.zoho.eu",
    }),
    uk: Object.freeze({
      apiOrigin: "https://www.zohoapis.uk",
      accountsOrigin: "https://accounts.zoho.uk",
    }),
    in: Object.freeze({
      apiOrigin: "https://www.zohoapis.in",
      accountsOrigin: "https://accounts.zoho.in",
    }),
    au: Object.freeze({
      apiOrigin: "https://www.zohoapis.com.au",
      accountsOrigin: "https://accounts.zoho.com.au",
    }),
  });

export const ZOHO_BOOKS_EGRESS_ORIGINS: readonly string[] = Object.freeze(
  Object.values(ZOHO_BOOKS_DATA_CENTERS).flatMap((dc) => [dc.apiOrigin, dc.accountsOrigin]),
);

const ORGANIZATION_ID_PATTERN = /^[0-9]{1,32}$/u;
const CONTROL_CHAR_PATTERN = /[\p{Cc}\p{Cf}]/u;

export interface ZohoBooksJournalLinePayload {
  readonly account_id: string;
  readonly debit_or_credit: "debit" | "credit";
  readonly amount: string;
  readonly description?: string;
  readonly tax_id?: string;
}

export interface ZohoBooksJournalPayload {
  readonly journal_date: string;
  readonly reference_number: string;
  readonly notes: string;
  readonly currency_code: string;
  readonly line_items: readonly ZohoBooksJournalLinePayload[];
}

export interface ZohoBooksDocumentLinePayload {
  readonly account_id: string;
  readonly rate: string;
  readonly quantity: number;
  readonly description?: string;
  readonly tax_id?: string;
}

export interface ZohoBooksDocumentPayload {
  readonly customer_id: string;
  readonly date: string;
  readonly reference_number: string;
  readonly notes: string;
  readonly currency_code: string;
  readonly line_items: readonly ZohoBooksDocumentLinePayload[];
}

export type ZohoBooksResourcePayload = ZohoBooksJournalPayload | ZohoBooksDocumentPayload;

export interface ZohoBooksRecordRef {
  readonly id: string;
  readonly referenceNumber: string;
  readonly resourceKind: ZohoBooksResourceKind;
}

export interface ZohoBooksClient {
  createResource(
    resourceKind: ZohoBooksResourceKind,
    referenceNumber: string,
    payload: ZohoBooksResourcePayload,
    signal?: AbortSignal,
  ): Promise<ZohoBooksRecordRef>;
  findResourceByReferenceNumber(
    referenceNumber: string,
    resourceKinds?: readonly ZohoBooksResourceKind[],
    signal?: AbortSignal,
  ): Promise<ZohoBooksRecordRef | null>;
}

export type ZohoBooksClientErrorKind =
  | "config_error"
  | "invalid_request"
  | "auth_failed"
  | "provider_rejected"
  | "ambiguous_conflict"
  | "rate_limited"
  | "provider_unavailable"
  | "timeout"
  | "transport_error";

export class ZohoBooksClientError extends Error {
  readonly kind: ZohoBooksClientErrorKind;
  readonly diagnosticCode: string;
  readonly status?: number;
  readonly retryAfterSeconds?: number;

  constructor(
    kind: ZohoBooksClientErrorKind,
    diagnosticCode: string,
    options?: { readonly status?: number; readonly retryAfterSeconds?: number },
  ) {
    super(`zoho_books:${kind}:${diagnosticCode}`);
    this.name = kind === "timeout" ? "AbortError" : "ZohoBooksClientError";
    this.kind = kind;
    this.diagnosticCode = diagnosticCode;
    if (options?.status !== undefined) this.status = options.status;
    if (options?.retryAfterSeconds !== undefined) {
      this.retryAfterSeconds = options.retryAfterSeconds;
    }
  }
}

export interface ZohoBooksHttpClientOptions {
  readonly organizationId: string;
  readonly clientId: string;
  readonly clientSecret: string;
  readonly refreshToken: string;
  readonly fetchImpl: typeof fetch;
  readonly dataCenter?: ZohoBooksDataCenter;
  readonly scope?: string;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
  readonly clock?: () => number;
  readonly tokenCache?: OAuth2TokenCache;
}

/**
 * Strictly validates Zoho Books `organizationId` as 1-32 ASCII digits.
 */
export function assertSafeZohoOrganizationId(organizationId: string): string {
  if (typeof organizationId !== "string" || !ORGANIZATION_ID_PATTERN.test(organizationId)) {
    throw new ZohoBooksClientError("config_error", "ZOHO_BOOKS_INVALID_ORG_ID");
  }
  return organizationId;
}

/**
 * Resolves the pinned API and OAuth2 accounts origins for a Zoho Books data center.
 */
export function resolvePinnedZohoOrigins(
  dataCenter: ZohoBooksDataCenter = "us",
): ZohoBooksRegionOrigins {
  if (!Object.hasOwn(ZOHO_BOOKS_DATA_CENTERS, dataCenter)) {
    throw new ZohoBooksClientError("config_error", "ZOHO_BOOKS_UNSUPPORTED_DATA_CENTER");
  }
  return ZOHO_BOOKS_DATA_CENTERS[dataCenter];
}

/**
 * Resolves the OAuth2 token URL for a Zoho Books data center.
 */
export function resolveZohoTokenUrl(dataCenter: ZohoBooksDataCenter = "us"): string {
  const { accountsOrigin } = resolvePinnedZohoOrigins(dataCenter);
  return `${accountsOrigin}/oauth/v2/token`;
}

/**
 * Validates that a `reference_number` / `exportKey` is non-blank, bounded, and free of control characters.
 */
export function assertSafeZohoReferenceNumber(referenceNumber: string): string {
  if (
    typeof referenceNumber !== "string" ||
    referenceNumber.trim().length === 0 ||
    referenceNumber.length > 160 ||
    CONTROL_CHAR_PATTERN.test(referenceNumber)
  ) {
    throw new ZohoBooksClientError("invalid_request", "ZOHO_BOOKS_INVALID_REFERENCE");
  }
  return referenceNumber;
}

function mapOAuth2Error(error: OAuth2TokenError): ZohoBooksClientError {
  switch (error.kind) {
    case "config_error":
    case "auth_failed":
      return new ZohoBooksClientError("auth_failed", "ZOHO_BOOKS_OAUTH_AUTH_FAILED", {
        ...(error.status !== undefined ? { status: error.status } : {}),
      });
    case "rate_limited":
      return new ZohoBooksClientError("rate_limited", "ZOHO_BOOKS_OAUTH_RATE_LIMITED", {
        ...(error.status !== undefined ? { status: error.status } : {}),
        ...(error.retryAfterSeconds !== undefined
          ? { retryAfterSeconds: error.retryAfterSeconds }
          : {}),
      });
    case "timeout":
      return new ZohoBooksClientError("timeout", "ZOHO_BOOKS_OAUTH_TIMEOUT");
    case "provider_unavailable":
    case "malformed_response":
      return new ZohoBooksClientError("provider_unavailable", "ZOHO_BOOKS_OAUTH_UNAVAILABLE", {
        ...(error.status !== undefined ? { status: error.status } : {}),
      });
  }
}

function mapHardenedFetchError(error: HardenedFetchError): ZohoBooksClientError {
  if (error.kind === "timeout") {
    return new ZohoBooksClientError("timeout", "ZOHO_BOOKS_TIMEOUT");
  }
  if (error.kind === "network_error") {
    return new ZohoBooksClientError("transport_error", "ZOHO_BOOKS_TRANSPORT_ERROR");
  }
  if (error.kind === "origin_rejected") {
    return new ZohoBooksClientError("config_error", "ZOHO_BOOKS_ORIGIN_REJECTED");
  }
  if (error.kind === "malformed_json" || error.kind === "body_too_large") {
    return new ZohoBooksClientError("provider_unavailable", "ZOHO_BOOKS_MALFORMED_RESPONSE", {
      ...(error.status !== undefined ? { status: error.status } : {}),
    });
  }
  const status = error.status;
  if (status === 401 || status === 403) {
    return new ZohoBooksClientError("auth_failed", "ZOHO_BOOKS_AUTH_FAILED", { status });
  }
  if (status === 408 || status === 409) {
    return new ZohoBooksClientError("ambiguous_conflict", "ZOHO_BOOKS_AMBIGUOUS_CONFLICT", {
      status,
    });
  }
  if (status === 429) {
    return new ZohoBooksClientError("rate_limited", "ZOHO_BOOKS_RATE_LIMITED", {
      status,
      ...(error.retryAfterSeconds !== undefined
        ? { retryAfterSeconds: error.retryAfterSeconds }
        : {}),
    });
  }
  if (status !== undefined && status >= 500) {
    return new ZohoBooksClientError("provider_unavailable", "ZOHO_BOOKS_PROVIDER_UNAVAILABLE", {
      status,
    });
  }
  return new ZohoBooksClientError("provider_rejected", "ZOHO_BOOKS_PROVIDER_REJECTED", {
    ...(status !== undefined ? { status } : {}),
  });
}

function extractStringId(raw: unknown): string | null {
  if (typeof raw === "string" && raw.trim().length > 0) return raw.trim();
  if (typeof raw === "number" && Number.isSafeInteger(raw) && raw > 0) return String(raw);
  return null;
}

function resourceEnvelopeMeta(resourceKind: ZohoBooksResourceKind): {
  readonly singularKey: string;
  readonly pluralKey: string;
  readonly idField: string;
} {
  switch (resourceKind) {
    case "journals":
      return { singularKey: "journal", pluralKey: "journals", idField: "journal_id" };
    case "invoices":
      return { singularKey: "invoice", pluralKey: "invoices", idField: "invoice_id" };
    case "creditnotes":
      return { singularKey: "creditnote", pluralKey: "creditnotes", idField: "creditnote_id" };
  }
}

function checkZohoEnvelopeError(data: Record<string, unknown>): ZohoBooksClientError | null {
  if (typeof data.code === "number" && data.code !== 0) {
    if (data.code === 57 || data.code === 14) {
      return new ZohoBooksClientError("auth_failed", "ZOHO_BOOKS_AUTH_FAILED");
    }
    return new ZohoBooksClientError("provider_rejected", "ZOHO_BOOKS_PROVIDER_REJECTED");
  }
  return null;
}

function parseZohoRecord(
  raw: unknown,
  resourceKind: ZohoBooksResourceKind,
  fallbackRef: string,
): ZohoBooksRecordRef | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const { idField } = resourceEnvelopeMeta(resourceKind);
  const id = extractStringId(obj[idField]) ?? extractStringId(obj.id);
  if (!id) return null;
  const referenceNumber =
    typeof obj.reference_number === "string" && obj.reference_number.trim().length > 0
      ? obj.reference_number
      : fallbackRef;
  return { id, referenceNumber, resourceKind };
}

/**
 * Zero-SDK Zoho Books REST API v3 HTTP client built on `createHardenedFetch`
 * and `createOAuth2TokenManager`, pinning regional Zoho origins, validating
 * `organization_id`, and authenticating with `Zoho-oauthtoken`.
 */
export function createZohoBooksHttpClient(options: ZohoBooksHttpClientOptions): ZohoBooksClient {
  const organizationId = assertSafeZohoOrganizationId(options.organizationId);
  const dataCenter: ZohoBooksDataCenter = options.dataCenter ?? "us";
  const { apiOrigin } = resolvePinnedZohoOrigins(dataCenter);
  const tokenUrl = resolveZohoTokenUrl(dataCenter);

  let tokenManager: OAuth2TokenManager;
  try {
    tokenManager = createOAuth2TokenManager({
      tokenUrl,
      grant: {
        type: "refresh_token",
        clientId: options.clientId,
        clientSecret: options.clientSecret,
        refreshToken: options.refreshToken,
        ...(options.scope ? { scope: options.scope } : {}),
      },
      fetchImpl: options.fetchImpl,
      authMethod: "body",
      contentType: "form",
      ...(options.clock ? { clock: options.clock } : {}),
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(options.maxResponseBytes !== undefined
        ? { maxResponseBytes: options.maxResponseBytes }
        : {}),
      ...(options.tokenCache ? { cache: options.tokenCache } : {}),
    });
  } catch (error) {
    if (error instanceof OAuth2TokenError) {
      throw new ZohoBooksClientError("config_error", "ZOHO_BOOKS_INVALID_OAUTH_CONFIG");
    }
    throw error;
  }

  const apiFetch = createHardenedFetch({
    allowedOrigins: [apiOrigin],
    fetchImpl: options.fetchImpl,
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.maxResponseBytes !== undefined
      ? { maxResponseBytes: options.maxResponseBytes }
      : {}),
    ...(options.clock ? { clock: options.clock } : {}),
  });

  async function acquireAccessToken(signal?: AbortSignal): Promise<string> {
    try {
      return await tokenManager.getAccessToken(signal);
    } catch (error) {
      if (error instanceof OAuth2TokenError) {
        throw mapOAuth2Error(error);
      }
      throw new ZohoBooksClientError("provider_unavailable", "ZOHO_BOOKS_OAUTH_UNAVAILABLE");
    }
  }

  async function requestApiJson(
    url: string,
    init: {
      readonly method: "GET" | "POST";
      readonly body?: string;
      readonly signal?: AbortSignal;
    },
  ): Promise<Record<string, unknown>> {
    const accessToken = await acquireAccessToken(init.signal);
    try {
      const response = await apiFetch.fetchJson<unknown>(url, {
        method: init.method,
        headers: {
          Accept: "application/json",
          ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}),
          Authorization: `Zoho-oauthtoken ${accessToken}`,
        },
        ...(init.body !== undefined ? { body: init.body } : {}),
        ...(init.signal !== undefined ? { signal: init.signal } : {}),
      });

      const data = response.data;
      if (!data || typeof data !== "object" || Array.isArray(data)) {
        throw new ZohoBooksClientError("provider_unavailable", "ZOHO_BOOKS_MALFORMED_RESPONSE");
      }
      const root = data as Record<string, unknown>;
      const envError = checkZohoEnvelopeError(root);
      if (envError) throw envError;
      return root;
    } catch (error) {
      if (error instanceof ZohoBooksClientError) {
        throw error;
      }
      if (error instanceof HardenedFetchError) {
        if (error.kind === "http_error" && error.status === 401) {
          await tokenManager.invalidate().catch(() => {});
        }
        throw mapHardenedFetchError(error);
      }
      throw new ZohoBooksClientError("transport_error", "ZOHO_BOOKS_TRANSPORT_ERROR");
    }
  }

  return Object.freeze({
    async createResource(
      resourceKind: ZohoBooksResourceKind,
      referenceNumber: string,
      payload: ZohoBooksResourcePayload,
      signal?: AbortSignal,
    ): Promise<ZohoBooksRecordRef> {
      const safeRef = assertSafeZohoReferenceNumber(referenceNumber);
      const params = new URLSearchParams({ organization_id: organizationId });
      const url = `${apiOrigin}/books/v3/${resourceKind}?${params.toString()}`;
      const root = await requestApiJson(url, {
        method: "POST",
        body: JSON.stringify(payload),
        ...(signal !== undefined ? { signal } : {}),
      });

      const { singularKey } = resourceEnvelopeMeta(resourceKind);
      const parsed = parseZohoRecord(root[singularKey], resourceKind, safeRef);
      if (!parsed) {
        throw new ZohoBooksClientError("provider_unavailable", "ZOHO_BOOKS_MALFORMED_RESPONSE");
      }
      return parsed;
    },

    async findResourceByReferenceNumber(
      referenceNumber: string,
      resourceKinds?: readonly ZohoBooksResourceKind[],
      signal?: AbortSignal,
    ): Promise<ZohoBooksRecordRef | null> {
      const safeRef = assertSafeZohoReferenceNumber(referenceNumber);
      const targets: readonly ZohoBooksResourceKind[] =
        resourceKinds && resourceKinds.length > 0 ? resourceKinds : ["journals"];

      for (const resourceKind of targets) {
        const params = new URLSearchParams({
          organization_id: organizationId,
          reference_number: safeRef,
        });
        const url = `${apiOrigin}/books/v3/${resourceKind}?${params.toString()}`;
        const root = await requestApiJson(url, {
          method: "GET",
          ...(signal !== undefined ? { signal } : {}),
        });

        const { pluralKey } = resourceEnvelopeMeta(resourceKind);
        const list = root[pluralKey];
        if (list === undefined || list === null) {
          continue;
        }
        if (!Array.isArray(list)) {
          throw new ZohoBooksClientError("provider_unavailable", "ZOHO_BOOKS_MALFORMED_RESPONSE");
        }
        for (const item of list) {
          const parsed = parseZohoRecord(item, resourceKind, safeRef);
          if (parsed && parsed.referenceNumber === safeRef) {
            return parsed;
          }
        }
      }
      return null;
    },
  });
}
