import { createHash, createHmac, timingSafeEqual } from "node:crypto";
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
import { isSupportedIsoCurrency, type SquareCardDetails } from "./client-contract.ts";

export interface SquareWebhookVerifierConfig {
  /** Exact HTTPS notification URL configured in the Square Developer Dashboard. */
  notificationUrl: string;
  /** One or more Square webhook signature keys (supports zero-downtime rotation). */
  signatureKeys: readonly string[];
  supportedCurrencies: readonly string[];
  maxBodyBytes?: number | undefined;
}

type VerificationResult = Awaited<ReturnType<PaymentVerifyNormalizePort["verifyAndNormalize"]>>;

const MIN_SIGNATURE_KEY_LENGTH = 8;

const refusal = (
  reason: Extract<VerificationResult, { kind: "refusal" }>["reason"],
): VerificationResult => ({ kind: "refusal", reason });

function assertHttpsUrl(value: string, label: string): string {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`Invalid Square ${label}`);
  }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password) {
    throw new Error(`Square ${label} must be an HTTPS URL without credentials`);
  }
  return value;
}

function sha256Hex(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value), "utf8").digest("hex");
}

function normalizeIsoTimestamp(value: unknown): string | null {
  if (typeof value !== "string" || value.trim().length === 0) return null;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return null;
  return new Date(parsed).toISOString();
}

function readHeaderCaseInsensitive(
  headers: Readonly<Record<string, string | readonly string[] | undefined>>,
  target: string,
): string | null {
  const lower = target.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) {
      if (typeof v === "string" && v.trim().length > 0) return v.trim();
      if (Array.isArray(v) && v.length === 1 && typeof v[0] === "string" && v[0].trim().length > 0) {
        return v[0].trim();
      }
      return null;
    }
  }
  return null;
}

/**
 * Computes Square's Webhook v2 signature:
 * `base64(HMAC-SHA256(signatureKey, notificationUrl + rawBodyUtf8))`.
 */
export function computeSquareWebhookSignature(
  notificationUrl: string,
  rawBody: Uint8Array | string,
  signatureKey: string,
): string {
  if (!signatureKey || signatureKey.length < MIN_SIGNATURE_KEY_LENGTH) {
    throw new Error("Invalid Square webhook signature key");
  }
  const bodyStr = typeof rawBody === "string" ? rawBody : Buffer.from(rawBody).toString("utf8");
  return createHmac("sha256", signatureKey)
    .update(notificationUrl + bodyStr, "utf8")
    .digest("base64");
}

/** Timing-safe verification of `x-square-hmacsha256-signature` against one or more keys. */
export function verifySquareWebhookSignature(input: {
  notificationUrl: string;
  rawBody: Uint8Array;
  signatureHeader: string | null;
  signatureKeys: readonly string[];
}): boolean {
  if (!input.signatureHeader) return false;
  const providedBuf = Buffer.from(input.signatureHeader, "utf8");
  if (providedBuf.byteLength === 0) return false;

  for (const key of input.signatureKeys) {
    if (!key || key.length < MIN_SIGNATURE_KEY_LENGTH) continue;
    const expected = computeSquareWebhookSignature(input.notificationUrl, input.rawBody, key);
    const expectedBuf = Buffer.from(expected, "utf8");
    if (
      providedBuf.byteLength === expectedBuf.byteLength
      && timingSafeEqual(providedBuf, expectedBuf)
    ) {
      return true;
    }
  }
  return false;
}

export function deriveSquareFailureHints(
  status: string,
  cardDetails?: SquareCardDetails | null,
): readonly PaymentFailureHint[] {
  const errorCodes = (cardDetails?.errors ?? [])
    .map((e) => `${e.code ?? ""} ${e.detail ?? ""}`)
    .join(" ");
  const combined = `${status} ${errorCodes}`.toLowerCase();

  if (/(card_expired|expired_card|stolen|lost|fraud|revoked|account_closed|pan_failure)/u.test(combined)) {
    return ["credentialDead"];
  }
  if (/(insufficient_funds|card_declined_call_issuer|transaction_limit|velocity)/u.test(combined)) {
    return ["limitExceeded"];
  }
  if (/(verify_cvv|cvv_failure|invalid_card|invalid_expiration|address_verification|bad_expiration)/u.test(combined)) {
    return ["dataInvalid"];
  }
  if (/(3ds|sca|authentication|challenge)/u.test(combined)) {
    return ["authenticationRequired"];
  }
  if (/(temporary|timeout|try_again|generic_decline|card_declined)/u.test(combined)) {
    return ["transient"];
  }
  return [];
}

