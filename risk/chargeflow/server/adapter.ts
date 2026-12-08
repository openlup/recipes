import {
  createRetryAfterCooldown,
  verifyHmacSha256,
  type RetryAfterCooldown,
} from "@openlup/platform/adapter-kit";
import type {
  DisputeAutomationCapabilities,
  DisputeAutomationPort,
  DisputeEvidenceKind,
  DisputeStatus,
  DisputeStatusRequest,
  DisputeStatusResult,
  DisputeSubmissionRequest,
  DisputeSubmissionResult,
} from "@openlup/platform/risk/contracts";
import {
  CHARGEFLOW_WEBHOOK_SIGNATURE_HEADER,
  ChargeflowClientError,
  createChargeflowHttpClient,
  type ChargeflowClient,
  type ChargeflowDisputeRecord,
  type ChargeflowEvidencePayload,
  type ChargeflowFetchLike,
} from "./client-contract.js";

export const CHARGEFLOW_PROVIDER_KIND = "chargeflow" as const;

export const CHARGEFLOW_STATIC_CAPABILITIES: DisputeAutomationCapabilities = Object.freeze({
  providerKind: CHARGEFLOW_PROVIDER_KIND,
  supportsEvidenceSubmission: true,
  supportsAutoRepresentment: true,
  supportsStatusSync: true,
});

export function projectChargeflowStaticCapabilities(
  capabilities: DisputeAutomationCapabilities = CHARGEFLOW_STATIC_CAPABILITIES,
): DisputeAutomationCapabilities {
  return {
    providerKind: capabilities.providerKind,
    supportsEvidenceSubmission: capabilities.supportsEvidenceSubmission,
    supportsAutoRepresentment: capabilities.supportsAutoRepresentment,
    supportsStatusSync: capabilities.supportsStatusSync,
  };
}

export type ChargeflowDisputeAutomationAdapterOptions =
  | {
      readonly client: ChargeflowClient;
      readonly clock?: () => number;
      readonly maxCooldownSeconds?: number;
    }
  | {
      readonly apiKey: string;
      readonly fetchImpl: ChargeflowFetchLike;
      readonly timeoutMs?: number;
      readonly maxResponseBytes?: number;
      readonly clock?: () => number;
      readonly maxCooldownSeconds?: number;
    };

const CURRENCY_CODE_PATTERN = /^[A-Z]{3}$/u;
const CONTROL_CHAR_PATTERN = /[\r\n\u0000-\u001f\u007f]/u;
const PATH_UNSAFE_PATTERN = /[/\\]|\.\./u;
const ISO_8601_WITH_TZ_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u;

const VALID_EVIDENCE_KINDS = new Set<DisputeEvidenceKind>([
  "order_receipt",
  "delivery_confirmation",
  "customer_communication",
  "refund_policy",
  "terms_acceptance",
  "other",
]);

export function mapChargeflowStatusToDisputeStatus(rawStatus: string | undefined): DisputeStatus {
  switch (rawStatus?.trim().toLowerCase()) {
    case "open":
    case "pending":
    case "needs_response":
    case "warning_needs_response":
    case "created":
      return "open";
    case "evidence_submitted":
    case "submitted":
    case "under_review":
    case "warning_under_review":
    case "in_progress":
    case "representing":
      return "evidence_submitted";
    case "won":
      return "won";
    case "lost":
    case "accepted":
      return "lost";
    case "closed":
    case "warning_closed":
    case "withdrawn":
      return "closed";
    default:
      return "open";
  }
}

function normalizeIsoTimestamp(raw: string | undefined): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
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

function trimNonBlank(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > maxLength) return undefined;
  return trimmed;
}

function extractDisputeReference(record: ChargeflowDisputeRecord): string | undefined {
  return trimNonBlank(record.dispute_id, 160) ?? trimNonBlank(record.id, 160);
}

