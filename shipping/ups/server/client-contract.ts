import {
  createHardenedFetch,
  createOAuth2TokenManager,
  HardenedFetchError,
  OAuth2TokenError,
  type OAuth2TokenCache,
  type OAuth2TokenManager,
} from "@openlup/platform/adapter-kit";

/**
 * Narrow structural client contract and zero-SDK hardened HTTP client for
 * UPS Rating REST OAuth2 API (v2409): zero vendor SDK, zero ambient environment
 * reads, zero ambient fetch, strict HTTPS origin pinning, and `redirect: "error"`.
 */

export type UpsFetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

export type UpsEnvironment = "production" | "sandbox";

export const UPS_API_ORIGINS: Readonly<Record<UpsEnvironment, string>> = Object.freeze({
  production: "https://onlinetools.ups.com",
  sandbox: "https://wwwcie.ups.com",
});

export const UPS_OAUTH_TOKEN_PATH = "/security/v1/oauth/token" as const;
export const UPS_RATING_SHOP_PATH = "/api/rating/v2409/Shop" as const;

export const UPS_OAUTH_TOKEN_URLS: Readonly<Record<UpsEnvironment, string>> = Object.freeze({
  production: `${UPS_API_ORIGINS.production}${UPS_OAUTH_TOKEN_PATH}`,
  sandbox: `${UPS_API_ORIGINS.sandbox}${UPS_OAUTH_TOKEN_PATH}`,
});

export const UPS_RATING_SHOP_URLS: Readonly<Record<UpsEnvironment, string>> = Object.freeze({
  production: `${UPS_API_ORIGINS.production}${UPS_RATING_SHOP_PATH}`,
  sandbox: `${UPS_API_ORIGINS.sandbox}${UPS_RATING_SHOP_PATH}`,
});

export interface UpsAddressPayload {
  readonly AddressLine?: readonly string[];
  readonly City?: string;
  readonly StateProvinceCode?: string;
  readonly PostalCode: string;
  readonly CountryCode: string;
  readonly ResidentialAddressIndicator?: string;
}

export interface UpsPackagePayload {
  readonly PackagingType: { readonly Code: string };
  readonly Dimensions?: {
    readonly UnitOfMeasurement: { readonly Code: "CM" | "IN" };
    readonly Length: string;
    readonly Width: string;
    readonly Height: string;
  };
  readonly PackageWeight: {
    readonly UnitOfMeasurement: { readonly Code: "KGS" | "LBS" };
    readonly Weight: string;
  };
  readonly PackageServiceOptions?: {
    readonly DeclaredValue?: {
      readonly CurrencyCode: string;
      readonly MonetaryValue: string;
    };
  };
}

export interface UpsRateShopRequest {
  readonly RateRequest: {
    readonly Request: {
      readonly TransactionReference?: { readonly CustomerContext?: string };
    };
    readonly Shipment: {
      readonly Shipper: {
        readonly ShipperNumber?: string;
        readonly Address: UpsAddressPayload;
      };
      readonly ShipTo: {
        readonly Address: UpsAddressPayload;
      };
      readonly ShipFrom: {
        readonly Address: UpsAddressPayload;
      };
      readonly PaymentDetails?: {
        readonly ShipmentCharge: readonly [
          {
            readonly Type: "01";
            readonly BillShipper: { readonly AccountNumber: string };
          },
        ];
      };
      readonly ShipmentRatingOptions?: {
        readonly NegotiatedRatesIndicator?: string;
      };
      readonly Package: readonly UpsPackagePayload[];
    };
  };
}

export interface UpsMonetaryValue {
  readonly CurrencyCode?: string;
  readonly MonetaryValue?: string | number;
}

