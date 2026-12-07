/**
 * Twilio Programmable Messaging adapter implementing OpenLup's Tier 1 `SmsTransport`.
 *
 * Wraps zero-I/O E.164 recipient and marketing consent guards from
 * `@openlup/platform/communications/contracts` and delegates outbound HTTP
 * to `createTwilioHttpClient` (pinned HTTPS, `redirect: "error"`, no ambient I/O).
 */

import {
  guardSmsSendRequest,
  isValidE164Phone,
  type SmsSendRequest,
  type SmsSendResult,
  type SmsTransport,
  type SmsTransportCapabilities,
} from "@openlup/platform/communications/contracts";
import {
  createTwilioHttpClient,
  TwilioTransportError,
  type TwilioClient,
} from "./client-contract.js";

export const TWILIO_PROVIDER_KIND = "twilio" as const;

const MESSAGING_SERVICE_SID_PATTERN = /^MG[a-fA-F0-9]{32}$/u;
const CONTROL_CHAR_PATTERN = /[\r\n\p{Cc}\p{Cf}]/u;

export const TWILIO_SMS_CAPABILITIES: SmsTransportCapabilities = Object.freeze({
  transactional: true,
  marketing: true,
  otp: true,
  dunning: true,
  messagingServiceId: true,
  idempotencyKey: true,
});

export interface TwilioStaticCapabilities {
  readonly providerKind: typeof TWILIO_PROVIDER_KIND;
  readonly transactional: boolean;
  readonly marketing: boolean;
  readonly otp: boolean;
  readonly dunning: boolean;
  readonly messagingServiceId: boolean;
  readonly idempotencyKey: boolean;
  readonly webhookAuth: "hmac-sha1";
  readonly egressGuarded: true;
}

export const twilioStaticCapabilities: TwilioStaticCapabilities = Object.freeze({
  providerKind: TWILIO_PROVIDER_KIND,
  transactional: TWILIO_SMS_CAPABILITIES.transactional,
  marketing: TWILIO_SMS_CAPABILITIES.marketing,
  otp: TWILIO_SMS_CAPABILITIES.otp,
  dunning: TWILIO_SMS_CAPABILITIES.dunning,
  messagingServiceId: TWILIO_SMS_CAPABILITIES.messagingServiceId,
  idempotencyKey: TWILIO_SMS_CAPABILITIES.idempotencyKey,
  webhookAuth: "hmac-sha1",
  egressGuarded: true,
});

export function projectTwilioStaticCapabilities(): TwilioStaticCapabilities {
  return twilioStaticCapabilities;
}

export interface CreateTwilioSmsTransportOptions {
  /** Pre-constructed structural client (optional if credentials + fetchImpl are provided). */
  readonly client?: TwilioClient;
  readonly accountSid?: string;
  readonly authToken?: string;
  readonly fetchImpl?: typeof fetch;
  readonly clock?: () => number;
  /** Default E.164 sender phone number (`+1...`). */
  readonly defaultFrom?: string;
  /** Default Twilio Messaging Service SID (`MG...`). */
  readonly defaultMessagingServiceSid?: string;
  /** Optional HTTPS StatusCallback URL for delivery receipts. */
  readonly statusCallbackUrl?: string;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
}

function resolveSender(
  request: SmsSendRequest,
  defaultFrom: string | undefined,
  defaultMessagingServiceSid: string | undefined,
): { readonly from?: string; readonly messagingServiceSid?: string } | null {
  const explicit = request.fromOrMessagingServiceId?.trim();
  if (explicit) {
    if (MESSAGING_SERVICE_SID_PATTERN.test(explicit)) {
      return { messagingServiceSid: explicit };
    }
    if (isValidE164Phone(explicit)) {
      return { from: explicit };
    }
    return null;
  }
  if (defaultMessagingServiceSid && MESSAGING_SERVICE_SID_PATTERN.test(defaultMessagingServiceSid)) {
    return { messagingServiceSid: defaultMessagingServiceSid };
  }
  if (defaultFrom && isValidE164Phone(defaultFrom)) {
    return { from: defaultFrom };
  }
  return null;
}

