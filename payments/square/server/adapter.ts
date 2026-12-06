import { classifyPaymentFailure, type PaymentFailureHint } from "@openlup/core/payment";
import type {
  PaymentAdapter,
  PaymentAdapterCapabilities,
  PaymentAttemptPort,
  PaymentExecutionEnvelope,
  PaymentReadbackEnvelope,
  PaymentReadbackPort,
  PaymentRefusalEnvelope,
} from "@openlup/platform/payments/contracts";
import {
  assertSafeSquareId,
  isSupportedIsoCurrency,
  SquareTransportError,
  toSafeSquareDiagnosticCode,
  type SquareClient,
  type SquarePaymentResource,
} from "./client-contract.js";
import { createSquareWebhookVerifier, mapSquareRefusal } from "./webhook.js";

export interface SquarePaymentAdapterConfig {
  /** Narrow structural client (use createSquareHttpClient for zero-SDK REST v2). */
  client: SquareClient;
  /** Square merchant location ID (`L...`). */
  locationId: string;
  /** Valid HTTPS return URL after Square Checkout Payment Link completion. */
  redirectUrl: string;
  /** Exact HTTPS notification URL configured for Square webhook HMAC-SHA256 verification. */
  webhookNotificationUrl: string;
  /** One or more Square webhook signature keys (supports zero-downtime key rotation). */
  webhookSignatureKeys: readonly string[];
  mode: "live" | "test";
  /** Host-configured canonical 3-letter ISO-4217 uppercase currency codes. */
  supportedCurrencies: readonly string[];
  /** Neutral order description prefix (never contains payer PII). */
  defaultDescription?: string;
  maxWebhookBodyBytes?: number;
}

const SUPPORTED_METHOD_FAMILIES = new Set(["card", "wallet"]);

/** Static protocol capability descriptor; host supplies supportedCurrencies at construction. */
export const squarePaymentCapabilities: Readonly<PaymentAdapterCapabilities> =
  Object.freeze<PaymentAdapterCapabilities>({
    providerKind: "square",
    captureFlows: Object.freeze([
      Object.freeze({
        kind: "hosted_checkout",
        handoff: "redirect",
        methodFamilies: Object.freeze(["card", "wallet"] as const),
      }),
    ]),
    requiresStoredMandateEvidence: false,
    assessMandate: () => ({ chargeable: true }),
    unattendedChargeFlow: "off_session_payment",
    payerContext: Object.freeze({
      requiresPayerBlock: false,
      customerRefFallsBackToContactEmail: false,
    }),
    methodHealth: Object.freeze({
      requiresCustomerRef: true,
      requiredMethodKind: null,
      requiresPayerContact: false,
    }),
    terminalOutcomeReporting: Object.freeze({
      kind: "status_field",
      silenceBecomesSuspectAfterMinutes: 360,
    }),
    mandateUpsertIsSubscriptionScoped: false,
    /** Host-configured via SquarePaymentAdapterConfig.supportedCurrencies. */
    supportedCurrencies: Object.freeze([]),
    unattended: "supported",
    readback: "supported",
    close: "supported",
    exactAbsence: "unsupported",
    refundObservation: "supported",
    refundCreate: "unsupported",
    authorizationCaptureSplit: "unsupported",
  });

/**
 * Deterministic serializable projection of static capabilities (omitting the
 * JS function `assessMandate`), cross-checked against `recipe.json#staticCapabilities`.
 */
export function projectSquareStaticCapabilities(
  capabilities: PaymentAdapterCapabilities = squarePaymentCapabilities,
): Record<string, unknown> {
  const { assessMandate: _omittedFunction, ...serializable } = capabilities;
  return JSON.parse(JSON.stringify(serializable)) as Record<string, unknown>;
}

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
  return parsed.toString();
}

function normalizeIsoTimestamp(value: unknown): string | null {
  if (typeof value !== "string" || value.trim().length === 0) return null;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return null;
  return new Date(parsed).toISOString();
}

function preDispatchRefusal(code: string): PaymentExecutionEnvelope {
  const safeCode = toSafeSquareDiagnosticCode(code, "INVALID_PAYMENT_INPUT");
  const hints: readonly PaymentFailureHint[] = ["dataInvalid"];
  const refusalEnvelope: PaymentRefusalEnvelope = {
    code: classifyPaymentFailure({ neutralReasonHints: hints }).failureClass,
    hints,
  };
  return {
    outcome: { kind: "decline", refusal: refusalEnvelope },
    dispatch: {
      kind: "notDispatched",
      evidence: { exact: true, phase: "before-dispatch", reason: refusalEnvelope },
    },
    diagnostics: {
      diagnosticCode: safeCode,
      preDispatchRefusal: true,
    },
  };
}