export interface UpsRatedShipment {
  readonly Service?: {
    readonly Code?: string;
    readonly Description?: string;
  };
  readonly TotalCharges?: UpsMonetaryValue;
  readonly NegotiatedRateCharges?: {
    readonly TotalCharge?: UpsMonetaryValue;
  };
  readonly GuaranteedDelivery?: {
    readonly BusinessDaysInTransit?: string | number;
  };
  readonly TimeInTransit?: {
    readonly ServiceSummary?: {
      readonly EstimatedArrival?: {
        readonly BusinessDaysInTransit?: string | number;
      };
    };
  };
}

export interface UpsRateShopResponse {
  readonly RateResponse?: {
    readonly Response?: {
      readonly ResponseStatus?: {
        readonly Code?: string;
        readonly Description?: string;
      };
      readonly TransactionReference?: {
        readonly CustomerContext?: string;
      };
    };
    readonly RatedShipment?: readonly UpsRatedShipment[] | UpsRatedShipment;
  };
}

/** Narrow structural client contract consumed by createUpsCarrierRateAdapter. */
export interface UpsRateClient {
  shopRates(
    request: UpsRateShopRequest,
    options?: { readonly signal?: AbortSignal; readonly transactionId?: string },
  ): Promise<UpsRateShopResponse>;
}

export interface UpsHttpClientOptions {
  /** UPS OAuth2 client ID (injected explicitly, never read from ambient env). */
  readonly clientId: string;
  /** UPS OAuth2 client secret (injected explicitly, never read from ambient env). */
  readonly clientSecret: string;
  /** Optional UPS shipper account number sent as `x-merchant-id` on OAuth2 requests. */
  readonly accountNumber?: string;
  /** Target UPS environment ("production" -> onlinetools.ups.com, "sandbox" -> wwwcie.ups.com). */
  readonly environment: UpsEnvironment;
  /** Explicitly injected fetch implementation (never ambient global fetch). */
  readonly fetchImpl: UpsFetchLike;
  /** Optional injected OAuth2 token manager override. */
  readonly tokenManager?: OAuth2TokenManager;
  /** Optional token cache passed to createOAuth2TokenManager. */
  readonly tokenCache?: OAuth2TokenCache;
  readonly clock?: () => number;
  readonly refreshSkewSeconds?: number;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
  readonly transactionSrc?: string;
}

const SAFE_DIAGNOSTIC_CODE = /^[A-Z][A-Z0-9_]{0,63}$/u;
const CURRENCY_CODE_PATTERN = /^[A-Z]{3}$/u;
const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_RESPONSE_BYTES = 524_288;

const SUPPORTED_ISO_CURRENCIES: ReadonlySet<string> = new Set(
  Intl.supportedValuesOf("currency"),
);
const CURRENCY_EXPONENT_CACHE = new Map<string, number>();

export function toSafeDiagnosticCode(raw: string, fallback: string): string {
  const normalized = raw
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]+/gu, "_")
    .replace(/^_+|_+$/gu, "")
    .slice(0, 64);
  return SAFE_DIAGNOSTIC_CODE.test(normalized) ? normalized : fallback;
}

export type UpsTransportErrorKind =
  | "authentication_failed"
  | "rate_limited"
  | "invalid_address"
  | "provider_unavailable"
  | "timeout"
  | "provider_error";

/**
 * Redacted transport error carrying only allowlisted diagnostic codes.
 * Raw HTTP bodies, headers, client secrets, and Bearer tokens never enter Error.message.
 */
export class UpsTransportError extends Error {
  readonly kind: UpsTransportErrorKind;
  readonly diagnosticCode: string;
  readonly httpStatus: number | null;
  readonly retryAfterSeconds?: number;

  constructor(input: {
    readonly kind: UpsTransportErrorKind;
    readonly diagnosticCode: string;
    readonly httpStatus: number | null;
    readonly retryAfterSeconds?: number;
  }) {
    const safeCode = toSafeDiagnosticCode(input.diagnosticCode, "UPS_TRANSPORT_ERROR");
    super(`UPS transport error: ${safeCode}`);
    this.name = input.kind === "timeout" ? "AbortError" : "UpsTransportError";
    this.kind = input.kind;
    this.diagnosticCode = safeCode;
    this.httpStatus = input.httpStatus;
    if (input.retryAfterSeconds !== undefined) {
      this.retryAfterSeconds = input.retryAfterSeconds;
    }
  }
}

