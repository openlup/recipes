import {
  createRetryAfterCooldown,
  verifyHmacSha256,
  type RetryAfterCooldown,
} from "@openlup/platform/adapter-kit";
import type {
  CancelReturnRequest,
  CancelReturnResult,
  CreateReturnRequest,
  CreateReturnResult,
  GetReturnStatusRequest,
  GetReturnStatusResult,
  ReturnFailureReason,
  ReturnStatus,
  ReturnsPort,
  ReturnsPortCapabilities,
} from "@openlup/platform/fulfillment/contracts";
import {
  LOOP_RETURNS_WEBHOOK_SIGNATURE_HEADER,
  LoopReturnsClientError,
  createLoopReturnsHttpClient,
  type LoopReturnsClient,
  type LoopReturnsFetchLike,
  type LoopReturnsRecordPayload,
} from "./client-contract.js";

export const LOOP_RETURNS_PROVIDER_KIND = "loop_returns" as const;

export const LOOP_RETURNS_STATIC_CAPABILITIES: ReturnsPortCapabilities = Object.freeze({
  providerKind: LOOP_RETURNS_PROVIDER_KIND,
  supportsRmaCreate: true,
  supportsReturnLabel: true,
  supportsExchange: true,
  supportsInspectionWebhook: true,
});

export function projectLoopReturnsStaticCapabilities(
  capabilities: ReturnsPortCapabilities = LOOP_RETURNS_STATIC_CAPABILITIES,
): ReturnsPortCapabilities {
  return {
    providerKind: capabilities.providerKind,
    supportsRmaCreate: capabilities.supportsRmaCreate,
    supportsReturnLabel: capabilities.supportsReturnLabel,
    supportsExchange: capabilities.supportsExchange,
    supportsInspectionWebhook: capabilities.supportsInspectionWebhook,
    ...(capabilities.supportedCountries !== undefined
      ? { supportedCountries: [...capabilities.supportedCountries] }
      : {}),
  };
}

export type LoopReturnsAdapterOptions =
  | {
      readonly client: LoopReturnsClient;
      readonly supportedCountries?: readonly string[];
      readonly clock?: () => number;
      readonly maxCooldownSeconds?: number;
    }
  | {
      readonly apiKey: string;
      readonly fetchImpl: LoopReturnsFetchLike;
      readonly supportedCountries?: readonly string[];
      readonly timeoutMs?: number;
      readonly maxResponseBytes?: number;
      readonly clock?: () => number;
      readonly maxCooldownSeconds?: number;
    };

const CONTROL_CHAR_PATTERN = /[\r\n\u0000-\u001f\u007f]/u;
const SAFE_RMA_REFERENCE_PATTERN = /^[A-Za-z0-9._:-]{1,160}$/u;
const ISO_COUNTRY_PATTERN = /^[A-Z]{2}$/u;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/u;
const ISO_8601_WITH_TZ_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u;

export function mapLoopReturnsStateToStatus(rawState: string | undefined): ReturnStatus {
  switch (rawState?.trim().toLowerCase()) {
    case "open":
    case "pending":
    case "requested":
      return "requested";
    case "approved":
      return "approved";
    case "label_created":
    case "label_issued":
      return "label_issued";
    case "in_transit":
    case "shipped":
      return "in_transit";
    case "delivered":
    case "received":
      return "received";
    case "inspected":
    case "processing":
      return "inspected";
    case "closed":
    case "refunded":
    case "completed":
      return "refunded";
    case "rejected":
    case "denied":
      return "rejected";
    case "cancelled":
    case "canceled":
    case "expired":
      return "cancelled";
    default:
      return "requested";
  }
}

function trimOptional(value: string | null | undefined, maxLength: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;
  return trimmed.length <= maxLength ? trimmed : trimmed.slice(0, maxLength);
}

function normalizeHttpsUrl(value: string | null | undefined): string | undefined {
  const trimmed = trimOptional(value, 2048);
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "https:" ? parsed.toString() : undefined;
  } catch {
    return undefined;
  }
}