function mapSubmitFailure(err: unknown, cooldown: RetryAfterCooldown): DisputeSubmissionResult {
  if (err instanceof ChargeflowClientError) {
    if (err.kind === "rate_limited") {
      cooldown.recordRetryAfter(err.retryAfterSeconds);
      return {
        outcome: "refused",
        retryable: true,
        reasonCodes: ["rate_limited"],
        message: "Chargeflow API rate limit exceeded.",
      };
    }
    if (err.kind === "auth_failed" || err.kind === "invalid_config") {
      return {
        outcome: "refused",
        retryable: false,
        reasonCodes: ["configuration_error"],
        message: "Chargeflow adapter configuration or credentials were rejected.",
      };
    }
    if (err.kind === "timeout" || err.kind === "provider_unavailable" || err.kind === "malformed_response") {
      return {
        outcome: "refused",
        retryable: true,
        reasonCodes: [err.kind],
        message: "Chargeflow dispute service is temporarily unavailable.",
      };
    }
    return {
      outcome: "refused",
      retryable: err.retryable,
      reasonCodes: [err.kind],
      message: "Chargeflow rejected the dispute submission.",
    };
  }
  return {
    outcome: "refused",
    retryable: true,
    reasonCodes: ["provider_unavailable"],
    message: "Chargeflow dispute submission failed.",
  };
}

function mapStatusFailure(err: unknown, cooldown: RetryAfterCooldown): DisputeStatusResult {
  if (err instanceof ChargeflowClientError) {
    if (err.kind === "not_found") {
      return {
        outcome: "not_found",
        retryable: false,
        message: "Dispute record was not found.",
      };
    }
    if (err.kind === "rate_limited") {
      cooldown.recordRetryAfter(err.retryAfterSeconds);
      return {
        outcome: "refused",
        retryable: true,
        message: "Chargeflow API rate limit exceeded.",
      };
    }
    if (err.kind === "auth_failed" || err.kind === "invalid_config") {
      return {
        outcome: "refused",
        retryable: false,
        message: "Chargeflow adapter configuration or credentials were rejected.",
      };
    }
    return {
      outcome: "refused",
      retryable: err.retryable,
      message: err.retryable
        ? "Chargeflow dispute service is temporarily unavailable."
        : "Chargeflow rejected the dispute status request.",
    };
  }
  return {
    outcome: "refused",
    retryable: true,
    message: "Chargeflow dispute status request failed.",
  };
}

function validateSubmissionRequest(
  request: DisputeSubmissionRequest,
):
  | {
      readonly ok: true;
      readonly idempotencyKey: string;
      readonly orderId: string;
      readonly paymentDisputeId: string;
      readonly amountMinor: number;
      readonly currencyCode: string;
      readonly reasonCode: string;
      readonly dueByIso?: string;
      readonly evidence?: readonly ChargeflowEvidencePayload[];
    }
  | { readonly ok: false; readonly reasonCode: string; readonly message: string } {
  const idempotencyKey = trimNonBlank(request.idempotencyKey, 160);
  if (!idempotencyKey || CONTROL_CHAR_PATTERN.test(idempotencyKey)) {
    return {
      ok: false,
      reasonCode: "invalid_idempotency_key",
      message: "idempotencyKey must be a non-blank string without control characters.",
    };
  }
  const orderId = trimNonBlank(request.orderId, 128);
  if (!orderId) {
    return {
      ok: false,
      reasonCode: "invalid_order_id",
      message: "orderId must be a non-blank string.",
    };
  }
  const paymentDisputeId = trimNonBlank(request.paymentDisputeId, 128);
  if (!paymentDisputeId) {
    return {
      ok: false,
      reasonCode: "invalid_payment_dispute_id",
      message: "paymentDisputeId must be a non-blank string.",
    };
  }
  if (
    typeof request.amountMinor !== "number" ||
    !Number.isSafeInteger(request.amountMinor) ||
    request.amountMinor < 0
  ) {
    return {
      ok: false,
      reasonCode: "invalid_amount",
      message: "amountMinor must be a non-negative safe integer.",
    };
  }
  const currencyCode = typeof request.currencyCode === "string" ? request.currencyCode.trim() : "";
  if (!CURRENCY_CODE_PATTERN.test(currencyCode)) {
    return {
      ok: false,
      reasonCode: "invalid_currency_code",
      message: "currencyCode must be a 3-letter uppercase ISO-4217 code.",
    };
  }
  const reasonCode = trimNonBlank(request.reasonCode, 128);
  if (!reasonCode) {
    return {
      ok: false,
      reasonCode: "invalid_reason_code",
      message: "reasonCode must be a non-blank string.",
    };
  }

  let dueByIso: string | undefined;
  if (request.dueByIso !== undefined) {
    const normalizedDue = normalizeIsoTimestamp(request.dueByIso);
    if (!normalizedDue) {
      return {
        ok: false,
        reasonCode: "invalid_due_by",
        message: "dueByIso must be a valid ISO-8601 timestamp.",
      };
    }
    dueByIso = normalizedDue;
  }

  let evidence: ChargeflowEvidencePayload[] | undefined;
  if (request.evidence !== undefined) {
    if (!Array.isArray(request.evidence)) {
      return {
        ok: false,
        reasonCode: "invalid_evidence",
        message: "evidence must be an array of evidence items.",
      };
    }
    evidence = [];
    for (const item of request.evidence) {
      if (!VALID_EVIDENCE_KINDS.has(item.kind)) {
        return {
          ok: false,
          reasonCode: "invalid_evidence_kind",
          message: "Each evidence item must specify a valid DisputeEvidenceKind.",
        };
      }
      const description = trimNonBlank(item.description, 1024);
      if (!description) {
        return {
          ok: false,
          reasonCode: "invalid_evidence_description",
          message: "Each evidence item must include a non-blank description.",
        };
      }
      const contentReference =
        item.contentReference !== undefined ? trimNonBlank(item.contentReference, 512) : undefined;
      evidence.push({
        kind: item.kind,
        description,
        ...(contentReference !== undefined ? { content_reference: contentReference } : {}),
      });
    }
  }

  return {
    ok: true,
    idempotencyKey,
    orderId,
    paymentDisputeId,
    amountMinor: request.amountMinor,
    currencyCode,
    reasonCode,
    ...(dueByIso !== undefined ? { dueByIso } : {}),
    ...(evidence !== undefined ? { evidence } : {}),
  };
}

