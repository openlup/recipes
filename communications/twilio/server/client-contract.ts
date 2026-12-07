/**
 * Narrow structural client contract and zero-SDK hardened HTTP client for
 * Twilio Programmable Messaging REST API (2010-04-01).
 *
 * Zero vendor SDK, zero ambient environment reads, zero ambient fetch,
 * pinned HTTPS origin (`https://api.twilio.com`), `redirect: "error"`,
 * streaming response cap, and Retry-After cooldown tracking.
 */

import {
  createHardenedFetch,
  createRetryAfterCooldown,
  HardenedFetchError,
  type HardenedFetchClient,
  type RetryAfterCooldown,
} from "@openlup/platform/adapter-kit";

export const TWILIO_API_ORIGIN = "https://api.twilio.com";
export const TWILIO_API_VERSION = "2010-04-01";
export const TWILIO_IDEMPOTENCY_HEADER = "I-Twilio-Idempotency-Token";

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_RESPONSE_BYTES = 262_144; // 256 KiB
const SAFE_ACCOUNT_SID_PATTERN = /^AC[a-fA-F0-9]{32}$/u;
const CONTROL_CHAR_PATTERN = /[\r\n\p{Cc}\p{Cf}]/u;

export interface TwilioSendMessageInput {
  readonly to: string;
  readonly from?: string;
  readonly messagingServiceSid?: string;
  readonly body: string;
  readonly idempotencyKey: string;
  readonly statusCallbackUrl?: string;
  readonly signal?: AbortSignal;
}

export interface TwilioMessageResponse {
  readonly sid: string;
  readonly status: string;
  readonly errorCode: number | null;
}

export interface TwilioClient {
  readonly cooldown: RetryAfterCooldown;
  sendMessage(input: TwilioSendMessageInput): Promise<TwilioMessageResponse>;
}

export interface TwilioHttpClientOptions {
  readonly accountSid: string;
  readonly authToken: string;
  /** Explicitly injected fetch implementation (never ambient global fetch). */
  readonly fetchImpl: typeof fetch;
  /** Injected monotonic/wall clock returning epoch milliseconds. */
  readonly clock?: () => number;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
}

export class TwilioTransportError extends Error {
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
    this.name = "TwilioTransportError";
    this.code = params.code;
    this.httpStatus = params.httpStatus;
    this.retryable = params.retryable;
    this.retryAfterSeconds = params.retryAfterSeconds ?? null;
  }
}

function assertNonEmptyCredential(value: unknown, code: string): string {
  if (
    typeof value !== "string"
    || value.trim().length === 0
    || CONTROL_CHAR_PATTERN.test(value)
  ) {
    throw new TwilioTransportError({
      code,
      httpStatus: 0,
      retryable: false,
    });
  }
  return value.trim();
}

export function isValidTwilioAccountSid(value: unknown): value is string {
  return typeof value === "string" && SAFE_ACCOUNT_SID_PATTERN.test(value);
}

export function buildTwilioMessagesEndpoint(accountSid: string): string {
  const sid = assertNonEmptyCredential(accountSid, "twilio_invalid_account_sid");
  if (!isValidTwilioAccountSid(sid)) {
    throw new TwilioTransportError({
      code: "twilio_invalid_account_sid",
      httpStatus: 0,
      retryable: false,
    });
  }
  return `${TWILIO_API_ORIGIN}/${TWILIO_API_VERSION}/Accounts/${encodeURIComponent(sid)}/Messages.json`;
}