function normalizeIsoTimestamp(value: string | null | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;
  if (ISO_8601_WITH_TZ_PATTERN.test(trimmed) && !Number.isNaN(Date.parse(trimmed))) {
    return trimmed;
  }
  const parsedMs = Date.parse(trimmed);
  if (!Number.isNaN(parsedMs)) {
    return new Date(parsedMs).toISOString();
  }
  return undefined;
}

function isSafeRmaReference(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 160) return false;
  if (CONTROL_CHAR_PATTERN.test(value)) return false;
  if (trimmed === "." || trimmed === ".." || trimmed.includes("..")) return false;
  return SAFE_RMA_REFERENCE_PATTERN.test(trimmed);
}

function isNonBlankSafeString(value: unknown, maxLength: number): value is string {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > maxLength) return false;
  return !CONTROL_CHAR_PATTERN.test(value);
}

function mapFailureReason(
  err: unknown,
  cooldown: RetryAfterCooldown,
): { readonly reason: ReturnFailureReason; readonly retryable: boolean; readonly message: string } {
  if (err instanceof LoopReturnsClientError) {
    if (err.kind === "not_found") {
      return {
        reason: "not_found",
        retryable: false,
        message: "Return record was not found.",
      };
    }
    if (err.kind === "not_cancellable") {
      return {
        reason: "not_cancellable",
        retryable: false,
        message: "Return record can no longer be cancelled.",
      };
    }
    if (err.kind === "rate_limited") {
      cooldown.recordRetryAfter(err.retryAfterSeconds);
      return {
        reason: "rate_limited",
        retryable: true,
        message: "Loop Returns API rate limit exceeded.",
      };
    }
    if (err.kind === "auth_failed" || err.kind === "invalid_config") {
      return {
        reason: "configuration_error",
        retryable: false,
        message: "Loop Returns adapter configuration or credentials were rejected.",
      };
    }
    if (
      err.kind === "provider_unavailable" ||
      err.kind === "timeout" ||
      err.kind === "malformed_response"
    ) {
      return {
        reason: "provider_unavailable",
        retryable: true,
        message: "Loop Returns service is temporarily unavailable.",
      };
    }
    return {
      reason: "provider_rejected",
      retryable: err.retryable,
      message: "Loop Returns rejected the return request.",
    };
  }
  return {
    reason: "provider_unavailable",
    retryable: true,
    message: "Loop Returns request failed unexpectedly.",
  };
}

function normalizeSupportedCountries(
  countries: readonly string[] | undefined,
): readonly string[] | undefined {
  if (!countries || countries.length === 0) return undefined;
  const normalized: string[] = [];
  const seen = new Set<string>();
  for (const code of countries) {
    const upper = code.trim().toUpperCase();
    if (!ISO_COUNTRY_PATTERN.test(upper)) {
      throw new LoopReturnsClientError("invalid_config", "LOOP_RETURNS_INVALID_COUNTRY", {
        retryable: false,
      });
    }
    if (!seen.has(upper)) {
      seen.add(upper);
      normalized.push(upper);
    }
  }
  return Object.freeze(normalized);
}

