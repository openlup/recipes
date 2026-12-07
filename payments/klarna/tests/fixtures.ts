import { createHash } from "node:crypto";
import type {
  PaymentAdapter,
  PaymentMoney,
  PaymentRefundObservation,
  VerifiedPaymentEvidence,
} from "@openlup/platform/payments/contracts";
import {
  createScriptedPaymentFake,
  type PaymentAdapterSafetyScenarios,
  type PaymentAdapterTestSubject,
  type PaymentWebhookFixture,
  type ScriptedPaymentOutcome,
} from "@openlup/platform/payments/testing";
import {
  createKlarnaPaymentAdapter,
  KlarnaTransportError,
  type KlarnaClient,
  type KlarnaOrderResource,
  type KlarnaSessionResource,
  type KlarnaTokenOrderResource,
} from "../server/index.js";

/** Synthetic high-visibility canaries used to prove zero secret/PII leakage. */
export const KLARNA_TEST_CANARIES = Object.freeze({
  username: ["kluser", "canary", "uid", "0001"].join("_"),
  password: ["klpass", "canary", "secret", "0001"].join("_"),
  payerEmail: "canary-klarna-buyer@example.invalid",
  payerName: "Canary Klarna Buyer",
});

export const KLARNA_TEST_OCCURRED_AT = "2030-06-15T12:00:00.000Z";

export function buildKlarnaWebhookInput(
  orderId: string,
  receivedAt = KLARNA_TEST_OCCURRED_AT,
): {
  rawBody: Uint8Array;
  headers: Readonly<Record<string, string>>;
  receivedAt: string;
} {
  return {
    rawBody: new TextEncoder().encode(JSON.stringify({ order_id: orderId })),
    headers: { "content-type": "application/json" },
    receivedAt,
  };
}

function expectedKlarnaEvidence(input: {
  orderId: string;
  intentRef: string | null;
  attemptRef: string | null;
  status: string;
  methodKind?: string;
  outcome: VerifiedPaymentEvidence["outcome"];
  money: PaymentMoney;
  occurredAt?: string | null;
  capturedAmountBasis?: "provider_capture_v1";
  refund?: PaymentRefundObservation;
  reusableMethod?: VerifiedPaymentEvidence["reusableMethod"];
}): VerifiedPaymentEvidence {
  const providerEventId =
    input.outcome === "disputed"
      ? `klarna:${input.orderId}:disputed:${input.money.amountMinor}`
      : input.outcome === "refunded" && input.refund?.kind === "event-delta"
        ? `klarna:${input.orderId}:refund:${input.refund.operationId}`
        : input.outcome === "refunded" && input.refund && "refundedMoney" in input.refund
          ? `klarna:${input.orderId}:refunded:${input.refund.refundedMoney.amountMinor}`
          : `klarna:${input.orderId}:captured:${input.outcome}`;

  const fingerprint = createHash("sha256")
    .update(
      JSON.stringify({
        v: 1,
        provider: "klarna",
        kind: "money",
        providerEventId,
        providerPaymentRef: input.orderId,
        intentRef: input.intentRef,
        attemptRef: input.attemptRef,
        outcome: input.outcome,
        money: input.money,
        ...(input.refund ? { refund: input.refund } : {}),
      }),
      "utf8",
    )
    .digest("hex");

  return {
    kind: "money",
    provider: "klarna",
    providerEventId,
    providerOccurredAt: input.occurredAt === undefined ? KLARNA_TEST_OCCURRED_AT : input.occurredAt,
    fingerprint,
    providerAuditPayload: {
      status: input.status,
      mode: "test",
      methodKind: input.methodKind ?? "wallet",
      ...(input.refund ? { refundOperationId: input.refund.operationId } : {}),
    },
    providerPaymentRef: input.orderId,
    intentRef: input.intentRef,
    attemptRef: input.attemptRef,
    outcome: input.outcome,
    money: input.money,
    ...(input.capturedAmountBasis ? { capturedAmountBasis: input.capturedAmountBasis } : {}),
    ...(input.refund ? { refund: input.refund } : {}),
    ...(input.reusableMethod ? { reusableMethod: input.reusableMethod } : {}),
  };
}

