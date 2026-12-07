import {
  createHardenedFetch,
  createRetryAfterCooldown,
  HardenedFetchError,
  sanitizeDiagnosticCode,
  type RetryAfterCooldown,
} from "@openlup/platform/adapter-kit";

/**
 * Narrow structural client contract and zero-SDK hardened HTTP client for the
 * European Commission VIES VAT REST API (v1): zero vendor SDK, zero secrets,
 * zero ambient environment reads, zero ambient fetch, strict HTTPS origin
 * pinning (`https://ec.europa.eu`), Retry-After cooldown, and `redirect: "error"`.
 */

export type ViesFetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

export const VIES_API_ORIGIN = "https://ec.europa.eu" as const;
export const VIES_CHECK_VAT_PATH = "/taxation_customs/vies/rest-api/check-vat-number" as const;
export const VIES_CHECK_VAT_URL = `${VIES_API_ORIGIN}${VIES_CHECK_VAT_PATH}` as const;

export interface ViesCheckVatRequest {
  readonly countryCode: string;
  readonly vatNumber: string;
  readonly requesterMemberStateCode?: string;
  readonly requesterNumber?: string;
}

export interface ViesCheckVatResponse {
  readonly isValid?: boolean;
  readonly requestDate?: string;
  readonly userError?: string;
  readonly name?: string;
  readonly address?: string;
  readonly requestIdentifier?: string;
  readonly vatNumber?: string;
  readonly countryCode?: string;
}

/** Narrow structural client contract consumed by createViesVatCompanyIdentityAdapter. */
export interface ViesVatClient {
  checkVatNumber(
    request: ViesCheckVatRequest,
    options?: { readonly signal?: AbortSignal },
  ): Promise<ViesCheckVatResponse>;
}

export interface ViesHttpClientOptions {
  /** Explicitly injected fetch implementation (never ambient global fetch). */
  readonly fetchImpl: ViesFetchLike;
  /** Optional Retry-After cooldown tracker override. */
  readonly cooldown?: RetryAfterCooldown;
  /** Optional request timeout in milliseconds (default 10_000). */
  readonly timeoutMs?: number;
  /** Optional maximum response body bytes (default 262_144). */
  readonly maxResponseBytes?: number;
  /** Optional clock in epoch milliseconds for deterministic tests. */
  readonly clock?: () => number;
}

export type ViesTransportErrorKind =
  | "rate_limited"
  | "timeout"
  | "provider_unavailable"
  | "provider_error";

export class ViesTransportError extends Error {
  readonly kind: ViesTransportErrorKind;
  readonly diagnosticCode: string;
  readonly status?: number;
  readonly retryAfterSeconds?: number;

  constructor(
    kind: ViesTransportErrorKind,
    diagnosticCode: string,
    options?: { readonly status?: number; readonly retryAfterSeconds?: number },
  ) {
    super(diagnosticCode);
    this.name = "ViesTransportError";
    this.kind = kind;
    this.diagnosticCode = sanitizeDiagnosticCode(diagnosticCode, "VIES_PROVIDER_ERROR");
    if (options?.status !== undefined) {
      this.status = options.status;
    }
    if (options?.retryAfterSeconds !== undefined) {
      this.retryAfterSeconds = options.retryAfterSeconds;
    }
  }
}

/**
 * Zero-SDK hardened HTTP client for the European Commission VIES VAT REST API (v1).
 * Public zero-secret endpoint with pinned HTTPS egress (`https://ec.europa.eu`),
 * Retry-After cooldown, and `redirect: "error"`.
 */
export function createViesHttpClient(options: ViesHttpClientOptions): ViesVatClient {
  const clock = options.clock ?? (() => Date.now());
  const cooldown = options.cooldown ?? createRetryAfterCooldown({ clock });

  const http = createHardenedFetch({
    allowedOrigins: [VIES_API_ORIGIN],
    fetchImpl: options.fetchImpl as typeof fetch,
    timeoutMs: options.timeoutMs ?? 10_000,
    maxResponseBytes: options.maxResponseBytes ?? 262_144,
    clock,
    defaultHeaders: {
      accept: "application/json",
    },
  });

  return {
    async checkVatNumber(request, callOptions): Promise<ViesCheckVatResponse> {
      if (cooldown.isCoolingDown()) {
        throw new ViesTransportError("rate_limited", "VIES_RATE_LIMIT_COOLDOWN", {
          retryAfterSeconds: cooldown.remainingSeconds(),
        });
      }

      try {
        const res = await http.fetchJson<ViesCheckVatResponse>(VIES_CHECK_VAT_URL, {
          method: "POST",
          headers: {
            "content-type": "application/json",
          },
          body: JSON.stringify(request),
          ...(callOptions?.signal ? { signal: callOptions.signal } : {}),
        });
        return res.data;
      } catch (error) {
        if (error instanceof HardenedFetchError) {
          if (error.kind === "timeout") {
            throw new ViesTransportError("timeout", "VIES_TIMEOUT");
          }
          if (error.kind === "network_error" || error.kind === "origin_rejected") {
            throw new ViesTransportError("provider_unavailable", "VIES_TRANSPORT_ERROR");
          }
          if (error.kind === "malformed_json" || error.kind === "body_too_large") {
            throw new ViesTransportError("provider_error", "VIES_MALFORMED_RESPONSE");
          }
          const status = error.status ?? 0;
          if (status === 429) {
            const retryAfter = cooldown.recordRetryAfter(error.retryAfterSeconds);
            throw new ViesTransportError("rate_limited", "VIES_RATE_LIMITED", {
              status,
              ...(retryAfter !== undefined ? { retryAfterSeconds: retryAfter } : {}),
            });
          }
          if (status >= 500) {
            throw new ViesTransportError("provider_unavailable", `VIES_HTTP_${status}`, { status });
          }
          throw new ViesTransportError("provider_error", `VIES_HTTP_${status}`, { status });
        }

        if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")) {
          throw new ViesTransportError("timeout", "VIES_TIMEOUT");
        }

        throw new ViesTransportError("provider_unavailable", "VIES_TRANSPORT_ERROR");
      }
    },
  };
}
