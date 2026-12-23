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
  assertSafeBraintreeId,
  braintreeAmountToMinor,
  BraintreeTransportError,
  type BraintreeClient,
  type BraintreeTransactionResource,
} from "./client-contract.ts";

export interface BraintreeWebhookVerifierConfig {
  mode: "live" | "test";
  /** Authoritative GraphQL client queried before settling any notification. */
  client: Pick<BraintreeClient, "getTransaction">;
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

function readCustomField(
  fields: readonly { name: string; value: string }[] | null | undefined,
  name: string,
): string | null {
  if (!Array.isArray(fields)) return null;
  const found = fields.find((f) => f && f.name === name && typeof f.value === "string");
  if (!found) return null;
  const trimmed = found.value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function deriveBraintreeFailureHints(
  tx: Pick<BraintreeTransactionResource, "status" | "processorResponseCode" | "processorResponseText" | "gatewayRejectionReason">,
): readonly PaymentFailureHint[] {
  const combined = `${tx.status} ${tx.processorResponseCode ?? ""} ${tx.processorResponseText ?? ""} ${tx.gatewayRejectionReason ?? ""}`.toLowerCase();

  if (/(expired|stolen|lost|fraud|closed_account|do_not_honor|revoked|2004|2005|2007)/u.test(combined)) {
    return ["credentialDead"];
  }
  if (/(insufficient|limit|exceeded|2001|2002)/u.test(combined)) {
    return ["limitExceeded"];
  }
  if (/(cvv|avs|invalid|2005|2010)/u.test(combined)) {
    return ["dataInvalid"];
  }
  if (/(3ds|sca|three_d_secure|authentication)/u.test(combined)) {
    return ["authenticationRequired"];
  }
  if (/(processor_declined|temporary|timeout|try_again|2000)/u.test(combined)) {
    return ["transient"];
  }
  return [];
}

export function mapBraintreeRefusal(
  tx: Pick<BraintreeTransactionResource, "status" | "processorResponseCode" | "processorResponseText" | "gatewayRejectionReason">,
): PaymentRefusalEnvelope {
  const hints = deriveBraintreeFailureHints(tx);
  const classification = classifyPaymentFailure({ neutralReasonHints: hints });
  return {
    code: classification.failureClass,
    hints,
  };
}

export function parseStrictBraintreeMoney(
  rawMoney: unknown,
  supportedCurrencies: readonly string[],
): PaymentMoney | null {
  if (!rawMoney || typeof rawMoney !== "object" || Array.isArray(rawMoney)) {
    return null;
  }
  const money = rawMoney as Record<string, unknown>;
  if (typeof money.currencyCode !== "string" || !CURRENCY_PATTERN.test(money.currencyCode)) {
    return null;
  }
  if (!supportedCurrencies.includes(money.currencyCode)) {
    return null;
  }
  const amountMinor = braintreeAmountToMinor(money.value, money.currencyCode);
  if (amountMinor === null || !Number.isSafeInteger(amountMinor) || amountMinor <= 0) {
    return null;
  }
  return { amountMinor, currency: money.currencyCode };
}

interface BraintreeNotificationHint {
  transactionId: string;
  refundId: string | null;
}

/**
 * Extracts a safe Braintree transaction ID (and optional refund ID) from either
 * form-urlencoded (`transaction_id=...[&refund_id=...]`) or JSON
 * (`{"transactionId":"...","refundId":"..."}`) notification bodies.
 * Zero I/O; rejects invalid UTF-8, duplicate keys, or unsafe IDs.
 */
function parseNotificationHint(
  rawBody: Uint8Array,
  maxBodyBytes: number,
): BraintreeNotificationHint | null {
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
    const candidate = obj.transactionId;
    if (typeof candidate !== "string") return null;
    let refundId: string | null = null;
    if (obj.refundId !== undefined && obj.refundId !== null) {
      if (typeof obj.refundId !== "string") return null;
      try {
        refundId = assertSafeBraintreeId(obj.refundId, "REFUND_ID");
      } catch {
        return null;
      }
    }
    try {
      return { transactionId: assertSafeBraintreeId(candidate), refundId };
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
  const ids = params.getAll("transaction_id");
  if (ids.length !== 1) {
    return null;
  }
  const refundIds = params.getAll("refund_id");
  if (refundIds.length > 1) {
    return null;
  }
  try {
    const transactionId = assertSafeBraintreeId(ids[0]!);
    const refundId =
      refundIds.length === 1 ? assertSafeBraintreeId(refundIds[0]!, "REFUND_ID") : null;
    return { transactionId, refundId };
  } catch {
    return null;
  }
}

function mapMethodKind(typename: string | undefined): string {
  switch (typename) {
    case "PayPalAccountDetails":
      return "paypal";
    case "VenmoAccountDetails":
      return "venmo";
    case "ApplePayCardDetails":
    case "GooglePayCardDetails":
      return "wallet";
    case "UsBankAccountDetails":
      return "ach";
    default:
      return "card";
  }
}

/**
 * Readback-authoritative webhook verifier for Braintree (`webhookAuth: "none"`).
 * Notification payloads are treated as untrusted hints; authenticity and money
 * amounts are established strictly via GraphQL `node(id: $transactionId)` readback.
 */
export function createBraintreeWebhookVerifier(
  config: BraintreeWebhookVerifierConfig,
): PaymentVerifyNormalizePort {
  if (config.mode !== "live" && config.mode !== "test") {
    throw new Error("Invalid Braintree webhook mode");
  }
  const supportedCurrencies = Object.freeze([...config.supportedCurrencies]);
  const maxBodyBytes = config.maxBodyBytes ?? MAX_WEBHOOK_BODY_BYTES;
  if (!Number.isSafeInteger(maxBodyBytes) || maxBodyBytes <= 0) {
    throw new Error("Invalid Braintree maxBodyBytes");
  }

  return {
    async verifyAndNormalize(input) {
      const hint = parseNotificationHint(input.rawBody, maxBodyBytes);
      if (!hint) {
        return refusal("malformed");
      }
      const { transactionId, refundId } = hint;

      let tx: BraintreeTransactionResource | null;
      try {
        tx = await config.client.getTransaction(transactionId);
      } catch (error) {
        if (
          error instanceof BraintreeTransportError
          && (error.httpStatus === 404 || error.httpStatus === 401 || error.httpStatus === 403)
        ) {
          return refusal("signature");
        }
        throw error;
      }

      // Authoritative readback missing or confused-deputy mismatch -> signature refusal.
      if (!tx || typeof tx !== "object" || tx.id !== transactionId) {
        return refusal("signature");
      }

      const originalAmount = parseStrictBraintreeMoney(tx.amount, supportedCurrencies);
      if (!originalAmount) {
        return refusal("malformed");
      }

      const intentRef =
        readCustomField(tx.customFields, "intentRef")
        ?? (typeof tx.orderId === "string" && tx.orderId.trim().length > 0 ? tx.orderId.trim() : null);
      const attemptRef = readCustomField(tx.customFields, "attemptRef");

      // Sum disputes & refunds from authoritative GraphQL transaction node.
      let totalDisputedMinor = 0;
      if (Array.isArray(tx.disputes) && tx.disputes.length > 0) {
        for (const dispute of tx.disputes) {
          const parsed = parseStrictBraintreeMoney(dispute.amountDisputed, supportedCurrencies);
          if (!parsed || parsed.currency !== originalAmount.currency) {
            return refusal("malformed");
          }
          totalDisputedMinor += parsed.amountMinor;
        }
      }

      let totalRefundedMinor = 0;
      if (Array.isArray(tx.refunds) && tx.refunds.length > 0) {
        for (const refund of tx.refunds) {
          const parsed = parseStrictBraintreeMoney(refund.amount, supportedCurrencies);
          if (!parsed || parsed.currency !== originalAmount.currency) {
            return refusal("malformed");
          }
          totalRefundedMinor += parsed.amountMinor;
        }
      }

      let outcome: VerifiedPaymentEvidence["outcome"];
      let providerEventId: string;
      let providerOccurredAt: string | null = normalizeIsoTimestamp(tx.updatedAt ?? tx.createdAt);
      let capturedAmountBasis: VerifiedPaymentEvidence["capturedAmountBasis"];
      let refusalEnvelope: PaymentRefusalEnvelope | undefined;
      let refundObservation: PaymentRefundObservation | undefined;
      let reusableMethod: VerifiedReusableMethod | undefined;

      if (refundId !== null) {
        const matchedRefund = Array.isArray(tx.refunds)
          ? tx.refunds.find((r) => r && r.id === refundId)
          : undefined;
        if (!matchedRefund) {
          return refusal("signature");
        }
        const parsedRefund = parseStrictBraintreeMoney(matchedRefund.amount, supportedCurrencies);
        if (
          !parsedRefund
          || parsedRefund.currency !== originalAmount.currency
          || parsedRefund.amountMinor > originalAmount.amountMinor
        ) {
          return refusal("malformed");
        }
        outcome = "refunded";
        providerEventId = `braintree:${transactionId}:refund:${matchedRefund.id}`;
        refundObservation = {
          kind: "event-delta",
          operationId: matchedRefund.id,
          originalPaymentMoney: originalAmount,
          refundedMoney: parsedRefund,
        };
      } else if (totalDisputedMinor > 0) {
        outcome = "disputed";
        providerEventId = `braintree:${transactionId}:disputed:${totalDisputedMinor}`;
        refundObservation =
          totalDisputedMinor >= originalAmount.amountMinor
            ? {
                kind: "full-reversal",
                reason: "chargeback",
                operationId: `braintree:dispute:${transactionId}:${totalDisputedMinor}`,
                originalPaymentMoney: originalAmount,
              }
            : {
                kind: "cumulative-snapshot",
                operationId: `braintree:dispute:${transactionId}:${totalDisputedMinor}`,
                originalPaymentMoney: originalAmount,
                refundedMoney: {
                  amountMinor: totalDisputedMinor,
                  currency: originalAmount.currency,
                },
              };
      } else if (totalRefundedMinor > 0) {
        if (totalRefundedMinor > originalAmount.amountMinor) {
          return refusal("malformed");
        }
        outcome = "refunded";
        const singleRefund =
          Array.isArray(tx.refunds) && tx.refunds.length === 1 && typeof tx.refunds[0]?.id === "string" && tx.refunds[0].id.trim().length > 0
            ? tx.refunds[0]
            : null;
        if (singleRefund) {
          const singleId = singleRefund.id.trim();
          providerEventId = `braintree:${transactionId}:refund:${singleId}`;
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
          providerEventId = `braintree:${transactionId}:refunded:${totalRefundedMinor}`;
          refundObservation = {
            kind: "cumulative-snapshot",
            operationId: `braintree:refund:${transactionId}:${totalRefundedMinor}`,
            originalPaymentMoney: originalAmount,
            refundedMoney: {
              amountMinor: totalRefundedMinor,
              currency: originalAmount.currency,
            },
          };
        }
      } else if (
        tx.status === "SETTLED"
        || tx.status === "SUBMITTED_FOR_SETTLEMENT"
        || tx.status === "SETTLING"
      ) {
        outcome = "succeeded";
        providerEventId = `braintree:${transactionId}:settled:succeeded`;
        capturedAmountBasis = "provider_capture_v1";
        if (typeof tx.paymentMethod?.id === "string" && tx.paymentMethod.id.trim().length > 0) {
          const methodId = tx.paymentMethod.id.trim();
          reusableMethod = {
            providerCustomerRef:
              typeof tx.customer?.id === "string" && tx.customer.id.trim().length > 0
                ? tx.customer.id.trim()
                : null,
            providerMethodRef: methodId,
            providerMandateRef: methodId,
            methodKind: mapMethodKind(tx.paymentMethod.details?.__typename),
            status: "active",
          };
        }
      } else if (
        tx.status === "FAILED"
        || tx.status === "GATEWAY_REJECTED"
        || tx.status === "PROCESSOR_DECLINED"
        || tx.status === "SETTLEMENT_DECLINED"
        || tx.status === "VOIDED"
        || tx.status === "AUTHORIZATION_EXPIRED"
      ) {
        outcome = "failed";
        providerEventId = `braintree:${transactionId}:${tx.status}:failed`;
        refusalEnvelope = mapBraintreeRefusal(tx);
      } else if (
        tx.status === "AUTHORIZED"
        || tx.status === "AUTHORIZING"
        || tx.status === "SETTLEMENT_PENDING"
      ) {
        outcome = "pending";
        providerEventId = `braintree:${transactionId}:${tx.status}:pending`;
        providerOccurredAt = normalizeIsoTimestamp(tx.createdAt);
      } else {
        return refusal("unsupported-event");
      }

      const fingerprint = sha256Hex({
        v: 1,
        provider: "braintree",
        kind: "money",
        providerEventId,
        providerPaymentRef: transactionId,
        intentRef,
        attemptRef,
        outcome,
        money: originalAmount,
        ...(refundObservation ? { refund: refundObservation } : {}),
      });

      const auditPayload: Record<string, unknown> = {
        status: tx.status,
        mode: config.mode,
        methodKind: mapMethodKind(tx.paymentMethod?.details?.__typename),
        ...(refundObservation ? { refundOperationId: refundObservation.operationId } : {}),
      };

      return {
        kind: "money",
        provider: "braintree",
        providerEventId,
        providerOccurredAt,
        fingerprint,
        providerAuditPayload: Object.freeze(auditPayload),
        providerPaymentRef: transactionId,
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
