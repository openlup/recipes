import {
  createRetryAfterCooldown,
  verifyHmacSha256,
  type RetryAfterCooldown,
} from "@openlup/platform/adapter-kit";
import type {
  ExternalFraudAddress,
  ExternalFraudCapabilities,
  ExternalFraudDecision,
  ExternalFraudEvaluationPhase,
  ExternalFraudEvaluationRequest,
  ExternalFraudEvaluationResult,
  ExternalFraudOutcomeKind,
  ExternalFraudOutcomeReport,
  ExternalFraudOutcomeReportResult,
  ExternalFraudPort,
} from "@openlup/platform/risk/contracts";
import {
  SIGNIFYD_WEBHOOK_SIGNATURE_HEADER,
  SignifydClientError,
  createSignifydHttpClient,
  type SignifydAddressPayload,
  type SignifydClient,
  type SignifydDecisionResponse,
  type SignifydFetchLike,
  type SignifydOutcomeEndpoint,
  type SignifydProductPayload,
} from "./client-contract.js";

export const SIGNIFYD_PROVIDER_KIND = "signifyd" as const;

export const SIGNIFYD_STATIC_CAPABILITIES: ExternalFraudCapabilities = Object.freeze({
  providerKind: SIGNIFYD_PROVIDER_KIND,
  supportsPreAuth: true,
  supportsPostAuth: true,
  supportsGuarantee: true,
  supportsAsyncWebhook: true,
});

export function projectSignifydStaticCapabilities(
  capabilities: ExternalFraudCapabilities = SIGNIFYD_STATIC_CAPABILITIES,
): ExternalFraudCapabilities {
  return {
    providerKind: capabilities.providerKind,
    supportsPreAuth: capabilities.supportsPreAuth,
    supportsPostAuth: capabilities.supportsPostAuth,
    supportsGuarantee: capabilities.supportsGuarantee,
    supportsAsyncWebhook: capabilities.supportsAsyncWebhook,
  };
}

export type SignifydExternalFraudAdapterOptions =
  | {
      readonly client: SignifydClient;
      readonly clock?: () => number;
      readonly maxCooldownSeconds?: number;
    }
  | {
      readonly apiKey: string;
      readonly fetchImpl: SignifydFetchLike;
      readonly timeoutMs?: number;
      readonly maxResponseBytes?: number;
      readonly clock?: () => number;
      readonly maxCooldownSeconds?: number;
    };

const CURRENCY_CODE_PATTERN = /^[A-Z]{3}$/u;
const CONTROL_CHAR_PATTERN = /[\r\n\u0000-\u001f\u007f]/u;
const ISO_8601_WITH_TZ_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u;

const VALID_PHASES = new Set<ExternalFraudEvaluationPhase>(["pre_auth", "post_auth"]);
const VALID_OUTCOME_KINDS = new Set<ExternalFraudOutcomeKind>([
  "approved",
  "declined",
  "cancelled",
  "fulfilled",
  "refunded",
  "chargeback",
]);

export function mapSignifydActionToDecision(
  action: string | undefined,
): ExternalFraudDecision | null {
  switch (action?.trim().toUpperCase()) {
    case "ACCEPT":
    case "APPROVE":
    case "APPROVED":
      return "approve";
    case "HOLD":
    case "REVIEW":
    case "PENDING":
      return "review";
    case "REJECT":
    case "DECLINE":
    case "DECLINED":
      return "decline";
    default:
      return null;
  }
}

function mapOutcomeKindToEndpoint(kind: ExternalFraudOutcomeKind): SignifydOutcomeEndpoint {
  switch (kind) {
    case "fulfilled":
      return "fulfillments";
    case "cancelled":
    case "declined":
      return "cancels";
    case "refunded":
    case "chargeback":
      return "returns";
    case "approved":
      return "transactions";
  }
}

function trimNonBlank(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > maxLength) return undefined;
  return trimmed;
}

function mapAddress(addr: ExternalFraudAddress): SignifydAddressPayload {
  return {
    countryCode: addr.countryCode.trim().toUpperCase(),
    ...(addr.postalCode !== undefined ? { postalCode: addr.postalCode.trim() } : {}),
    ...(addr.city !== undefined ? { city: addr.city.trim() } : {}),
    ...(addr.subdivision !== undefined ? { provinceCode: addr.subdivision.trim() } : {}),
  };
}

