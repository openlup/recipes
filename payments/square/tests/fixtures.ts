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
  computeSquareWebhookSignature,
  createSquarePaymentAdapter,
  type SquareClient,
  type SquarePaymentLinkResource,
  type SquarePaymentResource,
} from "../server/index.js";

/** Synthetic high-visibility canaries used to prove zero secret/PII leakage. */
export const SQUARE_TEST_CANARIES = Object.freeze({
  accessToken: ["sq0atp", "canary", "square", "credential", "0001"].join("_"),
  webhookKeyPrimary: ["sqwhk", "primary", "canary", "key", "0001"].join("_"),
  webhookKeySecondary: ["sqwhk", "secondary", "canary", "key", "0002"].join("_"),
  payerEmail: "canary-square-buyer@example.invalid",
  payerName: "Canary Square Buyer",
});

export const SQUARE_TEST_LOCATION_ID = "L_SANDBOX_LOC_01";
export const SQUARE_TEST_REDIRECT_URL = "https://store.example.test/checkout/return";
export const SQUARE_TEST_WEBHOOK_URL = "https://store.example.test/api/bff/payment/webhooks/square";
export const SQUARE_TEST_OCCURRED_AT = "2030-06-15T12:00:00.000Z";

export function buildSignedSquareWebhook(
  payload: Record<string, unknown>,
  options?: {
    signatureKey?: string;
    notificationUrl?: string;
    overrideSignature?: string;
    receivedAt?: string;
  },
): {
  rawBody: Uint8Array;
  headers: Readonly<Record<string, string>>;
  receivedAt: string;
} {
  const rawText = JSON.stringify(payload);
  const rawBody = new TextEncoder().encode(rawText);
  const sig =
    options?.overrideSignature
    ?? computeSquareWebhookSignature(
      options?.notificationUrl ?? SQUARE_TEST_WEBHOOK_URL,
      rawBody,
      options?.signatureKey ?? SQUARE_TEST_CANARIES.webhookKeyPrimary,
    );
  return {
    rawBody,
    headers: {
      "content-type": "application/json",
      "x-square-hmacsha256-signature": sig,
    },
    receivedAt: options?.receivedAt ?? SQUARE_TEST_OCCURRED_AT,
  };
}

