import {
  createHardenedFetch,
  createRetryAfterCooldown,
  HardenedFetchError,
  sanitizeDiagnosticCode,
  type RetryAfterCooldown,
} from "@openlup/platform/adapter-kit";

/**
 * Narrow structural client contract and zero-SDK hardened HTTP client for
 * Fakturownia REST API (v1): zero vendor SDK, zero ambient environment reads,
 * zero ambient fetch, strict account-subdomain HTTPS origin pinning,
 * Retry-After cooldown, and `redirect: "error"`.
 */

export type FakturowniaFetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

const SUBDOMAIN_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;

export const FAKTUROWNIA_DEFAULT_PER_PAGE = 100 as const;

export function resolveFakturowniaOrigin(accountSubdomain: string): string {
  const normalized = accountSubdomain.trim().toLowerCase();
  if (!SUBDOMAIN_PATTERN.test(normalized)) {
    throw new FakturowniaTransportError("invalid_config", "FAKTUROWNIA_INVALID_SUBDOMAIN", {
      dispatched: false,
    });
  }
  return `https://${normalized}.fakturownia.pl`;
}

export interface FakturowniaInvoicePositionPayload {
  readonly name: string;
  readonly quantity: number;
  readonly quantity_unit?: string;
  readonly tax: number | string;
  readonly total_price_gross: string;
  readonly price_gross?: string;
}

export interface FakturowniaCreateInvoicePayload {
  readonly kind: "vat" | "receipt" | "correction";
  readonly oid: string;
  readonly sell_date: string;
  readonly issue_date: string;
  readonly currency: string;
  readonly department_id?: string;
  readonly from_invoice_id?: string;
  readonly correction_reason?: string;
  readonly seller_name?: string;
  readonly seller_tax_no?: string;
  readonly seller_street?: string;
  readonly seller_post_code?: string;
  readonly seller_city?: string;
  readonly seller_bank_account?: string;
  readonly buyer_name: string;
  readonly buyer_tax_no?: string;
  readonly buyer_email?: string;
  readonly buyer_street?: string;
  readonly buyer_post_code?: string;
  readonly buyer_city?: string;
  readonly buyer_country?: string;
  readonly positions: readonly FakturowniaInvoicePositionPayload[];
}

export interface FakturowniaInvoiceRecord {
  readonly id?: number | string;
  readonly number?: string | null;
  readonly kind?: string | null;
  readonly oid?: string | null;
  readonly from_invoice_id?: number | string | null;
  readonly price_gross?: string | number | null;
  readonly currency?: string | null;
}

/** Narrow structural client contract consumed by createFakturowniaInvoiceProvider. */
export interface FakturowniaInvoiceClient {
  createInvoice(
    payload: FakturowniaCreateInvoicePayload,
    options?: { readonly signal?: AbortSignal },
  ): Promise<FakturowniaInvoiceRecord>;
  listByOid(
    oid: string,
    options?: { readonly signal?: AbortSignal; readonly perPage?: number },
  ): Promise<readonly FakturowniaInvoiceRecord[]>;
}

export interface FakturowniaHttpClientOptions {
  /** Fakturownia account subdomain (`https://{accountSubdomain}.fakturownia.pl`). */
  readonly accountSubdomain: string;
  /** Fakturownia REST API v1 token (injected explicitly, never read from ambient env). */
  readonly apiToken: string;
  /** Explicitly injected fetch implementation (never ambient global fetch). */
  readonly fetchImpl: FakturowniaFetchLike;
  /** Optional Retry-After cooldown tracker override. */
  readonly cooldown?: RetryAfterCooldown;
  /** Optional request timeout in milliseconds (default 10_000). */
  readonly timeoutMs?: number;
  /** Optional maximum response body bytes (default 524_288). */
  readonly maxResponseBytes?: number;
  /** Optional clock in epoch milliseconds for deterministic tests. */
  readonly clock?: () => number;
}

export type FakturowniaTransportErrorKind =
  | "invalid_config"
  | "authentication_failed"
  | "rate_limited"
  | "validation_error"
  | "timeout"
  | "provider_unavailable"
  | "provider_error";

