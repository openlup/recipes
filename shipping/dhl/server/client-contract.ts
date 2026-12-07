import {
  createHardenedFetch,
  createRetryAfterCooldown,
  HardenedFetchError,
  sanitizeDiagnosticCode,
  type RetryAfterCooldown,
} from "@openlup/platform/adapter-kit";

/**
 * Narrow structural client contract and zero-SDK hardened HTTP client for
 * DHL Express MyDHL API (v2): zero vendor SDK, zero ambient environment reads,
 * zero ambient fetch, HTTP Basic auth, strict HTTPS origin pinning, cooldown
 * enforcement, and `redirect: "error"`.
 */

export type DhlFetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

export type DhlEnvironment = "production" | "sandbox";

export const DHL_API_ORIGIN = "https://express.api.dhl.com" as const;

export const DHL_RATES_PATHS: Readonly<Record<DhlEnvironment, string>> = Object.freeze({
  production: "/mydhlapi/rates",
  sandbox: "/mydhlapi/test/rates",
});

export const DHL_RATES_URLS: Readonly<Record<DhlEnvironment, string>> = Object.freeze({
  production: `${DHL_API_ORIGIN}${DHL_RATES_PATHS.production}`,
  sandbox: `${DHL_API_ORIGIN}${DHL_RATES_PATHS.sandbox}`,
});

export interface DhlAddressPayload {
  readonly postalCode: string;
  readonly cityName: string;
  readonly countryCode: string;
  readonly provinceCode?: string;
}

export interface DhlPackagePayload {
  readonly weight: number;
  readonly dimensions: {
    readonly length: number;
    readonly width: number;
    readonly height: number;
  };
}

export interface DhlAccountPayload {
  readonly typeCode: "shipper";
  readonly number: string;
}

export interface DhlRatesRequest {
  readonly customerDetails: {
    readonly shipperDetails: DhlAddressPayload;
    readonly receiverDetails: DhlAddressPayload;
  };
  readonly accounts?: readonly DhlAccountPayload[];
  readonly plannedShippingDateAndTime: string;
  readonly unitOfMeasurement: "metric";
  readonly isCustomsDeclarable: boolean;
  readonly monetaryAmount?: readonly [
    {
      readonly typeCode: "declaredValue";
      readonly value: number;
      readonly currency: string;
    },
  ];
  readonly packages: readonly DhlPackagePayload[];
}

export interface DhlProductPrice {
  readonly currencyType?: string;
  readonly priceCurrency?: string;
  readonly price?: number | string;
}

export interface DhlDeliveryCapabilities {
  readonly deliveryTypeCode?: string;
  readonly estimatedDeliveryDateAndTime?: string;
  readonly totalTransitDays?: number | string;
}

export interface DhlProductQuote {
  readonly productName?: string;
  readonly productCode?: string;
  readonly localProductCode?: string;
  readonly totalPrice?: readonly DhlProductPrice[];
  readonly deliveryCapabilities?: DhlDeliveryCapabilities;
}

export interface DhlRatesResponse {
  readonly products?: readonly DhlProductQuote[];
}

/** Narrow structural client contract consumed by createDhlCarrierRateAdapter. */
export interface DhlRateClient {
  getRates(
    request: DhlRatesRequest,
    options?: { readonly signal?: AbortSignal; readonly messageReference?: string },
  ): Promise<DhlRatesResponse>;
}

export interface DhlHttpClientOptions {
  /** DHL Express MyDHL API key (injected explicitly, never read from ambient env). */
  readonly apiKey: string;
  /** DHL Express MyDHL API secret (injected explicitly, never read from ambient env). */
  readonly apiSecret: string;
  /** Target DHL environment ("production" -> /mydhlapi/rates, "sandbox" -> /mydhlapi/test/rates). */
  readonly environment: DhlEnvironment;
  /** Explicitly injected fetch implementation (never ambient global fetch). */
  readonly fetchImpl: DhlFetchLike;
  /** Optional Retry-After cooldown tracker override. */
  readonly cooldown?: RetryAfterCooldown;
  /** Optional request timeout in milliseconds (default 10_000). */
  readonly timeoutMs?: number;
  /** Optional maximum response body bytes (default 524_288). */
  readonly maxResponseBytes?: number;
  /** Optional monotonic/wall clock in epoch milliseconds for deterministic tests. */
  readonly clock?: () => number;
}

export type DhlTransportErrorKind =
  | "authentication_failed"
  | "rate_limited"
  | "invalid_address"
  | "timeout"
  | "provider_unavailable"
  | "provider_error";

export class DhlTransportError extends Error {
  readonly kind: DhlTransportErrorKind;
  readonly diagnosticCode: string;
  readonly status?: number;
  readonly retryAfterSeconds?: number;

