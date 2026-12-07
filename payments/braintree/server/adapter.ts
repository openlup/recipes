import { classifyPaymentFailure, type PaymentFailureHint } from "@openlup/core/payment";
import type {
  PaymentAdapter,
  PaymentAdapterCapabilities,
  PaymentAttemptPort,
  PaymentAuthorizationCaptureRequest,
  PaymentAuthorizationCaptureResult,
  PaymentExecutionEnvelope,
  PaymentReadbackEnvelope,
  PaymentReadbackPort,
  PaymentRefundCreateRequest,
  PaymentRefundCreateResult,
  PaymentRefusalEnvelope,
  TransientSecret,
} from "@openlup/platform/payments/contracts";
import {
  assertSafeBraintreeId,
  braintreeAmountToMinor,
  BraintreeTransportError,
  minorToBraintreeAmount,
  resolveBraintreeCurrencyExponent,
  toSafeBraintreeDiagnosticCode,
  type BraintreeClient,
  type BraintreeTransactionResource,
} from "./client-contract.js";
import { createBraintreeWebhookVerifier, mapBraintreeRefusal } from "./webhook.js";

export interface BraintreePaymentAdapterConfig {
  /** Narrow structural GraphQL client (use createBraintreeHttpClient for zero-SDK GraphQL). */
  client: BraintreeClient;
  mode: "live" | "test";
  /** Optional Braintree merchantAccountId for multi-currency routing. */
  merchantAccountId?: string;
  /** Host-configured canonical 3-letter ISO-4217 uppercase currency codes. */
  supportedCurrencies: readonly string[];
  maxWebhookBodyBytes?: number;
}

const CURRENCY_PATTERN = /^[A-Z]{3}$/u;
const SUPPORTED_METHOD_FAMILIES = new Set(["card", "wallet", "ach"]);