export function createTwilioHttpClient(options: TwilioHttpClientOptions): TwilioClient {
  if (typeof options.fetchImpl !== "function") {
    throw new TypeError("createTwilioHttpClient requires an explicit fetchImpl");
  }
  const accountSid = assertNonEmptyCredential(options.accountSid, "twilio_invalid_account_sid");
  if (!isValidTwilioAccountSid(accountSid)) {
    throw new TwilioTransportError({
      code: "twilio_invalid_account_sid",
      httpStatus: 0,
      retryable: false,
    });
  }
  const authToken = assertNonEmptyCredential(options.authToken, "twilio_invalid_auth_token");

  const endpoint = buildTwilioMessagesEndpoint(accountSid);
  const basicAuth = `Basic ${Buffer.from(`${accountSid}:${authToken}`, "utf8").toString("base64")}`;
  const clock = options.clock ?? (() => Date.now());
  const cooldown = createRetryAfterCooldown({ clock });

  const hardenedFetch: HardenedFetchClient = createHardenedFetch({
    allowedOrigins: [TWILIO_API_ORIGIN],
    fetchImpl: options.fetchImpl,
    clock,
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    maxResponseBytes: options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES,
    defaultHeaders: {
      Authorization: basicAuth,
      Accept: "application/json",
    },
  });

  return {
    cooldown,
    async sendMessage(input: TwilioSendMessageInput): Promise<TwilioMessageResponse> {
      if (cooldown.isCoolingDown()) {
        throw new TwilioTransportError({
          code: "twilio_rate_limited_cooldown",
          httpStatus: 429,
          retryable: true,
          retryAfterSeconds: cooldown.remainingSeconds(),
        });
      }

      const form = new URLSearchParams();
      form.set("To", input.to);
      if (input.messagingServiceSid) {
        form.set("MessagingServiceSid", input.messagingServiceSid);
      } else if (input.from) {
        form.set("From", input.from);
      } else {
        throw new TwilioTransportError({
          code: "twilio_missing_sender",
          httpStatus: 0,
          retryable: false,
        });
      }
      form.set("Body", input.body);
      if (input.statusCallbackUrl) {
        form.set("StatusCallback", input.statusCallbackUrl);
      }

      try {
        const response = await hardenedFetch.fetchJson<Record<string, unknown>>(endpoint, {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            [TWILIO_IDEMPOTENCY_HEADER]: input.idempotencyKey,
          },
          body: form.toString(),
          ...(input.signal ? { signal: input.signal } : {}),
        });

        const data = response.data;
        if (!data || typeof data !== "object" || Array.isArray(data)) {
          throw new TwilioTransportError({
            code: "twilio_malformed_response",
            httpStatus: response.status,
            retryable: false,
          });
        }
        const sid = typeof data["sid"] === "string" ? data["sid"].trim() : "";
        const status = typeof data["status"] === "string" ? data["status"].trim() : "queued";
        const errorCode =
          typeof data["error_code"] === "number" && Number.isFinite(data["error_code"])
            ? data["error_code"]
            : null;
        if (!sid) {
          throw new TwilioTransportError({
            code: "twilio_missing_message_sid",
            httpStatus: response.status,
            retryable: false,
          });
        }
        return { sid, status, errorCode };
      } catch (error) {
        if (error instanceof TwilioTransportError) {
          throw error;
        }
        if (error instanceof HardenedFetchError) {
          if (error.status === 429) {
            const recorded = cooldown.recordRetryAfter(error.retryAfterSeconds ?? 60) ?? 60;
            throw new TwilioTransportError({
              code: "twilio_rate_limited",
              httpStatus: 429,
              retryable: true,
              retryAfterSeconds: recorded,
            });
          }
          if (error.status === 401 || error.status === 403) {
            throw new TwilioTransportError({
              code: "twilio_auth_failed",
              httpStatus: error.status,
              retryable: false,
            });
          }
          if (error.status !== undefined && error.status >= 400 && error.status < 500) {
            throw new TwilioTransportError({
              code: `twilio_http_${error.status}`,
              httpStatus: error.status,
              retryable: false,
            });
          }
          throw new TwilioTransportError({
            code: `twilio_${error.kind}`,
            httpStatus: error.status ?? 0,
            retryable: true,
          });
        }
        throw new TwilioTransportError({
          code: "twilio_transport_error",
          httpStatus: 0,
          retryable: true,
        });
      }
    },
  };
}