export function resolvePinnedUpsOrigin(environment: UpsEnvironment): string {
  if (!Object.hasOwn(UPS_API_ORIGINS, environment)) {
    throw new UpsTransportError({
      kind: "provider_error",
      diagnosticCode: "UPS_UNSUPPORTED_ENVIRONMENT",
      httpStatus: null,
    });
  }
  return UPS_API_ORIGINS[environment];
}

/** Resolves ISO-4217 minor-unit exponent from Intl without hardcoded currency tables. */
export function resolveCurrencyExponent(currency: string): number | null {
  if (typeof currency !== "string" || !CURRENCY_CODE_PATTERN.test(currency)) {
    return null;
  }
  if (!SUPPORTED_ISO_CURRENCIES.has(currency)) {
    return null;
  }
  const cached = CURRENCY_EXPONENT_CACHE.get(currency);
  if (cached !== undefined) {
    return cached;
  }
  const digits = new Intl.NumberFormat("en-US", {
    style: "currency",
    currency,
  }).resolvedOptions().maximumFractionDigits;
  if (typeof digits !== "number" || !Number.isInteger(digits) || digits < 0 || digits > 6) {
    return null;
  }
  CURRENCY_EXPONENT_CACHE.set(currency, digits);
  return digits;
}

/**
 * Converts a UPS decimal string or non-negative finite number into exact integer
 * minor units using `BigInt` + `Intl` currency exponent (zero IEEE-754 float drift).
 */
export function decimalAmountToMinor(rawAmount: unknown, currency: string): number | null {
  const exponent = resolveCurrencyExponent(currency);
  if (exponent === null) {
    return null;
  }

  let decimalText: string;
  if (typeof rawAmount === "number") {
    if (!Number.isFinite(rawAmount) || rawAmount < 0) return null;
    decimalText = rawAmount.toString();
  } else if (typeof rawAmount === "string") {
    decimalText = rawAmount.trim();
  } else {
    return null;
  }

  const match = /^([0-9]+)(?:\.([0-9]+))?$/u.exec(decimalText);
  if (!match) {
    return null;
  }

  const wholePart = match[1]!;
  const fracPart = match[2] ?? "";
  if (fracPart.length > exponent) {
    const trailing = fracPart.slice(exponent);
    if (!/^0+$/u.test(trailing)) {
      return null;
    }
  }

  const paddedFrac = fracPart.slice(0, exponent).padEnd(exponent, "0");
  const minor = BigInt(`${wholePart}${paddedFrac}`);
  if (minor > BigInt(Number.MAX_SAFE_INTEGER)) {
    return null;
  }
  return Number(minor);
}

/** Converts integer minor units into an exact decimal string for UPS JSON payloads. */
export function minorToMajorString(amountMinor: number, currency: string): string {
  if (!Number.isSafeInteger(amountMinor) || amountMinor < 0) {
    throw new Error("Invalid minor unit amount");
  }
  const exponent = resolveCurrencyExponent(currency);
  if (exponent === null) {
    throw new Error("Invalid ISO-4217 currency code");
  }
  if (exponent === 0) {
    return String(amountMinor);
  }
  const factor = 10n ** BigInt(exponent);
  const minor = BigInt(amountMinor);
  const whole = minor / factor;
  const remainder = (minor % factor).toString().padStart(exponent, "0");
  return `${whole}.${remainder}`;
}