function extractReasonCodes(response: SignifydDecisionResponse): readonly string[] {
  const codes: string[] = [];
  if (Array.isArray(response.decision?.reasonCodes)) {
    for (const raw of response.decision.reasonCodes) {
      const normalized = trimNonBlank(raw, 128);
      if (normalized) codes.push(normalized);
    }
  }
  const singleReason = trimNonBlank(response.decision?.checkpointActionReason, 128);
  if (singleReason && !codes.includes(singleReason)) {
    codes.push(singleReason);
  }
  return codes;
}

function extractGuaranteeEligible(
  response: SignifydDecisionResponse,
  decision: ExternalFraudDecision,
): boolean {
  if (typeof response.guaranteeDisposition === "string") {
    return response.guaranteeDisposition.trim().toUpperCase() === "APPROVED";
  }
  if (decision === "approve" && response.coverage?.fraudChargebacks !== undefined) {
    return true;
  }
  return false;
}

function extractProviderReference(response: SignifydDecisionResponse): string | undefined {
  if (typeof response.signifydId === "number" && Number.isFinite(response.signifydId)) {
    return String(response.signifydId);
  }
  return trimNonBlank(response.signifydId, 160);
}

function mapEvaluateFailure(
  err: unknown,
  cooldown: RetryAfterCooldown,
): ExternalFraudEvaluationResult {
  if (err instanceof SignifydClientError) {
    if (err.kind === "rate_limited") {
      cooldown.recordRetryAfter(err.retryAfterSeconds);
      return {
        outcome: "refused",
        reasonCodes: ["rate_limited"],
        retryable: true,
        message: "Signifyd API rate limit exceeded.",
      };
    }
    if (err.kind === "auth_failed" || err.kind === "invalid_config") {
      return {
        outcome: "refused",
        reasonCodes: ["configuration_error"],
        retryable: false,
        message: "Signifyd adapter configuration or credentials were rejected.",
      };
    }
    return {
      outcome: "refused",
      reasonCodes: [err.kind],
      retryable: err.retryable,
      message: err.retryable
        ? "Signifyd fraud evaluation service is temporarily unavailable."
        : "Signifyd rejected the fraud evaluation request.",
    };
  }
  return {
    outcome: "refused",
    reasonCodes: ["provider_unavailable"],
    retryable: true,
    message: "Signifyd fraud evaluation failed.",
  };
}

function mapOutcomeFailure(
  err: unknown,
  cooldown: RetryAfterCooldown,
): ExternalFraudOutcomeReportResult {
  if (err instanceof SignifydClientError) {
    if (err.kind === "rate_limited") {
      cooldown.recordRetryAfter(err.retryAfterSeconds);
      return {
        outcome: "refused",
        retryable: true,
        message: "Signifyd API rate limit exceeded.",
      };
    }
    if (err.kind === "auth_failed" || err.kind === "invalid_config") {
      return {
        outcome: "refused",
        retryable: false,
        message: "Signifyd adapter configuration or credentials were rejected.",
      };
    }
    return {
      outcome: "refused",
      retryable: err.retryable,
      message: err.retryable
        ? "Signifyd outcome reporting service is temporarily unavailable."
        : "Signifyd rejected the outcome report.",
    };
  }
  return {
    outcome: "refused",
    retryable: true,
    message: "Signifyd outcome reporting failed.",
  };
}