export function mapSquareRefusal(
  status: string,
  cardDetails?: SquareCardDetails | null,
): PaymentRefusalEnvelope {
  const hints = deriveSquareFailureHints(status, cardDetails);
  const classification = classifyPaymentFailure({ neutralReasonHints: hints });
  return {
    code: classification.failureClass,
    hints,
  };
}

export function parseStrictSquareMoney(
  rawMoney: unknown,
  supportedCurrencies: readonly string[],
): PaymentMoney | null {
  if (!rawMoney || typeof rawMoney !== "object" || Array.isArray(rawMoney)) {
    return null;
  }
  const money = rawMoney as Record<string, unknown>;
  if (typeof money.currency !== "string" || !isSupportedIsoCurrency(money.currency)) {
    return null;
  }
  if (!supportedCurrencies.includes(money.currency)) {
    return null;
  }
  if (typeof money.amount !== "number" || !Number.isSafeInteger(money.amount) || money.amount <= 0) {
    return null;
  }
  return { amountMinor: money.amount, currency: money.currency };
}

function parseNoteMetadata(note: unknown): { intentRef: string | null; attemptRef: string | null } {
  if (typeof note !== "string" || note.trim().length === 0) {
    return { intentRef: null, attemptRef: null };
  }
  let intentRef: string | null = null;
  let attemptRef: string | null = null;
  for (const part of note.split(";")) {
    const [k, ...rest] = part.split("=");
    const val = rest.join("=").trim();
    if (!k || !val) continue;
    const key = k.trim();
    if (key === "intentRef") intentRef = val;
    if (key === "attemptRef") attemptRef = val;
  }
  return { intentRef, attemptRef };
}