export function createChargeflowDisputeAutomationAdapter(
  options: ChargeflowDisputeAutomationAdapterOptions,
): DisputeAutomationPort {
  const client: ChargeflowClient =
    "client" in options
      ? options.client
      : createChargeflowHttpClient({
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
    capabilities(): DisputeAutomationCapabilities {
      return CHARGEFLOW_STATIC_CAPABILITIES;
    },

    async submitDispute(request: DisputeSubmissionRequest): Promise<DisputeSubmissionResult> {
      const validated = validateSubmissionRequest(request);
      if (!validated.ok) {
        return {
          outcome: "refused",
          retryable: false,
          reasonCodes: [validated.reasonCode],
          message: validated.message,
        };
      }

      if (cooldown.isCoolingDown()) {
        return {
          outcome: "refused",
          retryable: true,
          reasonCodes: ["rate_limited"],
          message: "Chargeflow adapter is cooling down after a rate limit response.",
        };
      }

      try {
        const record = await client.submitDispute({
          idempotencyKey: validated.idempotencyKey,
          payload: {
            order_id: validated.orderId,
            payment_dispute_id: validated.paymentDisputeId,
            amount_minor: validated.amountMinor,
            currency_code: validated.currencyCode,
            reason_code: validated.reasonCode,
            ...(validated.dueByIso !== undefined ? { due_by: validated.dueByIso } : {}),
            ...(validated.evidence !== undefined ? { evidence: validated.evidence } : {}),
          },
          ...(request.signal !== undefined ? { signal: request.signal } : {}),
        });
        const disputeReference = extractDisputeReference(record);
        if (!disputeReference) {
          return {
            outcome: "refused",
            retryable: true,
            reasonCodes: ["malformed_response"],
            message: "Chargeflow returned a dispute response without a dispute reference.",
          };
        }
        return {
          outcome: "submitted",
          disputeReference,
          status: mapChargeflowStatusToDisputeStatus(record.status),
          retryable: false,
          ...(record.replayed === true ? { replayed: true } : {}),
        };
      } catch (err) {
        if (
          err instanceof ChargeflowClientError &&
          err.kind === "already_exists" &&
          typeof client.findByPaymentDisputeId === "function"
        ) {
          try {
            const existing = await client.findByPaymentDisputeId({
              paymentDisputeId: validated.paymentDisputeId,
              ...(request.signal !== undefined ? { signal: request.signal } : {}),
            });
            if (existing) {
              const disputeReference = extractDisputeReference(existing);
              if (disputeReference) {
                return {
                  outcome: "submitted",
                  disputeReference,
                  status: mapChargeflowStatusToDisputeStatus(existing.status),
                  retryable: false,
                  replayed: true,
                };
              }
            }
          } catch (readbackErr) {
            return mapSubmitFailure(readbackErr, cooldown);
          }
        }
        return mapSubmitFailure(err, cooldown);
      }
    },

    async getDisputeStatus(request: DisputeStatusRequest): Promise<DisputeStatusResult> {
      const disputeReference = trimNonBlank(request.disputeReference, 160);
      if (
        !disputeReference ||
        CONTROL_CHAR_PATTERN.test(disputeReference) ||
        PATH_UNSAFE_PATTERN.test(disputeReference)
      ) {
        return {
          outcome: "refused",
          retryable: false,
          message: "disputeReference must be a non-blank identifier without path separators.",
        };
      }

      if (cooldown.isCoolingDown()) {
        return {
          outcome: "refused",
          retryable: true,
          message: "Chargeflow adapter is cooling down after a rate limit response.",
        };
      }

      try {
        const record = await client.getDisputeStatus({
          disputeReference,
          ...(request.signal !== undefined ? { signal: request.signal } : {}),
        });
        if (!record) {
          return {
            outcome: "not_found",
            disputeReference,
            retryable: false,
            message: "Dispute record was not found.",
          };
        }
        const resolvedRef = extractDisputeReference(record) ?? disputeReference;
        const updatedAtIso = normalizeIsoTimestamp(record.updated_at);
        return {
          outcome: "found",
          disputeReference: resolvedRef,
          status: mapChargeflowStatusToDisputeStatus(record.status),
          ...(updatedAtIso !== undefined ? { updatedAtIso } : {}),
          retryable: false,
        };
      } catch (err) {
        return mapStatusFailure(err, cooldown);
      }
    },
  });
}

