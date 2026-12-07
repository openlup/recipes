import {
  createHardenedFetch,
  createRetryAfterCooldown,
  HardenedFetchError,
  sanitizeDiagnosticCode,
  type RetryAfterCooldown,
} from "@openlup/platform/adapter-kit";

/**
 * Narrow structural client contract and zero-SDK hardened HTTP client for
 * Poland Ministry of Finance VAT White List (`wl-api.mf.gov.pl`) and
 * CEIDG v2 (`dane.biznes.gov.pl`): zero vendor SDK, zero ambient environment
 * reads, zero ambient fetch, pinned HTTPS origins, optional Bearer token for
 * CEIDG v2, Retry-After cooldown, and `redirect: "error"`.
 */

export type CeidgFetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

export const MF_WHITELIST_API_ORIGIN = "https://wl-api.mf.gov.pl" as const;
export const CEIDG_API_ORIGIN = "https://dane.biznes.gov.pl" as const;

export interface MfWhiteListSubject {
  readonly name?: string | null;
  readonly nip?: string | null;
  readonly statusVat?: string | null;
  readonly regon?: string | null;
  readonly krs?: string | null;
  readonly residenceAddress?: string | null;
  readonly workingAddress?: string | null;
}

export interface MfWhiteListResponse {
  readonly result?: {
    readonly subject?: MfWhiteListSubject | null;
    readonly requestId?: string | null;
    readonly requestDateTime?: string | null;
  };
}

export interface CeidgAddressRecord {
  readonly ulica?: string | null;
  readonly budynek?: string | null;
  readonly lokal?: string | null;
  readonly miasto?: string | null;
  readonly kod?: string | null;
  readonly kraj?: string | null;
}

export interface CeidgFirmaRecord {
  readonly id?: string | null;
  readonly nazwa?: string | null;
  readonly status?: string | null;
  readonly wlasciciel?: {
    readonly nip?: string | null;
    readonly regon?: string | null;
    readonly imie?: string | null;
    readonly nazwisko?: string | null;
  } | null;
  readonly adresDzialalnosci?: CeidgAddressRecord | null;
  readonly adresKorespondencyjny?: CeidgAddressRecord | null;
}

export interface CeidgSearchResponse {
  readonly firma?: readonly CeidgFirmaRecord[];
}

export type PolishRegistryQueryKind = "nip" | "regon";

/** Narrow structural client contract consumed by createCeidgCompanyIdentityAdapter. */
export interface CeidgRegistryClient {
  readonly hasCeidgToken: boolean;
  lookupMfWhiteList(
    kind: PolishRegistryQueryKind,
    value: string,
    dateYmd: string,
    options?: { readonly signal?: AbortSignal },
  ): Promise<MfWhiteListResponse>;
  lookupCeidgV2(
    kind: PolishRegistryQueryKind,
    value: string,
    options?: { readonly signal?: AbortSignal },
  ): Promise<CeidgSearchResponse>;
}

export interface CeidgHttpClientOptions {
  /** Explicitly injected fetch implementation (never ambient global fetch). */
  readonly fetchImpl: CeidgFetchLike;
  /** Optional CEIDG v2 API Bearer token (injected explicitly, never read from ambient env). */
  readonly ceidgApiToken?: string;
  /** Optional Retry-After cooldown tracker override. */
  readonly cooldown?: RetryAfterCooldown;
  /** Optional request timeout in milliseconds (default 10_000). */
  readonly timeoutMs?: number;
  /** Optional maximum response body bytes (default 262_144). */
  readonly maxResponseBytes?: number;
  /** Optional clock in epoch milliseconds for deterministic tests. */
  readonly clock?: () => number;
}

export type CeidgTransportErrorKind =
  | "authentication_failed"
  | "rate_limited"
  | "not_found"
  | "timeout"
  | "provider_unavailable"
  | "provider_error";

export class CeidgTransportError extends Error {
  readonly kind: CeidgTransportErrorKind;
  readonly diagnosticCode: string;
  readonly status?: number;
  readonly retryAfterSeconds?: number;

  constructor(
    kind: CeidgTransportErrorKind,
    diagnosticCode: string,
    options?: { readonly status?: number; readonly retryAfterSeconds?: number },
  ) {
    super(diagnosticCode);
    this.name = "CeidgTransportError";
    this.kind = kind;
    this.diagnosticCode = sanitizeDiagnosticCode(diagnosticCode, "CEIDG_PROVIDER_ERROR");
    if (options?.status !== undefined) {
      this.status = options.status;
    }
    if (options?.retryAfterSeconds !== undefined) {
      this.retryAfterSeconds = options.retryAfterSeconds;
    }
  }
}