interface SubjectSeed {
  attemptRef: string;
  intentRef: string;
  remote: string;
  suffix: string;
  money: PaymentMoney;
  partialMoney: PaymentMoney;
}

const SEEDS: readonly SubjectSeed[] = [
  {
    attemptRef: "attempt-eu-eur",
    intentRef: "intent-eu-eur",
    remote: "kl_ord_attempt-eu-eur",
    suffix: "eu0001",
    money: { amountMinor: 4999, currency: "EUR" },
    partialMoney: { amountMinor: 1500, currency: "EUR" },
  },
  {
    attemptRef: "attempt-us-usd",
    intentRef: "intent-us-usd",
    remote: "kl_ord_attempt-us-usd",
    suffix: "us0002",
    money: { amountMinor: 4999, currency: "USD" },
    partialMoney: { amountMinor: 1500, currency: "USD" },
  },
];

export function createKlarnaSafetyFixture(): {
  subjects: PaymentAdapterTestSubject[];
  adapter: PaymentAdapter;
  fake: ReturnType<typeof createScriptedPaymentFake>;
  unattendedRequests: unknown[];
  cancelRequests: string[];
  refundRequests: unknown[];
  captureRequests: unknown[];
  providerRequests: () => number;
} {
  let providerRequestCount = 0;
  let injectedFailure: ScriptedPaymentOutcome<unknown> | null = null;
  const unattendedRequests: unknown[] = [];
  const cancelRequests: string[] = [];
  const refundRequests: unknown[] = [];
  const captureRequests: unknown[] = [];

  const remoteByIntent = new Map(SEEDS.map((seed) => [seed.intentRef, seed.remote]));
  const seedByRemote = new Map(SEEDS.map((seed) => [seed.remote, seed]));
  const seedByPartialId = new Map(SEEDS.map((seed) => [`kl_part_${seed.suffix}`, seed]));
  const seedByRefundId = new Map(SEEDS.map((seed) => [`kl_ref_${seed.suffix}`, seed]));
  const missingIds = new Set(SEEDS.map((seed) => `kl_missing_${seed.suffix}`));
  const zeroById = new Map(SEEDS.map((seed) => [`kl_zero_${seed.suffix}`, seed]));
  const noAmtIds = new Set(SEEDS.map((seed) => `kl_noamt_${seed.suffix}`));
  const noCurById = new Map(SEEDS.map((seed) => [`kl_nocur_${seed.suffix}`, seed]));

  const remoteOutcomeQueue = new Map<string, Array<"captured" | "disputed">>(
    SEEDS.map((seed) => [
      seed.remote,
      [
        "captured",
        "captured",
        "captured",
        "disputed",
        "captured",
        "disputed",
        "captured",
        "captured",
        "captured",
        "captured",
        "captured",
        "captured",
        "disputed",
      ],
    ]),
  );

  const fake = createScriptedPaymentFake<{
    createSession: KlarnaSessionResource;
    createCustomerTokenOrder: KlarnaTokenOrderResource;
  }>();

  const client: KlarnaClient = {
    async createSession(request) {
      providerRequestCount += 1;
      const remote = remoteByIntent.get(request.merchantReference1) ?? "kl_sess_default";
      const step: ScriptedPaymentOutcome<KlarnaSessionResource> =
        (injectedFailure as ScriptedPaymentOutcome<KlarnaSessionResource> | null)
        ?? {
          kind: "success",
          value: {
            session_id: remote,
            client_token: `kl_client_token_${remote}`,
          },
        };
      injectedFailure = null;
      fake.enqueue("createSession", step);
      return await fake.invoke("createSession");
    },

    async createCustomerTokenOrder(request) {
      providerRequestCount += 1;
      unattendedRequests.push(request);
      const remote = remoteByIntent.get(request.merchantReference1) ?? "kl_ord_default";
      const step: ScriptedPaymentOutcome<KlarnaTokenOrderResource> =
        (injectedFailure as ScriptedPaymentOutcome<KlarnaTokenOrderResource> | null)
        ?? {
          kind: "success",
          value: {
            order_id: remote,
            fraud_status: "ACCEPTED",
            authorized_payment_method: { type: "pay_later" },
          },
        };
      injectedFailure = null;
      fake.enqueue("createCustomerTokenOrder", step);
      return await fake.invoke("createCustomerTokenOrder");
    },

    async getOrder(orderId) {
      providerRequestCount += 1;
      if (missingIds.has(orderId)) {
        return null;
      }

      const zeroSeed = zeroById.get(orderId);
      if (zeroSeed) {
        return {
          order_id: orderId,
          status: "CAPTURED",
          fraud_status: "ACCEPTED",
          order_amount: 0,
          purchase_currency: zeroSeed.money.currency,
          last_modified_at: KLARNA_TEST_OCCURRED_AT,
        };
      }

      if (noAmtIds.has(orderId)) {
        return {
          order_id: orderId,
          status: "CAPTURED",
          fraud_status: "ACCEPTED",
          order_amount: undefined as unknown as number,
          purchase_currency: "EUR",
          last_modified_at: KLARNA_TEST_OCCURRED_AT,
        };
      }

      const noCurSeed = noCurById.get(orderId);
      if (noCurSeed) {
        return {
          order_id: orderId,
          status: "CAPTURED",
          fraud_status: "ACCEPTED",
          order_amount: noCurSeed.money.amountMinor,
          purchase_currency: undefined as unknown as string,
          last_modified_at: KLARNA_TEST_OCCURRED_AT,
        };
      }

      const partSeed = seedByPartialId.get(orderId) ?? seedByRefundId.get(orderId);
      if (partSeed) {
        return {
          order_id: orderId,
          status: "CAPTURED",
          fraud_status: "ACCEPTED",
          order_amount: partSeed.money.amountMinor,
          captured_amount: partSeed.money.amountMinor,
          refunded_amount: partSeed.partialMoney.amountMinor,
          purchase_currency: partSeed.money.currency,
          merchant_reference1: partSeed.intentRef,
          merchant_reference2: partSeed.attemptRef,
          refunds: [
            {
              refund_id: `kl_rf_${partSeed.suffix}`,
              refunded_amount: partSeed.partialMoney.amountMinor,
              created_at: KLARNA_TEST_OCCURRED_AT,
            },
          ],
          last_modified_at: KLARNA_TEST_OCCURRED_AT,
        };
      }

      const seed = seedByRemote.get(orderId);
      if (!seed) {
        throw new KlarnaTransportError({
          diagnosticCode: "KLARNA_HTTP_404",
          httpStatus: 404,
          phase: "unknown",
        });
      }

      const queue = remoteOutcomeQueue.get(orderId);
      const nextKind = queue?.shift() ?? "captured";

      if (nextKind === "disputed") {
        return {
          order_id: orderId,
          status: "CAPTURED",
          fraud_status: "ACCEPTED",
          order_amount: seed.money.amountMinor,
          captured_amount: seed.money.amountMinor,
          purchase_currency: seed.money.currency,
          merchant_reference1: seed.intentRef,
          merchant_reference2: seed.attemptRef,
          disputed: true,
          disputed_amount: seed.money.amountMinor,
          last_modified_at: KLARNA_TEST_OCCURRED_AT,
        };
      }

      return {
        order_id: orderId,
        status: "CAPTURED",
        fraud_status: "ACCEPTED",
        order_amount: seed.money.amountMinor,
        captured_amount: seed.money.amountMinor,
        purchase_currency: seed.money.currency,
        merchant_reference1: seed.intentRef,
        merchant_reference2: seed.attemptRef,
        last_modified_at: KLARNA_TEST_OCCURRED_AT,
      };
    },

    async cancelOrder(orderId) {
      providerRequestCount += 1;
      cancelRequests.push(orderId);
      const seed = seedByRemote.get(orderId) ?? SEEDS[0]!;
      return {
        order_id: orderId,
        status: "CANCELLED",
        fraud_status: "ACCEPTED",
        order_amount: seed.money.amountMinor,
        purchase_currency: seed.money.currency,
        last_modified_at: KLARNA_TEST_OCCURRED_AT,
      };
    },

    async captureOrder(request) {
      providerRequestCount += 1;
      captureRequests.push(request);
      const seed = seedByRemote.get(request.orderId) ?? SEEDS[0]!;
      return {
        capture_id: `kl_cap_${seed.suffix}`,
        captured_amount: request.capturedAmountMinor,
      };
    },

    async refundOrder(request) {
      providerRequestCount += 1;
      refundRequests.push(request);
      const seed = seedByRemote.get(request.orderId) ?? SEEDS[0]!;
      return {
        refund_id: `kl_rf_create_${seed.suffix}`,
        refunded_amount: request.refundedAmountMinor,
      };
    },
  };

  const adapter = createKlarnaPaymentAdapter({
    client,
    mode: "test",
    supportedCurrencies: ["EUR", "USD"],
    defaultPurchaseCountry: "DE",
    defaultLocale: "en-DE",
  });

  const baseInputs = SEEDS.map((seed) => ({
    attemptRef: seed.attemptRef,
    intentRef: seed.intentRef,
    fingerprint: `fp_${seed.attemptRef}`,
    providerIdempotencyKey: `idem_${seed.attemptRef}`,
    money: seed.money,
    mode: "test" as const,
    purpose: "initial" as const,
    customerRef: `kl_cust_${seed.suffix}`,
  }));

  const subjects: PaymentAdapterTestSubject[] = SEEDS.map((seed, index) => {
    const executionInput = baseInputs[index]!;
    const identity = {
      provider: "klarna",
      providerPaymentRef: seed.remote,
      intentRef: seed.intentRef,
      attemptRef: seed.attemptRef,
    };

    const validWebhook: PaymentWebhookFixture = {
      input: buildKlarnaWebhookInput(seed.remote),
      expected: expectedKlarnaEvidence({
        orderId: seed.remote,
        intentRef: seed.intentRef,
        attemptRef: seed.attemptRef,
        status: "CAPTURED",
        outcome: "succeeded",
        money: seed.money,
        capturedAmountBasis: "provider_capture_v1",
      }),
    };

    const duplicateWebhook: PaymentWebhookFixture = {
      input: buildKlarnaWebhookInput(seed.remote, "2030-06-15T12:05:00.000Z"),
      expected: validWebhook.expected,
    };

    const signatureMismatch: PaymentWebhookFixture = {
      input: buildKlarnaWebhookInput(`kl_missing_${seed.suffix}`),
      expected: { kind: "refusal", reason: "signature" },
    };

    const partialId = `kl_part_${seed.suffix}`;
    const partialAmount: PaymentWebhookFixture = {
      input: buildKlarnaWebhookInput(partialId),
      expected: expectedKlarnaEvidence({
        orderId: partialId,
        intentRef: seed.intentRef,
        attemptRef: seed.attemptRef,
        status: "CAPTURED",
        outcome: "refunded",
        money: seed.money,
        refund: {
          kind: "event-delta",
          operationId: `kl_rf_${seed.suffix}`,
          originalPaymentMoney: seed.money,
          refundedMoney: seed.partialMoney,
        },
      }),
    };

    const refundId = `kl_ref_${seed.suffix}`;
    const refundWebhook: PaymentWebhookFixture = {
      input: buildKlarnaWebhookInput(refundId),
      expected: expectedKlarnaEvidence({
        orderId: refundId,
        intentRef: seed.intentRef,
        attemptRef: seed.attemptRef,
        status: "CAPTURED",
        outcome: "refunded",
        money: seed.money,
        refund: {
          kind: "event-delta",
          operationId: `kl_rf_${seed.suffix}`,
          originalPaymentMoney: seed.money,
          refundedMoney: seed.partialMoney,
        },
      }),
    };

    const zeroAmount: PaymentWebhookFixture = {
      input: buildKlarnaWebhookInput(`kl_zero_${seed.suffix}`),
      expected: { kind: "refusal", reason: "malformed" },
    };

    const missingAmount: PaymentWebhookFixture = {
      input: buildKlarnaWebhookInput(`kl_noamt_${seed.suffix}`),
      expected: { kind: "refusal", reason: "malformed" },
    };

    const missingCurrency: PaymentWebhookFixture = {
      input: buildKlarnaWebhookInput(`kl_nocur_${seed.suffix}`),
      expected: { kind: "refusal", reason: "malformed" },
    };

    const chargeback: PaymentWebhookFixture = {
      input: buildKlarnaWebhookInput(seed.remote),
      expected: expectedKlarnaEvidence({
        orderId: seed.remote,
        intentRef: seed.intentRef,
        attemptRef: seed.attemptRef,
        status: "CAPTURED",
        outcome: "disputed",
        money: seed.money,
        refund: {
          kind: "full-reversal",
          reason: "chargeback",
          operationId: `klarna:dispute:${seed.remote}:${seed.money.amountMinor}`,
          originalPaymentMoney: seed.money,
        },
      }),
    };

    const capabilityInputs: PaymentAdapterSafetyScenarios["capabilityInputs"] = [
      ...baseInputs.flatMap((row) =>
        (["wallet", "bank-redirect"] as const).map((family) => ({
          ...row,
          methodSelection: { family },
        })),
      ),
      {
        ...executionInput,
        purpose: "renewal-unattended" as const,
        orderMode: "subscription_cycle" as const,
        storedMethod: { reference: `kl_tok_${seed.suffix}`, mandate: {} },
      },
    ];

    function triggerFault(
      kind: "timeout-before-dispatch" | "provider-5xx" | "timeout-after-dispatch" | "redelivery-409",
    ) {
      injectedFailure = { kind };
      return adapter.attemptPort.execute(executionInput);
    }

    const transport: PaymentAdapterSafetyScenarios["transport"] = {
      "timeout-before-dispatch": { calls: fake.calls, execute: () => triggerFault("timeout-before-dispatch") },
      "provider-5xx-before-dispatch": { calls: fake.calls, execute: () => triggerFault("provider-5xx") },
      "timeout-after-dispatch": { calls: fake.calls, execute: () => triggerFault("timeout-after-dispatch") },
      "redelivery-409": { calls: fake.calls, execute: () => triggerFault("redelivery-409") },
    };

    return {
      subjectId: seed.attemptRef,
      adapter,
      executionInput,
      readbackInput: {
        identity,
        expectedMoney: seed.money,
        purpose: "active_checkout",
      },
      refundCreateInput: {
        providerPaymentRef: seed.remote,
        providerIdempotencyKey: `idem_refund_${seed.attemptRef}`,
        money: seed.partialMoney,
        reason: "customer_requested",
      },
      authorizationCaptureInput: {
        providerAuthorizationRef: seed.remote,
        providerIdempotencyKey: `idem_capture_${seed.attemptRef}`,
        money: seed.money,
        authorizedMoney: seed.money,
        finalCapture: true,
      },
      verification: [validWebhook, duplicateWebhook, refundWebhook, chargeback, signatureMismatch],
      safety: {
        providerRequests: () => providerRequestCount,
        transport,
        capabilityInputs,
        unsupportedCurrencyInput: {
          ...executionInput,
          money: { amountMinor: seed.money.amountMinor, currency: "JPY" },
        },
        partialMoney: seed.partialMoney,
        webhooks: {
          valid: validWebhook,
          duplicate: duplicateWebhook,
          signatureMismatch,
          partialAmount,
          zeroAmount,
          missingAmount,
          missingCurrency,
          chargeback,
        },
      },
    };
  });

  return {
    subjects,
    adapter,
    fake,
    unattendedRequests,
    cancelRequests,
    refundRequests,
    captureRequests,
    providerRequests: () => providerRequestCount,
  };
}
