import { constants, createSign } from "node:crypto";
import {
  createHardenedFetch,
  HardenedFetchError,
  type OAuth2CachedToken,
  type OAuth2TokenCache,
} from "@openlup/platform/adapter-kit";

export type NetSuiteSigningAlgorithm = "RS256" | "PS256";
export type NetSuiteRecordType = "journalEntry" | "invoice" | "creditMemo";
export type NetSuiteWriteMethod = "PUT" | "POST";

export const NETSUITE_DEFAULT_SCOPE = "rest_webservices" as const;
export const NETSUITE_JWT_ASSERTION_TYPE =
  "urn:ietf:params:oauth:client-assertion-type:jwt-bearer" as const;
export const NETSUITE_TOKEN_PATH = "/services/rest/auth/oauth2/v1/token" as const;
export const NETSUITE_SUITEQL_PATH = "/services/rest/query/v1/suiteql" as const;
export const NETSUITE_RECORD_BASE_PATH = "/services/rest/record/v1" as const;

const ACCOUNT_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/u;
const CONTROL_CHAR_PATTERN = /[\p{Cc}\p{Cf}]/u;
const DEFAULT_TOKEN_TTL_SECONDS = 3600;
const DEFAULT_REFRESH_SKEW_SECONDS = 60;

export interface NetSuiteJournalEntryLinePayload {
  readonly account: { readonly id: string };
  readonly debit?: string;
  readonly credit?: string;
  readonly memo?: string;
  readonly entity?: { readonly id: string };
}

export interface NetSuiteJournalEntryPayload {
  readonly externalId: string;
  readonly tranDate: string;
  readonly memo?: string;
  readonly currency: { readonly refName: string };
  readonly subsidiary?: { readonly id: string };
  readonly line: {
    readonly items: readonly NetSuiteJournalEntryLinePayload[];
  };
}

export interface NetSuiteDocumentLinePayload {
  readonly account: { readonly id: string };
  readonly amount: string;
  readonly description?: string;
  readonly taxCode?: { readonly id: string };
}

export interface NetSuiteDocumentPayload {
  readonly externalId: string;
  readonly tranDate: string;
  readonly memo?: string;
  readonly currency: { readonly refName: string };
  readonly entity: { readonly id: string };
  readonly subsidiary?: { readonly id: string };
  readonly item: {
    readonly items: readonly NetSuiteDocumentLinePayload[];
  };
}

export type NetSuiteTransactionPayload = NetSuiteJournalEntryPayload | NetSuiteDocumentPayload;

export interface NetSuiteTransactionRef {
  readonly id: string;
  readonly externalId: string;
  readonly recordType?: string;
}

export interface NetSuiteClient {
  upsertTransaction(
    recordType: NetSuiteRecordType,
    externalId: string,
    payload: NetSuiteTransactionPayload,
    signal?: AbortSignal,
  ): Promise<NetSuiteTransactionRef>;
  findTransactionByExternalId(
    externalId: string,
    signal?: AbortSignal,
  ): Promise<NetSuiteTransactionRef | null>;
}

export type NetSuiteClientErrorKind =
  | "config_error"
  | "invalid_request"
  | "auth_failed"
  | "provider_rejected"
  | "ambiguous_conflict"
  | "rate_limited"
  | "provider_unavailable"
  | "timeout"
  | "transport_error";

export class NetSuiteClientError extends Error {
  readonly kind: NetSuiteClientErrorKind;
  readonly diagnosticCode: string;
  readonly status?: number;
  readonly retryAfterSeconds?: number;

  constructor(
    kind: NetSuiteClientErrorKind,
    diagnosticCode: string,
    options?: { readonly status?: number; readonly retryAfterSeconds?: number },
  ) {
    super(`netsuite:${kind}:${diagnosticCode}`);
    this.name = kind === "timeout" ? "AbortError" : "NetSuiteClientError";
    this.kind = kind;
    this.diagnosticCode = diagnosticCode;
    if (options?.status !== undefined) this.status = options.status;
    if (options?.retryAfterSeconds !== undefined) {
      this.retryAfterSeconds = options.retryAfterSeconds;
    }
  }
}

