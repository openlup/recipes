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
 * FedEx Rate & Transit Times REST OAuth2 API (v1): zero vendor SDK, zero ambient
 * environment reads, zero ambient fetch, strict HTTPS origin pinning, and `redirect: "error"`.
 */

export type FedExFetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

export type FedExEnvironment = "production" | "sandbox";

export const FEDEX_API_ORIGINS: Readonly<Record<FedExEnvironment, string>> = Object.freeze({
  production: "https://apis.fedex.com",
  sandbox: "https://apis-sandbox.fedex.com",
});

export const FEDEX_OAUTH_TOKEN_PATH = "/oauth/token" as const;
export const FEDEX_RATE_QUOTES_PATH = "/rate/v1/rates/quotes" as const;

export const FEDEX_OAUTH_TOKEN_URLS: Readonly<Record<FedExEnvironment, string>> = Object.freeze({
  production: `${FEDEX_API_ORIGINS.production}${FEDEX_OAUTH_TOKEN_PATH}`,
  sandbox: `${FEDEX_API_ORIGINS.sandbox}${FEDEX_OAUTH_TOKEN_PATH}`,
});

export const FEDEX_RATE_QUOTES_URLS: Readonly<Record<FedExEnvironment, string>> = Object.freeze({
  production: `${FEDEX_API_ORIGINS.production}${FEDEX_RATE_QUOTES_PATH}`,
  sandbox: `${FEDEX_API_ORIGINS.sandbox}${FEDEX_RATE_QUOTES_PATH}`,
});

export interface FedExAddressPayload {
  readonly postalCode: string;
  readonly countryCode: string;
  readonly city?: string;
  readonly stateOrProvinceCode?: string;
  readonly residential?: boolean;
}

export interface FedExPackageLineItem {
  readonly weight: {
    readonly units: "KG" | "LB";
    readonly value: number;
  };
  readonly dimensions?: {
    readonly length: number;
    readonly width: number;
    readonly height: number;
    readonly units: "CM" | "IN";
  };
  readonly declaredValue?: {
    readonly amount: number;
    readonly currency: string;
  };
}

export interface FedExRateQuotesRequest {
  readonly accountNumber: { readonly value: string };
  readonly rateRequestControlParameters?: {
    readonly returnTransitTimes?: boolean;
  };
  readonly requestedShipment: {
    readonly shipper: { readonly address: FedExAddressPayload };
    readonly recipient: { readonly address: FedExAddressPayload };
    readonly pickupType: "DROPOFF_AT_FEDEX_LOCATION" | "CONTACT_FEDEX_TO_SCHEDULE" | "USE_SCHEDULED_PICKUP";
    readonly rateRequestType: readonly ("ACCOUNT" | "LIST" | "PREFERRED")[];
    readonly preferredCurrency?: string;
    readonly shipDateStamp?: string;
    readonly requestedPackageLineItems: readonly FedExPackageLineItem[];
  };
}

export interface FedExRatedShipmentDetail {
  readonly rateType?: string;
  readonly totalNetCharge?: number | string;
  readonly totalNetFedExCharge?: number | string;
  readonly currency?: string;
  readonly shipmentRateDetail?: {
    readonly currency?: string;
    readonly totalNetCharge?: number | string | { readonly amount?: number | string; readonly currency?: string };
  };
}

export interface FedExRateReplyDetail {
  readonly serviceType?: string;
  readonly serviceName?: string;
  readonly ratedShipmentDetails?: readonly FedExRatedShipmentDetail[];
  readonly commit?: {
    readonly transitDays?: {
      readonly minimumTransitTime?: string | number;
      readonly maximumTransitTime?: string | number;
    };
  };
  readonly operationalDetail?: {
    readonly transitTime?: string | number;
    readonly ineligibleForMoneyBackGuarantee?: boolean;
  };
}

export interface FedExRateQuotesResponse {
  readonly transactionId?: string;
  readonly output?: {
    readonly rateReplyDetails?: readonly FedExRateReplyDetail[];
  };
}

/** Narrow structural client contract consumed by createFedExCarrierRateAdapter. */
export interface FedExRateClient {
  quoteRates(
    request: FedExRateQuotesRequest,
    options?: { readonly signal?: AbortSignal; readonly transactionId?: string },
  ): Promise<FedExRateQuotesResponse>;
}

export interface FedExHttpClientOptions {
  /** FedEx OAuth2 client ID / API key (injected explicitly, never read from ambient env). */
  readonly clientId: string;
  /** FedEx OAuth2 client secret (injected explicitly, never read from ambient env). */
  readonly clientSecret: string;
  /** Target FedEx environment ("production" -> apis.fedex.com, "sandbox" -> apis-sandbox.fedex.com). */
  readonly environment: FedExEnvironment;
  /** Explicitly injected fetch implementation (never ambient global fetch). */
  readonly fetchImpl: FedExFetchLike;
  /** Optional injected OAuth2 token manager override. */
  readonly tokenManager?: OAuth2TokenManager;
  /** Optional token cache passed to createOAuth2TokenManager. */
  readonly tokenCache?: OAuth2TokenCache;
  readonly locale?: string;
  readonly clock?: () => number;
  readonly refreshSkewSeconds?: number;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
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

export type FedExTransportErrorKind =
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
export class FedExTransportError extends Error {
  readonly kind: FedExTransportErrorKind;
  readonly diagnosticCode: string;
  readonly httpStatus: number | null;
  readonly retryAfterSeconds?: number;