function mapOAuth2Error(error: OAuth2TokenError): UpsTransportError {
  if (error.kind === "auth_failed" || error.kind === "config_error") {
    return new UpsTransportError({
      kind: "authentication_failed",
      diagnosticCode: "UPS_OAUTH_AUTH_FAILED",
      httpStatus: error.status ?? null,
    });
  }
  if (error.kind === "rate_limited") {
    return new UpsTransportError({
      kind: "rate_limited",
      diagnosticCode: "UPS_OAUTH_RATE_LIMITED",
      httpStatus: 429,
      ...(error.retryAfterSeconds !== undefined
        ? { retryAfterSeconds: error.retryAfterSeconds }
        : {}),
    });
  }
  if (error.kind === "timeout") {
    return new UpsTransportError({
      kind: "timeout",
      diagnosticCode: "UPS_OAUTH_TIMEOUT",
      httpStatus: null,
    });
  }
  if (error.kind === "provider_unavailable") {
    return new UpsTransportError({
      kind: "provider_unavailable",
      diagnosticCode: "UPS_OAUTH_UNAVAILABLE",
      httpStatus: error.status ?? null,
    });
  }
  return new UpsTransportError({
    kind: "provider_error",
    diagnosticCode: "UPS_OAUTH_MALFORMED_RESPONSE",
    httpStatus: error.status ?? null,
  });
}

function mapHardenedFetchError(error: HardenedFetchError): UpsTransportError {
  if (error.kind === "timeout") {
    return new UpsTransportError({
      kind: "timeout",
      diagnosticCode: "UPS_TIMEOUT",
      httpStatus: null,
    });
  }
  if (error.kind === "http_error") {
    const status = error.status ?? 500;
    if (status === 401 || status === 403) {
      return new UpsTransportError({
        kind: "authentication_failed",
        diagnosticCode: "UPS_AUTH_FAILED",
        httpStatus: status,
      });
    }
    if (status === 429) {
      return new UpsTransportError({
        kind: "rate_limited",
        diagnosticCode: "UPS_RATE_LIMITED",
        httpStatus: 429,
        ...(error.retryAfterSeconds !== undefined
          ? { retryAfterSeconds: error.retryAfterSeconds }
          : {}),
      });
    }
    if (status === 422) {
      return new UpsTransportError({
        kind: "invalid_address",
        diagnosticCode: "UPS_INVALID_ADDRESS",
        httpStatus: 422,
      });
    }
    if (status >= 500) {
      return new UpsTransportError({
        kind: "provider_unavailable",
        diagnosticCode: `UPS_HTTP_${status}`,
        httpStatus: status,
      });
    }
    return new UpsTransportError({
      kind: "provider_error",
      diagnosticCode: `UPS_HTTP_${status}`,
      httpStatus: status,
    });
  }
  if (error.kind === "origin_rejected") {
    return new UpsTransportError({
      kind: "provider_error",
      diagnosticCode: "UPS_ORIGIN_REJECTED",
      httpStatus: null,
    });
  }
  if (error.kind === "malformed_json" || error.kind === "body_too_large") {
    return new UpsTransportError({
      kind: "provider_error",
      diagnosticCode: "UPS_MALFORMED_RESPONSE",
      httpStatus: error.status ?? null,
    });
  }
  return new UpsTransportError({
    kind: "provider_unavailable",
    diagnosticCode: "UPS_NETWORK_ERROR",
    httpStatus: null,
  });
}

function sanitizeHeaderToken(raw: string | undefined, fallback: string, maxLen: number): string {
  if (!raw) return fallback;
  const cleaned = raw.trim().replace(/[^A-Za-z0-9._-]/gu, "").slice(0, maxLen);
  return cleaned || fallback;
}

/**
 * Zero-SDK hardened HTTP client for UPS Rating REST OAuth2 API (v2409).
 * Uses `@openlup/platform/adapter-kit`'s `createOAuth2TokenManager` and
 * `createHardenedFetch` pinned strictly to `https://onlinetools.ups.com` or
 * `https://wwwcie.ups.com` with `redirect: "error"`, 401 token invalidation,
 * bounded responses, and redacted diagnostics.
 */