export interface NetSuiteHttpClientOptions {
  readonly accountId: string;
  readonly consumerKey: string;
  readonly certificateId: string;
  readonly privateKeyPem: string;
  readonly fetchImpl: typeof fetch;
  readonly signingAlgorithm?: NetSuiteSigningAlgorithm;
  readonly writeMethod?: NetSuiteWriteMethod;
  readonly scope?: string;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
  readonly clock?: () => number;
  readonly refreshSkewSeconds?: number;
  readonly tokenCache?: OAuth2TokenCache;
}

/**
 * Strictly validates a NetSuite account ID subdomain (`^[a-z0-9][a-z0-9-]{0,62}$`)
 * to prevent host injection or path traversal.
 */
export function assertSafeNetSuiteAccountId(accountId: string): string {
  if (typeof accountId !== "string" || !ACCOUNT_ID_PATTERN.test(accountId)) {
    throw new NetSuiteClientError("config_error", "NETSUITE_INVALID_ACCOUNT_ID");
  }
  return accountId;
}

/**
 * Resolves the pinned HTTPS Suitetalk REST origin for a validated NetSuite account ID.
 */
export function resolvePinnedNetSuiteOrigin(accountId: string): string {
  const safeId = assertSafeNetSuiteAccountId(accountId);
  return `https://${safeId}.suitetalk.api.netsuite.com`;
}

/**
 * Validates that an `externalId` / `exportKey` is non-blank, bounded, and free of control characters.
 */
export function assertSafeNetSuiteExternalId(externalId: string): string {
  if (
    typeof externalId !== "string" ||
    externalId.trim().length === 0 ||
    externalId.length > 160 ||
    CONTROL_CHAR_PATTERN.test(externalId)
  ) {
    throw new NetSuiteClientError("invalid_request", "NETSUITE_INVALID_EXTERNAL_ID");
  }
  return externalId;
}

/**
 * Escapes single quotes for SuiteQL string literals (`'` -> `''`).
 */
