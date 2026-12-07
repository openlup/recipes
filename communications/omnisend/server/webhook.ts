/**
 * Omnisend `X-Omnisend-Signature` (raw-body HMAC-SHA256) webhook verifier and normalizer.
 */

import { MAX_WEBHOOK_BODY_BYTES, verifyHmacSha256 } from "@openlup/platform/adapter-kit";

export interface OmnisendWebhookEvent {
  readonly kind: "contact_subscribed" | "contact_unsubscribed" | "contact_bounced";
  readonly contactId: string;
  readonly channel: "email" | "sms";
  readonly occurredAt: string;
}

export interface OmnisendWebhookRequest {
  readonly method?: string;
  readonly rawBody: string | Uint8Array;
  readonly headers?: Readonly<Record<string, string | undefined>>;
}

export interface OmnisendWebhookResponse {
  readonly status: number;
  readonly body: string | Readonly<Record<string, unknown>>;
}

export interface OmnisendWebhookHandlerOptions {
  readonly secrets: readonly string[];
  readonly onEvent: (event: OmnisendWebhookEvent) => Promise<void> | void;
  readonly maxBodyBytes?: number;
  readonly clock?: () => number;
}

const EVENT_MAP: Readonly<Record<string, OmnisendWebhookEvent["kind"]>> = Object.freeze({
  "contact.subscribed": "contact_subscribed",
  "contact.unsubscribed": "contact_unsubscribed",
  "contact.bounced": "contact_bounced",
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

export function verifyOmnisendWebhookSignature(input: {
  readonly rawBody: string | Uint8Array;
  readonly signature: string | undefined;
  readonly secrets: readonly string[];
}): boolean {
  if (!input.signature || input.secrets.length === 0) return false;
  return verifyHmacSha256({
    payload: input.rawBody,
    signature: input.signature.trim(),
    secrets: input.secrets,
    encoding: "hex",
  });
}

export function createOmnisendWebhookHandler(
  options: OmnisendWebhookHandlerOptions,
): (req: OmnisendWebhookRequest) => Promise<OmnisendWebhookResponse> {
  const maxBodyBytes = options.maxBodyBytes ?? MAX_WEBHOOK_BODY_BYTES;
  const clock = options.clock ?? (() => Date.now());

  return async (req: OmnisendWebhookRequest): Promise<OmnisendWebhookResponse> => {
    if (req.method === "OPTIONS") return { status: 200, body: "ok" };

    const rawBytes =
      typeof req.rawBody === "string"
        ? Buffer.from(req.rawBody, "utf8")
        : Buffer.from(req.rawBody);

    if (rawBytes.byteLength > maxBodyBytes) {
      return { status: 413, body: { error: "Payload too large" } };
    }

    const signature = readHeaderCaseInsensitive(req.headers, "x-omnisend-signature");
    if (
      !verifyOmnisendWebhookSignature({
        rawBody: rawBytes,
        signature,
        secrets: options.secrets,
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
    const rawEvent = typeof obj["event"] === "string" ? obj["event"] : "";
    if (!Object.hasOwn(EVENT_MAP, rawEvent)) {
      return { status: 200, body: { ignored: true } };
    }
    const contactId = typeof obj["contactID"] === "string" ? obj["contactID"].trim() : "";
    if (!contactId) {
      return { status: 200, body: { ignored: true } };
    }
    const channel = obj["channel"] === "sms" ? "sms" : "email";
    const occurredAt =
      typeof obj["occurredAt"] === "string" && obj["occurredAt"].trim().length > 0
        ? obj["occurredAt"]
        : new Date(clock()).toISOString();

    await options.onEvent({
      kind: EVENT_MAP[rawEvent]!,
      contactId,
      channel,
      occurredAt,
    });
    return { status: 200, body: "ok" };
  };
}