  constructor(
    kind: DhlTransportErrorKind,
    diagnosticCode: string,
    options?: { readonly status?: number; readonly retryAfterSeconds?: number },
  ) {
    super(diagnosticCode);
    this.name = "DhlTransportError";
    this.kind = kind;
    this.diagnosticCode = sanitizeDiagnosticCode(diagnosticCode, "DHL_PROVIDER_ERROR");
    if (options?.status !== undefined) {
      this.status = options.status;
    }
    if (options?.retryAfterSeconds !== undefined) {
      this.retryAfterSeconds = options.retryAfterSeconds;
    }
  }
}

export function toSafeDiagnosticCode(code: string, fallback = "DHL_PROVIDER_ERROR"): string {
  return sanitizeDiagnosticCode(code, fallback);
}

const SUPPORTED_ISO_CURRENCIES: ReadonlySet<string> = new Set(
  Intl.supportedValuesOf("currency").filter((code) => code !== "XXX" && code !== "XTS"),
);

/** Resolve ISO-4217 minor unit exponent using Intl.NumberFormat (e.g. EUR -> 2, JPY -> 0). */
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

function encodeBasicAuth(apiKey: string, apiSecret: string): string {
  return `Basic ${Buffer.from(`${apiKey}:${apiSecret}`, "utf8").toString("base64")}`;
}

/**
 * Zero-SDK hardened HTTP client for DHL Express MyDHL API (v2).
 * Enforces pinned HTTPS egress (`https://express.api.dhl.com`), Basic Auth,
 * Retry-After cooldown, `redirect: "error"`, and sanitized diagnostic codes.
 */
export function createDhlHttpClient(options: DhlHttpClientOptions): DhlRateClient {
  const apiKey = options.apiKey.trim();
  const apiSecret = options.apiSecret.trim();
  const ratesUrl = DHL_RATES_URLS[options.environment];
  const clock = options.clock ?? (() => Date.now());
  const cooldown = options.cooldown ?? createRetryAfterCooldown({ clock });

  const http = createHardenedFetch({
    allowedOrigins: [DHL_API_ORIGIN],
    fetchImpl: options.fetchImpl as typeof fetch,
    timeoutMs: options.timeoutMs ?? 10_000,
    maxResponseBytes: options.maxResponseBytes ?? 524_288,
    clock,
    defaultHeaders: {
      accept: "application/json",
    },
  });

  return {
    async getRates(request, callOptions): Promise<DhlRatesResponse> {
      if (!apiKey || !apiSecret) {
        throw new DhlTransportError("authentication_failed", "DHL_CREDENTIALS_MISSING");
      }

      if (cooldown.isCoolingDown()) {
        throw new DhlTransportError("rate_limited", "DHL_RATE_LIMIT_COOLDOWN", {
          retryAfterSeconds: cooldown.remainingSeconds(),
        });
      }

      const messageRef = (callOptions?.messageReference ?? "openlup-dhl-rate")
        .replace(/[^A-Za-z0-9_-]/gu, "-")
        .slice(0, 36);

      try {
        const res = await http.fetchJson<DhlRatesResponse>(ratesUrl, {
          method: "POST",
          headers: {
            authorization: encodeBasicAuth(apiKey, apiSecret),
            "content-type": "application/json",
            "message-reference": messageRef.length >= 28 ? messageRef : messageRef.padEnd(28, "0"),
          },
          body: JSON.stringify(request),
          ...(callOptions?.signal ? { signal: callOptions.signal } : {}),
        });
        return res.data;
      } catch (error) {
        if (error instanceof HardenedFetchError) {
          if (error.kind === "timeout") {
            throw new DhlTransportError("timeout", "DHL_TIMEOUT");
          }
          if (error.kind === "network_error" || error.kind === "origin_rejected") {
            throw new DhlTransportError("provider_unavailable", "DHL_TRANSPORT_ERROR");
          }
          if (error.kind === "malformed_json" || error.kind === "body_too_large") {
            throw new DhlTransportError("provider_error", "DHL_MALFORMED_RESPONSE");
          }
          const status = error.status ?? 0;
          if (status === 401 || status === 403) {
            throw new DhlTransportError("authentication_failed", "DHL_AUTH_FAILED", { status });
          }
          if (status === 429) {
            const retryAfter = cooldown.recordRetryAfter(error.retryAfterSeconds);
            throw new DhlTransportError("rate_limited", "DHL_RATE_LIMITED", {
              status,
              ...(retryAfter !== undefined ? { retryAfterSeconds: retryAfter } : {}),
            });
          }
          if (status === 400 || status === 422) {
            throw new DhlTransportError("invalid_address", "DHL_INVALID_REQUEST", { status });
          }
          if (status >= 500) {
            throw new DhlTransportError("provider_unavailable", `DHL_HTTP_${status}`, { status });
          }
          throw new DhlTransportError("provider_error", `DHL_HTTP_${status}`, { status });
        }

        if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")) {
          throw new DhlTransportError("timeout", "DHL_TIMEOUT");
        }

        throw new DhlTransportError("provider_unavailable", "DHL_TRANSPORT_ERROR");
      }
    },
  };
}