export class FakturowniaTransportError extends Error {
  readonly kind: FakturowniaTransportErrorKind;
  readonly diagnosticCode: string;
  readonly dispatched: boolean;
  readonly status?: number;
  readonly retryAfterSeconds?: number;

  constructor(
    kind: FakturowniaTransportErrorKind,
    diagnosticCode: string,
    options?: {
      readonly dispatched?: boolean;
      readonly status?: number;
      readonly retryAfterSeconds?: number;
    },
  ) {
    super(diagnosticCode);
    this.name = "FakturowniaTransportError";
    this.kind = kind;
    this.diagnosticCode = sanitizeDiagnosticCode(diagnosticCode, "FAKTUROWNIA_PROVIDER_ERROR");
    this.dispatched = options?.dispatched ?? true;
    if (options?.status !== undefined) {
      this.status = options.status;
    }
    if (options?.retryAfterSeconds !== undefined) {
      this.retryAfterSeconds = options.retryAfterSeconds;
    }
  }
}

/** Exact integer minor-unit to decimal major-unit string without IEEE-754 float drift. */
export function minorToDecimalString(minor: number, currency: string): string {
  let exponent = 2;
  try {
    const resolved = new Intl.NumberFormat("en-US", {
      style: "currency",
      currency,
    }).resolvedOptions();
    if (typeof resolved.maximumFractionDigits === "number") {
      exponent = resolved.maximumFractionDigits;
    }
  } catch {
    exponent = 2;
  }
  const negative = minor < 0;
  const abs = Math.abs(Math.trunc(minor));
  if (exponent === 0) {
    return `${negative ? "-" : ""}${abs}`;
  }
  const factor = 10 ** exponent;
  const whole = Math.floor(abs / factor);
  const frac = String(abs % factor).padStart(exponent, "0");
  return `${negative ? "-" : ""}${whole}.${frac}`;
}

function mapHardenedError(
  error: unknown,
  cooldown: RetryAfterCooldown,
): FakturowniaTransportError {
  if (error instanceof FakturowniaTransportError) {
    return error;
  }
  if (error instanceof HardenedFetchError) {
    if (error.kind === "timeout") {
      return new FakturowniaTransportError("timeout", "FAKTUROWNIA_TIMEOUT", { dispatched: true });
    }
    if (error.kind === "origin_rejected") {
      return new FakturowniaTransportError("invalid_config", "FAKTUROWNIA_ORIGIN_REJECTED", {
        dispatched: false,
      });
    }
    if (error.kind === "network_error") {
      return new FakturowniaTransportError("provider_unavailable", "FAKTUROWNIA_TRANSPORT_ERROR", {
        dispatched: true,
      });
    }
    if (error.kind === "malformed_json" || error.kind === "body_too_large") {
      return new FakturowniaTransportError("provider_error", "FAKTUROWNIA_MALFORMED_RESPONSE", {
        dispatched: true,
      });
    }
    const status = error.status ?? 0;
    if (status === 401 || status === 403) {
      return new FakturowniaTransportError("authentication_failed", "FAKTUROWNIA_AUTH_FAILED", {
        dispatched: true,
        status,
      });
    }
    if (status === 429) {
      const retryAfter = cooldown.recordRetryAfter(error.retryAfterSeconds);
      return new FakturowniaTransportError("rate_limited", "FAKTUROWNIA_RATE_LIMITED", {
        dispatched: true,
        status,
        ...(retryAfter !== undefined ? { retryAfterSeconds: retryAfter } : {}),
      });
    }
    if (status === 400 || status === 422) {
      return new FakturowniaTransportError("validation_error", "FAKTUROWNIA_VALIDATION_ERROR", {
        dispatched: true,
        status,
      });
    }
    if (status >= 500) {
      return new FakturowniaTransportError("provider_unavailable", `FAKTUROWNIA_HTTP_${status}`, {
        dispatched: true,
        status,
      });
    }
    return new FakturowniaTransportError("provider_error", `FAKTUROWNIA_HTTP_${status}`, {
      dispatched: true,
      status,
    });
  }
  if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")) {
    return new FakturowniaTransportError("timeout", "FAKTUROWNIA_TIMEOUT", { dispatched: true });
  }
  return new FakturowniaTransportError("provider_unavailable", "FAKTUROWNIA_TRANSPORT_ERROR", {
    dispatched: true,
  });
}

