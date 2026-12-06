import {
  createHardenedFetch,
  createOAuth2TokenManager,
  HardenedFetchError,
  OAuth2TokenError,
  type OAuth2TokenCache,
  type OAuth2TokenManager,
} from "@openlup/platform/adapter-kit";

export const SAGE_INTACCT_ORIGIN = "https://api.intacct.com" as const;
export const SAGE_INTACCT_OAUTH_TOKEN_URL = `${SAGE_INTACCT_ORIGIN}/ia/api/v1/oauth2/token` as const;
export const SAGE_INTACCT_QUERY_PATH = "/ia/api/v1/services/core/query" as const;
export const SAGE_INTACCT_GL_JOURNAL_PATH = "/ia/api/v1/objects/general-ledger/journal-entry" as const;
export const SAGE_INTACCT_AR_INVOICE_PATH = "/ia/api/v1/objects/accounts-receivable/invoice" as const;
export const SAGE_INTACCT_AR_ADJUSTMENT_PATH =
  "/ia/api/v1/objects/accounts-receivable/adjustment" as const;
export const SAGE_INTACCT_ENTITY_HEADER = "X-IA-API-Param-Entity" as const;

export const SAGE_INTACCT_EGRESS_ORIGINS: readonly string[] = Object.freeze([SAGE_INTACCT_ORIGIN]);

export type SageIntacctObjectType =
  | "general-ledger/journal-entry"
  | "accounts-receivable/invoice"
  | "accounts-receivable/adjustment";

const ENTITY_ID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/u;
const CONTROL_CHAR_PATTERN = /[\p{Cc}\p{Cf}]/u;

export interface SageIntacctJournalEntryLinePayload {
  readonly glAccount: { readonly id: string };
  readonly txnAmount: string;
  readonly memo?: string;
}

export interface SageIntacctJournalEntryPayload {
  readonly glJournal: { readonly id: string };
  readonly postingDate: string;
  readonly description: string;
  readonly referenceNumber: string;
  readonly baseCurrency?: string;
  readonly txnCurrency: string;
  readonly lines: readonly SageIntacctJournalEntryLinePayload[];
}

export interface SageIntacctArDocumentLinePayload {
  readonly glAccount: { readonly id: string };
  readonly txnAmount: string;
  readonly memo?: string;
}

export interface SageIntacctArDocumentPayload {
  readonly customer: { readonly id: string };
  readonly invoiceDate?: string;
  readonly createdDate?: string;
  readonly referenceNumber: string;
  readonly description: string;
  readonly currency: { readonly txnCurrency: string };
  readonly lines: readonly SageIntacctArDocumentLinePayload[];
}

export type SageIntacctObjectPayload =
  | SageIntacctJournalEntryPayload
  | SageIntacctArDocumentPayload;

export interface SageIntacctRecordRef {
  readonly key: string;
  readonly id?: string;
  readonly referenceNumber: string;
  readonly objectType: SageIntacctObjectType;
}

export interface SageIntacctClient {
  createObject(
    objectType: SageIntacctObjectType,
    referenceNumber: string,
    payload: SageIntacctObjectPayload,
    signal?: AbortSignal,
  ): Promise<SageIntacctRecordRef>;
  findObjectByReferenceNumber(
    referenceNumber: string,
    objectTypes?: readonly SageIntacctObjectType[],
    signal?: AbortSignal,
  ): Promise<SageIntacctRecordRef | null>;
}

export type SageIntacctClientErrorKind =
  | "config_error"
  | "invalid_request"
  | "auth_failed"
  | "provider_rejected"
  | "ambiguous_conflict"
  | "rate_limited"
  | "provider_unavailable"
  | "timeout"
  | "transport_error";

export class SageIntacctClientError extends Error {
  readonly kind: SageIntacctClientErrorKind;
  readonly diagnosticCode: string;
  readonly status?: number;
  readonly retryAfterSeconds?: number;