function expectedSquareEvidence(input: {
  eventId: string;
  eventType: string;
  paymentId: string;
  intentRef: string | null;
  attemptRef: string | null;
  status: string;
  sourceType?: string | null;
  outcome: VerifiedPaymentEvidence["outcome"];
  money: PaymentMoney;
  occurredAt?: string | null;
  capturedAmountBasis?: "provider_capture_v1";
  refund?: PaymentRefundObservation;
  reusableMethod?: VerifiedPaymentEvidence["reusableMethod"];
  auditPayload?: Record<string, unknown>;
}): VerifiedPaymentEvidence {
  const fingerprint = createHash("sha256")
    .update(
      JSON.stringify({
        v: 1,
        provider: "square",
        kind: "money",
        providerEventId: input.eventId,
        providerPaymentRef: input.paymentId,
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
    provider: "square",
    providerEventId: input.eventId,
    providerOccurredAt: input.occurredAt === undefined ? SQUARE_TEST_OCCURRED_AT : input.occurredAt,
    fingerprint,
    providerAuditPayload: input.auditPayload ?? {
      eventType: input.eventType,
      status: input.status,
      sourceType: input.sourceType ?? "CARD",
    },
    providerPaymentRef: input.paymentId,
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
    remote: "sq_pay_us0001",
    suffix: "us0001",
    money: { amountMinor: 4999, currency: "USD" },
    partialMoney: { amountMinor: 1500, currency: "USD" },
  },
  {
    attemptRef: "attempt-ca-cad",
    intentRef: "intent-ca-cad",
    remote: "sq_pay_ca0002",
    suffix: "ca0002",
    money: { amountMinor: 4999, currency: "CAD" },
    partialMoney: { amountMinor: 1500, currency: "CAD" },
  },
];

export function createSquareSafetyFixture(): {
  subjects: PaymentAdapterTestSubject[];
  adapter: PaymentAdapter;
  fake: ReturnType<typeof createScriptedPaymentFake>;
  unattendedRequests: unknown[];
  cancelRequests: string[];
  providerRequests: () => number;
} {
  let providerRequestCount = 0;
  let injectedFailure: ScriptedPaymentOutcome<unknown> | null = null;
  const unattendedRequests: unknown[] = [];
  const cancelRequests: string[] = [];

  const remoteByIntent = new Map(SEEDS.map((seed) => [seed.intentRef, seed.remote]));
  const seedByRemote = new Map(SEEDS.map((seed) => [seed.remote, seed]));

  const fake = createScriptedPaymentFake<{
    createPayment: SquarePaymentResource;
    createPaymentLink: SquarePaymentLinkResource;
  }>();

  const client: SquareClient = {
    async createPayment(request) {
      providerRequestCount += 1;
      unattendedRequests.push(request);
      const remote = remoteByIntent.get(request.reference_id ?? "") ?? "sq_pay_default";
      const step: ScriptedPaymentOutcome<SquarePaymentResource> =
        (injectedFailure as ScriptedPaymentOutcome<SquarePaymentResource> | null)
        ?? {
          kind: "success",
          value: {
            id: remote,
            status: "COMPLETED",
            amount_money: request.amount_money,
            source_type: "CARD",
            source_id: request.source_id,
            location_id: request.location_id,
            customer_id: request.customer_id ?? null,
            reference_id: request.reference_id ?? null,
            note: request.note ?? null,
            created_at: SQUARE_TEST_OCCURRED_AT,
            updated_at: SQUARE_TEST_OCCURRED_AT,
          },
        };
      injectedFailure = null;
      fake.enqueue("createPayment", step);
      return await fake.invoke("createPayment");
    },

    async createPaymentLink(request) {
      providerRequestCount += 1;
      const intentMatch = /intentRef=([^;]+)/u.exec(request.payment_note ?? "");
      const intentRef = intentMatch?.[1] ?? "";
      const remote = remoteByIntent.get(intentRef) ?? "sq_pay_default";
      const step: ScriptedPaymentOutcome<SquarePaymentLinkResource> =
        (injectedFailure as ScriptedPaymentOutcome<SquarePaymentLinkResource> | null)
        ?? {
          kind: "success",
          value: {
            id: `plink_${remote}`,
            order_id: remote,
            url: `https://sandbox.square.link/u/${remote}`,
            created_at: SQUARE_TEST_OCCURRED_AT,
          },
        };
      injectedFailure = null;
      fake.enqueue("createPaymentLink", step);
      return await fake.invoke("createPaymentLink");
    },

    async getPayment(paymentId) {
      providerRequestCount += 1;
      const seed = seedByRemote.get(paymentId) ?? SEEDS[0]!;
      return {
        id: paymentId,
        status: "COMPLETED",
        amount_money: { amount: seed.money.amountMinor, currency: seed.money.currency },
        source_type: "CARD",
        location_id: SQUARE_TEST_LOCATION_ID,
        reference_id: seed.intentRef,
        note: `intentRef=${seed.intentRef};attemptRef=${seed.attemptRef}`,
        created_at: SQUARE_TEST_OCCURRED_AT,
        updated_at: SQUARE_TEST_OCCURRED_AT,
      };
    },

    async cancelPayment(paymentId) {
      providerRequestCount += 1;
      cancelRequests.push(paymentId);
      const seed = seedByRemote.get(paymentId) ?? SEEDS[0]!;
      return {
        id: paymentId,
        status: "CANCELED",
        amount_money: { amount: seed.money.amountMinor, currency: seed.money.currency },
        updated_at: SQUARE_TEST_OCCURRED_AT,
      };
    },
  };

  const adapter = createSquarePaymentAdapter({
    client,
    locationId: SQUARE_TEST_LOCATION_ID,
    redirectUrl: SQUARE_TEST_REDIRECT_URL,
    webhookNotificationUrl: SQUARE_TEST_WEBHOOK_URL,
    webhookSignatureKeys: [
      SQUARE_TEST_CANARIES.webhookKeyPrimary,
      SQUARE_TEST_CANARIES.webhookKeySecondary,
    ],
    mode: "test",
    supportedCurrencies: ["USD", "CAD"],
  });

  const baseInputs = SEEDS.map((seed) => ({
    attemptRef: seed.attemptRef,
    intentRef: seed.intentRef,
    fingerprint: `fp_${seed.attemptRef}`,
    providerIdempotencyKey: `idem_${seed.attemptRef}`,
    money: seed.money,
    mode: "test" as const,
    purpose: "initial" as const,
    customerRef: `sq_cust_${seed.suffix}`,
  }));

  const subjects: PaymentAdapterTestSubject[] = SEEDS.map((seed, index) => {
    const executionInput = baseInputs[index]!;
    const identity = {
      provider: "square",
      providerPaymentRef: seed.remote,
      intentRef: seed.intentRef,
      attemptRef: seed.attemptRef,
    };

    const validPayload = {
      event_id: `evt_paid_${seed.suffix}`,
      type: "payment.completed",
      created_at: SQUARE_TEST_OCCURRED_AT,
      data: {
        object: {
          payment: {
            id: seed.remote,
            status: "COMPLETED",
            amount_money: { amount: seed.money.amountMinor, currency: seed.money.currency },
            source_type: "CARD",
            reference_id: seed.intentRef,
            note: `intentRef=${seed.intentRef};attemptRef=${seed.attemptRef}`,
            updated_at: SQUARE_TEST_OCCURRED_AT,
          },
        },
      },
    };

    const validWebhook: PaymentWebhookFixture = {
      input: buildSignedSquareWebhook(validPayload),
      expected: expectedSquareEvidence({
        eventId: `evt_paid_${seed.suffix}`,
        eventType: "payment.completed",
        paymentId: seed.remote,
        intentRef: seed.intentRef,
        attemptRef: seed.attemptRef,
        status: "COMPLETED",
        outcome: "succeeded",
        money: seed.money,
        capturedAmountBasis: "provider_capture_v1",
      }),
    };

    const duplicateWebhook: PaymentWebhookFixture = {
      input: buildSignedSquareWebhook(validPayload, {
        receivedAt: "2030-06-15T12:05:00.000Z",
      }),
      expected: validWebhook.expected,
    };

    const signatureMismatch: PaymentWebhookFixture = {
      input: buildSignedSquareWebhook(validPayload, {
        overrideSignature: "dGFtcGVyZWQtc2lnbmF0dXJlLWJhc2U2NA==",
      }),
      expected: { kind: "refusal", reason: "signature" },
    };

    const refundPayload = {
      event_id: `evt_ref_${seed.suffix}`,
      type: "refund.updated",
      created_at: SQUARE_TEST_OCCURRED_AT,
      data: {
        object: {
          refund: {
            id: `rfnd_${seed.suffix}`,
            payment_id: seed.remote,
            status: "COMPLETED",
            amount_money: { amount: seed.partialMoney.amountMinor, currency: seed.partialMoney.currency },
            original_amount_money: { amount: seed.money.amountMinor, currency: seed.money.currency },
            reason: `intentRef=${seed.intentRef};attemptRef=${seed.attemptRef}`,
            updated_at: SQUARE_TEST_OCCURRED_AT,
          },
        },
      },
    };

    const refundObservation: PaymentRefundObservation = {
      kind: "event-delta",
      operationId: `square:refund:rfnd_${seed.suffix}`,
      refundedMoney: seed.partialMoney,
      originalPaymentMoney: seed.money,
    };

    const refundWebhook: PaymentWebhookFixture = {
      input: buildSignedSquareWebhook(refundPayload),
      expected: expectedSquareEvidence({
        eventId: `evt_ref_${seed.suffix}`,
        eventType: "refund.updated",
        paymentId: seed.remote,
        intentRef: seed.intentRef,
        attemptRef: seed.attemptRef,
        status: "COMPLETED",
        outcome: "refunded",
        money: seed.money,
        refund: refundObservation,
        auditPayload: {
          eventType: "refund.updated",
          status: "COMPLETED",
          refundOperationId: refundObservation.operationId,
        },
      }),
    };

    const partialAmount: PaymentWebhookFixture = refundWebhook;

    const zeroAmount: PaymentWebhookFixture = {
      input: buildSignedSquareWebhook({
        ...validPayload,
        event_id: `evt_zero_${seed.suffix}`,
        data: {
          object: {
            payment: {
              ...validPayload.data.object.payment,
              amount_money: { amount: 0, currency: seed.money.currency },
            },
          },
        },
      }),
      expected: { kind: "refusal", reason: "malformed" },
    };

    const missingAmount: PaymentWebhookFixture = {
      input: buildSignedSquareWebhook({
        ...validPayload,
        event_id: `evt_noamt_${seed.suffix}`,
        data: {
          object: {
            payment: {
              id: seed.remote,
              status: "COMPLETED",
            },
          },
        },
      }),
      expected: { kind: "refusal", reason: "malformed" },
    };

    const missingCurrency: PaymentWebhookFixture = {
      input: buildSignedSquareWebhook({
        ...validPayload,
        event_id: `evt_nocur_${seed.suffix}`,
        data: {
          object: {
            payment: {
              ...validPayload.data.object.payment,
              amount_money: { amount: seed.money.amountMinor },
            },
          },
        },
      }),
      expected: { kind: "refusal", reason: "malformed" },
    };

    const disputeObservation: PaymentRefundObservation = {
      kind: "full-reversal",
      reason: "chargeback",
      operationId: `square:dispute:dsp_${seed.suffix}`,
      originalPaymentMoney: seed.money,
    };

    const chargeback: PaymentWebhookFixture = {
      input: buildSignedSquareWebhook({
        event_id: `evt_dsp_${seed.suffix}`,
        type: "dispute.created",
        created_at: SQUARE_TEST_OCCURRED_AT,
        data: {
          object: {
            dispute: {
              dispute_id: `dsp_${seed.suffix}`,
              state: "INQUIRY_EVIDENCE_REQUIRED",
              amount_money: { amount: seed.money.amountMinor, currency: seed.money.currency },
              disputed_payment: { payment_id: seed.remote },
              reported_at: SQUARE_TEST_OCCURRED_AT,
            },
          },
        },
      }),
      expected: expectedSquareEvidence({
        eventId: `evt_dsp_${seed.suffix}`,
        eventType: "dispute.created",
        paymentId: seed.remote,
        intentRef: null,
        attemptRef: null,
        status: "INQUIRY_EVIDENCE_REQUIRED",
        outcome: "disputed",
        money: seed.money,
        refund: disputeObservation,
        auditPayload: {
          eventType: "dispute.created",
          state: "INQUIRY_EVIDENCE_REQUIRED",
          refundOperationId: disputeObservation.operationId,
        },
      }),
    };

    const capabilityInputs: PaymentAdapterSafetyScenarios["capabilityInputs"] = [
      ...baseInputs.flatMap((row) =>
        (["card", "wallet"] as const).map((family) => ({
          ...row,
          methodSelection: { family },
        })),
      ),
      {
        ...executionInput,
        purpose: "renewal-unattended" as const,
        orderMode: "subscription_cycle" as const,
        storedMethod: { reference: `ccof:${seed.suffix}`, mandate: {} },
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
    providerRequests: () => providerRequestCount,
  };
}