export function createSignifydExternalFraudAdapter(
  options: SignifydExternalFraudAdapterOptions,
): ExternalFraudPort {
  const client: SignifydClient =
    "client" in options
      ? options.client
      : createSignifydHttpClient({
          apiKey: options.apiKey,
          fetchImpl: options.fetchImpl,
          ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
          ...(options.maxResponseBytes !== undefined
            ? { maxResponseBytes: options.maxResponseBytes }
            : {}),
          ...(options.clock !== undefined ? { clock: options.clock } : {}),
        });

  const cooldown = createRetryAfterCooldown({
    ...(options.clock !== undefined ? { clock: options.clock } : {}),
    ...(options.maxCooldownSeconds !== undefined
      ? { maxCooldownSeconds: options.maxCooldownSeconds }
      : {}),
  });

  return Object.freeze({
    capabilities(): ExternalFraudCapabilities {
      return SIGNIFYD_STATIC_CAPABILITIES;
    },

    async evaluateOrder(
      request: ExternalFraudEvaluationRequest,
    ): Promise<ExternalFraudEvaluationResult> {
      const idempotencyKey = trimNonBlank(request.idempotencyKey, 160);
      if (!idempotencyKey || CONTROL_CHAR_PATTERN.test(idempotencyKey)) {
        return {
          outcome: "refused",
          reasonCodes: ["invalid_idempotency_key"],
          retryable: false,
          message: "idempotencyKey must be a non-blank string without control characters.",
        };
      }
      const orderId = trimNonBlank(request.orderId, 128);
      if (!orderId) {
        return {
          outcome: "refused",
          reasonCodes: ["invalid_order_id"],
          retryable: false,
          message: "orderId must be a non-blank string.",
        };
      }
      if (
        typeof request.amountMinor !== "number" ||
        !Number.isSafeInteger(request.amountMinor) ||
        request.amountMinor < 0
      ) {
        return {
          outcome: "refused",
          reasonCodes: ["invalid_amount"],
          retryable: false,
          message: "amountMinor must be a non-negative safe integer.",
        };
      }
      const currencyCode =
        typeof request.currencyCode === "string" ? request.currencyCode.trim() : "";
      if (!CURRENCY_CODE_PATTERN.test(currencyCode)) {
        return {
          outcome: "refused",
          reasonCodes: ["invalid_currency_code"],
          retryable: false,
          message: "currencyCode must be a 3-letter uppercase ISO-4217 code.",
        };
      }
      if (!VALID_PHASES.has(request.phase)) {
        return {
          outcome: "refused",
          reasonCodes: ["invalid_phase"],
          retryable: false,
          message: "phase must be pre_auth or post_auth.",
        };
      }

      if (cooldown.isCoolingDown()) {
        return {
          outcome: "refused",
          reasonCodes: ["rate_limited"],
          retryable: true,
          message: "Signifyd adapter is cooling down after a rate limit response.",
        };
      }

      const products: SignifydProductPayload[] | undefined = request.items?.map((item) => ({
        itemId: item.sku,
        itemQuantity: item.quantity,
        itemPrice: item.unitAmountMinor / 100,
        ...(item.category !== undefined ? { itemCategory: item.category } : {}),
      }));

      try {
        const response = await client.evaluateOrder({
          phase: request.phase,
          idempotencyKey,
          payload: {
            orderId,
            purchase: {
              totalPrice: request.amountMinor / 100,
              currency: currencyCode,
              ...(request.ipAddressHash !== undefined
                ? { browserIpAddressHash: request.ipAddressHash }
                : {}),
              ...(products !== undefined && products.length > 0 ? { products } : {}),
              ...(request.shippingAddress !== undefined
                ? {
                    shipments: [
                      { destination: { address: mapAddress(request.shippingAddress) } },
                    ],
                  }
                : {}),
            },
            ...(request.customerId !== undefined || request.customerEmailHash !== undefined
              ? {
                  userAccount: {
                    ...(request.customerId !== undefined ? { username: request.customerId } : {}),
                    ...(request.customerEmailHash !== undefined
                      ? { emailHash: request.customerEmailHash }
                      : {}),
                  },
                }
              : {}),
            ...(request.paymentMethodKind !== undefined || request.billingAddress !== undefined
              ? {
                  transactions: [
                    {
                      ...(request.paymentMethodKind !== undefined
                        ? { paymentMethod: request.paymentMethodKind }
                        : {}),
                      ...(request.billingAddress !== undefined
                        ? { billingAddress: mapAddress(request.billingAddress) }
                        : {}),
                    },
                  ],
                }
              : {}),
            ...(request.metadata !== undefined ? { tags: request.metadata } : {}),
          },
          ...(request.signal !== undefined ? { signal: request.signal } : {}),
        });

        const decision = mapSignifydActionToDecision(response.decision?.checkpointAction);
        if (!decision) {
          return {
            outcome: "refused",
            reasonCodes: ["malformed_response"],
            retryable: true,
            message: "Signifyd returned an unrecognized decision checkpoint action.",
          };
        }

        const rawScore = response.decision?.score;
        const score =
          typeof rawScore === "number" && Number.isFinite(rawScore) && rawScore >= 0
            ? rawScore
            : undefined;
        const providerReference = extractProviderReference(response);
        const reasonCodes = extractReasonCodes(response);
        const guaranteeEligible = extractGuaranteeEligible(response, decision);

        return {
          outcome: "evaluated",
          decision,
          ...(score !== undefined ? { score } : {}),
          reasonCodes,
          guaranteeEligible,
          ...(providerReference !== undefined ? { providerReference } : {}),
          retryable: false,
        };
      } catch (err) {
        return mapEvaluateFailure(err, cooldown);
      }
    },

    async reportOutcome(
      request: ExternalFraudOutcomeReport,
    ): Promise<ExternalFraudOutcomeReportResult> {
      const idempotencyKey = trimNonBlank(request.idempotencyKey, 160);
      if (!idempotencyKey || CONTROL_CHAR_PATTERN.test(idempotencyKey)) {
        return {
          outcome: "refused",
          retryable: false,
          message: "idempotencyKey must be a non-blank string without control characters.",
        };
      }
      const orderId = trimNonBlank(request.orderId, 128);
      if (!orderId) {
        return {
          outcome: "refused",
          retryable: false,
          message: "orderId must be a non-blank string.",
        };
      }
      if (!VALID_OUTCOME_KINDS.has(request.outcomeKind)) {
        return {
          outcome: "refused",
          retryable: false,
          message: "outcomeKind must be a valid ExternalFraudOutcomeKind.",
        };
      }
      const occurredAtIso =
        typeof request.occurredAtIso === "string" ? request.occurredAtIso.trim() : "";
      if (
        !ISO_8601_WITH_TZ_PATTERN.test(occurredAtIso) ||
        Number.isNaN(Date.parse(occurredAtIso))
      ) {
        return {
          outcome: "refused",
          retryable: false,
          message: "occurredAtIso must be a valid ISO-8601 timestamp with timezone.",
        };
      }

      if (cooldown.isCoolingDown()) {
        return {
          outcome: "refused",
          retryable: true,
          message: "Signifyd adapter is cooling down after a rate limit response.",
        };
      }

      const providerReference = trimNonBlank(request.providerReference, 160);
      const reasonCode = trimNonBlank(request.reasonCode, 128);

      try {
        await client.reportOutcome({
          endpoint: mapOutcomeKindToEndpoint(request.outcomeKind),
          idempotencyKey,
          payload: {
            orderId,
            ...(providerReference !== undefined ? { signifydId: providerReference } : {}),
            outcomeKind: request.outcomeKind,
            occurredAt: occurredAtIso,
            ...(reasonCode !== undefined ? { reasonCode } : {}),
          },
          ...(request.signal !== undefined ? { signal: request.signal } : {}),
        });
        return { outcome: "recorded" };
      } catch (err) {
        return mapOutcomeFailure(err, cooldown);
      }
    },
  });
}