export function createLoopReturnsAdapter(options: LoopReturnsAdapterOptions): ReturnsPort {
  const client: LoopReturnsClient =
    "client" in options
      ? options.client
      : createLoopReturnsHttpClient({
          apiKey: options.apiKey,
          fetchImpl: options.fetchImpl,
          ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
          ...(options.maxResponseBytes !== undefined
            ? { maxResponseBytes: options.maxResponseBytes }
            : {}),
          ...(options.clock !== undefined ? { clock: options.clock } : {}),
        });

  const supportedCountries = normalizeSupportedCountries(options.supportedCountries);
  const supportedCountrySet = supportedCountries ? new Set(supportedCountries) : undefined;

  const cooldown = createRetryAfterCooldown({
    ...(options.clock !== undefined ? { clock: options.clock } : {}),
    ...(options.maxCooldownSeconds !== undefined
      ? { maxCooldownSeconds: options.maxCooldownSeconds }
      : {}),
  });

  const staticCapabilities: ReturnsPortCapabilities = Object.freeze({
    ...LOOP_RETURNS_STATIC_CAPABILITIES,
    ...(supportedCountries !== undefined ? { supportedCountries } : {}),
  });

  return Object.freeze({
    capabilities(): ReturnsPortCapabilities {
      return projectLoopReturnsStaticCapabilities(staticCapabilities);
    },

    async createReturn(request: CreateReturnRequest): Promise<CreateReturnResult> {
      if (!isNonBlankSafeString(request.idempotencyKey, 160)) {
        return {
          outcome: "refused",
          reason: "invalid_input",
          retryable: false,
          message: "Idempotency key must be a non-blank string without control characters.",
        };
      }
      if (!isNonBlankSafeString(request.orderRef, 160)) {
        return {
          outcome: "refused",
          reason: "invalid_input",
          retryable: false,
          message: "Order reference must be a non-blank string.",
        };
      }
      if (!Array.isArray(request.items) || request.items.length === 0) {
        return {
          outcome: "refused",
          reason: "invalid_input",
          retryable: false,
          message: "At least one return line item is required.",
        };
      }

      const normalizedItems = [];
      for (const item of request.items) {
        if (
          !isNonBlankSafeString(item.sku, 128) ||
          !Number.isSafeInteger(item.quantity) ||
          item.quantity <= 0 ||
          !isNonBlankSafeString(item.reason, 256)
        ) {
          return {
            outcome: "refused",
            reason: "invalid_input",
            retryable: false,
            message: "Each return line item requires a non-blank SKU, positive integer quantity, and reason.",
          };
        }
        const note = trimOptional(item.note, 512);
        const exchangeSku = trimOptional(item.exchangeSku, 128);
        normalizedItems.push({
          sku: item.sku.trim(),
          quantity: item.quantity,
          return_reason: item.reason.trim(),
          ...(note !== undefined ? { note } : {}),
          ...(exchangeSku !== undefined ? { exchange_sku: exchangeSku } : {}),
        });
      }

      let normalizedCountry: string | undefined;
      if (request.countryCode !== undefined) {
        const upper = request.countryCode.trim().toUpperCase();
        if (!ISO_COUNTRY_PATTERN.test(upper)) {
          return {
            outcome: "refused",
            reason: "invalid_input",
            retryable: false,
            message: "Country code must be a valid ISO 3166-1 alpha-2 code.",
          };
        }
        if (supportedCountrySet && !supportedCountrySet.has(upper)) {
          return {
            outcome: "refused",
            reason: "unsupported_country",
            retryable: false,
            message: "Destination country is not supported by this Loop Returns configuration.",
          };
        }
        normalizedCountry = upper;
      }

      let normalizedEmail: string | undefined;
      if (request.customerEmail !== undefined) {
        const email = request.customerEmail.trim();
        if (!EMAIL_PATTERN.test(email)) {
          return {
            outcome: "refused",
            reason: "invalid_input",
            retryable: false,
            message: "Customer email address is invalid.",
          };
        }
        normalizedEmail = email;
      }

      if (cooldown.isCoolingDown()) {
        return {
          outcome: "refused",
          reason: "rate_limited",
          retryable: true,
          message: "Loop Returns adapter is cooling down after a rate limit response.",
        };
      }

      try {
        const record = await client.createReturn({
          idempotencyKey: request.idempotencyKey.trim(),
          payload: {
            order_name: request.orderRef.trim(),
            line_items: normalizedItems,
            ...(normalizedCountry !== undefined ? { country_code: normalizedCountry } : {}),
            ...(normalizedEmail !== undefined ? { customer_email: normalizedEmail } : {}),
            ...(request.resolution !== undefined ? { outcome: request.resolution } : {}),
          },
          ...(request.signal !== undefined ? { signal: request.signal } : {}),
        });

        const rmaReference = trimOptional(record.id, 160);
        if (!rmaReference) {
          return {
            outcome: "refused",
            reason: "provider_unavailable",
            retryable: true,
            message: "Loop Returns returned a response without a valid return reference.",
          };
        }

        const rmaNumber = trimOptional(record.rma_number, 128);
        const status = mapLoopReturnsStateToStatus(record.state ?? record.status);
        const labelUrl = normalizeHttpsUrl(record.label_url);
        const portalUrl = normalizeHttpsUrl(record.portal_url ?? record.status_page_url);

        return {
          outcome: "created",
          rmaReference,
          ...(rmaNumber !== undefined ? { rmaNumber } : {}),
          status,
          ...(labelUrl !== undefined ? { labelUrl } : {}),
          ...(portalUrl !== undefined ? { portalUrl } : {}),
          retryable: false,
        };
      } catch (err) {
        const failure = mapFailureReason(err, cooldown);
        return {
          outcome: "refused",
          reason: failure.reason,
          retryable: failure.retryable,
          message: failure.message,
        };
      }
    },

    async getReturnStatus(request: GetReturnStatusRequest): Promise<GetReturnStatusResult> {
      if (!isSafeRmaReference(request.rmaReference)) {
        return {
          outcome: "refused",
          reason: "invalid_input",
          retryable: false,
          message: "Return reference is invalid or contains unsafe characters.",
        };
      }
      if (cooldown.isCoolingDown()) {
        return {
          outcome: "refused",
          reason: "rate_limited",
          retryable: true,
          message: "Loop Returns adapter is cooling down after a rate limit response.",
        };
      }

      const rmaReference = request.rmaReference.trim();
      try {
        const record = await client.getReturnStatus({
          rmaReference,
          ...(request.signal !== undefined ? { signal: request.signal } : {}),
        });
        if (!record) {
          return {
            outcome: "refused",
            reason: "not_found",
            retryable: false,
            message: "Return record was not found.",
          };
        }

        const resolvedReference = trimOptional(record.id, 160) ?? rmaReference;
        const rmaNumber = trimOptional(record.rma_number, 128);
        const status = mapLoopReturnsStateToStatus(record.state ?? record.status);
        const updatedAtIso = normalizeIsoTimestamp(record.updated_at ?? record.created_at);
        const labelUrl = normalizeHttpsUrl(record.label_url);
        const portalUrl = normalizeHttpsUrl(record.portal_url ?? record.status_page_url);

        return {
          outcome: "found",
          rmaReference: resolvedReference,
          ...(rmaNumber !== undefined ? { rmaNumber } : {}),
          status,
          ...(updatedAtIso !== undefined ? { updatedAtIso } : {}),
          ...(labelUrl !== undefined ? { labelUrl } : {}),
          ...(portalUrl !== undefined ? { portalUrl } : {}),
          retryable: false,
        };
      } catch (err) {
        const failure = mapFailureReason(err, cooldown);
        return {
          outcome: "refused",
          reason: failure.reason,
          retryable: failure.retryable,
          message: failure.message,
        };
      }
    },

    async cancelReturn(request: CancelReturnRequest): Promise<CancelReturnResult> {
      if (!isSafeRmaReference(request.rmaReference)) {
        return {
          outcome: "refused",
          reason: "invalid_input",
          retryable: false,
          message: "Return reference is invalid or contains unsafe characters.",
        };
      }
      if (!isNonBlankSafeString(request.idempotencyKey, 160)) {
        return {
          outcome: "refused",
          reason: "invalid_input",
          retryable: false,
          message: "Idempotency key must be a non-blank string without control characters.",
        };
      }
      if (cooldown.isCoolingDown()) {
        return {
          outcome: "refused",
          reason: "rate_limited",
          retryable: true,
          message: "Loop Returns adapter is cooling down after a rate limit response.",
        };
      }

      const rmaReference = request.rmaReference.trim();
      try {
        const record = await client.cancelReturn({
          rmaReference,
          idempotencyKey: request.idempotencyKey.trim(),
          ...(request.reason !== undefined ? { reason: request.reason } : {}),
          ...(request.signal !== undefined ? { signal: request.signal } : {}),
        });
        const resolvedReference = trimOptional(record.id, 160) ?? rmaReference;
        return {
          outcome: "cancelled",
          rmaReference: resolvedReference,
          status: "cancelled",
          retryable: false,
        };
      } catch (err) {
        const failure = mapFailureReason(err, cooldown);
        return {
          outcome: "refused",
          reason: failure.reason,
          retryable: failure.retryable,
          message: failure.message,
        };
      }
    },
  });
}