  constructor(
    kind: SageIntacctClientErrorKind,
    diagnosticCode: string,
    options?: { readonly status?: number; readonly retryAfterSeconds?: number },
  ) {
    super(`sage_intacct:${kind}:${diagnosticCode}`);
    this.name = kind === "timeout" ? "AbortError" : "SageIntacctClientError";
    this.kind = kind;
    this.diagnosticCode = diagnosticCode;
    if (options?.status !== undefined) this.status = options.status;
    if (options?.retryAfterSeconds !== undefined) {
      this.retryAfterSeconds = options.retryAfterSeconds;
    }
  }
}

export interface SageIntacctHttpClientOptions {
  readonly clientId: string;
  readonly clientSecret: string;
  readonly refreshToken: string;
  readonly fetchImpl: typeof fetch;
  readonly entityId?: string;
  readonly scope?: string;
  readonly tokenUrl?: string;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
  readonly clock?: () => number;
  readonly tokenCache?: OAuth2TokenCache;
}

/**
 * Validates an optional Sage Intacct multi-entity header value (`X-IA-API-Param-Entity`).
 */
export function assertSafeSageIntacctEntityId(entityId: string): string {
  if (typeof entityId !== "string" || !ENTITY_ID_PATTERN.test(entityId)) {
    throw new SageIntacctClientError("config_error", "SAGE_INTACCT_INVALID_ENTITY_ID");
  }
  return entityId;
}

/**
 * Validates that a `referenceNumber` / `exportKey` is non-blank, bounded, and free of control characters.
 */
export function assertSafeSageIntacctReference(referenceNumber: string): string {
  if (
    typeof referenceNumber !== "string" ||
    referenceNumber.trim().length === 0 ||
    referenceNumber.length > 160 ||
    CONTROL_CHAR_PATTERN.test(referenceNumber)
  ) {
    throw new SageIntacctClientError("invalid_request", "SAGE_INTACCT_INVALID_REFERENCE");
  }
  return referenceNumber;
}

function assertPinnedTokenUrl(rawUrl: string | undefined): string {
  const candidate = rawUrl ?? SAGE_INTACCT_OAUTH_TOKEN_URL;
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new SageIntacctClientError("config_error", "SAGE_INTACCT_INVALID_TOKEN_URL");
  }
  if (
    parsed.protocol !== "https:" ||
    parsed.origin !== SAGE_INTACCT_ORIGIN ||
    parsed.username !== "" ||
    parsed.password !== ""
  ) {
    throw new SageIntacctClientError("config_error", "SAGE_INTACCT_INVALID_TOKEN_URL");
  }
  return parsed.toString();
}

function mapOAuth2Error(error: OAuth2TokenError): SageIntacctClientError {
  switch (error.kind) {
    case "config_error":
    case "auth_failed":
      return new SageIntacctClientError("auth_failed", "SAGE_INTACCT_OAUTH_AUTH_FAILED", {
        ...(error.status !== undefined ? { status: error.status } : {}),
      });
    case "rate_limited":
      return new SageIntacctClientError("rate_limited", "SAGE_INTACCT_OAUTH_RATE_LIMITED", {
        ...(error.status !== undefined ? { status: error.status } : {}),
        ...(error.retryAfterSeconds !== undefined
          ? { retryAfterSeconds: error.retryAfterSeconds }
          : {}),
      });
    case "timeout":
      return new SageIntacctClientError("timeout", "SAGE_INTACCT_OAUTH_TIMEOUT");
    case "provider_unavailable":
    case "malformed_response":
      return new SageIntacctClientError("provider_unavailable", "SAGE_INTACCT_OAUTH_UNAVAILABLE", {
        ...(error.status !== undefined ? { status: error.status } : {}),
      });
  }
}

