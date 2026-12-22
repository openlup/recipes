import { createHash } from "node:crypto";
import { classifyPaymentFailure, type PaymentFailureHint } from "@openlup/core/payment";
import { MAX_WEBHOOK_BODY_BYTES } from "@openlup/platform/adapter-kit";
import type {
  PaymentMoney,
  PaymentRefundObservation,
  PaymentRefusalEnvelope,
  PaymentVerifyNormalizePort,
  VerifiedPaymentEvidence,
  VerifiedReusableMethod,
} from "@openlup/platform/payments/contracts";
import {
  assertSafeKlarnaId,
  KlarnaTransportError,
  type KlarnaClient,
  type KlarnaOrderResource,
} from "./client-contract.js";

export interface KlarnaWebhookVerifierConfig {
  mode: "live" | "test";
  /** Authoritative Order Management client queried before settling any notification. */
  client: Pick<KlarnaClient, "getOrder">;
  supportedCurrencies: readonly string[];
  maxBodyBytes?: number | undefined;
}

type VerificationResult = Awaited<ReturnType<PaymentVerifyNormalizePort["verifyAndNormalize"]>>;

const CURRENCY_PATTERN = /^[A-Z]{3}$/u;

const refusal = (
  reason: Extract<VerificationResult, { kind: "refusal" }>["reason"],
): VerificationResult => ({ kind: "refusal", reason });

function sha256Hex(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value), "utf8").digest("hex");
}

function normalizeIsoTimestamp(value: unknown): string | null {
  if (typeof value !== "string" || value.trim().length === 0) return null;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return null;
  return new Date(parsed).toISOString();
}

export function deriveKlarnaFailureHints(
  order: Pick<KlarnaOrderResource, "status" | "fraud_status">,
): readonly PaymentFailureHint[] {
  if (order.fraud_status === "REJECTED") {
    return ["credentialDead"];
  }
  if (order.status === "EXPIRED") {
    return ["transient"];
  }
  if (order.status === "CANCELLED") {
    return ["dataInvalid"];
  }
  return [];
}

export function mapKlarnaRefusal(
  order: Pick<KlarnaOrderResource, "status" | "fraud_status">,
): PaymentRefusalEnvelope {
  const hints = deriveKlarnaFailureHints(order);
  const classification = classifyPaymentFailure({ neutralReasonHints: hints });
  return {
    code: classification.failureClass,
    hints,
  };
}

export function parseStrictKlarnaMoney(
  amountMinor: unknown,
  currency: unknown,
  supportedCurrencies: readonly string[],
): PaymentMoney | null {
  if (typeof currency !== "string" || !CURRENCY_PATTERN.test(currency)) {
    return null;
  }
  if (!supportedCurrencies.includes(currency)) {
    return null;
  }
  if (typeof amountMinor !== "number" || !Number.isSafeInteger(amountMinor) || amountMinor <= 0) {
    return null;
  }
  return { amountMinor, currency };
}

interface KlarnaNotificationHint {
  orderId: string;
  refundId: string | null;
}

/**
 * Extracts a safe Klarna order_id (and optional refund_id) from either
 * JSON (`{"order_id":"...","refund_id":"..."}`) or form-urlencoded
 * (`order_id=...[&refund_id=...]`) notification bodies.
 * Zero I/O; rejects invalid UTF-8, duplicate keys, or unsafe IDs.
 */
function parseNotificationHint(
  rawBody: Uint8Array,
  maxBodyBytes: number,
): KlarnaNotificationHint | null {
  if (rawBody.byteLength === 0 || rawBody.byteLength > maxBodyBytes) {
    return null;
  }
  const rawText = Buffer.from(rawBody).toString("utf8");
  if (!Buffer.from(rawText, "utf8").equals(Buffer.from(rawBody))) {
    return null;
  }

  const trimmed = rawText.trim();
  if (trimmed.startsWith("{")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return null;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    const obj = parsed as Record<string, unknown>;
    const candidate = obj.order_id;
    if (typeof candidate !== "string") return null;
    let refundId: string | null = null;
    if (obj.refund_id !== undefined && obj.refund_id !== null) {
      if (typeof obj.refund_id !== "string") return null;
      try {
        refundId = assertSafeKlarnaId(obj.refund_id, "REFUND_ID");
      } catch {
        return null;
      }
    }
    try {
      return { orderId: assertSafeKlarnaId(candidate, "ORDER_ID"), refundId };
    } catch {
      return null;
    }
  }

  if (/\s/u.test(rawText) || !rawText.includes("=")) {
    return null;
  }
  const parts = rawText.split("&");
  if (parts.some((part) => !part.includes("="))) {
    return null;
  }
  const params = new URLSearchParams(rawText);
  const ids = params.getAll("order_id");
  if (ids.length !== 1) {
    return null;
  }
  const refundIds = params.getAll("refund_id");
  if (refundIds.length > 1) {
    return null;
  }
  try {
    const orderId = assertSafeKlarnaId(ids[0]!, "ORDER_ID");
    const refundId =
      refundIds.length === 1 ? assertSafeKlarnaId(refundIds[0]!, "REFUND_ID") : null;
    return { orderId, refundId };
  } catch {
    return null;
  }
}