export interface VerifyLoopReturnsWebhookInput {
  readonly rawBody: string | Uint8Array;
  readonly headers: Readonly<Record<string, string | string[] | undefined>> | Headers;
  readonly secrets: readonly string[];
}

function readHeaderCaseInsensitive(
  headers: Readonly<Record<string, string | string[] | undefined>> | Headers,
  name: string,
): string | undefined {
  if (headers instanceof Headers) {
    return headers.get(name) ?? undefined;
  }
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === target) {
      if (Array.isArray(value)) return value[0];
      return value;
    }
  }
  return undefined;
}

/**
 * Verifies a Loop Returns webhook request using the `X-Loop-Signature`
 * base64-encoded HMAC-SHA256 signature over the raw request body.
 */
export function verifyLoopReturnsWebhook(input: VerifyLoopReturnsWebhookInput): boolean {
  const signature = readHeaderCaseInsensitive(
    input.headers,
    LOOP_RETURNS_WEBHOOK_SIGNATURE_HEADER,
  );
  if (!signature || signature.trim().length === 0) {
    return false;
  }
  return verifyHmacSha256({
    payload: input.rawBody,
    signature: signature.trim(),
    secrets: input.secrets,
    encoding: "base64",
  });
}

export type LoopReturnsWebhookNormalizationResult =
  | {
      readonly ok: true;
      readonly topic: string;
      readonly rmaReference: string;
      readonly rmaNumber?: string;
      readonly status: ReturnStatus;
      readonly updatedAtIso?: string;
    }
  | {
      readonly ok: false;
      readonly reason: "invalid_signature" | "invalid_payload";
      readonly message: string;
    };

