import {
  createHardenedFetch,
  HardenedFetchError,
  sanitizeDiagnosticCode,
  type HardenedFetchClient,
} from "@openlup/platform/adapter-kit";

/**
 * Narrow structural client contract and zero-SDK hardened HTTP client for
 * Lob US Verification API (v1): zero vendor SDK, zero ambient environment
 * reads, zero ambient fetch, strict HTTPS origin pinning, HTTP Basic auth
 * (`apiKey:`), and `redirect: "error"`.
 */

export type LobFetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

export const LOB_API_ORIGIN = "https://api.lob.com" as const;
export const LOB_API_VERSION = "v1" as const;
export const LOB_US_VERIFICATIONS_PATH = `/${LOB_API_VERSION}/us_verifications` as const;

export interface LobUsVerificationRequestPayload {
  readonly recipient?: string;
  readonly primary_line: string;
  readonly secondary_line?: string;
  readonly city?: string;
  readonly state?: string;
  readonly zip_code?: string;
}

export interface LobUsVerificationComponents {
  readonly primary_number?: string;
  readonly street_predirection?: string;
  readonly street_name?: string;
  readonly street_suffix?: string;
  readonly street_postdirection?: string;
  readonly secondary_designator?: string;
  readonly secondary_number?: string;
  readonly city?: string;
  readonly state?: string;
  readonly zip_code?: string;
  readonly zip_code_plus_4?: string;
  readonly zip_code_type?: string;
  readonly address_type?: string;
}

export interface LobDeliverabilityAnalysis {
  readonly dpv_confirmation?: string;
  readonly dpv_cmra?: string;
  readonly dpv_vacant?: string;
  readonly dpv_active?: string;
  readonly dpv_footnotes?: readonly string[];
  readonly lacs_indicator?: string;
  readonly suite_return_code?: string;
}

export interface LobUsVerificationResponsePayload {
  readonly id?: string;
  readonly recipient?: string | null;
  readonly primary_line?: string;
  readonly secondary_line?: string;
  readonly urbanization?: string;
  readonly last_line?: string;
  readonly deliverability?: string;
  readonly components?: LobUsVerificationComponents;
  readonly deliverability_analysis?: LobDeliverabilityAnalysis;
}

export interface LobVerifyUsAddressParams {
  readonly payload: LobUsVerificationRequestPayload;
  readonly signal?: AbortSignal;
}

export interface LobClient {
  verifyUsAddress(params: LobVerifyUsAddressParams): Promise<LobUsVerificationResponsePayload>;
}

export type LobClientErrorKind =
  | "invalid_config"
  | "auth_failed"
  | "rate_limited"
  | "timeout"
  | "provider_rejected"
  | "provider_unavailable"
  | "malformed_response";

export class LobClientError extends Error {
  readonly kind: LobClientErrorKind;
  readonly diagnosticCode: string;
  readonly retryable: boolean;
  readonly status?: number;
  readonly retryAfterSeconds?: number;

  constructor(
    kind: LobClientErrorKind,
    diagnosticCode: string,
    options: {
      readonly retryable: boolean;
      readonly status?: number;
      readonly retryAfterSeconds?: number;
    },
  ) {
    const safeCode = sanitizeDiagnosticCode(diagnosticCode, "LOB_CLIENT_ERROR");
    super(`lob:${kind}:${safeCode}`);
    this.name = "LobClientError";
    this.kind = kind;
    this.diagnosticCode = safeCode;
    this.retryable = options.retryable;
    if (options.status !== undefined) this.status = options.status;
    if (options.retryAfterSeconds !== undefined) {
      this.retryAfterSeconds = options.retryAfterSeconds;
    }
  }
}

export interface CreateLobHttpClientOptions {
  readonly apiKey: string;
  readonly fetchImpl: LobFetchLike;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
  readonly clock?: () => number;
}

const CONTROL_CHAR_PATTERN = /[\r\n\u0000-\u001f\u007f]/u;

export function assertValidLobApiKey(apiKey: string): string {
  if (typeof apiKey !== "string" || apiKey.trim().length === 0 || CONTROL_CHAR_PATTERN.test(apiKey)) {
    throw new LobClientError("invalid_config", "LOB_INVALID_API_KEY", {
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

function mapHardenedError(err: unknown): LobClientError {
  if (err instanceof LobClientError) return err;
  if (err instanceof HardenedFetchError) {
    if (err.kind === "origin_rejected") {
      return new LobClientError("invalid_config", "LOB_ORIGIN_REJECTED", {
        retryable: false,
      });
    }
    if (err.kind === "timeout") {
      return new LobClientError("timeout", "LOB_TIMEOUT", {
        retryable: true,
      });
    }
    if (err.kind === "network_error") {
      return new LobClientError("provider_unavailable", "LOB_NETWORK_ERROR", {
        retryable: true,
      });
    }
    if (err.kind === "malformed_json" || err.kind === "body_too_large") {
      return new LobClientError("malformed_response", "LOB_MALFORMED_RESPONSE", {
        retryable: true,
        ...(err.status !== undefined ? { status: err.status } : {}),
      });
    }
    if (err.kind === "http_error") {
      if (err.status === 401 || err.status === 403) {
        return new LobClientError("auth_failed", "LOB_AUTH_FAILED", {
          retryable: false,
          status: err.status,
        });
      }
      if (err.status === 429) {
        return new LobClientError("rate_limited", "LOB_RATE_LIMITED", {
          retryable: true,
          status: 429,
          ...(err.retryAfterSeconds !== undefined
            ? { retryAfterSeconds: err.retryAfterSeconds }
            : {}),
        });
      }
      if (err.status !== undefined && err.status >= 500) {
        return new LobClientError("provider_unavailable", "LOB_SERVER_ERROR", {
          retryable: true,
          status: err.status,
        });
      }
      return new LobClientError("provider_rejected", "LOB_REQUEST_REJECTED", {
        retryable: false,
        ...(err.status !== undefined ? { status: err.status } : {}),
      });
    }
  }
  return new LobClientError("provider_unavailable", "LOB_UNEXPECTED_ERROR", {
    retryable: true,
  });
}

export function createLobHttpClient(options: CreateLobHttpClientOptions): LobClient {
  const apiKey = assertValidLobApiKey(options.apiKey);

  const http: HardenedFetchClient = createHardenedFetch({
    allowedOrigins: [LOB_API_ORIGIN],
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
    async verifyUsAddress(
      params: LobVerifyUsAddressParams,
    ): Promise<LobUsVerificationResponsePayload> {
      try {
        const url = `${LOB_API_ORIGIN}${LOB_US_VERIFICATIONS_PATH}`;
        const res = await http.fetchJson<unknown>(url, {
          method: "POST",
          headers: {
            "content-type": "application/json",
          },
          body: JSON.stringify(params.payload),
          ...(params.signal !== undefined ? { signal: params.signal } : {}),
        });
        if (!isPlainRecord(res.data)) {
          throw new LobClientError("malformed_response", "LOB_INVALID_RESPONSE_SHAPE", {
            retryable: true,
            status: res.status,
          });
        }
        return res.data as LobUsVerificationResponsePayload;
      } catch (err) {
        throw mapHardenedError(err);
      }
    },
  });
}
