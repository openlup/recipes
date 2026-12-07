/**
 * Twilio `X-Twilio-Signature` (HMAC-SHA1) webhook verifier and inbound status/STOP normalizer.
 *
 * Implements Twilio's canonical signature algorithm using Node's `node:crypto`
 * `createHmac("sha1", ...)` and `timingSafeEqual` over UTF-8 buffers:
 *   HMAC-SHA1(authToken, webhookUrl + sorted(key + value for key, value in formParams)) -> base64
 *
 * Supports multi-token rotation, enforces the 256 KiB raw body cap before parsing,
 * and normalizes delivery status callbacks and inbound TCPA STOP/opt-out messages.
 */

import { createHmac, timingSafeEqual } from "node:crypto";
import { MAX_WEBHOOK_BODY_BYTES } from "@openlup/platform/adapter-kit";
import { isValidE164Phone } from "@openlup/platform/communications/contracts";

const STOP_KEYWORDS = new Set([
  "STOP",
  "STOPALL",
  "UNSUBSCRIBE",
  "CANCEL",
  "END",
  "QUIT",
  "REVOKE",
  "OPTOUT",
]);

const DELIVERY_STATUS_MAP: Readonly<Record<string, "queued" | "sent" | "delivered" | "failed">> =
  Object.freeze({
    queued: "queued",
    accepted: "queued",
    sending: "queued",
    sent: "sent",
    delivered: "delivered",
    undelivered: "failed",
    failed: "failed",
    canceled: "failed",
  });

export interface VerifyTwilioSignatureInput {
  /** Exact public HTTPS webhook URL configured in Twilio. */
  readonly webhookUrl: string;
  /** Parsed form parameters from `application/x-www-form-urlencoded` body. */
  readonly params: Readonly<Record<string, string>>;
  /** Value of the `X-Twilio-Signature` header. */
  readonly signature: string | undefined;
  /** One or more Twilio Auth Tokens (supports secret rotation). */
  readonly authTokens: readonly string[];
}

export function computeTwilioSignature(
  webhookUrl: string,
  params: Readonly<Record<string, string>>,
  authToken: string,
): string {
  const keys = Object.keys(params).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  let canonical = webhookUrl;
  for (const key of keys) {
    canonical += key + (params[key] ?? "");
  }
  return createHmac("sha1", authToken).update(canonical, "utf8").digest("base64");
}

function timingSafeBase64Equal(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length === 0 || bufA.length !== bufB.length) {
    return false;
  }
  return timingSafeEqual(bufA, bufB);
}

export function verifyTwilioSignature(input: VerifyTwilioSignatureInput): boolean {
  if (
    typeof input.signature !== "string"
    || input.signature.trim().length === 0
    || typeof input.webhookUrl !== "string"
    || !input.webhookUrl.startsWith("https://")
    || input.authTokens.length === 0
  ) {
    return false;
  }
  const provided = input.signature.trim();
  let matched = false;
  for (const token of input.authTokens) {
    if (typeof token !== "string" || token.length === 0) continue;
    const expected = computeTwilioSignature(input.webhookUrl, input.params, token);
    if (timingSafeBase64Equal(provided, expected)) {
      matched = true;
    }
  }
  return matched;
}

export type TwilioWebhookEvent =
  | {
      readonly kind: "delivery_status";
      readonly providerMessageId: string;
      readonly status: "queued" | "sent" | "delivered" | "failed";
      readonly errorCode: string | null;
      readonly occurredAt: string;
    }
  | {
      readonly kind: "sms_opt_out";
      readonly fromE164: string;
      readonly keyword: string;
      readonly providerMessageId: string | null;
      readonly occurredAt: string;
    };

export interface TwilioWebhookRequest {
  readonly method?: string;
  readonly rawBody: string | Uint8Array;
  readonly headers?: Readonly<Record<string, string | undefined>>;
}

export interface TwilioWebhookResponse {
  readonly status: number;
  readonly body: string | Readonly<Record<string, unknown>>;
}

export interface TwilioWebhookHandlerOptions {
  readonly webhookUrl: string;
  readonly authTokens: readonly string[];
  readonly onEvent: (event: TwilioWebhookEvent) => Promise<void> | void;
  readonly maxBodyBytes?: number;
  readonly clock?: () => number;
}

function readHeaderCaseInsensitive(
  headers: Readonly<Record<string, string | undefined>> | undefined,
  name: string,
): string | undefined {
  if (!headers) return undefined;
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === target) {
      return value;
    }
  }
  return undefined;
}

function parseFormParams(rawText: string): Record<string, string> {
  const search = new URLSearchParams(rawText);
  const out: Record<string, string> = {};
  for (const [key, value] of search.entries()) {
    out[key] = value;
  }
  return out;
}

export function createTwilioWebhookHandler(
  options: TwilioWebhookHandlerOptions,
): (req: TwilioWebhookRequest) => Promise<TwilioWebhookResponse> {
  if (!options.webhookUrl.startsWith("https://")) {
    throw new TypeError("createTwilioWebhookHandler requires an https:// webhookUrl");
  }
  const maxBodyBytes = options.maxBodyBytes ?? MAX_WEBHOOK_BODY_BYTES;
  const clock = options.clock ?? (() => Date.now());

  return async (req: TwilioWebhookRequest): Promise<TwilioWebhookResponse> => {
    if (req.method === "OPTIONS") {
      return { status: 200, body: "ok" };
    }

    const rawBytes =
      typeof req.rawBody === "string"
        ? Buffer.from(req.rawBody, "utf8")
        : Buffer.from(req.rawBody);

    if (rawBytes.byteLength > maxBodyBytes) {
      return { status: 413, body: { error: "Payload too large" } };
    }

    const rawText = rawBytes.toString("utf8");
    const params = parseFormParams(rawText);
    const signature = readHeaderCaseInsensitive(req.headers, "x-twilio-signature");

    if (
      !verifyTwilioSignature({
        webhookUrl: options.webhookUrl,
        params,
        signature,
        authTokens: options.authTokens,
      })
    ) {
      return { status: 401, body: { error: "Unauthorized" } };
    }

    const occurredAt = new Date(clock()).toISOString();
    const optOutType = params["OptOutType"]?.trim().toUpperCase();
    const bodyWord = params["Body"]?.trim().toUpperCase();
    const from = params["From"]?.trim();

    if (
      from
      && isValidE164Phone(from)
      && ((optOutType && STOP_KEYWORDS.has(optOutType))
        || (bodyWord && STOP_KEYWORDS.has(bodyWord)))
    ) {
      await options.onEvent({
        kind: "sms_opt_out",
        fromE164: from,
        keyword: optOutType && STOP_KEYWORDS.has(optOutType) ? optOutType : bodyWord!,
        providerMessageId: params["MessageSid"]?.trim() || null,
        occurredAt,
      });
      return { status: 200, body: "ok" };
    }

    const messageSid = params["MessageSid"]?.trim();
    const rawStatus = params["MessageStatus"]?.trim().toLowerCase();
    if (messageSid && rawStatus && Object.hasOwn(DELIVERY_STATUS_MAP, rawStatus)) {
      await options.onEvent({
        kind: "delivery_status",
        providerMessageId: messageSid,
        status: DELIVERY_STATUS_MAP[rawStatus]!,
        errorCode: params["ErrorCode"]?.trim() || null,
        occurredAt,
      });
      return { status: 200, body: "ok" };
    }

    return { status: 200, body: { ignored: true } };
  };
}