export function normalizeLoopReturnsWebhookEvent(
  input: VerifyLoopReturnsWebhookInput,
): LoopReturnsWebhookNormalizationResult {
  if (!verifyLoopReturnsWebhook(input)) {
    return {
      ok: false,
      reason: "invalid_signature",
      message: "Loop Returns webhook signature verification failed.",
    };
  }

  const bodyText =
    typeof input.rawBody === "string"
      ? input.rawBody
      : new TextDecoder().decode(input.rawBody);

  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    return {
      ok: false,
      reason: "invalid_payload",
      message: "Loop Returns webhook body is not valid JSON.",
    };
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return {
      ok: false,
      reason: "invalid_payload",
      message: "Loop Returns webhook payload must be a JSON object.",
    };
  }

  const record = parsed as Record<string, unknown>;
  const topic = trimOptional(
    typeof record["topic"] === "string"
      ? record["topic"]
      : typeof record["trigger"] === "string"
        ? record["trigger"]
        : undefined,
    128,
  );
  const payload = (
    typeof record["return"] === "object" && record["return"] !== null
      ? record["return"]
      : record
  ) as LoopReturnsRecordPayload;

  const rmaReference = trimOptional(payload.id, 160);
  if (!topic || !rmaReference) {
    return {
      ok: false,
      reason: "invalid_payload",
      message: "Loop Returns webhook payload is missing required topic or return id.",
    };
  }

  const rmaNumber = trimOptional(payload.rma_number, 128);
  const status = mapLoopReturnsStateToStatus(payload.state ?? payload.status);
  const updatedAtIso = normalizeIsoTimestamp(payload.updated_at ?? payload.created_at);

  return {
    ok: true,
    topic,
    rmaReference,
    ...(rmaNumber !== undefined ? { rmaNumber } : {}),
    status,
    ...(updatedAtIso !== undefined ? { updatedAtIso } : {}),
  };
}