  constructor(input: {
    readonly kind: FedExTransportErrorKind;
    readonly diagnosticCode: string;
    readonly httpStatus: number | null;
    readonly retryAfterSeconds?: number;
  }) {
    const safeCode = toSafeDiagnosticCode(input.diagnosticCode, "FEDEX_TRANSPORT_ERROR");
    super(`FedEx transport error: ${safeCode}`);
    this.name = input.kind === "timeout" ? "AbortError" : "FedExTransportError";
    this.kind = input.kind;
    this.diagnosticCode = safeCode;
    this.httpStatus = input.httpStatus;
    if (input.retryAfterSeconds !== undefined) {
      this.retryAfterSeconds = input.retryAfterSeconds;
    }
  }
}

export function resolvePinnedFedExOrigin(environment: FedExEnvironment): string {
  if (!Object.hasOwn(FEDEX_API_ORIGINS, environment)) {
    throw new FedExTransportError({
      kind: "provider_error",
      diagnosticCode: "FEDEX_UNSUPPORTED_ENVIRONMENT",
      httpStatus: null,
    });
  }
  return FEDEX_API_ORIGINS[environment];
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
 * Converts a FedEx decimal number or string into exact integer minor units
 * using `BigInt` + `Intl` currency exponent (zero IEEE-754 float drift).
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

/** Converts integer minor units into an exact major decimal number for FedEx JSON. */
export function minorToMajorNumber(amountMinor: number, currency: string): number {
  if (!Number.isSafeInteger(amountMinor) || amountMinor < 0) {
    throw new Error("Invalid minor unit amount");
  }
  const exponent = resolveCurrencyExponent(currency);
  if (exponent === null) {
    throw new Error("Invalid ISO-4217 currency code");
  }
  if (exponent === 0) {
    return amountMinor;
  }
  const factor = 10n ** BigInt(exponent);
  const minor = BigInt(amountMinor);
  const whole = minor / factor;
  const remainder = (minor % factor).toString().padStart(exponent, "0");
  return Number(`${whole}.${remainder}`);
}

function mapOAuth2Error(error: OAuth2TokenError): FedExTransportError {
  if (error.kind === "auth_failed" || error.kind === "config_error") {
    return new FedExTransportError({
      kind: "authentication_failed",
      diagnosticCode: "FEDEX_OAUTH_AUTH_FAILED",
      httpStatus: error.status ?? null,
    });
  }
  if (error.kind === "rate_limited") {
    return new FedExTransportError({
      kind: "rate_limited",
      diagnosticCode: "FEDEX_OAUTH_RATE_LIMITED",
      httpStatus: 429,
      ...(error.retryAfterSeconds !== undefined
        ? { retryAfterSeconds: error.retryAfterSeconds }
        : {}),
    });
  }
  if (error.kind === "timeout") {
    return new FedExTransportError({
      kind: "timeout",
      diagnosticCode: "FEDEX_OAUTH_TIMEOUT",
      httpStatus: null,
    });
  }
  if (error.kind === "provider_unavailable") {
    return new FedExTransportError({
      kind: "provider_unavailable",
      diagnosticCode: "FEDEX_OAUTH_UNAVAILABLE",
      httpStatus: error.status ?? null,
    });
  }
  return new FedExTransportError({
    kind: "provider_error",
    diagnosticCode: "FEDEX_OAUTH_MALFORMED_RESPONSE",
    httpStatus: error.status ?? null,
  });
}

function mapHardenedFetchError(error: HardenedFetchError): FedExTransportError {
  if (error.kind === "timeout") {
    return new FedExTransportError({
      kind: "timeout",
      diagnosticCode: "FEDEX_TIMEOUT",
      httpStatus: null,
    });
  }
  if (error.kind === "http_error") {
    const status = error.status ?? 500;
    if (status === 401 || status === 403) {
      return new FedExTransportError({
        kind: "authentication_failed",
        diagnosticCode: "FEDEX_AUTH_FAILED",
        httpStatus: status,
      });
    }
    if (status === 429) {
      return new FedExTransportError({
        kind: "rate_limited",
        diagnosticCode: "FEDEX_RATE_LIMITED",
        httpStatus: 429,
        ...(error.retryAfterSeconds !== undefined
          ? { retryAfterSeconds: error.retryAfterSeconds }
          : {}),
      });
    }
    if (status === 422) {
      return new FedExTransportError({
        kind: "invalid_address",
        diagnosticCode: "FEDEX_INVALID_ADDRESS",
        httpStatus: 422,
      });
    }
    if (status >= 500) {
      return new FedExTransportError({
        kind: "provider_unavailable",
        diagnosticCode: `FEDEX_HTTP_${status}`,
        httpStatus: status,
      });
    }
    return new FedExTransportError({
      kind: "provider_error",
      diagnosticCode: `FEDEX_HTTP_${status}`,
      httpStatus: status,
    });
  }
  if (error.kind === "origin_rejected") {
    return new FedExTransportError({
      kind: "provider_error",
      diagnosticCode: "FEDEX_ORIGIN_REJECTED",
      httpStatus: null,
    });
  }
  if (error.kind === "malformed_json" || error.kind === "body_too_large") {
    return new FedExTransportError({
      kind: "provider_error",
      diagnosticCode: "FEDEX_MALFORMED_RESPONSE",
      httpStatus: error.status ?? null,
    });
  }
  return new FedExTransportError({
    kind: "provider_unavailable",
    diagnosticCode: "FEDEX_NETWORK_ERROR",
    httpStatus: null,
  });
}

function sanitizeHeaderToken(raw: string | undefined, fallback: string, maxLen: number): string {
  if (!raw) return fallback;
  const cleaned = raw.trim().replace(/[^A-Za-z0-9._-]/gu, "").slice(0, maxLen);
  return cleaned || fallback;
}

/**
 * Zero-SDK hardened HTTP client for FedEx Rate & Transit Times REST OAuth2 API (v1).
 * Uses `@openlup/platform/adapter-kit`'s `createOAuth2TokenManager` (`authMethod: "body"`,
 * `contentType: "form"`) and `createHardenedFetch` pinned strictly to `https://apis.fedex.com`
 * or `https://apis-sandbox.fedex.com` with `redirect: "error"`, 401 token invalidation,
 * bounded responses, and redacted diagnostics.
 */
export function createFedExHttpClient(options: FedExHttpClientOptions): FedExRateClient {
  if (typeof options.fetchImpl !== "function") {
    throw new Error("FedEx HTTP client requires an explicit fetchImpl");
  }
  const pinnedOrigin = resolvePinnedFedExOrigin(options.environment);
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
    throw new Error("Invalid FedEx timeoutMs");
  }
  if (!Number.isSafeInteger(maxResponseBytes) || maxResponseBytes <= 0) {
    throw new Error("Invalid FedEx maxResponseBytes");
  }

  const clientId = typeof options.clientId === "string" ? options.clientId.trim() : "";
  const clientSecret = typeof options.clientSecret === "string" ? options.clientSecret.trim() : "";
  const locale = sanitizeHeaderToken(options.locale, "en_US", 16);

  const tokenManager: OAuth2TokenManager | null =
    options.tokenManager ??
    (clientId && clientSecret
      ? createOAuth2TokenManager({
          tokenUrl: FEDEX_OAUTH_TOKEN_URLS[options.environment],
          grant: {
            type: "client_credentials",
            clientId,
            clientSecret,
          },
          fetchImpl: options.fetchImpl as typeof fetch,
          authMethod: "body",
          contentType: "form",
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

  const rateQuotesUrl = FEDEX_RATE_QUOTES_URLS[options.environment];

  return {
    async quoteRates(request, callOptions) {
      if (!tokenManager) {
        throw new FedExTransportError({
          kind: "authentication_failed",
          diagnosticCode: "FEDEX_CREDENTIALS_MISSING",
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
        if (error instanceof FedExTransportError) throw error;
        throw new FedExTransportError({
          kind: "provider_unavailable",
          diagnosticCode: "FEDEX_OAUTH_UNAVAILABLE",
          httpStatus: null,
        });
      }

      try {
        const txId = sanitizeHeaderToken(callOptions?.transactionId, "openlup-rate", 64);
        const res = await hardenedFetch.fetchJson<unknown>(rateQuotesUrl, {
          method: "POST",
          headers: {
            authorization: `Bearer ${accessToken}`,
            "content-type": "application/json",
            accept: "application/json",
            "x-locale": locale,
            "x-customer-transaction-id": txId,
          },
          body: JSON.stringify(request),
          ...(callOptions?.signal ? { signal: callOptions.signal } : {}),
        });

        if (!res.data || typeof res.data !== "object" || Array.isArray(res.data)) {
          throw new FedExTransportError({
            kind: "provider_error",
            diagnosticCode: "FEDEX_MALFORMED_RESPONSE",
            httpStatus: res.status,
          });
        }

        return res.data as FedExRateQuotesResponse;
      } catch (error) {
        if (error instanceof HardenedFetchError && error.kind === "http_error" && error.status === 401) {
          await tokenManager.invalidate().catch(() => undefined);
        }
        if (error instanceof FedExTransportError) throw error;
        if (error instanceof HardenedFetchError) {
          throw mapHardenedFetchError(error);
        }
        throw new FedExTransportError({
          kind: "provider_unavailable",
          diagnosticCode: "FEDEX_NETWORK_ERROR",
          httpStatus: null,
        });
      }
    },
  };
}
