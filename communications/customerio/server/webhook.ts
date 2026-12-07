/**
 * Customer.io Reporting Webhook canonical HMAC-SHA256 verifier and normalizer.
 *
 * Customer.io signs webhooks with:
 *   Header `X-CIO-Timestamp`: Unix epoch seconds
 *   Header `X-CIO-Signature`: hex HMAC-SHA256(secret, `v0:${timestamp}:${rawBody}`)
 *
 * Uses `verifyHmacSha256` and `MAX_WEBHOOK_BODY_BYTES` from `@openlup/platform/adapter-kit`
 * and enforces a configurable timestamp skew guard via injected `clock`.
 */

import { MAX_WEBHOOK_BODY_BYTES, verifyHmacSha256 } from "@openlup/platform/adapter-kit";

const DEFAULT_TOLERANCE_SECONDS = 300;

export interface CustomerIoWebhookEvent {
  readonly kind:
    | "email_unsubscribed"
    | "email_bounced"
    | "email_spammed"
    | "sms_unsubscribed"
    | "sms_delivered"
    | "sms_failed";
  readonly customerId: string;
  readonly eventId: string;
  readonly occurredAt: string;
}

export interface CustomerIoWebhookRequest {
  readonly method?: string;
  readonly rawBody: string | Uint8Array;
  readonly headers?: Readonly<Record<string, string | undefined>>;
}

export interface CustomerIoWebhookResponse {
  readonly status: number;
  readonly body: string | Readonly<Record<string, unknown>>;
}

export interface CustomerIoWebhookHandlerOptions {
  readonly secrets: readonly string[];
  readonly onEvent: (event: CustomerIoWebhookEvent) => Promise<void> | void;
  readonly toleranceSeconds?: number;
  readonly maxBodyBytes?: number;
  readonly clock?: () => number;
}

const METRIC_MAP: Readonly<Record<string, CustomerIoWebhookEvent["kind"]>> = Object.freeze({
  email_unsubscribed: "email_unsubscribed",
  email_bounced: "email_bounced",
  email_spammed: "email_spammed",
  sms_unsubscribed: "sms_unsubscribed",
  sms_delivered: "sms_delivered",
  sms_failed: "sms_failed",
});

function readHeaderCaseInsensitive(
  headers: Readonly<Record<string, string | undefined>> | undefined,
  name: string,
): string | undefined {
  if (!headers) return undefined;
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === target) return value;
  }
  return undefined;
}

export function verifyCustomerIoWebhookSignature(input: {
  readonly rawBody: string | Uint8Array;
  readonly timestamp: string | undefined;
  readonly signature: string | undefined;
  readonly secrets: readonly string[];
  readonly toleranceSeconds?: number;
  readonly clock?: () => number;
}): boolean {
  if (
    !input.timestamp
    || !input.signature
    || input.secrets.length === 0
    || !/^\d+$/u.test(input.timestamp.trim())
  ) {
    return false;
  }

  const tsSeconds = Number.parseInt(input.timestamp.trim(), 10);
  if (!Number.isSafeInteger(tsSeconds) || tsSeconds <= 0) {
    return false;
  }

  const clock = input.clock ?? (() => Date.now());
  const nowSeconds = Math.floor(clock() / 1000);
  const tolerance = input.toleranceSeconds ?? DEFAULT_TOLERANCE_SECONDS;
  if (Math.abs(nowSeconds - tsSeconds) > tolerance) {
    return false;
  }

  const rawText =
    typeof input.rawBody === "string"
      ? input.rawBody
      : Buffer.from(input.rawBody).toString("utf8");
  const canonicalPayload = `v0:${tsSeconds}:${rawText}`;

  return verifyHmacSha256({
    payload: canonicalPayload,
    signature: input.signature.trim(),
    secrets: input.secrets,
    encoding: "hex",
  });
}

export function createCustomerIoWebhookHandler(
  options: CustomerIoWebhookHandlerOptions,
): (req: CustomerIoWebhookRequest) => Promise<CustomerIoWebhookResponse> {
  const maxBodyBytes = options.maxBodyBytes ?? MAX_WEBHOOK_BODY_BYTES;
  const clock = options.clock ?? (() => Date.now());

  return async (req: CustomerIoWebhookRequest): Promise<CustomerIoWebhookResponse> => {
    if (req.method === "OPTIONS") return { status: 200, body: "ok" };

    const rawBytes =
      typeof req.rawBody === "string"
        ? Buffer.from(req.rawBody, "utf8")
        : Buffer.from(req.rawBody);

    if (rawBytes.byteLength > maxBodyBytes) {
      return { status: 413, body: { error: "Payload too large" } };
    }

    const timestamp = readHeaderCaseInsensitive(req.headers, "x-cio-timestamp");
    const signature = readHeaderCaseInsensitive(req.headers, "x-cio-signature");

    if (
      !verifyCustomerIoWebhookSignature({
        rawBody: rawBytes,
        timestamp,
        signature,
        secrets: options.secrets,
        ...(options.toleranceSeconds !== undefined
          ? { toleranceSeconds: options.toleranceSeconds }
          : {}),
        clock,
      })
    ) {
      return { status: 401, body: { error: "Unauthorized" } };
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBytes.toString("utf8"));
    } catch {
      return { status: 400, body: { error: "Invalid JSON payload" } };
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { status: 400, body: { error: "Invalid JSON payload" } };
    }

    const obj = parsed as Record<string, unknown>;
    const metric = typeof obj["metric"] === "string" ? obj["metric"] : "";
    if (!Object.hasOwn(METRIC_MAP, metric)) {
      return { status: 200, body: { ignored: true } };
    }

    const data =
      obj["data"] && typeof obj["data"] === "object" && !Array.isArray(obj["data"])
        ? (obj["data"] as Record<string, unknown>)
        : {};
    const customerId =
      typeof data["customer_id"] === "string" ? data["customer_id"].trim() : "";
    const eventId = typeof obj["event_id"] === "string" ? obj["event_id"].trim() : "";
    if (!customerId || !eventId) {
      return { status: 200, body: { ignored: true } };
    }

    const ts =
      typeof obj["timestamp"] === "number" && Number.isFinite(obj["timestamp"])
        ? new Date(obj["timestamp"] * 1000).toISOString()
        : new Date(clock()).toISOString();

    await options.onEvent({
      kind: METRIC_MAP[metric]!,
      customerId,
      eventId,
      occurredAt: ts,
    });
    return { status: 200, body: "ok" };
  };
}
