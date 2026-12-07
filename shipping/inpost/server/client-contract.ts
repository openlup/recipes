import {
  createHardenedFetch,
  createRetryAfterCooldown,
  HardenedFetchError,
  sanitizeDiagnosticCode,
  type RetryAfterCooldown,
} from "@openlup/platform/adapter-kit";

/**
 * Narrow structural client contract and zero-SDK hardened HTTP client for
 * InPost ShipX API (v1): zero vendor SDK, zero ambient environment reads,
 * zero ambient fetch, Bearer token + organizationId scoping, strict HTTPS
 * origin pinning (production & sandbox), cooldown enforcement, and
 * `redirect: "error"`.
 */

export type InpostFetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

export type InpostEnvironment = "production" | "sandbox";

export const INPOST_API_ORIGINS: Readonly<Record<InpostEnvironment, string>> = Object.freeze({
  production: "https://api-shipx-pl.easypack24.net",
  sandbox: "https://sandbox-api-shipx-pl.easypack24.net",
});

const ORGANIZATION_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/u;

export function buildInpostCalculateUrl(
  environment: InpostEnvironment,
  organizationId: string,
): string {
  const origin = INPOST_API_ORIGINS[environment];
  return `${origin}/v1/organizations/${encodeURIComponent(organizationId)}/shipments/calculate`;
}

export interface InpostAddressPayload {
  readonly post_code: string;
  readonly city: string;
  readonly country_code: string;
}

export interface InpostParcelPayload {
  readonly dimensions: {
    readonly length: number;
    readonly width: number;
    readonly height: number;
    readonly unit: "mm";
  };
  readonly weight: {
    readonly amount: number;
    readonly unit: "kg";
  };
}

export interface InpostShipmentCalculationSpec {
  readonly id: string;
  readonly service: string;
  readonly sender: {
    readonly address: InpostAddressPayload;
  };
  readonly receiver: {
    readonly address: InpostAddressPayload;
  };
  readonly parcels: readonly InpostParcelPayload[];
  readonly insurance?: {
    readonly amount: number;
    readonly currency: string;
  };
}

export interface InpostCalculateRequest {
  readonly shipments: readonly InpostShipmentCalculationSpec[];
}

export interface InpostCalculatedOffer {
  readonly id?: string;
  readonly service?: string;
  readonly service_name?: string;
  readonly calculated_charge_amount?: number | string;
  readonly currency?: string;
  readonly estimated_delivery_days?: number | string;
}

export interface InpostCalculateResponse {
  readonly offers?: readonly InpostCalculatedOffer[];
}

/** Narrow structural client contract consumed by createInpostCarrierRateAdapter. */
export interface InpostRateClient {
  calculateRates(
    request: InpostCalculateRequest,
    options?: { readonly signal?: AbortSignal; readonly requestId?: string },
  ): Promise<InpostCalculateResponse>;
}

export interface InpostHttpClientOptions {
  /** InPost ShipX API Bearer token (injected explicitly, never read from ambient env). */
  readonly apiToken: string;
  /** InPost ShipX organization identifier (injected explicitly, never read from ambient env). */
  readonly organizationId: string;
  /** Target InPost ShipX environment ("production" or "sandbox"). */
  readonly environment: InpostEnvironment;
  /** Explicitly injected fetch implementation (never ambient global fetch). */
  readonly fetchImpl: InpostFetchLike;
  /** Optional Retry-After cooldown tracker override. */
  readonly cooldown?: RetryAfterCooldown;
  /** Optional request timeout in milliseconds (default 10_000). */
  readonly timeoutMs?: number;
  /** Optional maximum response body bytes (default 524_288). */
  readonly maxResponseBytes?: number;
  /** Optional monotonic/wall clock in epoch milliseconds for deterministic tests. */
  readonly clock?: () => number;
}

export type InpostTransportErrorKind =
  | "authentication_failed"
  | "rate_limited"
  | "invalid_address"
  | "timeout"
  | "provider_unavailable"
  | "provider_error";

export class InpostTransportError extends Error {
  readonly kind: InpostTransportErrorKind;
  readonly diagnosticCode: string;
  readonly status?: number;
  readonly retryAfterSeconds?: number;

  constructor(
    kind: InpostTransportErrorKind,
    diagnosticCode: string,
    options?: { readonly status?: number; readonly retryAfterSeconds?: number },
  ) {
    super(diagnosticCode);
    this.name = "InpostTransportError";
    this.kind = kind;
    this.diagnosticCode = sanitizeDiagnosticCode(diagnosticCode, "INPOST_PROVIDER_ERROR");
    if (options?.status !== undefined) {
      this.status = options.status;
    }
    if (options?.retryAfterSeconds !== undefined) {
      this.retryAfterSeconds = options.retryAfterSeconds;
    }
  }
}