export function createSquareWebhookVerifier(
  config: SquareWebhookVerifierConfig,
): PaymentVerifyNormalizePort {
  const notificationUrl = assertHttpsUrl(config.notificationUrl, "notificationUrl");
  if (
    !Array.isArray(config.signatureKeys)
    || config.signatureKeys.length === 0
    || !config.signatureKeys.every((k) => typeof k === "string" && k.length >= MIN_SIGNATURE_KEY_LENGTH)
  ) {
    throw new Error("Square webhook verifier requires at least one valid signatureKey");
  }
  const signatureKeys = Object.freeze([...config.signatureKeys]);
  const supportedCurrencies = Object.freeze([...config.supportedCurrencies]);
  const maxBodyBytes = config.maxBodyBytes ?? MAX_WEBHOOK_BODY_BYTES;
  if (!Number.isSafeInteger(maxBodyBytes) || maxBodyBytes <= 0) {
    throw new Error("Invalid Square maxBodyBytes");
  }

  return {
    async verifyAndNormalize(input) {
      if (input.rawBody.byteLength === 0 || input.rawBody.byteLength > maxBodyBytes) {
        return refusal("malformed");
      }

      const rawText = Buffer.from(input.rawBody).toString("utf8");
      if (!Buffer.from(rawText, "utf8").equals(Buffer.from(input.rawBody))) {
        return refusal("malformed");
      }

      const sigHeader = readHeaderCaseInsensitive(
        input.headers,
        "x-square-hmacsha256-signature",
      );
      if (
        !verifySquareWebhookSignature({
          notificationUrl,
          rawBody: input.rawBody,
          signatureHeader: sigHeader,
          signatureKeys,
        })
      ) {
        return refusal("signature");
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(rawText);
      } catch {
        return refusal("malformed");
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return refusal("malformed");
      }
      const event = parsed as Record<string, unknown>;
      const eventId = typeof event.event_id === "string" && event.event_id.trim().length > 0
        ? event.event_id.trim()
        : null;
      const eventType = typeof event.type === "string" ? event.type.trim() : null;
      const data = event.data && typeof event.data === "object" && !Array.isArray(event.data)
        ? (event.data as Record<string, unknown>)
        : null;
      const obj = data?.object && typeof data.object === "object" && !Array.isArray(data.object)
        ? (data.object as Record<string, unknown>)
        : null;

      if (!eventId || !eventType || !obj) {
        return refusal("malformed");
      }

      const eventOccurredAt = normalizeIsoTimestamp(event.created_at);

      if (eventType === "payment.completed" || eventType === "payment.updated" || eventType === "payment.created") {
        const payment = obj.payment && typeof obj.payment === "object" && !Array.isArray(obj.payment)
          ? (obj.payment as Record<string, unknown>)
          : null;
        if (!payment || typeof payment.id !== "string" || payment.id.trim().length === 0) {
          return refusal("malformed");
        }
        const paymentId = payment.id.trim();
        const status = typeof payment.status === "string" ? payment.status.trim() : "";
        const money = parseStrictSquareMoney(payment.amount_money, supportedCurrencies);
        if (!money) {
          return refusal("malformed");
        }

        const noteMeta = parseNoteMetadata(payment.note);
        const intentRef =
          (typeof payment.reference_id === "string" && payment.reference_id.trim().length > 0
            ? payment.reference_id.trim()
            : null) ?? noteMeta.intentRef;
        const attemptRef = noteMeta.attemptRef;

        let outcome: VerifiedPaymentEvidence["outcome"];
        let capturedAmountBasis: VerifiedPaymentEvidence["capturedAmountBasis"];
        let refusalEnvelope: PaymentRefusalEnvelope | undefined;
        let reusableMethod: VerifiedReusableMethod | undefined;

        if (status === "COMPLETED") {
          outcome = "succeeded";
          capturedAmountBasis = "provider_capture_v1";
          const cardDetails = payment.card_details as SquareCardDetails | undefined;
          const cardId =
            typeof cardDetails?.card?.id === "string" && cardDetails.card.id.trim().length > 0
              ? cardDetails.card.id.trim()
              : typeof payment.source_id === "string" && payment.source_id.startsWith("ccof:")
                ? payment.source_id.trim()
                : null;
          if (cardId) {
            reusableMethod = {
              providerCustomerRef:
                typeof payment.customer_id === "string" && payment.customer_id.trim().length > 0
                  ? payment.customer_id.trim()
                  : null,
              providerMethodRef: cardId,
              providerMandateRef: cardId,
              methodKind:
                typeof payment.source_type === "string" && payment.source_type.trim().length > 0
                  ? payment.source_type.trim().toLowerCase()
                  : "card",
              status: "active",
            };
          }
        } else if (status === "FAILED" || status === "CANCELED") {
          outcome = "failed";
          refusalEnvelope = mapSquareRefusal(status, payment.card_details as SquareCardDetails | undefined);
        } else if (status === "PENDING" || status === "APPROVED") {
          outcome = "pending";
        } else {
          return refusal("unsupported-event");
        }

        const providerOccurredAt =
          normalizeIsoTimestamp(payment.updated_at) ?? eventOccurredAt;
        const fingerprint = sha256Hex({
          v: 1,
          provider: "square",
          kind: "money",
          providerEventId: eventId,
          providerPaymentRef: paymentId,
          intentRef,
          attemptRef,
          outcome,
          money,
        });

        return {
          kind: "money",
          provider: "square",
          providerEventId: eventId,
          providerOccurredAt,
          fingerprint,
          providerAuditPayload: Object.freeze({
            eventType,
            status,
            sourceType: typeof payment.source_type === "string" ? payment.source_type : null,
          }),
          providerPaymentRef: paymentId,
          intentRef,
          attemptRef,
          outcome,
          money,
          ...(capturedAmountBasis ? { capturedAmountBasis } : {}),
          ...(refusalEnvelope ? { refusal: refusalEnvelope } : {}),
          ...(reusableMethod ? { reusableMethod } : {}),
        };
      }

      if (eventType === "refund.created" || eventType === "refund.updated") {
        const refund = obj.refund && typeof obj.refund === "object" && !Array.isArray(obj.refund)
          ? (obj.refund as Record<string, unknown>)
          : null;
        if (
          !refund
          || typeof refund.id !== "string"
          || typeof refund.payment_id !== "string"
          || refund.id.trim().length === 0
          || refund.payment_id.trim().length === 0
        ) {
          return refusal("malformed");
        }
        const refundStatus = typeof refund.status === "string" ? refund.status.trim() : "";
        if (refundStatus !== "COMPLETED") {
          return refusal("unsupported-event");
        }
        const refundMoney = parseStrictSquareMoney(refund.amount_money, supportedCurrencies);
        if (!refundMoney) {
          return refusal("malformed");
        }
        const originalMoney = refund.original_amount_money
          ? parseStrictSquareMoney(refund.original_amount_money, supportedCurrencies)
          : null;
        if (refund.original_amount_money && !originalMoney) {
          return refusal("malformed");
        }
        const evidenceMoney = originalMoney ?? refundMoney;
        const paymentId = refund.payment_id.trim();
        const refundId = refund.id.trim();
        const noteMeta = parseNoteMetadata(refund.reason);
        const refundObservation: PaymentRefundObservation = {
          kind: "event-delta",
          operationId: `square:refund:${refundId}`,
          refundedMoney: refundMoney,
          originalPaymentMoney: evidenceMoney,
        };
        const providerOccurredAt =
          normalizeIsoTimestamp(refund.updated_at) ?? eventOccurredAt;
        const fingerprint = sha256Hex({
          v: 1,
          provider: "square",
          kind: "money",
          providerEventId: eventId,
          providerPaymentRef: paymentId,
          intentRef: noteMeta.intentRef,
          attemptRef: noteMeta.attemptRef,
          outcome: "refunded",
          money: evidenceMoney,
          refund: refundObservation,
        });

        return {
          kind: "money",
          provider: "square",
          providerEventId: eventId,
          providerOccurredAt,
          fingerprint,
          providerAuditPayload: Object.freeze({
            eventType,
            status: refundStatus,
            refundOperationId: refundObservation.operationId,
          }),
          providerPaymentRef: paymentId,
          intentRef: noteMeta.intentRef,
          attemptRef: noteMeta.attemptRef,
          outcome: "refunded",
          money: evidenceMoney,
          refund: refundObservation,
        };
      }

      if (eventType === "dispute.created" || eventType === "dispute.state.updated") {
        const dispute = obj.dispute && typeof obj.dispute === "object" && !Array.isArray(obj.dispute)
          ? (obj.dispute as Record<string, unknown>)
          : null;
        const disputedPayment =
          dispute?.disputed_payment
          && typeof dispute.disputed_payment === "object"
          && !Array.isArray(dispute.disputed_payment)
            ? (dispute.disputed_payment as Record<string, unknown>)
            : null;
        if (
          !dispute
          || typeof dispute.dispute_id !== "string"
          || typeof disputedPayment?.payment_id !== "string"
          || dispute.dispute_id.trim().length === 0
          || disputedPayment.payment_id.trim().length === 0
        ) {
          return refusal("malformed");
        }
        const money = parseStrictSquareMoney(dispute.amount_money, supportedCurrencies);
        if (!money) {
          return refusal("malformed");
        }
        const paymentId = disputedPayment.payment_id.trim();
        const disputeId = dispute.dispute_id.trim();
        const refundObservation: PaymentRefundObservation = {
          kind: "full-reversal",
          reason: "chargeback",
          operationId: `square:dispute:${disputeId}`,
          originalPaymentMoney: money,
        };
        const providerOccurredAt =
          normalizeIsoTimestamp(dispute.reported_at) ?? eventOccurredAt;
        const fingerprint = sha256Hex({
          v: 1,
          provider: "square",
          kind: "money",
          providerEventId: eventId,
          providerPaymentRef: paymentId,
          intentRef: null,
          attemptRef: null,
          outcome: "disputed",
          money,
          refund: refundObservation,
        });

        return {
          kind: "money",
          provider: "square",
          providerEventId: eventId,
          providerOccurredAt,
          fingerprint,
          providerAuditPayload: Object.freeze({
            eventType,
            state: typeof dispute.state === "string" ? dispute.state : null,
            refundOperationId: refundObservation.operationId,
          }),
          providerPaymentRef: paymentId,
          intentRef: null,
          attemptRef: null,
          outcome: "disputed",
          money,
          refund: refundObservation,
        };
      }

      return refusal("unsupported-event");
    },
  };
}