export interface VerifyChargeflowWebhookInput {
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
 * Verifies a Chargeflow webhook request using the `x-chargeflow-signature`
 * hex-encoded HMAC-SHA256 signature over the raw request body.
 */
export function verifyChargeflowWebhook(input: VerifyChargeflowWebhookInput): boolean {
  const rawSig = readHeaderCaseInsensitive(input.headers, CHARGEFLOW_WEBHOOK_SIGNATURE_HEADER);
  if (!rawSig || rawSig.trim().length === 0) {
    return false;
  }
  const trimmed = rawSig.trim();
  const signature = trimmed.startsWith("sha256=") ? trimmed.slice("sha256=".length) : trimmed;
  return verifyHmacSha256({
    payload: input.rawBody,
    signature,
    secrets: input.secrets,
    encoding: "hex",
  });
}

export type ChargeflowWebhookNormalizationResult =
  | {
      readonly ok: true;
      readonly eventId?: string;
      readonly eventType: string;
      readonly disputeReference: string;
      readonly status: DisputeStatus;
      readonly updatedAtIso?: string;
    }
  | {
      readonly ok: false;
      readonly reason: "invalid_signature" | "invalid_payload";
      readonly message: string;
    };

export function normalizeChargeflowWebhookEvent(
  input: VerifyChargeflowWebhookInput,
): ChargeflowWebhookNormalizationResult {
  if (!verifyChargeflowWebhook(input)) {
    return {
      ok: false,
      reason: "invalid_signature",
      message: "Chargeflow webhook signature verification failed.",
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
      message: "Chargeflow webhook body is not valid JSON.",
    };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return {
      ok: false,
      reason: "invalid_payload",
      message: "Chargeflow webhook payload must be a JSON object.",
    };
  }
  const record = parsed as Record<string, unknown>;
  const eventType = trimNonBlank(record["event"] ?? record["type"], 128);
  const data =
    typeof record["data"] === "object" && record["data"] !== null && !Array.isArray(record["data"])
      ? (record["data"] as ChargeflowDisputeRecord)
      : (record as ChargeflowDisputeRecord);
  const disputeReference = extractDisputeReference(data);
  if (!eventType || !disputeReference) {
    return {
      ok: false,
      reason: "invalid_payload",
      message: "Chargeflow webhook payload is missing required event or dispute reference fields.",
    };
  }
  const eventId = trimNonBlank(record["event_id"] ?? record["id"], 128);
  const updatedAtIso = normalizeIsoTimestamp(data.updated_at);
  return {
    ok: true,
    ...(eventId !== undefined ? { eventId } : {}),
    eventType,
    disputeReference,
    status: mapChargeflowStatusToDisputeStatus(data.status),
    ...(updatedAtIso !== undefined ? { updatedAtIso } : {}),
  };
}