export interface VerifySignifydWebhookInput {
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
 * Verifies a Signifyd webhook request using the `x-signifyd-sec-hmac-sha256`
 * base64-encoded HMAC-SHA256 signature over the raw request body.
 */
export function verifySignifydWebhook(input: VerifySignifydWebhookInput): boolean {
  const signature = readHeaderCaseInsensitive(input.headers, SIGNIFYD_WEBHOOK_SIGNATURE_HEADER);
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

export type SignifydWebhookNormalizationResult =
  | {
      readonly ok: true;
      readonly topic: string;
      readonly orderId: string;
      readonly providerReference?: string;
      readonly decision: ExternalFraudDecision;
      readonly score?: number;
      readonly guaranteeEligible: boolean;
      readonly reasonCodes: readonly string[];
    }
  | {
      readonly ok: false;
      readonly reason: "invalid_signature" | "invalid_payload";
      readonly message: string;
    };

export function normalizeSignifydWebhookEvent(
  input: VerifySignifydWebhookInput,
): SignifydWebhookNormalizationResult {
  if (!verifySignifydWebhook(input)) {
    return {
      ok: false,
      reason: "invalid_signature",
      message: "Signifyd webhook signature verification failed.",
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
      message: "Signifyd webhook body is not valid JSON.",
    };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return {
      ok: false,
      reason: "invalid_payload",
      message: "Signifyd webhook payload must be a JSON object.",
    };
  }

  const record = parsed as SignifydDecisionResponse & { readonly topic?: string };
  const orderId = trimNonBlank(record.orderId, 128);
  const decision = mapSignifydActionToDecision(
    record.decision?.checkpointAction ?? record.guaranteeDisposition,
  );
  if (!orderId || !decision) {
    return {
      ok: false,
      reason: "invalid_payload",
      message: "Signifyd webhook payload is missing required orderId or decision fields.",
    };
  }

  const topic =
    trimNonBlank(readHeaderCaseInsensitive(input.headers, "x-signifyd-topic"), 128) ??
    trimNonBlank(record.topic, 128) ??
    "cases/decision";
  const providerReference = extractProviderReference(record);
  const rawScore = record.decision?.score;
  const score =
    typeof rawScore === "number" && Number.isFinite(rawScore) && rawScore >= 0
      ? rawScore
      : undefined;

  return {
    ok: true,
    topic,
    orderId,
    ...(providerReference !== undefined ? { providerReference } : {}),
    decision,
    ...(score !== undefined ? { score } : {}),
    guaranteeEligible: extractGuaranteeEligible(record, decision),
    reasonCodes: extractReasonCodes(record),
  };
}
