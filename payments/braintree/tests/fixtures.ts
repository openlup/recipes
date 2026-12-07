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
  BraintreeTransportError,
  createBraintreePaymentAdapter,
  minorToBraintreeAmount,
  type BraintreeClient,
  type BraintreeClientTokenResource,
  type BraintreeTransactionResource,
} from "../server/index.js";

/** Synthetic high-visibility canaries used to prove zero secret/PII leakage. */
export const BRAINTREE_TEST_CANARIES = Object.freeze({
  publicKey: ["btpub", "canary", "key", "0001"].join("_"),
  privateKey: ["btpriv", "canary", "secret", "0001"].join("_"),
  payerEmail: "canary-braintree-buyer@example.invalid",
  payerName: "Canary Braintree Buyer",
});

export const BRAINTREE_TEST_OCCURRED_AT = "2030-06-15T12:00:00.000Z";

export function buildBraintreeWebhookInput(
  transactionId: string,
  receivedAt = BRAINTREE_TEST_OCCURRED_AT,
): {
  rawBody: Uint8Array;
  headers: Readonly<Record<string, string>>;
  receivedAt: string;
} {
  return {
    rawBody: new TextEncoder().encode(`transaction_id=${transactionId}`),
    headers: { "content-type": "application/x-www-form-urlencoded" },
    receivedAt,
  };
}