function buildNeutralNote(
  input: Parameters<PaymentAttemptPort["validateInput"]>[0],
): string {
  return `intentRef=${input.intentRef};attemptRef=${input.attemptRef}`;
}

function mapReadbackPayment(
  payment: SquarePaymentResource,
  input: Parameters<PaymentReadbackPort["readPayment"]>[0],
): PaymentReadbackEnvelope {
  const base = {
    identity: input.identity,
    expectedMoney: input.expectedMoney,
    purpose: input.purpose,
  };

  if (
    !payment
    || typeof payment !== "object"
    || payment.id !== input.identity.providerPaymentRef
  ) {
    return { ...base, kind: "unknown", reason: "indeterminate" };
  }

  if (
    !payment.amount_money
    || payment.amount_money.currency !== input.expectedMoney.currency
    || payment.amount_money.amount !== input.expectedMoney.amountMinor
  ) {
    return { ...base, kind: "unknown", reason: "indeterminate" };
  }

  if (payment.status === "COMPLETED") {
    return {
      ...base,
      kind: "succeeded",
      observedMoney: input.expectedMoney,
      providerOccurredAt: normalizeIsoTimestamp(payment.updated_at ?? payment.created_at),
      capturedAmountBasis: "provider_capture_v1",
    };
  }

  if (payment.status === "FAILED" || payment.status === "CANCELED") {
    return {
      ...base,
      kind: "failed",
      observedMoney: input.expectedMoney,
      providerOccurredAt: normalizeIsoTimestamp(payment.updated_at ?? payment.created_at),
      refusal: mapSquareRefusal(payment.status, payment.card_details),
    };
  }

  if (payment.status === "PENDING" || payment.status === "APPROVED") {
    return {
      ...base,
      kind: "pending",
      observedMoney: input.expectedMoney,
      providerOccurredAt: normalizeIsoTimestamp(payment.created_at),
    };
  }

  return { ...base, kind: "unknown", reason: "indeterminate" };
}

function translateTransportFailure(error: unknown): PaymentExecutionEnvelope {
  if (error instanceof SquareTransportError) {
    if (error.phase === "before-dispatch") {
      return preDispatchRefusal(error.diagnosticCode);
    }
    return {
      outcome: { kind: "attempt", status: "processing" },
      dispatch: { kind: "unknown" },
      diagnostics: {
        diagnosticCode: error.diagnosticCode,
        httpStatus: error.httpStatus,
        uncertainDispatch: true,
      },
    };
  }

  return {
    outcome: { kind: "attempt", status: "processing" },
    dispatch: { kind: "unknown" },
    diagnostics: {
      diagnosticCode: "SQUARE_TRANSPORT_UNKNOWN",
      uncertainDispatch: true,
    },
  };
}

/**
 * Explicit factory for the Square REST v2 (`2025-01-23`) PaymentAdapter.
 * Importing this module performs zero I/O, reads zero environment variables,
 * and registers no routes, schedules, or global state.
 */
