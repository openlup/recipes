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
  assertSafeKlarnaId,
  isValidKlarnaCurrency,
  KlarnaTransportError,
  toSafeKlarnaDiagnosticCode,
  type KlarnaClient,
  type KlarnaOrderResource,
} from "./client-contract.js";
import { createKlarnaWebhookVerifier, mapKlarnaRefusal } from "./webhook.js";

export interface KlarnaPaymentAdapterConfig {
  /** Narrow structural REST client (use createKlarnaHttpClient for zero-SDK REST). */
  client: KlarnaClient;
  mode: "live" | "test";
  /** Host-configured canonical 3-letter ISO-4217 uppercase currency codes. */
  supportedCurrencies: readonly string[];
  /** Default 2-letter ISO-3166-1 country code for Klarna payment sessions (e.g. "DE", "US"). */
  defaultPurchaseCountry?: string;
  /** Default BCP-47 locale for Klarna payment sessions (e.g. "en-US", "de-DE"). */
  defaultLocale?: string;
  maxWebhookBodyBytes?: number;
}

const COUNTRY_PATTERN = /^[A-Z]{2}$/u;
const SUPPORTED_METHOD_FAMILIES = new Set(["wallet", "bank-redirect"]);

/** Static protocol capability descriptor; host supplies supportedCurrencies at construction. */
export const klarnaPaymentCapabilities: Readonly<PaymentAdapterCapabilities> =
  Object.freeze<PaymentAdapterCapabilities>({
    providerKind: "klarna",
    captureFlows: Object.freeze([
      Object.freeze({
        kind: "dropin_session",
        handoff: "client-confirmed",
        methodFamilies: Object.freeze(["wallet", "bank-redirect"] as const),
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
    /** Host-configured via KlarnaPaymentAdapterConfig.supportedCurrencies. */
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
export function projectKlarnaStaticCapabilities(
  capabilities: PaymentAdapterCapabilities = klarnaPaymentCapabilities,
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
  const safeCode = toSafeKlarnaDiagnosticCode(code, "INVALID_PAYMENT_INPUT");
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

function mapReadbackOrder(
  order: KlarnaOrderResource | null,
  input: Parameters<PaymentReadbackPort["readPayment"]>[0],
): PaymentReadbackEnvelope {
  const base = {
    identity: input.identity,
    expectedMoney: input.expectedMoney,
    purpose: input.purpose,
  };

  if (!order || typeof order !== "object" || order.order_id !== input.identity.providerPaymentRef) {
    return { ...base, kind: "unknown", reason: "indeterminate" };
  }

  if (order.purchase_currency !== input.expectedMoney.currency) {
    return { ...base, kind: "unknown", reason: "indeterminate" };
  }
  if (
    !Number.isSafeInteger(order.order_amount)
    || order.order_amount !== input.expectedMoney.amountMinor
  ) {
    return { ...base, kind: "unknown", reason: "indeterminate" };
  }

  if (order.fraud_status === "REJECTED" || order.status === "CANCELLED" || order.status === "EXPIRED") {
    return {
      ...base,
      kind: "failed",
      observedMoney: input.expectedMoney,
      providerOccurredAt: normalizeIsoTimestamp(order.last_modified_at ?? order.created_at),
      refusal: mapKlarnaRefusal(order),
    };
  }

  if (order.status === "CAPTURED" || order.status === "PART_CAPTURED") {
    return {
      ...base,
      kind: "succeeded",
      observedMoney: input.expectedMoney,
      providerOccurredAt: normalizeIsoTimestamp(order.last_modified_at ?? order.created_at),
      capturedAmountBasis: "provider_capture_v1",
    };
  }

  if (order.status === "AUTHORIZED" || order.fraud_status === "PENDING") {
    return {
      ...base,
      kind: "pending",
      observedMoney: input.expectedMoney,
      providerOccurredAt: normalizeIsoTimestamp(order.created_at),
    };
  }

  return { ...base, kind: "unknown", reason: "indeterminate" };
}

function translateTransportFailure(error: unknown): PaymentExecutionEnvelope {
  if (error instanceof KlarnaTransportError) {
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
      diagnosticCode: "KLARNA_TRANSPORT_UNKNOWN",
      uncertainDispatch: true,
    },
  };
}

/**
 * Explicit factory for the Klarna Payments & Order Management API (`v1`) PaymentAdapter.
 * Importing this module performs zero I/O, reads zero environment variables,
 * and registers no routes, schedules, or global state.
 */
export function createKlarnaPaymentAdapter(
  config: KlarnaPaymentAdapterConfig,
): PaymentAdapter {
  if (config.mode !== "live" && config.mode !== "test") {
    throw new Error("Invalid Klarna payment mode");
  }
  if (
    !Array.isArray(config.supportedCurrencies)
    || config.supportedCurrencies.length === 0
    || !config.supportedCurrencies.every((c) => isValidKlarnaCurrency(c))
  ) {
    throw new Error(
      "Klarna adapter requires a non-empty list of valid 3-letter ISO-4217 supportedCurrencies",
    );
  }
  const defaultPurchaseCountry = config.defaultPurchaseCountry ?? "US";
  if (!COUNTRY_PATTERN.test(defaultPurchaseCountry)) {
    throw new Error("Invalid Klarna defaultPurchaseCountry");
  }
  const defaultLocale = config.defaultLocale?.trim() || "en-US";
  const supportedCurrencies = Object.freeze([...new Set(config.supportedCurrencies)]);

  const capabilities: PaymentAdapterCapabilities = Object.freeze({
    ...klarnaPaymentCapabilities,
    supportedCurrencies,
  });

  const checkInput = (
    input: Parameters<PaymentAttemptPort["validateInput"]>[0],
  ): string | null => {
    if (input.mode !== config.mode) return "KLARNA_MODE_MISMATCH";
    if (!["initial", "recovery", "renewal-unattended"].includes(input.purpose)) {
      return "KLARNA_UNSUPPORTED_PURPOSE";
    }
    if (
      !input.attemptRef?.trim()
      || !input.intentRef?.trim()
      || !input.fingerprint?.trim()
      || !input.providerIdempotencyKey?.trim()
    ) {
      return "KLARNA_MISSING_ATTEMPT_IDENTITY";
    }
    if (!Number.isSafeInteger(input.money.amountMinor) || input.money.amountMinor <= 0) {
      return "KLARNA_INVALID_AMOUNT";
    }
    if (!supportedCurrencies.includes(input.money.currency)) {
      return "KLARNA_UNSUPPORTED_CURRENCY";
    }
    if (input.orderMode !== undefined && !["one_time", "subscription_cycle"].includes(input.orderMode)) {
      return "KLARNA_INVALID_ORDER_MODE";
    }
    if (input.purpose === "renewal-unattended" && input.orderMode === "one_time") {
      return "KLARNA_INVALID_RENEWAL_ORDER_MODE";
    }
    if (input.customerAuthorization !== undefined) {
      return "KLARNA_CUSTOMER_AUTH_UNSUPPORTED";
    }
    if (input.purpose === "renewal-unattended") {
      if (!input.customerRef?.trim()) return "KLARNA_MISSING_CUSTOMER_REF";
      if (!input.storedMethod?.reference?.trim()) return "KLARNA_MISSING_STORED_METHOD";
      const assessment = capabilities.assessMandate(input.storedMethod.mandate);
      if (!assessment.chargeable) return "KLARNA_MANDATE_NOT_CHARGEABLE";
    } else {
      if (input.saveForFutureUse === true && !input.customerRef?.trim()) {
        return "KLARNA_MISSING_CUSTOMER_REF";
      }
      if (
        input.methodSelection !== undefined
        && !SUPPORTED_METHOD_FAMILIES.has(input.methodSelection.family)
      ) {
        return "KLARNA_UNSUPPORTED_METHOD_FAMILY";
      }
    }
    return null;
  };

  const validateInput: PaymentAttemptPort["validateInput"] = (input) => {
    const failure = checkInput(input);
    if (failure) {
      throw new Error(`Unsupported Klarna payment input: ${failure}`);
    }
  };

  const verifyPort = createKlarnaWebhookVerifier({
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
    if (input.identity.provider !== "klarna") {
      return { ...base, kind: "unsupported" };
    }
    if (!input.identity.providerPaymentRef) {
      return { ...base, kind: "unknown", reason: "indeterminate" };
    }
    let safeId: string;
    try {
      safeId = assertSafeKlarnaId(input.identity.providerPaymentRef, "ORDER_ID");
    } catch {
      return { ...base, kind: "unknown", reason: "indeterminate" };
    }
    try {
      const order = await config.client.getOrder(safeId);
      return mapReadbackOrder(order, input);
    } catch (error) {
      if (error instanceof KlarnaTransportError && error.diagnosticCode === "KLARNA_REQUEST_TIMEOUT") {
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
    if (input.identity.provider !== "klarna") {
      return { ...base, kind: "unsupported" };
    }
    if (!input.identity.providerPaymentRef) {
      return { ...base, kind: "unknown", reason: "indeterminate" };
    }
    let safeId: string;
    try {
      safeId = assertSafeKlarnaId(input.identity.providerPaymentRef, "ORDER_ID");
    } catch {
      return { ...base, kind: "unknown", reason: "indeterminate" };
    }
    try {
      const order = await config.client.cancelOrder(safeId);
      return mapReadbackOrder(order, input);
    } catch (error) {
      if (error instanceof KlarnaTransportError && error.diagnosticCode === "KLARNA_REQUEST_TIMEOUT") {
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
          diagnosticCode: toSafeKlarnaDiagnosticCode(code, "KLARNA_INVALID_REFUND"),
        },
      };
    };

    if (!request.providerIdempotencyKey?.trim()) {
      return dataInvalidRefusal("KLARNA_MISSING_IDEMPOTENCY_KEY");
    }
    if (!Number.isSafeInteger(request.money.amountMinor) || request.money.amountMinor <= 0) {
      return dataInvalidRefusal("KLARNA_INVALID_AMOUNT");
    }
    if (!supportedCurrencies.includes(request.money.currency)) {
      return dataInvalidRefusal("KLARNA_UNSUPPORTED_CURRENCY");
    }
    let safeId: string;
    try {
      safeId = assertSafeKlarnaId(request.providerPaymentRef, "ORDER_ID");
    } catch {
      return dataInvalidRefusal("KLARNA_INVALID_ORDER_ID");
    }

    try {
      const refund = await config.client.refundOrder({
        orderId: safeId,
        refundedAmountMinor: request.money.amountMinor,
        idempotencyKey: request.providerIdempotencyKey.trim(),
        ...(request.reason?.trim() ? { description: request.reason.trim() } : {}),
      });
      if (!refund || typeof refund.refund_id !== "string" || refund.refund_id.trim().length === 0) {
        return {
          kind: "refused",
          refusal: {
            code: classifyPaymentFailure({ neutralReasonHints: ["transient"] }).failureClass,
            hints: ["transient"],
          },
          diagnostics: { diagnosticCode: "KLARNA_INCOMPLETE_RESPONSE" },
        };
      }
      return {
        kind: "accepted",
        providerRefundRef: refund.refund_id.trim(),
        status: "pending",
        money: request.money,
        diagnostics: {
          status: "REFUND_ACCEPTED",
        },
      };
    } catch (error) {
      const diagnosticCode =
        error instanceof KlarnaTransportError
          ? error.diagnosticCode
          : "KLARNA_TRANSPORT_UNKNOWN";
      const hints: readonly PaymentFailureHint[] =
        error instanceof KlarnaTransportError && error.phase === "before-dispatch"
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
          ...(error instanceof KlarnaTransportError ? { httpStatus: error.httpStatus } : {}),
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
          diagnosticCode: toSafeKlarnaDiagnosticCode(code, "KLARNA_INVALID_CAPTURE"),
        },
      };
    };

    if (!request.providerIdempotencyKey?.trim()) {
      return dataInvalidRefusal("KLARNA_MISSING_IDEMPOTENCY_KEY");
    }
    if (!Number.isSafeInteger(request.money.amountMinor) || request.money.amountMinor <= 0) {
      return dataInvalidRefusal("KLARNA_INVALID_AMOUNT");
    }
    if (!supportedCurrencies.includes(request.money.currency)) {
      return dataInvalidRefusal("KLARNA_UNSUPPORTED_CURRENCY");
    }
    if (request.authorizedMoney !== undefined) {
      if (
        request.authorizedMoney.currency !== request.money.currency
        || !Number.isSafeInteger(request.authorizedMoney.amountMinor)
        || request.authorizedMoney.amountMinor <= 0
        || request.money.amountMinor > request.authorizedMoney.amountMinor
      ) {
        return dataInvalidRefusal("KLARNA_CAPTURE_EXCEEDS_AUTHORIZATION");
      }
    }
    let safeId: string;
    try {
      safeId = assertSafeKlarnaId(request.providerAuthorizationRef, "ORDER_ID");
    } catch {
      return dataInvalidRefusal("KLARNA_INVALID_ORDER_ID");
    }

    try {
      const captured = await config.client.captureOrder({
        orderId: safeId,
        capturedAmountMinor: request.money.amountMinor,
        idempotencyKey: request.providerIdempotencyKey.trim(),
      });
      if (!captured || typeof captured.capture_id !== "string" || captured.capture_id.trim().length === 0) {
        return {
          kind: "refused",
          refusal: {
            code: classifyPaymentFailure({ neutralReasonHints: ["transient"] }).failureClass,
            hints: ["transient"],
          },
          diagnostics: { diagnosticCode: "KLARNA_INCOMPLETE_RESPONSE" },
        };
      }
      return {
        kind: "captured",
        providerCaptureRef: captured.capture_id.trim(),
        status: "succeeded",
        money: request.money,
        diagnostics: {
          status: "CAPTURED",
        },
      };
    } catch (error) {
      const diagnosticCode =
        error instanceof KlarnaTransportError
          ? error.diagnosticCode
          : "KLARNA_TRANSPORT_UNKNOWN";
      const hints: readonly PaymentFailureHint[] =
        error instanceof KlarnaTransportError && error.phase === "before-dispatch"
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
          ...(error instanceof KlarnaTransportError ? { httpStatus: error.httpStatus } : {}),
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

        const useCustomerToken =
          input.purpose === "renewal-unattended"
          || Boolean(input.storedMethod?.reference?.trim());

        try {
          if (useCustomerToken) {
            const orderRes = await config.client.createCustomerTokenOrder({
              customerToken: input.storedMethod!.reference.trim(),
              purchaseCurrency: input.money.currency,
              orderAmountMinor: input.money.amountMinor,
              merchantReference1: input.intentRef,
              merchantReference2: input.attemptRef,
              idempotencyKey: input.providerIdempotencyKey,
              autoCapture: true,
            });

            if (!orderRes || typeof orderRes.order_id !== "string" || orderRes.order_id.length === 0) {
              return {
                outcome: { kind: "attempt", status: "processing" },
                dispatch: { kind: "unknown" },
                diagnostics: {
                  diagnosticCode: "KLARNA_INCOMPLETE_RESPONSE",
                  webhookExpected: true,
                },
              };
            }

            const dispatch: PaymentExecutionEnvelope["dispatch"] = {
              kind: "dispatched",
              providerPaymentRef: orderRes.order_id,
            };

            if (orderRes.fraud_status === "REJECTED") {
              const refusal = mapKlarnaRefusal({
                status: "CANCELLED",
                fraud_status: "REJECTED",
              });
              return {
                outcome: { kind: "decline", refusal },
                dispatch,
                diagnostics: {
                  flow: "off_session_payment",
                  status: "FRAUD_REJECTED",
                  webhookExpected: false,
                  recoveryRequired: true,
                },
                persistence: {
                  providerSessionId: orderRes.order_id,
                  nextActionKind: null,
                  requestPayload: {
                    flow: "off_session_payment",
                    amountMinor: input.money.amountMinor,
                    currency: input.money.currency,
                  },
                  responsePayload: {
                    orderId: orderRes.order_id,
                    fraudStatus: orderRes.fraud_status,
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
                status: toSafeKlarnaDiagnosticCode(orderRes.fraud_status, "PROCESSING"),
                webhookExpected: true,
                recoveryRequired: false,
              },
              persistence: {
                providerSessionId: orderRes.order_id,
                nextActionKind: null,
                requestPayload: {
                  flow: "off_session_payment",
                  amountMinor: input.money.amountMinor,
                  currency: input.money.currency,
                },
                responsePayload: {
                  orderId: orderRes.order_id,
                  fraudStatus: orderRes.fraud_status,
                },
                customerProviderRef: input.customerRef ?? null,
                paymentMethodRef: input.storedMethod?.reference ?? null,
              },
            };
          }

          // Interactive Klarna Payments session via POST /payments/v1/sessions.
          const sessionRes = await config.client.createSession({
            intent: input.saveForFutureUse === true ? "buy_and_tokenize" : "buy",
            purchaseCountry: defaultPurchaseCountry,
            purchaseCurrency: input.money.currency,
            locale: defaultLocale,
            orderAmountMinor: input.money.amountMinor,
            merchantReference1: input.intentRef,
            merchantReference2: input.attemptRef,
          });

          if (
            !sessionRes
            || typeof sessionRes.session_id !== "string"
            || sessionRes.session_id.length === 0
            || typeof sessionRes.client_token !== "string"
            || sessionRes.client_token.length === 0
          ) {
            return {
              outcome: { kind: "attempt", status: "processing" },
              dispatch: { kind: "unknown" },
              diagnostics: {
                diagnosticCode: "KLARNA_INCOMPLETE_RESPONSE",
                webhookExpected: true,
              },
            };
          }

          const transientPayload = JSON.stringify({
            sessionId: sessionRes.session_id,
            clientToken: sessionRes.client_token,
          }) as TransientSecret;

          return {
            outcome: { kind: "attempt", status: "requires_action" },
            dispatch: {
              kind: "dispatched",
              providerPaymentRef: sessionRes.session_id,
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
              providerSessionId: sessionRes.session_id,
              nextActionKind: "client_confirmed",
              requestPayload: {
                flow: "dropin_session",
                amountMinor: input.money.amountMinor,
                currency: input.money.currency,
                saveForFutureUse: input.saveForFutureUse === true,
              },
              responsePayload: {
                sessionId: sessionRes.session_id,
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