function mapHardenedError(
  error: unknown,
  cooldown: RetryAfterCooldown,
  prefix: "MF_WL" | "CEIDG",
): CeidgTransportError {
  if (error instanceof CeidgTransportError) return error;
  if (error instanceof HardenedFetchError) {
    if (error.kind === "timeout") {
      return new CeidgTransportError("timeout", `${prefix}_TIMEOUT`);
    }
    if (error.kind === "network_error" || error.kind === "origin_rejected") {
      return new CeidgTransportError("provider_unavailable", `${prefix}_TRANSPORT_ERROR`);
    }
    if (error.kind === "malformed_json" || error.kind === "body_too_large") {
      return new CeidgTransportError("provider_error", `${prefix}_MALFORMED_RESPONSE`);
    }
    const status = error.status ?? 0;
    if (status === 404 || status === 204) {
      return new CeidgTransportError("not_found", `${prefix}_NOT_FOUND`, { status });
    }
    if (status === 401 || status === 403) {
      return new CeidgTransportError("authentication_failed", `${prefix}_AUTH_FAILED`, { status });
    }
    if (status === 429) {
      const retryAfter = cooldown.recordRetryAfter(error.retryAfterSeconds);
      return new CeidgTransportError("rate_limited", `${prefix}_RATE_LIMITED`, {
        status,
        ...(retryAfter !== undefined ? { retryAfterSeconds: retryAfter } : {}),
      });
    }
    if (status >= 500) {
      return new CeidgTransportError("provider_unavailable", `${prefix}_HTTP_${status}`, { status });
    }
    return new CeidgTransportError("provider_error", `${prefix}_HTTP_${status}`, { status });
  }
  if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")) {
    return new CeidgTransportError("timeout", `${prefix}_TIMEOUT`);
  }
  return new CeidgTransportError("provider_unavailable", `${prefix}_TRANSPORT_ERROR`);
}

/**
 * Zero-SDK hardened HTTP client for Poland MF VAT White List + optional CEIDG v2.
 * Pins egress strictly to `https://wl-api.mf.gov.pl` and `https://dane.biznes.gov.pl`,
 * enforces Retry-After cooldown, and sets `redirect: "error"`.
 */
export function createCeidgHttpClient(options: CeidgHttpClientOptions): CeidgRegistryClient {
  const ceidgApiToken = options.ceidgApiToken?.trim() || "";
  const clock = options.clock ?? (() => Date.now());
  const cooldown = options.cooldown ?? createRetryAfterCooldown({ clock });

  const http = createHardenedFetch({
    allowedOrigins: [MF_WHITELIST_API_ORIGIN, CEIDG_API_ORIGIN],
    fetchImpl: options.fetchImpl as typeof fetch,
    timeoutMs: options.timeoutMs ?? 10_000,
    maxResponseBytes: options.maxResponseBytes ?? 262_144,
    clock,
    defaultHeaders: {
      accept: "application/json",
    },
  });

  return {
    hasCeidgToken: ceidgApiToken.length > 0,

    async lookupMfWhiteList(kind, value, dateYmd, callOptions): Promise<MfWhiteListResponse> {
      if (cooldown.isCoolingDown()) {
        throw new CeidgTransportError("rate_limited", "MF_WL_RATE_LIMIT_COOLDOWN", {
          retryAfterSeconds: cooldown.remainingSeconds(),
        });
      }

      const url = `${MF_WHITELIST_API_ORIGIN}/api/search/${kind}/${encodeURIComponent(value)}?date=${encodeURIComponent(dateYmd)}`;
      try {
        const res = await http.fetchJson<MfWhiteListResponse>(url, {
          method: "GET",
          ...(callOptions?.signal ? { signal: callOptions.signal } : {}),
        });
        return res.data;
      } catch (error) {
        throw mapHardenedError(error, cooldown, "MF_WL");
      }
    },

    async lookupCeidgV2(kind, value, callOptions): Promise<CeidgSearchResponse> {
      if (!ceidgApiToken) {
        throw new CeidgTransportError("authentication_failed", "CEIDG_TOKEN_MISSING");
      }
      if (cooldown.isCoolingDown()) {
        throw new CeidgTransportError("rate_limited", "CEIDG_RATE_LIMIT_COOLDOWN", {
          retryAfterSeconds: cooldown.remainingSeconds(),
        });
      }

      const query = new URLSearchParams({ [kind]: value });
      const url = `${CEIDG_API_ORIGIN}/api/ceidg/v2/firmy?${query.toString()}`;
      try {
        const res = await http.fetchJson<CeidgSearchResponse>(url, {
          method: "GET",
          headers: {
            authorization: `Bearer ${ceidgApiToken}`,
          },
          ...(callOptions?.signal ? { signal: callOptions.signal } : {}),
        });
        return res.data;
      } catch (error) {
        throw mapHardenedError(error, cooldown, "CEIDG");
      }
    },
  };
}