function validateHttpsCallbackUrl(url: string | undefined): string | undefined {
  if (url === undefined) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new TypeError("statusCallbackUrl must be a valid HTTPS URL");
  }
  if (parsed.protocol !== "https:" || parsed.username !== "" || parsed.password !== "") {
    throw new TypeError("statusCallbackUrl must be an HTTPS URL without embedded credentials");
  }
  return parsed.toString();
}

export function createTwilioSmsTransport(
  options: CreateTwilioSmsTransportOptions,
): SmsTransport {
  const statusCallbackUrl = validateHttpsCallbackUrl(options.statusCallbackUrl);
  const client: TwilioClient =
    options.client
    ?? (() => {
      if (!options.fetchImpl) {
        throw new TypeError(
          "createTwilioSmsTransport requires either client or fetchImpl with accountSid and authToken",
        );
      }
      return createTwilioHttpClient({
        accountSid: options.accountSid ?? "",
        authToken: options.authToken ?? "",
        fetchImpl: options.fetchImpl,
        ...(options.clock ? { clock: options.clock } : {}),
        ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
        ...(options.maxResponseBytes !== undefined
          ? { maxResponseBytes: options.maxResponseBytes }
          : {}),
      });
    })();

  return {
    providerKind: TWILIO_PROVIDER_KIND,
    capabilities: TWILIO_SMS_CAPABILITIES,
    async send(request: SmsSendRequest): Promise<SmsSendResult> {
      // Zero-I/O platform guards: E.164 recipient & marketing consent verification
      const guardRefusal = guardSmsSendRequest(request);
      if (guardRefusal !== null) {
        return guardRefusal;
      }

      if (
        typeof request.idempotencyKey !== "string"
        || request.idempotencyKey.trim().length === 0
        || CONTROL_CHAR_PATTERN.test(request.idempotencyKey)
      ) {
        return {
          ok: false,
          reason: "configuration_error",
          retryable: false,
          message: "SMS idempotencyKey must be a non-empty printable string.",
        };
      }

      if (typeof request.body !== "string" || request.body.trim().length === 0) {
        return {
          ok: false,
          reason: "provider_rejected",
          retryable: false,
          message: "SMS body must be non-empty.",
        };
      }

      const sender = resolveSender(
        request,
        options.defaultFrom,
        options.defaultMessagingServiceSid,
      );
      if (sender === null) {
        return {
          ok: false,
          reason: "configuration_error",
          retryable: false,
          message: "Twilio SMS requires a valid E.164 From number or MG Messaging Service SID.",
        };
      }

      try {
        const res = await client.sendMessage({
          to: request.toE164,
          ...(sender.from ? { from: sender.from } : {}),
          ...(sender.messagingServiceSid
            ? { messagingServiceSid: sender.messagingServiceSid }
            : {}),
          body: request.body,
          idempotencyKey: request.idempotencyKey,
          ...(statusCallbackUrl ? { statusCallbackUrl } : {}),
        });

        if (res.errorCode !== null && res.errorCode !== 0) {
          return {
            ok: false,
            reason: "provider_rejected",
            retryable: false,
            message: `Twilio rejected SMS with error code ${res.errorCode}.`,
          };
        }

        const normalizedStatus =
          res.status === "sent" || res.status === "delivered" ? "sent" : "queued";
        return {
          ok: true,
          providerMessageId: res.sid,
          status: normalizedStatus,
        };
      } catch (error) {
        if (error instanceof TwilioTransportError) {
          if (error.httpStatus === 429) {
            return {
              ok: false,
              reason: "rate_limited",
              retryable: true,
              message: "Twilio rate limited the SMS request.",
            };
          }
          if (error.httpStatus === 401 || error.httpStatus === 403 || error.code.includes("invalid")) {
            return {
              ok: false,
              reason: "configuration_error",
              retryable: false,
              message: `Twilio configuration error (${error.code}).`,
            };
          }
          return {
            ok: false,
            reason: "provider_rejected",
            retryable: error.retryable,
            message: `Twilio SMS request failed (${error.code}).`,
          };
        }
        return {
          ok: false,
          reason: "provider_rejected",
          retryable: true,
          message: "Twilio SMS transport failed unexpectedly.",
        };
      }
    },
  };
}