/** Static protocol capability descriptor; host supplies supportedCurrencies at construction. */
export const braintreePaymentCapabilities: Readonly<PaymentAdapterCapabilities> =
  Object.freeze<PaymentAdapterCapabilities>({
    providerKind: "braintree",
    captureFlows: Object.freeze([
      Object.freeze({
        kind: "dropin_session",
        handoff: "client-confirmed",
        methodFamilies: Object.freeze(["card", "wallet", "ach"] as const),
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
    /** Host-configured via BraintreePaymentAdapterConfig.supportedCurrencies. */
    supportedCurrencies: Object.freeze([]),
    unattended: "supported",
    readback: "supported",
    close: "supported",
    exactAbsence: "unsupported",
    refundObservation: "supported",
    refundCreate: "supported",
    authorizationCaptureSplit: "supported",
  });

/**
 * Deterministic serializable projection of static capabilities (omitting the
 * JS function `assessMandate`), cross-checked against `recipe.json#staticCapabilities`.
 */
export function projectBraintreeStaticCapabilities(
  capabilities: PaymentAdapterCapabilities = braintreePaymentCapabilities,
): Record<string, unknown> {
  const { assessMandate: _omittedFunction, ...serializable } = capabilities;
  return JSON.parse(JSON.stringify(serializable)) as Record<string, unknown>;
}

function normalizeIsoTimestamp(value: unknown): string | null {
  if (typeof value !== "string" || value.trim().length === 0) return null;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return null;
  return new Date(parsed).toISOString();
}

function preDispatchRefusal(code: string): PaymentExecutionEnvelope {
  const safeCode = toSafeBraintreeDiagnosticCode(code, "INVALID_PAYMENT_INPUT");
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

function mapReadbackTransaction(
  tx: BraintreeTransactionResource | null,
  input: Parameters<PaymentReadbackPort["readPayment"]>[0],
): PaymentReadbackEnvelope {
  const base = {
    identity: input.identity,
    expectedMoney: input.expectedMoney,
    purpose: input.purpose,
  };

  if (!tx || typeof tx !== "object" || tx.id !== input.identity.providerPaymentRef) {
    return { ...base, kind: "unknown", reason: "indeterminate" };
  }

  if (!tx.amount || tx.amount.currencyCode !== input.expectedMoney.currency) {
    return { ...base, kind: "unknown", reason: "indeterminate" };
  }
  const observedMinor = braintreeAmountToMinor(tx.amount.value, input.expectedMoney.currency);
  if (observedMinor === null || observedMinor !== input.expectedMoney.amountMinor) {
    return { ...base, kind: "unknown", reason: "indeterminate" };
  }

  if (
    tx.status === "SETTLED"
    || tx.status === "SUBMITTED_FOR_SETTLEMENT"
    || tx.status === "SETTLING"
  ) {
    return {
      ...base,
      kind: "succeeded",
      observedMoney: input.expectedMoney,
      providerOccurredAt: normalizeIsoTimestamp(tx.updatedAt ?? tx.createdAt),
      capturedAmountBasis: "provider_capture_v1",
    };
  }

  if (
    tx.status === "FAILED"
    || tx.status === "GATEWAY_REJECTED"
    || tx.status === "PROCESSOR_DECLINED"
    || tx.status === "SETTLEMENT_DECLINED"
    || tx.status === "VOIDED"
    || tx.status === "AUTHORIZATION_EXPIRED"
  ) {
    return {
      ...base,
      kind: "failed",
      observedMoney: input.expectedMoney,
      providerOccurredAt: normalizeIsoTimestamp(tx.updatedAt ?? tx.createdAt),
      refusal: mapBraintreeRefusal(tx),
    };
  }

  if (
    tx.status === "AUTHORIZED"
    || tx.status === "AUTHORIZING"
    || tx.status === "SETTLEMENT_PENDING"
  ) {
    return {
      ...base,
      kind: "pending",
      observedMoney: input.expectedMoney,
      providerOccurredAt: normalizeIsoTimestamp(tx.createdAt),
    };
  }

  return { ...base, kind: "unknown", reason: "indeterminate" };
}

function translateTransportFailure(error: unknown): PaymentExecutionEnvelope {
  if (error instanceof BraintreeTransportError) {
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
      diagnosticCode: "BRAINTREE_TRANSPORT_UNKNOWN",
      uncertainDispatch: true,
    },
  };
}

/**
 * Explicit factory for the Braintree GraphQL API (`2024-08-01`) PaymentAdapter.
 * Importing this module performs zero I/O, reads zero environment variables,
 * and registers no routes, schedules, or global state.
 */
export function createBraintreePaymentAdapter(
  config: BraintreePaymentAdapterConfig,
): PaymentAdapter {
  if (config.mode !== "live" && config.mode !== "test") {
    throw new Error("Invalid Braintree payment mode");
  }
  if (
    !Array.isArray(config.supportedCurrencies)
    || config.supportedCurrencies.length === 0
    || !config.supportedCurrencies.every(
      (c) =>
        typeof c === "string"
        && CURRENCY_PATTERN.test(c)
        && resolveBraintreeCurrencyExponent(c) !== null,
    )
  ) {
    throw new Error(
      "Braintree adapter requires a non-empty list of valid 3-letter ISO-4217 supportedCurrencies",
    );
  }
  const supportedCurrencies = Object.freeze([...new Set(config.supportedCurrencies)]);
  const merchantAccountId = config.merchantAccountId?.trim() || undefined;

  const capabilities: PaymentAdapterCapabilities = Object.freeze({
    ...braintreePaymentCapabilities,
    supportedCurrencies,
  });

  const checkInput = (
    input: Parameters<PaymentAttemptPort["validateInput"]>[0],
  ): string | null => {
    if (input.mode !== config.mode) return "BRAINTREE_MODE_MISMATCH";
    if (!["initial", "recovery", "renewal-unattended"].includes(input.purpose)) {
      return "BRAINTREE_UNSUPPORTED_PURPOSE";
    }
    if (
      !input.attemptRef?.trim()
      || !input.intentRef?.trim()
      || !input.fingerprint?.trim()
      || !input.providerIdempotencyKey?.trim()
    ) {
      return "BRAINTREE_MISSING_ATTEMPT_IDENTITY";
    }
    if (!Number.isSafeInteger(input.money.amountMinor) || input.money.amountMinor <= 0) {
      return "BRAINTREE_INVALID_AMOUNT";
    }
    if (!supportedCurrencies.includes(input.money.currency)) {
      return "BRAINTREE_UNSUPPORTED_CURRENCY";
    }
    if (input.orderMode !== undefined && !["one_time", "subscription_cycle"].includes(input.orderMode)) {
      return "BRAINTREE_INVALID_ORDER_MODE";
    }
    if (input.purpose === "renewal-unattended" && input.orderMode === "one_time") {
      return "BRAINTREE_INVALID_RENEWAL_ORDER_MODE";
    }
    if (input.customerAuthorization !== undefined) {
      return "BRAINTREE_CUSTOMER_AUTH_UNSUPPORTED";
    }
    if (input.purpose === "renewal-unattended") {
      if (!input.customerRef?.trim()) return "BRAINTREE_MISSING_CUSTOMER_REF";
      if (!input.storedMethod?.reference?.trim()) return "BRAINTREE_MISSING_STORED_METHOD";
      const assessment = capabilities.assessMandate(input.storedMethod.mandate);
      if (!assessment.chargeable) return "BRAINTREE_MANDATE_NOT_CHARGEABLE";
    } else {
      if (input.saveForFutureUse === true && !input.customerRef?.trim()) {
        return "BRAINTREE_MISSING_CUSTOMER_REF";
      }
      if (
        input.methodSelection !== undefined
        && !SUPPORTED_METHOD_FAMILIES.has(input.methodSelection.family)
      ) {
        return "BRAINTREE_UNSUPPORTED_METHOD_FAMILY";
      }
    }
    return null;
  };

  const validateInput: PaymentAttemptPort["validateInput"] = (input) => {
    const failure = checkInput(input);
    if (failure) {
      throw new Error(`Unsupported Braintree payment input: ${failure}`);
    }
  };

  const verifyPort = createBraintreeWebhookVerifier({
    mode: config.mode,
    client: config.client,
    supportedCurrencies,
    maxBodyBytes: config.maxWebhookBodyBytes,
  });

  const readPayment: PaymentReadbackPort["readPayment"] = async (input) => {
    const base = {
      identity: input.identity,
      expectedMoney: input.expectedMoney,
      purpose: input.purpose,
    };
    if (input.identity.provider !== "braintree") {
      return { ...base, kind: "unsupported" };
    }
    if (!input.identity.providerPaymentRef) {
      return { ...base, kind: "unknown", reason: "indeterminate" };
    }
    let safeId: string;
    try {
      safeId = assertSafeBraintreeId(input.identity.providerPaymentRef);
    } catch {
      return { ...base, kind: "unknown", reason: "indeterminate" };
    }
    try {
      const tx = await config.client.getTransaction(safeId);
      return mapReadbackTransaction(tx, input);
    } catch (error) {
      if (error instanceof BraintreeTransportError && error.diagnosticCode === "BRAINTREE_REQUEST_TIMEOUT") {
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
    if (input.identity.provider !== "braintree") {
      return { ...base, kind: "unsupported" };
    }
    if (!input.identity.providerPaymentRef) {
      return { ...base, kind: "unknown", reason: "indeterminate" };
    }
    let safeId: string;
    try {
      safeId = assertSafeBraintreeId(input.identity.providerPaymentRef);
    } catch {
      return { ...base, kind: "unknown", reason: "indeterminate" };
    }
    try {
      const tx = await config.client.reverseTransaction(safeId);
      return mapReadbackTransaction(tx, input);
    } catch (error) {
      if (error instanceof BraintreeTransportError && error.diagnosticCode === "BRAINTREE_REQUEST_TIMEOUT") {
        return { ...base, kind: "unknown", reason: "timeout" };
      }
      return { ...base, kind: "unknown", reason: "indeterminate" };
    }
  };

  const createRefund = async (
    request: PaymentRefundCreateRequest,
  ): Promise<PaymentRefundCreateResult> => {
    const dataInvalidRefusal = (code: string): PaymentRefundCreateResult => {
      const hints: readonly PaymentFailureHint[] = ["dataInvalid"];
      return {
        kind: "refused",
        refusal: {
          code: classifyPaymentFailure({ neutralReasonHints: hints }).failureClass,
          hints,
        },
        diagnostics: {
          diagnosticCode: toSafeBraintreeDiagnosticCode(code, "BRAINTREE_INVALID_REFUND"),
        },
      };
    };

    if (!request.providerIdempotencyKey?.trim()) {
      return dataInvalidRefusal("BRAINTREE_MISSING_IDEMPOTENCY_KEY");
    }
    if (!Number.isSafeInteger(request.money.amountMinor) || request.money.amountMinor <= 0) {
      return dataInvalidRefusal("BRAINTREE_INVALID_AMOUNT");
    }
    if (!supportedCurrencies.includes(request.money.currency)) {
      return dataInvalidRefusal("BRAINTREE_UNSUPPORTED_CURRENCY");
    }
    let safeId: string;
    try {
      safeId = assertSafeBraintreeId(request.providerPaymentRef);
    } catch {
      return dataInvalidRefusal("BRAINTREE_INVALID_TRANSACTION_ID");
    }

    try {
      const refund = await config.client.refundTransaction({
        transactionId: safeId,
        amount: minorToBraintreeAmount(request.money.amountMinor, request.money.currency),
        idempotencyKey: request.providerIdempotencyKey.trim(),
        ...(request.reason?.trim() ? { reason: request.reason.trim() } : {}),
      });
      if (!refund || typeof refund.id !== "string" || refund.id.trim().length === 0) {
        return {
          kind: "refused",
          refusal: {
            code: classifyPaymentFailure({ neutralReasonHints: ["transient"] }).failureClass,
            hints: ["transient"],
          },
          diagnostics: { diagnosticCode: "BRAINTREE_INCOMPLETE_RESPONSE" },
        };
      }
      if (
        refund.status === "FAILED"
        || refund.status === "GATEWAY_REJECTED"
        || refund.status === "PROCESSOR_DECLINED"
        || refund.status === "SETTLEMENT_DECLINED"
        || refund.status === "VOIDED"
      ) {
        return {
          kind: "refused",
          refusal: mapBraintreeRefusal({ status: refund.status as BraintreeTransactionResource["status"] }),
          diagnostics: {
            status: toSafeBraintreeDiagnosticCode(refund.status, "FAILED"),
          },
        };
      }
      return {
        kind: "accepted",
        providerRefundRef: refund.id.trim(),
        status: refund.status === "SETTLED" ? "succeeded" : "pending",
        money: request.money,
        diagnostics: {
          status: toSafeBraintreeDiagnosticCode(refund.status, "SUBMITTED_FOR_SETTLEMENT"),
        },
      };
    } catch (error) {
      const diagnosticCode =
        error instanceof BraintreeTransportError
          ? error.diagnosticCode
          : "BRAINTREE_TRANSPORT_UNKNOWN";
      const hints: readonly PaymentFailureHint[] =
        error instanceof BraintreeTransportError && error.phase === "before-dispatch"
          ? ["dataInvalid"]
          : ["transient"];
      return {
        kind: "refused",
        refusal: {
          code: classifyPaymentFailure({ neutralReasonHints: hints }).failureClass,
          hints,
        },
        diagnostics: {
          diagnosticCode,
          ...(error instanceof BraintreeTransportError ? { httpStatus: error.httpStatus } : {}),
        },
      };
    }
  };

  const captureAuthorization = async (
    request: PaymentAuthorizationCaptureRequest,
  ): Promise<PaymentAuthorizationCaptureResult> => {
    const dataInvalidRefusal = (code: string): PaymentAuthorizationCaptureResult => {
      const hints: readonly PaymentFailureHint[] = ["dataInvalid"];
      return {
        kind: "refused",
        refusal: {
          code: classifyPaymentFailure({ neutralReasonHints: hints }).failureClass,
          hints,
        },
        diagnostics: {
          diagnosticCode: toSafeBraintreeDiagnosticCode(code, "BRAINTREE_INVALID_CAPTURE"),
        },
      };
    };

    if (!request.providerIdempotencyKey?.trim()) {
      return dataInvalidRefusal("BRAINTREE_MISSING_IDEMPOTENCY_KEY");
    }
    if (!Number.isSafeInteger(request.money.amountMinor) || request.money.amountMinor <= 0) {
      return dataInvalidRefusal("BRAINTREE_INVALID_AMOUNT");
    }
    if (!supportedCurrencies.includes(request.money.currency)) {
      return dataInvalidRefusal("BRAINTREE_UNSUPPORTED_CURRENCY");
    }
    if (request.authorizedMoney !== undefined) {
      if (
        request.authorizedMoney.currency !== request.money.currency
        || !Number.isSafeInteger(request.authorizedMoney.amountMinor)
        || request.authorizedMoney.amountMinor <= 0
        || request.money.amountMinor > request.authorizedMoney.amountMinor
      ) {
        return dataInvalidRefusal("BRAINTREE_CAPTURE_EXCEEDS_AUTHORIZATION");
      }
    }
    let safeId: string;
    try {
      safeId = assertSafeBraintreeId(request.providerAuthorizationRef);
    } catch {
      return dataInvalidRefusal("BRAINTREE_INVALID_TRANSACTION_ID");
    }

    try {
      const tx = await config.client.captureTransaction({
        transactionId: safeId,
        amount: minorToBraintreeAmount(request.money.amountMinor, request.money.currency),
        idempotencyKey: request.providerIdempotencyKey.trim(),
        ...(request.finalCapture !== undefined ? { finalCapture: request.finalCapture } : {}),
      });
      if (!tx || typeof tx.id !== "string" || tx.id.trim().length === 0) {
        return {
          kind: "refused",
          refusal: {
            code: classifyPaymentFailure({ neutralReasonHints: ["transient"] }).failureClass,
            hints: ["transient"],
          },
          diagnostics: { diagnosticCode: "BRAINTREE_INCOMPLETE_RESPONSE" },
        };
      }
      if (
        tx.status === "FAILED"
        || tx.status === "GATEWAY_REJECTED"
        || tx.status === "PROCESSOR_DECLINED"
        || tx.status === "SETTLEMENT_DECLINED"
        || tx.status === "VOIDED"
        || tx.status === "AUTHORIZATION_EXPIRED"
      ) {
        return {
          kind: "refused",
          refusal: mapBraintreeRefusal(tx),
          diagnostics: {
            status: toSafeBraintreeDiagnosticCode(tx.status, "FAILED"),
          },
        };
      }
      return {
        kind: "captured",
        providerCaptureRef: tx.id.trim(),
        status: tx.status === "SETTLED" ? "succeeded" : "pending",
        money: request.money,
        diagnostics: {
          status: toSafeBraintreeDiagnosticCode(tx.status, "SUBMITTED_FOR_SETTLEMENT"),
        },
      };
    } catch (error) {
      const diagnosticCode =
        error instanceof BraintreeTransportError
          ? error.diagnosticCode
          : "BRAINTREE_TRANSPORT_UNKNOWN";
      const hints: readonly PaymentFailureHint[] =
        error instanceof BraintreeTransportError && error.phase === "before-dispatch"
          ? ["dataInvalid"]
          : ["transient"];
      return {
        kind: "refused",
        refusal: {
          code: classifyPaymentFailure({ neutralReasonHints: hints }).failureClass,
          hints,
        },
        diagnostics: {
          diagnosticCode,
          ...(error instanceof BraintreeTransportError ? { httpStatus: error.httpStatus } : {}),
        },
      };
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

        const useVaultCharge =
          input.purpose === "renewal-unattended"
          || Boolean(input.storedMethod?.reference?.trim());

        try {
          if (useVaultCharge) {
            const isAchCharge = input.methodSelection?.family === "ach";
            const chargePayload = {
              paymentMethodId: input.storedMethod!.reference.trim(),
              amount: minorToBraintreeAmount(input.money.amountMinor, input.money.currency),
              ...(merchantAccountId ? { merchantAccountId } : {}),
              orderId: input.intentRef,
              ...(input.customerRef?.trim() ? { customerId: input.customerRef.trim() } : {}),
              customFields: [
                { name: "intentRef", value: input.intentRef },
                { name: "attemptRef", value: input.attemptRef },
              ],
            };
            const tx = isAchCharge
              ? await config.client.chargeUsBankAccount(chargePayload)
              : await config.client.chargePaymentMethod({
                  ...chargePayload,
                  recurring: input.purpose === "renewal-unattended",
                });

            if (!tx || typeof tx.id !== "string" || tx.id.length === 0) {
              return {
                outcome: { kind: "attempt", status: "processing" },
                dispatch: { kind: "unknown" },
                diagnostics: {
                  diagnosticCode: "BRAINTREE_INCOMPLETE_RESPONSE",
                  webhookExpected: true,
                },
              };
            }

            const dispatch: PaymentExecutionEnvelope["dispatch"] = {
              kind: "dispatched",
              providerPaymentRef: tx.id,
            };

            if (
              tx.status === "FAILED"
              || tx.status === "GATEWAY_REJECTED"
              || tx.status === "PROCESSOR_DECLINED"
              || tx.status === "SETTLEMENT_DECLINED"
              || tx.status === "VOIDED"
            ) {
              const refusal = mapBraintreeRefusal(tx);
              return {
                outcome: { kind: "decline", refusal },
                dispatch,
                diagnostics: {
                  flow: "off_session_payment",
                  status: toSafeBraintreeDiagnosticCode(tx.status, "FAILED"),
                  webhookExpected: false,
                  recoveryRequired: true,
                },
                persistence: {
                  providerSessionId: tx.id,
                  nextActionKind: null,
                  requestPayload: {
                    flow: "off_session_payment",
                    amountMinor: input.money.amountMinor,
                    currency: input.money.currency,
                  },
                  responsePayload: {
                    transactionId: tx.id,
                    status: tx.status,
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
                status: toSafeBraintreeDiagnosticCode(tx.status, "PROCESSING"),
                webhookExpected: true,
                recoveryRequired: false,
              },
              persistence: {
                providerSessionId: tx.id,
                nextActionKind: null,
                requestPayload: {
                  flow: "off_session_payment",
                  amountMinor: input.money.amountMinor,
                  currency: input.money.currency,
                },
                responsePayload: {
                  transactionId: tx.id,
                  status: tx.status,
                },
                customerProviderRef: input.customerRef ?? null,
                paymentMethodRef: input.storedMethod?.reference ?? null,
              },
            };
          }

          // Interactive Drop-in / PayPal / Venmo / Wallet session via createClientToken.
          const tokenRes = await config.client.createClientToken({
            ...(merchantAccountId ? { merchantAccountId } : {}),
            ...(input.customerRef?.trim() ? { customerId: input.customerRef.trim() } : {}),
          });

          if (!tokenRes || typeof tokenRes.clientToken !== "string" || tokenRes.clientToken.length === 0) {
            return {
              outcome: { kind: "attempt", status: "processing" },
              dispatch: { kind: "unknown" },
              diagnostics: {
                diagnosticCode: "BRAINTREE_INCOMPLETE_RESPONSE",
                webhookExpected: true,
              },
            };
          }

          const sessionRef = `bt_sess_${input.attemptRef}`;
          const transientPayload = JSON.stringify({
            sessionRef,
            clientToken: tokenRes.clientToken,
          }) as TransientSecret;
          return {
            outcome: { kind: "attempt", status: "requires_action" },
            dispatch: {
              kind: "dispatched",
              providerPaymentRef: sessionRef,
            },
            handoff: {
              kind: "client-confirmed",
              payload: transientPayload,
            },
            diagnostics: {
              flow: "dropin_session",
              status: "REQUIRES_ACTION",
              webhookExpected: true,
              recoveryRequired: false,
            },
            persistence: {
              providerSessionId: sessionRef,
              nextActionKind: "client_confirmed",
              requestPayload: {
                flow: "dropin_session",
                amountMinor: input.money.amountMinor,
                currency: input.money.currency,
                saveForFutureUse: input.saveForFutureUse === true,
              },
              responsePayload: {
                sessionRef,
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
    createRefund,
    captureAuthorization,
  };
}
