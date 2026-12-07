/**
 * Narrow structural client contract and zero-SDK hardened HTTP client for
 * Customer.io Track API v2 (`https://track.customer.io` / `https://track-eu.customer.io`)
 * and App API (`https://api.customer.io`).
 *
 * Uses HTTP Basic Auth (`siteId:apiKey`) for Track API v2, pinned HTTPS origin
 * per configured region, `redirect: "error"`, streaming response cap, and
 * Retry-After cooldown tracking.
 */

import {
  createHardenedFetch,
  createRetryAfterCooldown,
  HardenedFetchError,
  type HardenedFetchClient,
  type RetryAfterCooldown,
} from "@openlup/platform/adapter-kit";

export const CUSTOMERIO_TRACK_US_ORIGIN = "https://track.customer.io";
export const CUSTOMERIO_TRACK_EU_ORIGIN = "https://track-eu.customer.io";
export const CUSTOMERIO_APP_API_ORIGIN = "https://api.customer.io";
export const CUSTOMERIO_API_VERSION = "Track v2";

export type CustomerIoRegion = "us" | "eu";

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_RESPONSE_BYTES = 262_144;
const CONTROL_CHAR_PATTERN = /[\r\n\p{Cc}\p{Cf}]/u;

export interface CustomerIoTrackEntityPayload {
  readonly type: "person";
  readonly identifiers: Readonly<{ readonly id: string }>;
  readonly action: "event" | "identify";
  readonly name?: string;
  readonly timestamp?: number;
  readonly attributes: Readonly<Record<string, unknown>>;
}

export interface CustomerIoClient {
  readonly region: CustomerIoRegion;
  readonly trackOrigin: string;
  readonly cooldown: RetryAfterCooldown;
  sendEntity(
    payload: CustomerIoTrackEntityPayload,
    idempotencyKey: string,
    signal?: AbortSignal,
  ): Promise<void>;
}

export interface CustomerIoHttpClientOptions {
  readonly siteId: string;
  readonly apiKey: string;
  readonly region?: CustomerIoRegion;
  readonly fetchImpl: typeof fetch;
  readonly clock?: () => number;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
}

export class CustomerIoTransportError extends Error {
  readonly code: string;
  readonly httpStatus: number;
  readonly retryable: boolean;
  readonly retryAfterSeconds: number | null;

  constructor(params: {
    readonly code: string;
    readonly httpStatus: number;
    readonly retryable: boolean;
    readonly retryAfterSeconds?: number | null;
  }) {
    super(params.code);
    this.name = "CustomerIoTransportError";
    this.code = params.code;
    this.httpStatus = params.httpStatus;
    this.retryable = params.retryable;
    this.retryAfterSeconds = params.retryAfterSeconds ?? null;
  }
}

function assertValidCredential(value: unknown, code: string): string {
  if (
    typeof value !== "string"
    || value.trim().length === 0
    || CONTROL_CHAR_PATTERN.test(value)
  ) {
    throw new CustomerIoTransportError({
      code,
      httpStatus: 0,
      retryable: false,
    });
  }
  return value.trim();
}

export function resolveCustomerIoTrackOrigin(region: CustomerIoRegion = "us"): string {
  return region === "eu" ? CUSTOMERIO_TRACK_EU_ORIGIN : CUSTOMERIO_TRACK_US_ORIGIN;
}

export function createCustomerIoHttpClient(
  options: CustomerIoHttpClientOptions,
): CustomerIoClient {
  if (typeof options.fetchImpl !== "function") {
    throw new TypeError("createCustomerIoHttpClient requires an explicit fetchImpl");
  }
  const siteId = assertValidCredential(options.siteId, "customerio_invalid_site_id");
  const apiKey = assertValidCredential(options.apiKey, "customerio_invalid_api_key");
  const region: CustomerIoRegion = options.region ?? "us";
  const trackOrigin = resolveCustomerIoTrackOrigin(region);
  const entityEndpoint = `${trackOrigin}/api/v2/entity`;
  const basicAuth = `Basic ${Buffer.from(`${siteId}:${apiKey}`, "utf8").toString("base64")}`;
  const clock = options.clock ?? (() => Date.now());
  const cooldown = createRetryAfterCooldown({ clock });

  const hardenedFetch: HardenedFetchClient = createHardenedFetch({
    allowedOrigins: [trackOrigin],
    fetchImpl: options.fetchImpl,
    clock,
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    maxResponseBytes: options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES,
    defaultHeaders: {
      Authorization: basicAuth,
      Accept: "application/json",
      "Content-Type": "application/json",
    },
  });

  return {
    region,
    trackOrigin,
    cooldown,
    async sendEntity(
      payload: CustomerIoTrackEntityPayload,
      idempotencyKey: string,
      signal?: AbortSignal,
    ): Promise<void> {
      if (cooldown.isCoolingDown()) {
        throw new CustomerIoTransportError({
          code: "customerio_rate_limited_cooldown",
          httpStatus: 429,
          retryable: true,
          retryAfterSeconds: cooldown.remainingSeconds(),
        });
      }
      try {
        await hardenedFetch.fetchBytes(entityEndpoint, {
          method: "POST",
          headers: { "Idempotency-Key": idempotencyKey },
          body: JSON.stringify(payload),
          ...(signal ? { signal } : {}),
        });
      } catch (error) {
        if (error instanceof CustomerIoTransportError) throw error;
        if (error instanceof HardenedFetchError) {
          if (error.status === 429) {
            const recorded = cooldown.recordRetryAfter(error.retryAfterSeconds ?? 60) ?? 60;
            throw new CustomerIoTransportError({
              code: "customerio_rate_limited",
              httpStatus: 429,
              retryable: true,
              retryAfterSeconds: recorded,
            });
          }
          if (error.status === 401 || error.status === 403) {
            throw new CustomerIoTransportError({
              code: "customerio_auth_failed",
              httpStatus: error.status,
              retryable: false,
            });
          }
          if (error.status !== undefined && error.status >= 400 && error.status < 500) {
            throw new CustomerIoTransportError({
              code: `customerio_http_${error.status}`,
              httpStatus: error.status,
              retryable: false,
            });
          }
          throw new CustomerIoTransportError({
            code: `customerio_${error.kind}`,
            httpStatus: error.status ?? 0,
            retryable: true,
          });
        }
        throw new CustomerIoTransportError({
          code: "customerio_transport_error",
          httpStatus: 0,
          retryable: true,
        });
      }
    },
  };
}