function mapHardenedFetchError(error: HardenedFetchError): SageIntacctClientError {
  if (error.kind === "timeout") {
    return new SageIntacctClientError("timeout", "SAGE_INTACCT_TIMEOUT");
  }
  if (error.kind === "network_error") {
    return new SageIntacctClientError("transport_error", "SAGE_INTACCT_TRANSPORT_ERROR");
  }
  if (error.kind === "origin_rejected") {
    return new SageIntacctClientError("config_error", "SAGE_INTACCT_ORIGIN_REJECTED");
  }
  if (error.kind === "malformed_json" || error.kind === "body_too_large") {
    return new SageIntacctClientError("provider_unavailable", "SAGE_INTACCT_MALFORMED_RESPONSE", {
      ...(error.status !== undefined ? { status: error.status } : {}),
    });
  }
  const status = error.status;
  if (status === 401 || status === 403) {
    return new SageIntacctClientError("auth_failed", "SAGE_INTACCT_AUTH_FAILED", { status });
  }
  if (status === 408 || status === 409) {
    return new SageIntacctClientError("ambiguous_conflict", "SAGE_INTACCT_AMBIGUOUS_CONFLICT", {
      status,
    });
  }
  if (status === 429) {
    return new SageIntacctClientError("rate_limited", "SAGE_INTACCT_RATE_LIMITED", {
      status,
      ...(error.retryAfterSeconds !== undefined
        ? { retryAfterSeconds: error.retryAfterSeconds }
        : {}),
    });
  }
  if (status !== undefined && status >= 500) {
    return new SageIntacctClientError(
      "provider_unavailable",
      "SAGE_INTACCT_PROVIDER_UNAVAILABLE",
      { status },
    );
  }
  return new SageIntacctClientError("provider_rejected", "SAGE_INTACCT_PROVIDER_REJECTED", {
    ...(status !== undefined ? { status } : {}),
  });
}

function extractStringId(raw: unknown): string | null {
  if (typeof raw === "string" && raw.trim().length > 0) return raw.trim();
  if (typeof raw === "number" && Number.isSafeInteger(raw) && raw > 0) return String(raw);
  return null;
}

function objectPathForType(objectType: SageIntacctObjectType): string {
  switch (objectType) {
    case "general-ledger/journal-entry":
      return SAGE_INTACCT_GL_JOURNAL_PATH;
    case "accounts-receivable/invoice":
      return SAGE_INTACCT_AR_INVOICE_PATH;
    case "accounts-receivable/adjustment":
      return SAGE_INTACCT_AR_ADJUSTMENT_PATH;
  }
}

function parseResultRecord(
  raw: unknown,
  objectType: SageIntacctObjectType,
  fallbackRef: string,
): SageIntacctRecordRef | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const key = extractStringId(obj.key) ?? extractStringId(obj.id);
  if (!key) return null;
  const id = extractStringId(obj.id);
  const referenceNumber =
    typeof obj.referenceNumber === "string" && obj.referenceNumber.trim().length > 0
      ? obj.referenceNumber
      : fallbackRef;
  return {
    key,
    ...(id ? { id } : {}),
    referenceNumber,
    objectType,
  };
}

/**
 * Zero-SDK Sage Intacct Modern REST API v1 HTTP client built on `createHardenedFetch`
 * and `createOAuth2TokenManager`, with optional multi-entity `X-IA-API-Param-Entity` scoping
 * and Core Query `referenceNumber` readback.
 */