/**
 * Zero-SDK hardened HTTP client for Fakturownia REST API (v1).
 * Enforces strict `{account}.fakturownia.pl` HTTPS origin pinning, Retry-After
 * cooldown, `redirect: "error"`, and zero secret leakage in diagnostics.
 */
export function createFakturowniaHttpClient(
  options: FakturowniaHttpClientOptions,
): FakturowniaInvoiceClient {
  const apiToken = options.apiToken.trim();
  const clock = options.clock ?? (() => Date.now());
  const cooldown = options.cooldown ?? createRetryAfterCooldown({ clock });

  const subdomain = options.accountSubdomain.trim().toLowerCase();
  const originValid = SUBDOMAIN_PATTERN.test(subdomain);
  const origin = originValid ? `https://${subdomain}.fakturownia.pl` : null;

  const http = origin
    ? createHardenedFetch({
        allowedOrigins: [origin],
        fetchImpl: options.fetchImpl as typeof fetch,
        timeoutMs: options.timeoutMs ?? 10_000,
        maxResponseBytes: options.maxResponseBytes ?? 524_288,
        clock,
        defaultHeaders: {
          accept: "application/json",
        },
      })
    : null;

  function assertReady(): { readonly origin: string; readonly http: ReturnType<typeof createHardenedFetch> } {
    if (!origin || !http) {
      throw new FakturowniaTransportError("invalid_config", "FAKTUROWNIA_INVALID_SUBDOMAIN", {
        dispatched: false,
      });
    }
    if (!apiToken) {
      throw new FakturowniaTransportError("authentication_failed", "FAKTUROWNIA_TOKEN_MISSING", {
        dispatched: false,
      });
    }
    if (cooldown.isCoolingDown()) {
      throw new FakturowniaTransportError("rate_limited", "FAKTUROWNIA_RATE_LIMIT_COOLDOWN", {
        dispatched: false,
        retryAfterSeconds: cooldown.remainingSeconds(),
      });
    }
    return { origin, http };
  }

  return {
    async createInvoice(payload, callOptions): Promise<FakturowniaInvoiceRecord> {
      const ready = assertReady();
      try {
        const res = await ready.http.fetchJson<FakturowniaInvoiceRecord>(
          `${ready.origin}/invoices.json`,
          {
            method: "POST",
            headers: {
              "content-type": "application/json",
            },
            body: JSON.stringify({
              api_token: apiToken,
              invoice: payload,
            }),
            ...(callOptions?.signal ? { signal: callOptions.signal } : {}),
          },
        );
        return res.data;
      } catch (error) {
        throw mapHardenedError(error, cooldown);
      }
    },

    async listByOid(oid, callOptions): Promise<readonly FakturowniaInvoiceRecord[]> {
      const ready = assertReady();
      const perPage = callOptions?.perPage ?? FAKTUROWNIA_DEFAULT_PER_PAGE;
      const query = new URLSearchParams({
        api_token: apiToken,
        oid,
        per_page: String(perPage),
      });
      try {
        const res = await ready.http.fetchJson<unknown>(
          `${ready.origin}/invoices.json?${query.toString()}`,
          {
            method: "GET",
            ...(callOptions?.signal ? { signal: callOptions.signal } : {}),
          },
        );
        if (!Array.isArray(res.data)) {
          throw new FakturowniaTransportError("provider_error", "FAKTUROWNIA_MALFORMED_LIST", {
            dispatched: true,
          });
        }
        return res.data as readonly FakturowniaInvoiceRecord[];
      } catch (error) {
        throw mapHardenedError(error, cooldown);
      }
    },
  };
}
