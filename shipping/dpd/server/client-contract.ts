import {
  createHardenedFetch,
  createRetryAfterCooldown,
  HardenedFetchError,
  sanitizeDiagnosticCode,
  type RetryAfterCooldown,
} from "@openlup/platform/adapter-kit";

/**
 * Narrow structural client contract and zero-SDK hardened HTTP client for
 * DPD GeoPost Parcel Shipping Rate API (v1): zero vendor SDK, zero ambient
 * environment reads, zero ambient fetch, Bearer / API-key auth, strict HTTPS
 * origin pinning, cooldown enforcement, and `redirect: "error"`.
 */

export type DpdFetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

export type DpdEnvironment = "production" | "sandbox";

export const DPD_API_ORIGIN = "https://api.dpd.com" as const;

export const DPD_RATES_PATHS: Readonly<Record<DpdEnvironment, string>> = Object.freeze({
  production: "/shipping/v1/rates",
  sandbox: "/shipping/v1/sandbox/rates",
});

export const DPD_RATES_URLS: Readonly<Record<DpdEnvironment, string>> = Object.freeze({
  production: `${DPD_API_ORIGIN}${DPD_RATES_PATHS.production}`,
  sandbox: `${DPD_API_ORIGIN}${DPD_RATES_PATHS.sandbox}`,
});

export interface DpdAddressPayload {
  readonly countryCode: string;
  readonly postalCode: string;
  readonly city: string;
  readonly residential?: boolean;
}

export interface DpdParcelPayload {
  readonly weightKg: number;
  readonly lengthCm: number;
  readonly widthCm: number;
  readonly heightCm: number;
  readonly declaredValue?: {
    readonly amount: number;
    readonly currency: string;
  };
}

export interface DpdRatesRequest {
  readonly sender: DpdAddressPayload;
  readonly recipient: DpdAddressPayload;
  readonly accountNumber?: string;
  readonly currency: string;
  readonly parcels: readonly DpdParcelPayload[];
}

export interface DpdRatePrice {
  readonly amount?: number | string;
  readonly currency?: string;
}

export interface DpdTransitDays {
  readonly min?: number | string;
  readonly max?: number | string;
}

export interface DpdRateQuote {
  readonly serviceCode?: string;
  readonly serviceName?: string;
  readonly totalPrice?: DpdRatePrice;
  readonly transitDays?: DpdTransitDays | number | string;
}

export interface DpdRatesResponse {
  readonly rates?: readonly DpdRateQuote[];
}

/** Narrow structural client contract consumed by createDpdCarrierRateAdapter. */
export interface DpdRateClient {
  getRates(
    request: DpdRatesRequest,
    options?: { readonly signal?: AbortSignal; readonly correlationId?: string },
  ): Promise<DpdRatesResponse>;
}

export interface DpdHttpClientOptions {
  /** DPD GeoPost Bearer token / API key (injected explicitly, never read from ambient env). */
  readonly apiKey: string;
  /** Target DPD environment ("production" -> /shipping/v1/rates, "sandbox" -> /shipping/v1/sandbox/rates). */
  readonly environment: DpdEnvironment;
  /** Explicitly injected fetch implementation (never ambient global fetch). */
  readonly fetchImpl: DpdFetchLike;
  /** Optional Retry-After cooldown tracker override. */
  readonly cooldown?: RetryAfterCooldown;
  /** Optional request timeout in milliseconds (default 10_000). */
  readonly timeoutMs?: number;
  /** Optional maximum response body bytes (default 524_288). */
  readonly maxResponseBytes?: number;
  /** Optional monotonic/wall clock in epoch milliseconds for deterministic tests. */
  readonly clock?: () => number;
}

export type DpdTransportErrorKind =
  | "authentication_failed"
  | "rate_limited"
  | "invalid_address"
  | "timeout"
  | "provider_unavailable"
  | "provider_error";

export class DpdTransportError extends Error {
  readonly kind: DpdTransportErrorKind;
  readonly diagnosticCode: string;
  readonly status?: number;
  readonly retryAfterSeconds?: number;

  constructor(
    kind: DpdTransportErrorKind,
    diagnosticCode: string,
    options?: { readonly status?: number; readonly retryAfterSeconds?: number },
  ) {
    super(diagnosticCode);
    this.name = "DpdTransportError";
    this.kind = kind;
    this.diagnosticCode = sanitizeDiagnosticCode(diagnosticCode, "DPD_PROVIDER_ERROR");
    if (options?.status !== undefined) {
      this.status = options.status;
    }
    if (options?.retryAfterSeconds !== undefined) {
      this.retryAfterSeconds = options.retryAfterSeconds;
    }
  }
}

export function toSafeDiagnosticCode(code: string, fallback = "DPD_PROVIDER_ERROR"): string {
  return sanitizeDiagnosticCode(code, fallback);
}

const SUPPORTED_ISO_CURRENCIES: ReadonlySet<string> = new Set(
  Intl.supportedValuesOf("currency").filter((code) => code !== "XXX" && code !== "XTS"),
);

/** Resolve ISO-4217 minor unit exponent using Intl.NumberFormat (e.g. EUR -> 2, PLN -> 2, JPY -> 0). */
export function resolveCurrencyExponent(currency: string): number | null {
  if (!/^[A-Z]{3}$/u.test(currency) || !SUPPORTED_ISO_CURRENCIES.has(currency)) return null;
  try {
    const resolved = new Intl.NumberFormat("en-US", {
      style: "currency",
      currency,
    }).resolvedOptions();
    if (
      typeof resolved.maximumFractionDigits !== "number" ||
      !Number.isInteger(resolved.maximumFractionDigits) ||
      resolved.maximumFractionDigits < 0 ||
      resolved.maximumFractionDigits > 4
    ) {
      return null;
    }
    return resolved.maximumFractionDigits;
  } catch {
    return null;
  }
}

