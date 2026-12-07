/**
 * Postscript `X-Postscript-Signature` (raw-body HMAC-SHA256) webhook verifier and event normalizer.
 * Uses `verifyHmacSha256` and `MAX_WEBHOOK_BODY_BYTES` from `@openlup/platform/adapter-kit`.
 */

import { MAX_WEBHOOK_BODY_BYTES, verifyHmacSha256 } from "@openlup/platform/adapter-kit";

export type PostscriptWebhookEvent =
  | {
      readonly kind: "subscriber_opted_in" | "subscriber_opted_out";
      readonly subscriberId: string;
      readonly occurredAt: string;
    }
  | {
      readonly kind: "message_delivered" | "message_failed";
      readonly messageId: string;
      readonly occurredAt: string;
    };

export interface PostscriptWebhookRequest {
  readonly method?: string;
  readonly rawBody: string | Uint8Array;
  readonly headers?: Readonly<Record<string, string | undefined>>;
}

export interface PostscriptWebhookResponse {
  readonly status: number;
  readonly body: string | Readonly<Record<string, unknown>>;
}

export interface PostscriptWebhookHandlerOptions {
  readonly secrets: readonly string[];
  readonly onEvent: (event: PostscriptWebhookEvent) => Promise<void> | void;
  readonly maxBodyBytes?: number;
  readonly clock?: () => number;
}

const EVENT_TYPE_MAP: Readonly<Record<string, PostscriptWebhookEvent["kind"]>> = Object.freeze({
  "subscriber.opted_in": "subscriber_opted_in",
  "subscriber.opted_out": "subscriber_opted_out",
  "message.delivered": "message_delivered",
  "message.failed": "message_failed",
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

export function verifyPostscriptWebhookSignature(input: {
  readonly rawBody: string | Uint8Array;
  readonly signature: string | undefined;
  readonly secrets: readonly string[];
}): boolean {
  if (!input.signature || input.secrets.length === 0) {
    return false;
  }
  return verifyHmacSha256({
    payload: input.rawBody,
    signature: input.signature.trim(),
    secrets: input.secrets,
    encoding: "hex",
  });
}

export function createPostscriptWebhookHandler(
  options: PostscriptWebhookHandlerOptions,
): (req: PostscriptWebhookRequest) => Promise<PostscriptWebhookResponse> {
  const maxBodyBytes = options.maxBodyBytes ?? MAX_WEBHOOK_BODY_BYTES;
  const clock = options.clock ?? (() => Date.now());

  return async (req: PostscriptWebhookRequest): Promise<PostscriptWebhookResponse> => {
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

    const signature = readHeaderCaseInsensitive(req.headers, "x-postscript-signature");
    if (
      !verifyPostscriptWebhookSignature({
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
    const rawType = typeof obj["type"] === "string" ? obj["type"] : "";
    if (!Object.hasOwn(EVENT_TYPE_MAP, rawType)) {
      return { status: 200, body: { ignored: true } };
    }
    const kind = EVENT_TYPE_MAP[rawType]!;
    const occurredAt =
      typeof obj["occurred_at"] === "string" && obj["occurred_at"].trim().length > 0
        ? obj["occurred_at"]
        : new Date(clock()).toISOString();

    if (kind === "subscriber_opted_in" || kind === "subscriber_opted_out") {
      const subscriberId =
        typeof obj["subscriber_id"] === "string" ? obj["subscriber_id"].trim() : "";
      if (!subscriberId) {
        return { status: 200, body: { ignored: true } };
      }
      await options.onEvent({ kind, subscriberId, occurredAt });
      return { status: 200, body: "ok" };
    }

    const messageId = typeof obj["message_id"] === "string" ? obj["message_id"].trim() : "";
    if (!messageId) {
      return { status: 200, body: { ignored: true } };
    }
    await options.onEvent({ kind, messageId, occurredAt });
    return { status: 200, body: "ok" };
  };
}