export function escapeSuiteQlLiteral(value: string): string {
  return value.replace(/'/gu, "''");
}

function base64UrlEncode(input: string | Buffer): string {
  return Buffer.from(input)
    .toString("base64")
    .replace(/\+/gu, "-")
    .replace(/\//gu, "_")
    .replace(/=+$/gu, "");
}

/**
 * Creates a signed OAuth2 M2M JWT client assertion (`RS256` or `PS256`) using `node:crypto`
 * with zero third-party JWT libraries.
 */
export function createNetSuiteJwtAssertion(params: {
  readonly consumerKey: string;
  readonly certificateId: string;
  readonly privateKeyPem: string;
  readonly tokenUrl: string;
  readonly scope: string;
  readonly signingAlgorithm: NetSuiteSigningAlgorithm;
  readonly nowMs: number;
  readonly lifetimeSeconds?: number;
}): string {
  const iat = Math.floor(params.nowMs / 1000);
  const exp = iat + (params.lifetimeSeconds ?? DEFAULT_TOKEN_TTL_SECONDS);

  const header = {
    alg: params.signingAlgorithm,
    typ: "JWT",
    kid: params.certificateId,
  };
  const payload = {
    iss: params.consumerKey,
    scope: [params.scope],
    aud: params.tokenUrl,
    exp,
    iat,
  };

  const signingInput = `${base64UrlEncode(JSON.stringify(header))}.${base64UrlEncode(
    JSON.stringify(payload),
  )}`;

  try {
    const signer = createSign("RSA-SHA256");
    signer.update(signingInput);
    signer.end();

    const signature =
      params.signingAlgorithm === "PS256"
        ? signer.sign({
            key: params.privateKeyPem,
            padding: constants.RSA_PKCS1_PSS_PADDING,
            saltLength: constants.RSA_PSS_SALTLEN_DIGEST,
          })
        : signer.sign(params.privateKeyPem);

    return `${signingInput}.${base64UrlEncode(signature)}`;
  } catch {
    throw new NetSuiteClientError("config_error", "NETSUITE_JWT_SIGN_FAILED");
  }
}

function mapHardenedFetchError(
  error: HardenedFetchError,
  context: "oauth" | "api",
): NetSuiteClientError {
  if (error.kind === "timeout") {
    return new NetSuiteClientError(
      "timeout",
      context === "oauth" ? "NETSUITE_OAUTH_TIMEOUT" : "NETSUITE_TIMEOUT",
    );
  }
  if (error.kind === "network_error") {
    return new NetSuiteClientError("transport_error", "NETSUITE_TRANSPORT_ERROR");
  }
  if (error.kind === "origin_rejected") {
    return new NetSuiteClientError("config_error", "NETSUITE_ORIGIN_REJECTED");
  }
  if (error.kind === "malformed_json" || error.kind === "body_too_large") {
    return new NetSuiteClientError("provider_unavailable", "NETSUITE_MALFORMED_RESPONSE", {
      ...(error.status !== undefined ? { status: error.status } : {}),
    });
  }
  const status = error.status;
  if (status === 401 || status === 403) {
    return new NetSuiteClientError(
      "auth_failed",
      context === "oauth" ? "NETSUITE_OAUTH_AUTH_FAILED" : "NETSUITE_AUTH_FAILED",
      { status },
    );
  }
  if (status === 408 || status === 409) {
    return new NetSuiteClientError("ambiguous_conflict", "NETSUITE_AMBIGUOUS_CONFLICT", { status });
  }
  if (status === 429) {
    return new NetSuiteClientError(
      "rate_limited",
      context === "oauth" ? "NETSUITE_OAUTH_RATE_LIMITED" : "NETSUITE_RATE_LIMITED",
      {
        status,
        ...(error.retryAfterSeconds !== undefined
          ? { retryAfterSeconds: error.retryAfterSeconds }
          : {}),
      },
    );
  }
  if (status !== undefined && status >= 500) {
    return new NetSuiteClientError("provider_unavailable", "NETSUITE_PROVIDER_UNAVAILABLE", {
      status,
    });
  }
  return new NetSuiteClientError(
    context === "oauth" ? "auth_failed" : "provider_rejected",
    context === "oauth" ? "NETSUITE_OAUTH_AUTH_FAILED" : "NETSUITE_PROVIDER_REJECTED",
    { ...(status !== undefined ? { status } : {}) },
  );
}

function extractId(raw: unknown): string | null {
  if (typeof raw === "string" && raw.trim().length > 0) return raw.trim();
  if (typeof raw === "number" && Number.isSafeInteger(raw) && raw > 0) return String(raw);
  return null;
}

function extractIdFromLocationHeader(locationHeader: string | null): string | null {
  if (!locationHeader) return null;
  const trimmed = locationHeader.trim();
  if (trimmed.length === 0) return null;
  const withoutQuery = trimmed.split("?")[0] ?? "";
  const segments = withoutQuery.split("/").filter((s) => s.length > 0);
  const last = segments[segments.length - 1];
  if (!last || last.startsWith("eid:")) return null;
  return last;
}

function createInMemoryTokenCache(): OAuth2TokenCache {
  let cached: OAuth2CachedToken | null = null;
  return {
    get: () => cached,
    set: (token) => {
      cached = token;
    },
    clear: () => {
      cached = null;
    },
  };
}

/**
 * Zero-SDK Oracle NetSuite REST Web Services + SuiteQL HTTP client built on
 * `createHardenedFetch` with OAuth2 M2M JWT client assertions (`RS256` / `PS256`).
 */
export function createNetSuiteHttpClient(options: NetSuiteHttpClientOptions): NetSuiteClient {
  const origin = resolvePinnedNetSuiteOrigin(options.accountId);
  if (
    typeof options.consumerKey !== "string" ||
    options.consumerKey.trim().length === 0 ||
    typeof options.certificateId !== "string" ||
    options.certificateId.trim().length === 0 ||
    typeof options.privateKeyPem !== "string" ||
    options.privateKeyPem.trim().length === 0
  ) {
    throw new NetSuiteClientError("config_error", "NETSUITE_INVALID_OAUTH_CONFIG");
  }

  const signingAlgorithm: NetSuiteSigningAlgorithm = options.signingAlgorithm ?? "PS256";
  if (signingAlgorithm !== "RS256" && signingAlgorithm !== "PS256") {
    throw new NetSuiteClientError("config_error", "NETSUITE_UNSUPPORTED_SIGNING_ALG");
  }

  const writeMethod: NetSuiteWriteMethod = options.writeMethod ?? "PUT";
  const scope = options.scope?.trim() || NETSUITE_DEFAULT_SCOPE;
  const clock = options.clock ?? Date.now;
  const refreshSkewMs = (options.refreshSkewSeconds ?? DEFAULT_REFRESH_SKEW_SECONDS) * 1000;
  const tokenCache = options.tokenCache ?? createInMemoryTokenCache();
  const tokenUrl = `${origin}${NETSUITE_TOKEN_PATH}`;

  const hardenedFetch = createHardenedFetch({
    allowedOrigins: [origin],
    fetchImpl: options.fetchImpl,
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.maxResponseBytes !== undefined
      ? { maxResponseBytes: options.maxResponseBytes }
      : {}),
    clock,
  });

  async function acquireAccessToken(signal?: AbortSignal): Promise<string> {
    const now = clock();
    const cached = await tokenCache.get();
    if (cached && cached.expiresAtMs - refreshSkewMs > now) {
      return cached.accessToken;
    }

    const assertion = createNetSuiteJwtAssertion({
      consumerKey: options.consumerKey,
      certificateId: options.certificateId,
      privateKeyPem: options.privateKeyPem,
      tokenUrl,
      scope,
      signingAlgorithm,
      nowMs: now,
    });

    const formBody = new URLSearchParams({
      grant_type: "client_credentials",
      client_assertion_type: NETSUITE_JWT_ASSERTION_TYPE,
      client_assertion: assertion,
    }).toString();

    try {
      const response = await hardenedFetch.fetchJson<unknown>(tokenUrl, {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: formBody,
        ...(signal !== undefined ? { signal } : {}),
      });

      const data = response.data;
      if (!data || typeof data !== "object" || Array.isArray(data)) {
        throw new NetSuiteClientError("provider_unavailable", "NETSUITE_OAUTH_MALFORMED_RESPONSE");
      }
      const obj = data as Record<string, unknown>;
      const accessToken =
        typeof obj.access_token === "string" && obj.access_token.trim().length > 0
          ? obj.access_token
          : null;
      if (!accessToken) {
        throw new NetSuiteClientError("provider_unavailable", "NETSUITE_OAUTH_MALFORMED_RESPONSE");
      }
      const expiresInSec =
        typeof obj.expires_in === "number" && Number.isFinite(obj.expires_in) && obj.expires_in > 0
          ? obj.expires_in
          : typeof obj.expires_in === "string" && Number.isFinite(Number(obj.expires_in))
            ? Number(obj.expires_in)
            : DEFAULT_TOKEN_TTL_SECONDS;

      await tokenCache.set({
        accessToken,
        expiresAtMs: now + Math.floor(expiresInSec * 1000),
      });
      return accessToken;
    } catch (error) {
      if (error instanceof NetSuiteClientError) {
        throw error;
      }
      if (error instanceof HardenedFetchError) {
        throw mapHardenedFetchError(error, "oauth");
      }
      throw new NetSuiteClientError("provider_unavailable", "NETSUITE_OAUTH_UNAVAILABLE");
    }
  }

  async function findTransactionByExternalId(
    externalId: string,
    signal?: AbortSignal,
  ): Promise<NetSuiteTransactionRef | null> {
    const safeKey = assertSafeNetSuiteExternalId(externalId);
    const accessToken = await acquireAccessToken(signal);
    const escapedKey = escapeSuiteQlLiteral(safeKey);
    const url = `${origin}${NETSUITE_SUITEQL_PATH}?limit=5`;

    try {
      const response = await hardenedFetch.fetchJson<unknown>(url, {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          Authorization: `Bearer ${accessToken}`,
          Prefer: "transient",
        },
        body: JSON.stringify({
          q: `SELECT id, externalId, type FROM transaction WHERE externalId = '${escapedKey}'`,
        }),
        ...(signal !== undefined ? { signal } : {}),
      });

      const data = response.data;
      if (!data || typeof data !== "object" || Array.isArray(data)) {
        throw new NetSuiteClientError("provider_unavailable", "NETSUITE_MALFORMED_RESPONSE");
      }
      const root = data as Record<string, unknown>;
      const items = root.items;
      if (items === undefined || items === null) {
        return null;
      }
      if (!Array.isArray(items)) {
        throw new NetSuiteClientError("provider_unavailable", "NETSUITE_MALFORMED_RESPONSE");
      }
      for (const candidate of items) {
        if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) continue;
        const row = candidate as Record<string, unknown>;
        const id = extractId(row.id);
        const rowExtId =
          typeof row.externalid === "string"
            ? row.externalid
            : typeof row.externalId === "string"
              ? row.externalId
              : null;
        if (id && (rowExtId === null || rowExtId === safeKey)) {
          return {
            id,
            externalId: safeKey,
            ...(typeof row.type === "string" ? { recordType: row.type } : {}),
          };
        }
      }
      return null;
    } catch (error) {
      if (error instanceof NetSuiteClientError) {
        throw error;
      }
      if (error instanceof HardenedFetchError) {
        if (error.kind === "http_error" && error.status === 401) {
          await tokenCache.clear();
        }
        throw mapHardenedFetchError(error, "api");
      }
      throw new NetSuiteClientError("transport_error", "NETSUITE_TRANSPORT_ERROR");
    }
  }

  return Object.freeze({
    async upsertTransaction(
      recordType: NetSuiteRecordType,
      externalId: string,
      payload: NetSuiteTransactionPayload,
      signal?: AbortSignal,
    ): Promise<NetSuiteTransactionRef> {
      const safeKey = assertSafeNetSuiteExternalId(externalId);
      const accessToken = await acquireAccessToken(signal);

      const url =
        writeMethod === "PUT"
          ? `${origin}${NETSUITE_RECORD_BASE_PATH}/${recordType}/eid:${encodeURIComponent(safeKey)}`
          : `${origin}${NETSUITE_RECORD_BASE_PATH}/${recordType}`;

      try {
        const response = await hardenedFetch.fetchBytes(url, {
          method: writeMethod,
          headers: {
            Accept: "application/json",
            "Content-Type": "application/json",
            Authorization: `Bearer ${accessToken}`,
          },
          body: JSON.stringify(payload),
          ...(signal !== undefined ? { signal } : {}),
        });

        const locationId = extractIdFromLocationHeader(response.headers.get("location"));
        const responseText = new TextDecoder().decode(response.body);
        if (responseText.trim().length > 0) {
          let parsed: unknown;
          try {
            parsed = JSON.parse(responseText);
          } catch {
            throw new NetSuiteClientError("provider_unavailable", "NETSUITE_MALFORMED_RESPONSE");
          }
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            const obj = parsed as Record<string, unknown>;
            const bodyId = extractId(obj.id);
            if (bodyId) {
              return { id: bodyId, externalId: safeKey, recordType };
            }
          }
        }

        if (locationId) {
          return { id: locationId, externalId: safeKey, recordType };
        }

        const lookedUp = await findTransactionByExternalId(safeKey, signal);
        if (lookedUp) {
          return lookedUp;
        }
        throw new NetSuiteClientError("provider_unavailable", "NETSUITE_MALFORMED_RESPONSE");
      } catch (error) {
        if (error instanceof NetSuiteClientError) {
          throw error;
        }
        if (error instanceof HardenedFetchError) {
          if (error.kind === "http_error" && error.status === 401) {
            await tokenCache.clear();
          }
          throw mapHardenedFetchError(error, "api");
        }
        throw new NetSuiteClientError("transport_error", "NETSUITE_TRANSPORT_ERROR");
      }
    },

    findTransactionByExternalId,
  });
}