function mapMethodKind(paymentMethodType: string | null | undefined): string {
  if (!paymentMethodType) return "wallet";
  const normalized = paymentMethodType.toLowerCase();
  if (normalized.includes("direct_bank") || normalized.includes("sofort")) {
    return "bank-redirect";
  }
  return "wallet";
}

/**
 * Readback-authoritative webhook verifier for Klarna (`webhookAuth: "none"`).
 * Notification payloads are treated as untrusted hints; authenticity and money
 * amounts are established strictly via `GET /ordermanagement/v1/orders/{order_id}`.
 */
export function createKlarnaWebhookVerifier(
  config: KlarnaWebhookVerifierConfig,
): PaymentVerifyNormalizePort {
  if (config.mode !== "live" && config.mode !== "test") {
    throw new Error("Invalid Klarna webhook mode");
  }
  const supportedCurrencies = Object.freeze([...config.supportedCurrencies]);
  const maxBodyBytes = config.maxBodyBytes ?? MAX_WEBHOOK_BODY_BYTES;
  if (!Number.isSafeInteger(maxBodyBytes) || maxBodyBytes <= 0) {
    throw new Error("Invalid Klarna maxBodyBytes");
  }

  return {
    async verifyAndNormalize(input) {
      const hint = parseNotificationHint(input.rawBody, maxBodyBytes);
      if (!hint) {
        return refusal("malformed");
      }
      const { orderId, refundId } = hint;

      let order: KlarnaOrderResource | null;
      try {
        order = await config.client.getOrder(orderId);
      } catch (error) {
        if (
          error instanceof KlarnaTransportError
          && (error.httpStatus === 404 || error.httpStatus === 401 || error.httpStatus === 403)
        ) {
          return refusal("signature");
        }
        throw error;
      }

      // Authoritative readback missing or confused-deputy mismatch -> signature refusal.
      if (!order || typeof order !== "object" || order.order_id !== orderId) {
        return refusal("signature");
      }

      const originalAmount = parseStrictKlarnaMoney(
        order.order_amount,
        order.purchase_currency,
        supportedCurrencies,
      );
      if (!originalAmount) {
        return refusal("malformed");
      }

      const intentRef =
        typeof order.merchant_reference1 === "string" && order.merchant_reference1.trim().length > 0
          ? order.merchant_reference1.trim()
          : null;
      const attemptRef =
        typeof order.merchant_reference2 === "string" && order.merchant_reference2.trim().length > 0
          ? order.merchant_reference2.trim()
          : null;

      let totalRefundedMinor = 0;
      if (Array.isArray(order.refunds) && order.refunds.length > 0) {
        for (const refund of order.refunds) {
          const parsed = parseStrictKlarnaMoney(
            refund.refunded_amount,
            originalAmount.currency,
            supportedCurrencies,
          );
          if (!parsed) {
            return refusal("malformed");
          }
          totalRefundedMinor += parsed.amountMinor;
        }
      } else if (typeof order.refunded_amount === "number" && order.refunded_amount > 0) {
        if (!Number.isSafeInteger(order.refunded_amount)) {
          return refusal("malformed");
        }
        totalRefundedMinor = order.refunded_amount;
      }

      const disputedMinor =
        order.disputed === true
          ? typeof order.disputed_amount === "number"
            ? order.disputed_amount
            : originalAmount.amountMinor
          : 0;
      if (
        disputedMinor > 0
        && (!Number.isSafeInteger(disputedMinor) || disputedMinor > originalAmount.amountMinor)
      ) {
        return refusal("malformed");
      }

      let outcome: VerifiedPaymentEvidence["outcome"];
      let providerEventId: string;
      let providerOccurredAt: string | null = normalizeIsoTimestamp(
        order.last_modified_at ?? order.created_at,
      );
      let capturedAmountBasis: VerifiedPaymentEvidence["capturedAmountBasis"];
      let refusalEnvelope: PaymentRefusalEnvelope | undefined;
      let refundObservation: PaymentRefundObservation | undefined;
      let reusableMethod: VerifiedReusableMethod | undefined;

      if (refundId !== null) {
        const matchedRefund = Array.isArray(order.refunds)
          ? order.refunds.find((r) => r && r.refund_id === refundId)
          : undefined;
        if (!matchedRefund) {
          return refusal("signature");
        }
        const parsedRefund = parseStrictKlarnaMoney(
          matchedRefund.refunded_amount,
          originalAmount.currency,
          supportedCurrencies,
        );
        if (!parsedRefund || parsedRefund.amountMinor > originalAmount.amountMinor) {
          return refusal("malformed");
        }
        outcome = "refunded";
        providerEventId = `klarna:${orderId}:refund:${matchedRefund.refund_id}`;
        refundObservation = {
          kind: "event-delta",
          operationId: matchedRefund.refund_id,
          originalPaymentMoney: originalAmount,
          refundedMoney: parsedRefund,
        };
      } else if (disputedMinor > 0) {
        outcome = "disputed";
        providerEventId = `klarna:${orderId}:disputed:${disputedMinor}`;
        refundObservation =
          disputedMinor >= originalAmount.amountMinor
            ? {
                kind: "full-reversal",
                reason: "chargeback",
                operationId: `klarna:dispute:${orderId}:${disputedMinor}`,
                originalPaymentMoney: originalAmount,
              }
            : {
                kind: "cumulative-snapshot",
                operationId: `klarna:dispute:${orderId}:${disputedMinor}`,
                originalPaymentMoney: originalAmount,
                refundedMoney: {
                  amountMinor: disputedMinor,
                  currency: originalAmount.currency,
                },
              };
      } else if (totalRefundedMinor > 0) {
        if (totalRefundedMinor > originalAmount.amountMinor) {
          return refusal("malformed");
        }
        outcome = "refunded";
        const singleRefund =
          Array.isArray(order.refunds)
          && order.refunds.length === 1
          && typeof order.refunds[0]?.refund_id === "string"
          && order.refunds[0].refund_id.trim().length > 0
            ? order.refunds[0]
            : null;
        if (singleRefund) {
          const singleId = singleRefund.refund_id.trim();
          providerEventId = `klarna:${orderId}:refund:${singleId}`;
          refundObservation = {
            kind: "event-delta",
            operationId: singleId,
            originalPaymentMoney: originalAmount,
            refundedMoney: {
              amountMinor: totalRefundedMinor,
              currency: originalAmount.currency,
            },
          };
        } else {
          providerEventId = `klarna:${orderId}:refunded:${totalRefundedMinor}`;
          refundObservation = {
            kind: "cumulative-snapshot",
            operationId: `klarna:refund:${orderId}:${totalRefundedMinor}`,
            originalPaymentMoney: originalAmount,
            refundedMoney: {
              amountMinor: totalRefundedMinor,
              currency: originalAmount.currency,
            },
          };
        }
      } else if (
        order.fraud_status === "REJECTED"
        || order.status === "CANCELLED"
        || order.status === "EXPIRED"
      ) {
        outcome = "failed";
        providerEventId = `klarna:${orderId}:${order.fraud_status === "REJECTED" ? "FRAUD_REJECTED" : order.status}:failed`;
        refusalEnvelope = mapKlarnaRefusal(order);
      } else if (order.status === "CAPTURED" || order.status === "PART_CAPTURED") {
        outcome = "succeeded";
        providerEventId = `klarna:${orderId}:captured:succeeded`;
        capturedAmountBasis = "provider_capture_v1";
        if (typeof order.customer_token === "string" && order.customer_token.trim().length > 0) {
          const token = order.customer_token.trim();
          reusableMethod = {
            providerCustomerRef: token,
            providerMethodRef: token,
            providerMandateRef: token,
            methodKind: mapMethodKind(order.initial_payment_method?.type),
            status: "active",
          };
        }
      } else if (order.status === "AUTHORIZED" || order.fraud_status === "PENDING") {
        outcome = "pending";
        providerEventId = `klarna:${orderId}:${order.status}:pending`;
        providerOccurredAt = normalizeIsoTimestamp(order.created_at);
      } else {
        return refusal("unsupported-event");
      }

      const fingerprint = sha256Hex({
        v: 1,
        provider: "klarna",
        kind: "money",
        providerEventId,
        providerPaymentRef: orderId,
        intentRef,
        attemptRef,
        outcome,
        money: originalAmount,
        ...(refundObservation ? { refund: refundObservation } : {}),
      });

      const auditPayload: Record<string, unknown> = {
        status: order.status,
        mode: config.mode,
        methodKind: mapMethodKind(order.initial_payment_method?.type),
        ...(refundObservation ? { refundOperationId: refundObservation.operationId } : {}),
      };

      return {
        kind: "money",
        provider: "klarna",
        providerEventId,
        providerOccurredAt,
        fingerprint,
        providerAuditPayload: Object.freeze(auditPayload),
        providerPaymentRef: orderId,
        intentRef,
        attemptRef,
        outcome,
        money: originalAmount,
        ...(capturedAmountBasis ? { capturedAmountBasis } : {}),
        ...(refusalEnvelope ? { refusal: refusalEnvelope } : {}),
        ...(refundObservation ? { refund: refundObservation } : {}),
        ...(reusableMethod ? { reusableMethod } : {}),
      };
    },
  };
}