export function createUpsHttpClient(options: UpsHttpClientOptions): UpsRateClient {
  if (typeof options.fetchImpl !== "function") {
    throw new Error("UPS HTTP client requires an explicit fetchImpl");
  }
  const pinnedOrigin = resolvePinnedUpsOrigin(options.environment);
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
    throw new Error("Invalid UPS timeoutMs");
  }
  if (!Number.isSafeInteger(maxResponseBytes) || maxResponseBytes <= 0) {
    throw new Error("Invalid UPS maxResponseBytes");
  }

  const clientId = typeof options.clientId === "string" ? options.clientId.trim() : "";
  const clientSecret = typeof options.clientSecret === "string" ? options.clientSecret.trim() : "";
  const merchantId = options.accountNumber?.trim();
  const transactionSrc = sanitizeHeaderToken(options.transactionSrc, "openlup", 64);

  const tokenManager: OAuth2TokenManager | null =
    options.tokenManager ??
    (clientId && clientSecret
      ? createOAuth2TokenManager({
          tokenUrl: UPS_OAUTH_TOKEN_URLS[options.environment],
          grant: {
            type: "client_credentials",
            clientId,
            clientSecret,
          },
          fetchImpl: options.fetchImpl as typeof fetch,
          authMethod: "basic",
          contentType: "form",
          ...(merchantId ? { extraHeaders: { "x-merchant-id": merchantId } } : {}),
          ...(options.clock ? { clock: options.clock } : {}),
          ...(options.refreshSkewSeconds !== undefined
            ? { refreshSkewSeconds: options.refreshSkewSeconds }
            : {}),
          timeoutMs,
          maxResponseBytes,
          ...(options.tokenCache ? { cache: options.tokenCache } : {}),
        })
      : null);

  const hardenedFetch = createHardenedFetch({
    allowedOrigins: [pinnedOrigin],
    fetchImpl: options.fetchImpl as typeof fetch,
    timeoutMs,
    maxResponseBytes,
    ...(options.clock ? { clock: options.clock } : {}),
  });

  const ratingUrl = UPS_RATING_SHOP_URLS[options.environment];

  return {
    async shopRates(request, callOptions) {
      if (!tokenManager) {
        throw new UpsTransportError({
          kind: "authentication_failed",
          diagnosticCode: "UPS_CREDENTIALS_MISSING",
          httpStatus: null,
        });
      }

      let accessToken: string;
      try {
        accessToken = await tokenManager.getAccessToken(callOptions?.signal);
      } catch (error) {
        if (error instanceof OAuth2TokenError) {
          throw mapOAuth2Error(error);
        }
        if (error instanceof UpsTransportError) throw error;
        throw new UpsTransportError({
          kind: "provider_unavailable",
          diagnosticCode: "UPS_OAUTH_UNAVAILABLE",
          httpStatus: null,
        });
      }

      try {
        const transId = sanitizeHeaderToken(callOptions?.transactionId, "openlup-rate", 32);
        const res = await hardenedFetch.fetchJson<unknown>(ratingUrl, {
          method: "POST",
          headers: {
            authorization: `Bearer ${accessToken}`,
            "content-type": "application/json",
            accept: "application/json",
            transId,
            transactionSrc,
          },
          body: JSON.stringify(request),
          ...(callOptions?.signal ? { signal: callOptions.signal } : {}),
        });

        if (!res.data || typeof res.data !== "object" || Array.isArray(res.data)) {
          throw new UpsTransportError({
            kind: "provider_error",
            diagnosticCode: "UPS_MALFORMED_RESPONSE",
            httpStatus: res.status,
          });
        }

        return res.data as UpsRateShopResponse;
      } catch (error) {
        if (error instanceof HardenedFetchError && error.kind === "http_error" && error.status === 401) {
          await tokenManager.invalidate().catch(() => undefined);
        }
        if (error instanceof UpsTransportError) throw error;
        if (error instanceof HardenedFetchError) {
          throw mapHardenedFetchError(error);
        }
        throw new UpsTransportError({
          kind: "provider_unavailable",
          diagnosticCode: "UPS_NETWORK_ERROR",
          httpStatus: null,
        });
      }
    },
  };
}