export function createSageIntacctHttpClient(
  options: SageIntacctHttpClientOptions,
): SageIntacctClient {
  const tokenUrl = assertPinnedTokenUrl(options.tokenUrl);
  const entityId =
    options.entityId !== undefined && options.entityId.trim().length > 0
      ? assertSafeSageIntacctEntityId(options.entityId.trim())
      : undefined;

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
      contentType: "json",
      ...(options.clock ? { clock: options.clock } : {}),
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(options.maxResponseBytes !== undefined
        ? { maxResponseBytes: options.maxResponseBytes }
        : {}),
      ...(options.tokenCache ? { cache: options.tokenCache } : {}),
    });
  } catch (error) {
    if (error instanceof OAuth2TokenError) {
      throw new SageIntacctClientError("config_error", "SAGE_INTACCT_INVALID_OAUTH_CONFIG");
    }
    throw error;
  }

  const apiFetch = createHardenedFetch({
    allowedOrigins: [SAGE_INTACCT_ORIGIN],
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
      throw new SageIntacctClientError("provider_unavailable", "SAGE_INTACCT_OAUTH_UNAVAILABLE");
    }
  }

  async function requestApiJson(
    path: string,
    body: unknown,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const accessToken = await acquireAccessToken(signal);
    const headers: Record<string, string> = {
      Accept: "application/json",
      "Content-Type": "application/json",
      Authorization: `Bearer ${accessToken}`,
      ...(entityId ? { [SAGE_INTACCT_ENTITY_HEADER]: entityId } : {}),
    };

    try {
      const response = await apiFetch.fetchJson<unknown>(`${SAGE_INTACCT_ORIGIN}${path}`, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        ...(signal !== undefined ? { signal } : {}),
      });
      return response.data;
    } catch (error) {
      if (error instanceof HardenedFetchError) {
        if (error.kind === "http_error" && error.status === 401) {
          await tokenManager.invalidate().catch(() => {});
        }
        throw mapHardenedFetchError(error);
      }
      throw new SageIntacctClientError("transport_error", "SAGE_INTACCT_TRANSPORT_ERROR");
    }
  }

  return Object.freeze({
    async createObject(
      objectType: SageIntacctObjectType,
      referenceNumber: string,
      payload: SageIntacctObjectPayload,
      signal?: AbortSignal,
    ): Promise<SageIntacctRecordRef> {
      const safeRef = assertSafeSageIntacctReference(referenceNumber);
      const data = await requestApiJson(objectPathForType(objectType), payload, signal);

      if (!data || typeof data !== "object" || Array.isArray(data)) {
        throw new SageIntacctClientError("provider_unavailable", "SAGE_INTACCT_MALFORMED_RESPONSE");
      }
      const root = data as Record<string, unknown>;
      const resultObj = root["ia::result"] ?? root;
      const parsed = parseResultRecord(resultObj, objectType, safeRef);
      if (!parsed) {
        throw new SageIntacctClientError("provider_unavailable", "SAGE_INTACCT_MALFORMED_RESPONSE");
      }
      return parsed;
    },

    async findObjectByReferenceNumber(
      referenceNumber: string,
      objectTypes?: readonly SageIntacctObjectType[],
      signal?: AbortSignal,
    ): Promise<SageIntacctRecordRef | null> {
      const safeRef = assertSafeSageIntacctReference(referenceNumber);
      const targets: readonly SageIntacctObjectType[] =
        objectTypes && objectTypes.length > 0
          ? objectTypes
          : ["general-ledger/journal-entry"];

      for (const objectType of targets) {
        const data = await requestApiJson(
          SAGE_INTACCT_QUERY_PATH,
          {
            object: objectType,
            fields: ["key", "id", "referenceNumber"],
            filters: [{ $eq: { referenceNumber: safeRef } }],
            size: 1,
          },
          signal,
        );

        if (!data || typeof data !== "object" || Array.isArray(data)) {
          throw new SageIntacctClientError(
            "provider_unavailable",
            "SAGE_INTACCT_MALFORMED_RESPONSE",
          );
        }
        const root = data as Record<string, unknown>;
        const results = root["ia::result"];
        if (results === undefined || results === null) {
          continue;
        }
        if (!Array.isArray(results)) {
          throw new SageIntacctClientError(
            "provider_unavailable",
            "SAGE_INTACCT_MALFORMED_RESPONSE",
          );
        }
        for (const row of results) {
          const parsed = parseResultRecord(row, objectType, safeRef);
          if (parsed && parsed.referenceNumber === safeRef) {
            return parsed;
          }
        }
      }
      return null;
    },
  });
}