/**
 * Exact BigInt decimal-to-minor-unit parser. Rejects negative, malformed, or
 * over-precision values without IEEE-754 float drift.
 */
export function decimalAmountToMinor(
  raw: string | number | undefined,
  currency: string,
): number | null {
  if (raw === undefined || raw === null) return null;
  const exponent = resolveCurrencyExponent(currency);
  if (exponent === null) return null;

  let text: string;
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw < 0) return null;
    text = raw.toFixed(exponent);
  } else if (typeof raw === "string") {
    text = raw.trim();
  } else {
    return null;
  }

  const match = /^(\d+)(?:\.(\d+))?$/u.exec(text);
  if (!match) return null;

  const wholePart = match[1]!;
  const rawFraction = match[2] ?? "";
  const trimmedFraction = rawFraction.replace(/0+$/u, "");
  if (trimmedFraction.length > exponent) {
    return null;
  }
  const paddedFraction = trimmedFraction.padEnd(exponent, "0");

  try {
    const scale = 10n ** BigInt(exponent);
    const minorBigInt =
      BigInt(wholePart) * scale + (paddedFraction.length > 0 ? BigInt(paddedFraction) : 0n);
    if (minorBigInt < 0n || minorBigInt > BigInt(Number.MAX_SAFE_INTEGER)) {
      return null;
    }
    return Number(minorBigInt);
  } catch {
    return null;
  }
}

/** Convert an integer minor-unit amount into a decimal major-unit number for declared value. */
export function minorToMajorNumber(minor: number, currency: string): number {
  const exponent = resolveCurrencyExponent(currency) ?? 2;
  if (exponent === 0) return minor;
  const factor = 10 ** exponent;
  return Number((minor / factor).toFixed(exponent));
}

/**
 * Zero-SDK hardened HTTP client for DPD GeoPost Parcel Shipping Rate API (v1).
 * Enforces pinned HTTPS egress (`https://api.dpd.com`), Bearer / API-key auth,
 * Retry-After cooldown, `redirect: "error"`, and sanitized diagnostic codes.
 */
export function createDpdHttpClient(options: DpdHttpClientOptions): DpdRateClient {
  const apiKey = options.apiKey.trim();
  const ratesUrl = DPD_RATES_URLS[options.environment];
  const clock = options.clock ?? (() => Date.now());
  const cooldown = options.cooldown ?? createRetryAfterCooldown({ clock });

  const http = createHardenedFetch({
    allowedOrigins: [DPD_API_ORIGIN],
    fetchImpl: options.fetchImpl as typeof fetch,
    timeoutMs: options.timeoutMs ?? 10_000,
    maxResponseBytes: options.maxResponseBytes ?? 524_288,
    clock,
    defaultHeaders: {
      accept: "application/json",
    },
  });

  return {
    async getRates(request, callOptions): Promise<DpdRatesResponse> {
      if (!apiKey) {
        throw new DpdTransportError("authentication_failed", "DPD_CREDENTIALS_MISSING");
      }

      if (cooldown.isCoolingDown()) {
        throw new DpdTransportError("rate_limited", "DPD_RATE_LIMIT_COOLDOWN", {
          retryAfterSeconds: cooldown.remainingSeconds(),
        });
      }

      const correlationId = (callOptions?.correlationId ?? "openlup-dpd-rate")
        .replace(/[^A-Za-z0-9_-]/gu, "-")
        .slice(0, 64);

      try {
        const res = await http.fetchJson<DpdRatesResponse>(ratesUrl, {
          method: "POST",
          headers: {
            authorization: `Bearer ${apiKey}`,
            "content-type": "application/json",
            "x-correlation-id": correlationId || "openlup-dpd-rate",
          },
          body: JSON.stringify(request),
          ...(callOptions?.signal ? { signal: callOptions.signal } : {}),
        });
        return res.data;
      } catch (error) {
        if (error instanceof HardenedFetchError) {
          if (error.kind === "timeout") {
            throw new DpdTransportError("timeout", "DPD_TIMEOUT");
          }
          if (error.kind === "network_error" || error.kind === "origin_rejected") {
            throw new DpdTransportError("provider_unavailable", "DPD_TRANSPORT_ERROR");
          }
          if (error.kind === "malformed_json" || error.kind === "body_too_large") {
            throw new DpdTransportError("provider_error", "DPD_MALFORMED_RESPONSE");
          }
          const status = error.status ?? 0;
          if (status === 401 || status === 403) {
            throw new DpdTransportError("authentication_failed", "DPD_AUTH_FAILED", { status });
          }
          if (status === 429) {
            const retryAfter = cooldown.recordRetryAfter(error.retryAfterSeconds);
            throw new DpdTransportError("rate_limited", "DPD_RATE_LIMITED", {
              status,
              ...(retryAfter !== undefined ? { retryAfterSeconds: retryAfter } : {}),
            });
          }
          if (status === 400 || status === 422) {
            throw new DpdTransportError("invalid_address", "DPD_INVALID_REQUEST", { status });
          }
          if (status >= 500) {
            throw new DpdTransportError("provider_unavailable", `DPD_HTTP_${status}`, { status });
          }
          throw new DpdTransportError("provider_error", `DPD_HTTP_${status}`, { status });
        }

        if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")) {
          throw new DpdTransportError("timeout", "DPD_TIMEOUT");
        }

        throw new DpdTransportError("provider_unavailable", "DPD_TRANSPORT_ERROR");
      }
    },
  };
}