export function createSquarePaymentAdapter(config: SquarePaymentAdapterConfig): PaymentAdapter {
  if (config.mode !== "live" && config.mode !== "test") {
    throw new Error("Invalid Square payment mode");
  }
  const locationId = assertSafeSquareId(config.locationId, "LOCATION_ID");
  const redirectUrl = assertHttpsUrl(config.redirectUrl, "redirectUrl");

  if (
    !Array.isArray(config.supportedCurrencies)
    || config.supportedCurrencies.length === 0
    || !config.supportedCurrencies.every((c) => isSupportedIsoCurrency(c))
  ) {
    throw new Error(
      "Square adapter requires a non-empty list of valid 3-letter ISO-4217 supportedCurrencies",
    );
  }
  const supportedCurrencies = Object.freeze([...new Set(config.supportedCurrencies)]);
  const descriptionPrefix = config.defaultDescription?.trim() || "Order";

  const capabilities: PaymentAdapterCapabilities = Object.freeze({
    ...squarePaymentCapabilities,
    supportedCurrencies,
  });

  const checkInput = (
    input: Parameters<PaymentAttemptPort["validateInput"]>[0],
  ): string | null => {
    if (input.mode !== config.mode) return "SQUARE_MODE_MISMATCH";
    if (!["initial", "recovery", "renewal-unattended"].includes(input.purpose)) {
      return "SQUARE_UNSUPPORTED_PURPOSE";
    }
    if (
      !input.attemptRef?.trim()
      || !input.intentRef?.trim()
      || !input.fingerprint?.trim()
      || !input.providerIdempotencyKey?.trim()
    ) {
      return "SQUARE_MISSING_ATTEMPT_IDENTITY";
    }
    if (!Number.isSafeInteger(input.money.amountMinor) || input.money.amountMinor <= 0) {
      return "SQUARE_INVALID_AMOUNT";
    }
    if (!supportedCurrencies.includes(input.money.currency)) {
      return "SQUARE_UNSUPPORTED_CURRENCY";
    }
    if (input.orderMode !== undefined && !["one_time", "subscription_cycle"].includes(input.orderMode)) {
      return "SQUARE_INVALID_ORDER_MODE";
    }
    if (input.purpose === "renewal-unattended" && input.orderMode === "one_time") {
      return "SQUARE_INVALID_RENEWAL_ORDER_MODE";
    }
    if (input.customerAuthorization !== undefined) {
      return "SQUARE_CUSTOMER_AUTH_UNSUPPORTED";
    }
    if (input.purpose === "renewal-unattended") {
      if (!input.customerRef?.trim()) return "SQUARE_MISSING_CUSTOMER_REF";
      if (!input.storedMethod?.reference?.trim()) return "SQUARE_MISSING_STORED_METHOD";
      const assessment = capabilities.assessMandate(input.storedMethod.mandate);
      if (!assessment.chargeable) return "SQUARE_MANDATE_NOT_CHARGEABLE";
    } else {
      if (input.saveForFutureUse === true && !input.customerRef?.trim()) {
        return "SQUARE_MISSING_CUSTOMER_REF";
      }
      if (
        input.methodSelection !== undefined
        && !SUPPORTED_METHOD_FAMILIES.has(input.methodSelection.family)
      ) {
        return "SQUARE_UNSUPPORTED_METHOD_FAMILY";
      }
    }
    return null;
  };

  const validateInput: PaymentAttemptPort["validateInput"] = (input) => {
    const failure = checkInput(input);
    if (failure) {
      throw new Error(`Unsupported Square payment input: ${failure}`);
    }
  };

  const verifyPort = createSquareWebhookVerifier({
    notificationUrl: config.webhookNotificationUrl,
    signatureKeys: config.webhookSignatureKeys,
    supportedCurrencies,
    maxBodyBytes: config.maxWebhookBodyBytes,
  });

  const readPayment: PaymentReadbackPort["readPayment"] = async (input) => {
    const base = {
      identity: input.identity,
      expectedMoney: input.expectedMoney,
      purpose: input.purpose,
    };
    if (input.identity.provider !== "square") {
      return { ...base, kind: "unsupported" };
    }
    if (!input.identity.providerPaymentRef) {
      return { ...base, kind: "unknown", reason: "indeterminate" };
    }
    let safeId: string;
    try {
      safeId = assertSafeSquareId(input.identity.providerPaymentRef);
    } catch {
      return { ...base, kind: "unknown", reason: "indeterminate" };
    }
    try {
      const payment = await config.client.getPayment(safeId);
      return mapReadbackPayment(payment, input);
    } catch (error) {
      if (error instanceof SquareTransportError && error.diagnosticCode === "SQUARE_REQUEST_TIMEOUT") {
        return { ...base, kind: "unknown", reason: "timeout" };
      }
      return { ...base, kind: "unknown", reason: "indeterminate" };
    }
  };

  const closePayment: NonNullable<PaymentReadbackPort["close"]> = async (input) => {
    const base = {
      identity: input.identity,
      expectedMoney: input.expectedMoney,
      purpose: input.purpose,
    };
    if (input.identity.provider !== "square") {
      return { ...base, kind: "unsupported" };
    }
    if (!input.identity.providerPaymentRef) {
      return { ...base, kind: "unknown", reason: "indeterminate" };
    }
    let safeId: string;
    try {
      safeId = assertSafeSquareId(input.identity.providerPaymentRef);
    } catch {
      return { ...base, kind: "unknown", reason: "indeterminate" };
    }
    try {
      const payment = await config.client.cancelPayment(safeId);
      return mapReadbackPayment(payment, input);
    } catch (error) {
      if (error instanceof SquareTransportError && error.diagnosticCode === "SQUARE_REQUEST_TIMEOUT") {
        return { ...base, kind: "unknown", reason: "timeout" };
      }
      return { ...base, kind: "unknown", reason: "indeterminate" };
    }
  };

  return {
    capabilities,
    attemptPort: {
      validateInput,
      async execute(input): Promise<PaymentExecutionEnvelope> {
        const preDispatchFailure = checkInput(input);
        if (preDispatchFailure) {
          return preDispatchRefusal(preDispatchFailure);
        }

        const amountMoney = {
          amount: input.money.amountMinor,
          currency: input.money.currency,
        };
        const note = buildNeutralNote(input);

        // Direct card-on-file / tokenized payment via POST /v2/payments (unattended or tokenized one-time).
        const useDirectPayment =
          input.purpose === "renewal-unattended"
          || Boolean(input.storedMethod?.reference?.trim());

        try {
          if (useDirectPayment) {
            const response = await config.client.createPayment({
              idempotency_key: input.providerIdempotencyKey,
              source_id: input.storedMethod!.reference.trim(),
              amount_money: amountMoney,
              location_id: locationId,
              autocomplete: true,
              ...(input.customerRef?.trim() ? { customer_id: input.customerRef.trim() } : {}),
              reference_id: input.intentRef,
              note,
            });

            if (!response || typeof response.id !== "string" || response.id.length === 0) {
              return {
                outcome: { kind: "attempt", status: "processing" },
                dispatch: { kind: "unknown" },
                diagnostics: {
                  diagnosticCode: "SQUARE_INCOMPLETE_RESPONSE",
                  webhookExpected: true,
                },
              };
            }

            const dispatch: PaymentExecutionEnvelope["dispatch"] = {
              kind: "dispatched",
              providerPaymentRef: response.id,
            };

            if (response.status === "FAILED" || response.status === "CANCELED") {
              const refusal = mapSquareRefusal(response.status, response.card_details);
              return {
                outcome: { kind: "decline", refusal },
                dispatch,
                diagnostics: {
                  flow: "off_session_payment",
                  status: toSafeSquareDiagnosticCode(response.status, "FAILED"),
                  webhookExpected: false,
                  recoveryRequired: true,
                },
                persistence: {
                  providerSessionId: response.id,
                  nextActionKind: null,
                  requestPayload: {
                    flow: "off_session_payment",
                    amountMinor: input.money.amountMinor,
                    currency: input.money.currency,
                  },
                  responsePayload: {
                    paymentId: response.id,
                    status: response.status,
                  },
                  customerProviderRef: input.customerRef ?? null,
                  paymentMethodRef: input.storedMethod?.reference ?? null,
                  declineReason: refusal.code,
                },
              };
            }

            return {
              outcome: { kind: "attempt", status: "processing" },
              dispatch,
              diagnostics: {
                flow: "off_session_payment",
                status: toSafeSquareDiagnosticCode(response.status, "PROCESSING"),
                webhookExpected: true,
                recoveryRequired: false,
              },
              persistence: {
                providerSessionId: response.id,
                nextActionKind: null,
                requestPayload: {
                  flow: "off_session_payment",
                  amountMinor: input.money.amountMinor,
                  currency: input.money.currency,
                },
                responsePayload: {
                  paymentId: response.id,
                  status: response.status,
                },
                customerProviderRef: input.customerRef ?? null,
                paymentMethodRef: input.storedMethod?.reference ?? null,
              },
            };
          }

          // Interactive hosted checkout via Square Payment Links (POST /v2/online-checkout/payment-links).
          const link = await config.client.createPaymentLink({
            idempotency_key: input.providerIdempotencyKey,
            quick_pay: {
              name: `${descriptionPrefix} ${input.orderRef ?? input.intentRef}`,
              price_money: amountMoney,
              location_id: locationId,
            },
            checkout_options: {
              redirect_url: redirectUrl,
            },
            payment_note: note,
          });

          if (!link || typeof link.id !== "string" || link.id.length === 0) {
            return {
              outcome: { kind: "attempt", status: "processing" },
              dispatch: { kind: "unknown" },
              diagnostics: {
                diagnosticCode: "SQUARE_INCOMPLETE_RESPONSE",
                webhookExpected: true,
              },
            };
          }

          const dispatch: PaymentExecutionEnvelope["dispatch"] = {
            kind: "dispatched",
            providerPaymentRef: link.order_id ?? link.id,
          };

          let safeCheckoutUrl: string;
          try {
            safeCheckoutUrl = assertHttpsUrl(link.url, "checkout url");
          } catch {
            return {
              outcome: { kind: "attempt", status: "processing" },
              dispatch,
              diagnostics: {
                flow: "hosted_checkout",
                diagnosticCode: "SQUARE_INVALID_REDIRECT_URL",
                webhookExpected: true,
              },
            };
          }

          return {
            outcome: { kind: "attempt", status: "requires_action" },
            dispatch,
            handoff: { kind: "redirect", url: safeCheckoutUrl },
            diagnostics: {
              flow: "hosted_checkout",
              status: "OPEN",
              webhookExpected: true,
              recoveryRequired: false,
            },
            persistence: {
              providerSessionId: link.id,
              nextActionKind: "redirect",
              requestPayload: {
                flow: "hosted_checkout",
                amountMinor: input.money.amountMinor,
                currency: input.money.currency,
                saveForFutureUse: input.saveForFutureUse === true,
              },
              responsePayload: {
                paymentLinkId: link.id,
                orderId: link.order_id ?? null,
              },
              customerProviderRef: input.customerRef ?? null,
              paymentMethodRef: null,
            },
          };
        } catch (error) {
          return translateTransportFailure(error);
        }
      },
    },
    verifyPort,
    readbackPort: {
      readPayment,
      close: closePayment,
    },
  };
}