export function toSafeDiagnosticCode(code: string, fallback = "INPOST_PROVIDER_ERROR"): string {
  return sanitizeDiagnosticCode(code, fallback);
}

const SUPPORTED_ISO_CURRENCIES: ReadonlySet<string> = new Set(
  Intl.supportedValuesOf("currency").filter((code) => code !== "XXX" && code !== "XTS"),
);

/** Resolve ISO-4217 minor unit exponent using Intl.NumberFormat (e.g. PLN -> 2, EUR -> 2, JPY -> 0). */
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

/** Convert an integer minor-unit amount into a decimal major-unit number for insurance value. */
export function minorToMajorNumber(minor: number, currency: string): number {
  const exponent = resolveCurrencyExponent(currency) ?? 2;
  if (exponent === 0) return minor;
  const factor = 10 ** exponent;
  return Number((minor / factor).toFixed(exponent));
}

/**
 * Zero-SDK hardened HTTP client for InPost ShipX API (v1).
 * Enforces pinned HTTPS egress (`api-shipx-pl.easypack24.net` / `sandbox-api-shipx-pl.easypack24.net`),
 * Bearer token auth, Retry-After cooldown, `redirect: "error"`, and sanitized diagnostic codes.
 */
export function createInpostHttpClient(options: InpostHttpClientOptions): InpostRateClient {
  const apiToken = options.apiToken.trim();
  const organizationId = options.organizationId.trim();
  const origin = INPOST_API_ORIGINS[options.environment];
  const clock = options.clock ?? (() => Date.now());
  const cooldown = options.cooldown ?? createRetryAfterCooldown({ clock });

  const http = createHardenedFetch({
    allowedOrigins: [origin],
    fetchImpl: options.fetchImpl as typeof fetch,
    timeoutMs: options.timeoutMs ?? 10_000,
    maxResponseBytes: options.maxResponseBytes ?? 524_288,
    clock,
    defaultHeaders: {
      accept: "application/json",
    },
  });

  return {
    async calculateRates(request, callOptions): Promise<InpostCalculateResponse> {
      if (!apiToken || !ORGANIZATION_ID_PATTERN.test(organizationId)) {
        throw new InpostTransportError("authentication_failed", "INPOST_CREDENTIALS_MISSING");
      }

      if (cooldown.isCoolingDown()) {
        throw new InpostTransportError("rate_limited", "INPOST_RATE_LIMIT_COOLDOWN", {
          retryAfterSeconds: cooldown.remainingSeconds(),
        });
      }

      const calculateUrl = buildInpostCalculateUrl(options.environment, organizationId);
      const requestId = (callOptions?.requestId ?? "openlup-inpost-rate")
        .replace(/[^A-Za-z0-9_-]/gu, "-")
        .slice(0, 64);

      try {
        const res = await http.fetchJson<InpostCalculateResponse>(calculateUrl, {
          method: "POST",
          headers: {
            authorization: `Bearer ${apiToken}`,
            "content-type": "application/json",
            "x-request-id": requestId || "openlup-inpost-rate",
          },
          body: JSON.stringify(request),
          ...(callOptions?.signal ? { signal: callOptions.signal } : {}),
        });
        return res.data;
      } catch (error) {
        if (error instanceof HardenedFetchError) {
          if (error.kind === "timeout") {
            throw new InpostTransportError("timeout", "INPOST_TIMEOUT");
          }
          if (error.kind === "network_error" || error.kind === "origin_rejected") {
            throw new InpostTransportError("provider_unavailable", "INPOST_TRANSPORT_ERROR");
          }
          if (error.kind === "malformed_json" || error.kind === "body_too_large") {
            throw new InpostTransportError("provider_error", "INPOST_MALFORMED_RESPONSE");
          }
          const status = error.status ?? 0;
          if (status === 401 || status === 403) {
            throw new InpostTransportError("authentication_failed", "INPOST_AUTH_FAILED", { status });
          }
          if (status === 429) {
            const retryAfter = cooldown.recordRetryAfter(error.retryAfterSeconds);
            throw new InpostTransportError("rate_limited", "INPOST_RATE_LIMITED", {
              status,
              ...(retryAfter !== undefined ? { retryAfterSeconds: retryAfter } : {}),
            });
          }
          if (status === 400 || status === 422) {
            throw new InpostTransportError("invalid_address", "INPOST_INVALID_REQUEST", { status });
          }
          if (status >= 500) {
            throw new InpostTransportError("provider_unavailable", `INPOST_HTTP_${status}`, { status });
          }
          throw new InpostTransportError("provider_error", `INPOST_HTTP_${status}`, { status });
        }

        if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")) {
          throw new InpostTransportError("timeout", "INPOST_TIMEOUT");
        }

        throw new InpostTransportError("provider_unavailable", "INPOST_TRANSPORT_ERROR");
      }
    },
  };
}