function expectedBraintreeEvidence(input: {
  transactionId: string;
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
      ? `braintree:${input.transactionId}:disputed:${input.money.amountMinor}`
      : input.outcome === "refunded" && input.refund?.kind === "event-delta"
        ? `braintree:${input.transactionId}:refund:${input.refund.operationId}`
        : input.outcome === "refunded" && input.refund && "refundedMoney" in input.refund
          ? `braintree:${input.transactionId}:refunded:${input.refund.refundedMoney.amountMinor}`
          : `braintree:${input.transactionId}:settled:${input.outcome}`;

  const fingerprint = createHash("sha256")
    .update(
      JSON.stringify({
        v: 1,
        provider: "braintree",
        kind: "money",
        providerEventId,
        providerPaymentRef: input.transactionId,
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
    provider: "braintree",
    providerEventId,
    providerOccurredAt: input.occurredAt === undefined ? BRAINTREE_TEST_OCCURRED_AT : input.occurredAt,
    fingerprint,
    providerAuditPayload: {
      status: input.status,
      mode: "test",
      methodKind: input.methodKind ?? "card",
      ...(input.refund ? { refundOperationId: input.refund.operationId } : {}),
    },
    providerPaymentRef: input.transactionId,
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
    attemptRef: "attempt-us-usd",
    intentRef: "intent-us-usd",
    remote: "bt_sess_attempt-us-usd",
    suffix: "us0001",
    money: { amountMinor: 4999, currency: "USD" },
    partialMoney: { amountMinor: 1500, currency: "USD" },
  },
  {
    attemptRef: "attempt-gb-gbp",
    intentRef: "intent-gb-gbp",
    remote: "bt_sess_attempt-gb-gbp",
    suffix: "gb0002",
    money: { amountMinor: 4999, currency: "GBP" },
    partialMoney: { amountMinor: 1500, currency: "GBP" },
  },
];

export function createBraintreeSafetyFixture(): {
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
  const seedByPartialId = new Map(SEEDS.map((seed) => [`bt_part_${seed.suffix}`, seed]));
  const seedByRefundId = new Map(SEEDS.map((seed) => [`bt_ref_${seed.suffix}`, seed]));
  const missingIds = new Set(SEEDS.map((seed) => `bt_missing_${seed.suffix}`));
  const zeroById = new Map(SEEDS.map((seed) => [`bt_zero_${seed.suffix}`, seed]));
  const noAmtIds = new Set(SEEDS.map((seed) => `bt_noamt_${seed.suffix}`));
  const noCurById = new Map(SEEDS.map((seed) => [`bt_nocur_${seed.suffix}`, seed]));

  const remoteOutcomeQueue = new Map<string, Array<"settled" | "disputed">>(
    SEEDS.map((seed) => [
      seed.remote,
      [
        "settled",
        "settled",
        "settled",
        "disputed",
        "settled",
        "disputed",
        "settled",
        "settled",
        "settled",
        "settled",
        "settled",
        "settled",
        "disputed",
      ],
    ]),
  );

  const fake = createScriptedPaymentFake<{
    chargePaymentMethod: BraintreeTransactionResource;
    createClientToken: BraintreeClientTokenResource;
  }>();

  const client: BraintreeClient = {
    async chargePaymentMethod(request) {
      providerRequestCount += 1;
      if (request.recurring) {
        unattendedRequests.push(request);
      }
      const remote = remoteByIntent.get(request.orderId ?? "") ?? "bt_tx_default";
      const step: ScriptedPaymentOutcome<BraintreeTransactionResource> =
        (injectedFailure as ScriptedPaymentOutcome<BraintreeTransactionResource> | null)
        ?? {
          kind: "success",
          value: {
            id: remote,
            status: "SUBMITTED_FOR_SETTLEMENT",
            amount: { value: request.amount, currencyCode: "USD" },
            orderId: request.orderId ?? null,
            customFields: request.customFields ?? null,
            createdAt: BRAINTREE_TEST_OCCURRED_AT,
            updatedAt: BRAINTREE_TEST_OCCURRED_AT,
          },
        };
      injectedFailure = null;
      fake.enqueue("chargePaymentMethod", step);
      return await fake.invoke("chargePaymentMethod");
    },

    async chargeUsBankAccount(request) {
      providerRequestCount += 1;
      unattendedRequests.push(request);
      const remote = remoteByIntent.get(request.orderId ?? "") ?? "bt_ach_default";
      return {
        id: remote,
        status: "SUBMITTED_FOR_SETTLEMENT",
        amount: { value: request.amount, currencyCode: "USD" },
        orderId: request.orderId ?? null,
        customFields: request.customFields ?? null,
        paymentMethod: { id: request.paymentMethodId, details: { __typename: "UsBankAccountDetails" } },
        createdAt: BRAINTREE_TEST_OCCURRED_AT,
        updatedAt: BRAINTREE_TEST_OCCURRED_AT,
      };
    },

    async createClientToken() {
      providerRequestCount += 1;
      const step: ScriptedPaymentOutcome<BraintreeClientTokenResource> =
        (injectedFailure as ScriptedPaymentOutcome<BraintreeClientTokenResource> | null)
        ?? {
          kind: "success",
          value: { clientToken: "bt_client_token_sandbox_001" },
        };
      injectedFailure = null;
      fake.enqueue("createClientToken", step);
      return await fake.invoke("createClientToken");
    },

    async getTransaction(transactionId) {
      providerRequestCount += 1;
      if (missingIds.has(transactionId)) {
        return null;
      }

      const zeroSeed = zeroById.get(transactionId);
      if (zeroSeed) {
        return {
          id: transactionId,
          status: "SETTLED",
          amount: { value: minorToBraintreeAmount(0, zeroSeed.money.currency), currencyCode: zeroSeed.money.currency },
          updatedAt: BRAINTREE_TEST_OCCURRED_AT,
        };
      }

      if (noAmtIds.has(transactionId)) {
        return {
          id: transactionId,
          status: "SETTLED",
          amount: undefined as unknown as BraintreeTransactionResource["amount"],
          updatedAt: BRAINTREE_TEST_OCCURRED_AT,
        };
      }

      const noCurSeed = noCurById.get(transactionId);
      if (noCurSeed) {
        return {
          id: transactionId,
          status: "SETTLED",
          amount: {
            value: minorToBraintreeAmount(noCurSeed.money.amountMinor, noCurSeed.money.currency),
          } as unknown as BraintreeTransactionResource["amount"],
          updatedAt: BRAINTREE_TEST_OCCURRED_AT,
        };
      }

      const partSeed = seedByPartialId.get(transactionId) ?? seedByRefundId.get(transactionId);
      if (partSeed) {
        const majorFull = minorToBraintreeAmount(partSeed.money.amountMinor, partSeed.money.currency);
        const majorPart = minorToBraintreeAmount(partSeed.partialMoney.amountMinor, partSeed.partialMoney.currency);
        return {
          id: transactionId,
          status: "SETTLED",
          amount: { value: majorFull, currencyCode: partSeed.money.currency },
          orderId: partSeed.intentRef,
          customFields: [
            { name: "intentRef", value: partSeed.intentRef },
            { name: "attemptRef", value: partSeed.attemptRef },
          ],
          refunds: [
            {
              id: `bt_rf_${partSeed.suffix}`,
              status: "SETTLED",
              amount: { value: majorPart, currencyCode: partSeed.partialMoney.currency },
            },
          ],
          updatedAt: BRAINTREE_TEST_OCCURRED_AT,
        };
      }

      const seed = seedByRemote.get(transactionId);
      if (!seed) {
        throw new BraintreeTransportError({
          diagnosticCode: "BRAINTREE_HTTP_404",
          httpStatus: 404,
          phase: "unknown",
        });
      }

      const queue = remoteOutcomeQueue.get(transactionId);
      const nextKind = queue?.shift() ?? "settled";
      const majorFull = minorToBraintreeAmount(seed.money.amountMinor, seed.money.currency);

      if (nextKind === "disputed") {
        return {
          id: transactionId,
          status: "SETTLED",
          amount: { value: majorFull, currencyCode: seed.money.currency },
          orderId: seed.intentRef,
          customFields: [
            { name: "intentRef", value: seed.intentRef },
            { name: "attemptRef", value: seed.attemptRef },
          ],
          disputes: [
            {
              id: `bt_dsp_${seed.suffix}`,
              status: "OPEN",
              amountDisputed: { value: majorFull, currencyCode: seed.money.currency },
            },
          ],
          updatedAt: BRAINTREE_TEST_OCCURRED_AT,
        };
      }

      return {
        id: transactionId,
        status: "SETTLED",
        amount: { value: majorFull, currencyCode: seed.money.currency },
        orderId: seed.intentRef,
        customFields: [
          { name: "intentRef", value: seed.intentRef },
          { name: "attemptRef", value: seed.attemptRef },
        ],
        updatedAt: BRAINTREE_TEST_OCCURRED_AT,
      };
    },

    async reverseTransaction(transactionId) {
      providerRequestCount += 1;
      cancelRequests.push(transactionId);
      const seed = seedByRemote.get(transactionId) ?? SEEDS[0]!;
      return {
        id: transactionId,
        status: "VOIDED",
        amount: {
          value: minorToBraintreeAmount(seed.money.amountMinor, seed.money.currency),
          currencyCode: seed.money.currency,
        },
        updatedAt: BRAINTREE_TEST_OCCURRED_AT,
      };
    },

    async refundTransaction(request) {
      providerRequestCount += 1;
      refundRequests.push(request);
      const seed = seedByRemote.get(request.transactionId) ?? SEEDS[0]!;
      return {
        id: `bt_rf_create_${seed.suffix}`,
        status: "SUBMITTED_FOR_SETTLEMENT",
        amount: { value: request.amount, currencyCode: seed.money.currency },
      };
    },

    async captureTransaction(request) {
      providerRequestCount += 1;
      captureRequests.push(request);
      const seed = seedByRemote.get(request.transactionId) ?? SEEDS[0]!;
      return {
        id: `bt_cap_${seed.suffix}`,
        status: "SUBMITTED_FOR_SETTLEMENT",
        amount: { value: request.amount, currencyCode: seed.money.currency },
        updatedAt: BRAINTREE_TEST_OCCURRED_AT,
      };
    },
  };

  const adapter = createBraintreePaymentAdapter({
    client,
    mode: "test",
    supportedCurrencies: ["USD", "GBP"],
  });

  const baseInputs = SEEDS.map((seed) => ({
    attemptRef: seed.attemptRef,
    intentRef: seed.intentRef,
    fingerprint: `fp_${seed.attemptRef}`,
    providerIdempotencyKey: `idem_${seed.attemptRef}`,
    money: seed.money,
    mode: "test" as const,
    purpose: "initial" as const,
    customerRef: `bt_cust_${seed.suffix}`,
  }));

  const subjects: PaymentAdapterTestSubject[] = SEEDS.map((seed, index) => {
    const executionInput = baseInputs[index]!;
    const identity = {
      provider: "braintree",
      providerPaymentRef: seed.remote,
      intentRef: seed.intentRef,
      attemptRef: seed.attemptRef,
    };

    const validWebhook: PaymentWebhookFixture = {
      input: buildBraintreeWebhookInput(seed.remote),
      expected: expectedBraintreeEvidence({
        transactionId: seed.remote,
        intentRef: seed.intentRef,
        attemptRef: seed.attemptRef,
        status: "SETTLED",
        outcome: "succeeded",
        money: seed.money,
        capturedAmountBasis: "provider_capture_v1",
      }),
    };

    const duplicateWebhook: PaymentWebhookFixture = {
      input: buildBraintreeWebhookInput(seed.remote, "2030-06-15T12:05:00.000Z"),
      expected: validWebhook.expected,
    };

    const signatureMismatch: PaymentWebhookFixture = {
      input: buildBraintreeWebhookInput(`bt_missing_${seed.suffix}`),
      expected: { kind: "refusal", reason: "signature" },
    };

    const partialId = `bt_part_${seed.suffix}`;
    const partialAmount: PaymentWebhookFixture = {
      input: buildBraintreeWebhookInput(partialId),
      expected: expectedBraintreeEvidence({
        transactionId: partialId,
        intentRef: seed.intentRef,
        attemptRef: seed.attemptRef,
        status: "SETTLED",
        outcome: "refunded",
        money: seed.money,
        refund: {
          kind: "event-delta",
          operationId: `bt_rf_${seed.suffix}`,
          originalPaymentMoney: seed.money,
          refundedMoney: seed.partialMoney,
        },
      }),
    };

    const refundId = `bt_ref_${seed.suffix}`;
    const refundWebhook: PaymentWebhookFixture = {
      input: buildBraintreeWebhookInput(refundId),
      expected: expectedBraintreeEvidence({
        transactionId: refundId,
        intentRef: seed.intentRef,
        attemptRef: seed.attemptRef,
        status: "SETTLED",
        outcome: "refunded",
        money: seed.money,
        refund: {
          kind: "event-delta",
          operationId: `bt_rf_${seed.suffix}`,
          originalPaymentMoney: seed.money,
          refundedMoney: seed.partialMoney,
        },
      }),
    };

    const zeroAmount: PaymentWebhookFixture = {
      input: buildBraintreeWebhookInput(`bt_zero_${seed.suffix}`),
      expected: { kind: "refusal", reason: "malformed" },
    };

    const missingAmount: PaymentWebhookFixture = {
      input: buildBraintreeWebhookInput(`bt_noamt_${seed.suffix}`),
      expected: { kind: "refusal", reason: "malformed" },
    };

    const missingCurrency: PaymentWebhookFixture = {
      input: buildBraintreeWebhookInput(`bt_nocur_${seed.suffix}`),
      expected: { kind: "refusal", reason: "malformed" },
    };

    const chargeback: PaymentWebhookFixture = {
      input: buildBraintreeWebhookInput(seed.remote),
      expected: expectedBraintreeEvidence({
        transactionId: seed.remote,
        intentRef: seed.intentRef,
        attemptRef: seed.attemptRef,
        status: "SETTLED",
        outcome: "disputed",
        money: seed.money,
        refund: {
          kind: "full-reversal",
          reason: "chargeback",
          operationId: `braintree:dispute:${seed.remote}:${seed.money.amountMinor}`,
          originalPaymentMoney: seed.money,
        },
      }),
    };

    const capabilityInputs: PaymentAdapterSafetyScenarios["capabilityInputs"] = [
      ...baseInputs.flatMap((row) =>
        (["card", "wallet", "ach"] as const).map((family) => ({
          ...row,
          methodSelection: { family },
        })),
      ),
      {
        ...executionInput,
        purpose: "renewal-unattended" as const,
        orderMode: "subscription_cycle" as const,
        storedMethod: { reference: `bt_pm_${seed.suffix}`, mandate: {} },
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
