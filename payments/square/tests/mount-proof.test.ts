import { describe, expect, it, vi } from "vitest";
import {
  createPaymentProviderRegistry,
  createPostgresProviderPaymentRail,
  createVerifiedPaymentIngress,
} from "@openlup/platform/payments";
import {
  createSquareHttpClient,
  createSquarePaymentAdapter,
} from "../server/index.js";
import {
  buildSignedSquareWebhook,
  SQUARE_TEST_CANARIES,
  SQUARE_TEST_LOCATION_ID,
  SQUARE_TEST_OCCURRED_AT,
  SQUARE_TEST_REDIRECT_URL,
  SQUARE_TEST_WEBHOOK_URL,
} from "./fixtures.js";

/**
 * Stage 3 Real-Flow Mount Proof for payments/square.
 */
describe("recipes/payments/square — Stage 3 real-flow mount proof (+ negative controls)", () => {
  it("mounts Square into PaymentProviderRegistry and settles via createVerifiedPaymentIngress with HMAC auth and replay dedupe", async () => {
    const fetchSpy = vi.fn(async () =>
      new Response(JSON.stringify({ payment: { id: "sq_pay_mount_01", status: "COMPLETED" } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );

    const squareAdapter = createSquarePaymentAdapter({
      client: createSquareHttpClient({
        mode: "test",
        accessToken: SQUARE_TEST_CANARIES.accessToken,
        fetchImpl: fetchSpy as unknown as typeof fetch,
      }),
      locationId: SQUARE_TEST_LOCATION_ID,
      redirectUrl: SQUARE_TEST_REDIRECT_URL,
      webhookNotificationUrl: SQUARE_TEST_WEBHOOK_URL,
      webhookSignatureKeys: [SQUARE_TEST_CANARIES.webhookKeyPrimary],
      mode: "test",
      supportedCurrencies: ["USD", "CAD"],
    });

    const registry = createPaymentProviderRegistry([squareAdapter]);
    expect(registry.kinds()).toEqual(["square"]);
    expect(registry.railHandoffKinds("square")).toEqual(["redirect"]);
    expect(registry.readbackPorts()).toHaveProperty("square");

    const seenEvents = new Set<string>();
    const appliedKeys = new Set<string>();
    const appliedSettlements: Array<{ intentRef: string; status: string }> = [];
    const savedMethods: Array<{ methodRef: string; customerRef: string | null }> = [];

    const ingress = createVerifiedPaymentIngress({
      provider: "square",
      verifyPort: registry.requireAdapter("square").verifyPort,
      paymentControlPort: {
        async ingestPaymentEvent(input) {
          const key = `${input.provider}:${input.providerEventId}`;
          const replayed = seenEvents.has(key);
          seenEvents.add(key);
          return {
            paymentEventId: "evt_sq_1",
            paymentIntentId: input.paymentIntentId ?? "intent-us-mount-1",
            paymentAttemptId: input.paymentAttemptId ?? "attempt-us-mount-1",
            replayed,
            occurredAt: input.occurredAt,
          };
        },
        async applyPaymentResult(input) {
          const replayed = appliedKeys.has(input.idempotencyKey);
          if (!replayed) {
            appliedKeys.add(input.idempotencyKey);
            appliedSettlements.push({
              intentRef: input.paymentIntentId,
              status: input.resultStatus,
            });
          }
          return { replayed, kind: replayed ? "replayed" : "applied" };
        },
      },
      methodRefPort: {
        async upsertFromWebhook(input) {
          if (input.reusableMethod) {
            savedMethods.push({
              methodRef: input.reusableMethod.providerMethodRef,
              customerRef: input.reusableMethod.providerCustomerRef ?? null,
            });
          }
          return { replayed: false };
        },
      },
      resolveSavedMethodOwner: async () => ({ clientId: "client-us-1" }),
    });

    const webhookPayload = {
      event_id: "evt_sq_mount_paid_01",
      type: "payment.completed",
      created_at: SQUARE_TEST_OCCURRED_AT,
      data: {
        object: {
          payment: {
            id: "sq_pay_mount_01",
            status: "COMPLETED",
            amount_money: { amount: 6499, currency: "USD" },
            source_type: "CARD",
            customer_id: "sq_cust_us_1",
            card_details: { card: { id: "ccof:us_card_99" } },
            reference_id: "intent-us-mount-1",
            note: "intentRef=intent-us-mount-1;attemptRef=attempt-us-mount-1",
            updated_at: SQUARE_TEST_OCCURRED_AT,
          },
        },
      },
    };

    const first = await ingress.receive(buildSignedSquareWebhook(webhookPayload));
    expect(first.status).toBe(200);
    expect(appliedSettlements).toEqual([
      { intentRef: "intent-us-mount-1", status: "succeeded" },
    ]);
    expect(savedMethods).toEqual([
      { methodRef: "ccof:us_card_99", customerRef: "sq_cust_us_1" },
    ]);

    // Replay dedupe
    const replay = await ingress.receive(
      buildSignedSquareWebhook(webhookPayload, { receivedAt: "2030-06-15T12:02:00.000Z" }),
    );
    expect(replay.status).toBe(200);
    expect(appliedSettlements).toHaveLength(1);

    // Forged signature refuses with HTTP 400 and zero writes
    const forged = await ingress.receive(
      buildSignedSquareWebhook(webhookPayload, { overrideSignature: "invalid-sig" }),
    );
    expect(forged.status).toBe(400);
    expect(seenEvents.size).toBe(1);

    // Negative control: unmounted provider fails lookup
    const emptyRegistry = createPaymentProviderRegistry([]);
    expect(() => emptyRegistry.requireAdapter("square")).toThrow();
  });

  it("mounts Square into createPostgresProviderPaymentRail and prevents secret/PII leakage into SQL", async () => {
    const fetchSpy = vi.fn(async () =>
      new Response(
        JSON.stringify({
          payment_link: {
            id: "plink_pg_42",
            order_id: "sq_ord_pg_42",
            url: "https://sandbox.square.link/u/plink_pg_42",
            created_at: SQUARE_TEST_OCCURRED_AT,
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );

    const adapter = createSquarePaymentAdapter({
      client: createSquareHttpClient({
        mode: "test",
        accessToken: SQUARE_TEST_CANARIES.accessToken,
        fetchImpl: fetchSpy as unknown as typeof fetch,
      }),
      locationId: SQUARE_TEST_LOCATION_ID,
      redirectUrl: SQUARE_TEST_REDIRECT_URL,
      webhookNotificationUrl: SQUARE_TEST_WEBHOOK_URL,
      webhookSignatureKeys: [SQUARE_TEST_CANARIES.webhookKeyPrimary],
      mode: "test",
      supportedCurrencies: ["USD"],
    });

    const recordedQueries: Array<{ sql: string; params: readonly unknown[] }> = [];
    const attemptId = "22222222-2222-4222-8222-222222222222";
    const intentId = "11111111-1111-4111-8111-111111111111";

    const executor: Parameters<typeof createPostgresProviderPaymentRail>[0]["executor"] = {
      async query(sql, params = []) {
        recordedQueries.push({ sql, params });
        if (sql.includes("payment_provider_attempt_prepare")) {
          return {
            rows: [
              {
                response: {
                  paymentAttempt: {
                    id: attemptId,
                    status: "created",
                    replayed: false,
                    providerAttemptId: null,
                    providerSessionId: null,
                    nextActionKind: null,
                  },
                },
              },
            ],
          } as never;
        }
        if (sql.includes("payment_provider_attempt_finalize")) {
          return {
            rows: [
              {
                response: {
                  paymentAttempt: {
                    id: attemptId,
                    status: params[7],
                    replayed: false,
                    providerAttemptId: params[5],
                    providerSessionId: params[6],
                    nextActionKind: params[8],
                  },
                },
              },
            ],
          } as never;
        }
        throw new Error(`Unexpected SQL: ${sql}`);
      },
    };

    const rail = createPostgresProviderPaymentRail({
      executor,
      adapter,
      mode: "test",
      truth: {
        dunningTemplateSlug: "dunning-failed",
        recoveryTemplateSlug: "payment-recovered",
        recoveryUrlPath: "/account/recovery",
      },
      resolveMethodOwner: async () => ({ clientId: "client-1" }),
      resolveSavedMethodOwner: async () => ({ clientId: "client-1" }),
    });

    const executed = await rail.execute({
      attemptRef: attemptId,
      intentRef: intentId,
      fingerprint: "fp-sq-pg-1",
      providerIdempotencyKey: "idem-sq-pg-1",
      money: { amountMinor: 4999, currency: "USD" },
      mode: "test",
      purpose: "initial",
      orderMode: "one_time",
      orderRef: "ORD-US-42",
      clientId: "client-1",
      customerRef: "sq_cust_42",
      payer: { email: SQUARE_TEST_CANARIES.payerEmail, name: SQUARE_TEST_CANARIES.payerName },
    });

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(executed.execution.handoff).toEqual({
      kind: "redirect",
      url: "https://sandbox.square.link/u/plink_pg_42",
    });

    const serializedSql = JSON.stringify(recordedQueries);
    for (const canary of [
      SQUARE_TEST_CANARIES.accessToken,
      SQUARE_TEST_CANARIES.webhookKeyPrimary,
      SQUARE_TEST_CANARIES.payerEmail,
      SQUARE_TEST_CANARIES.payerName,
    ]) {
      expect(serializedSql).not.toContain(canary);
    }

    // Negative control: unsupported currency refuses before DB prepare & HTTP call.
    const callsBefore = fetchSpy.mock.calls.length;
    await expect(
      rail.execute({
        attemptRef: "33333333-3333-4333-8333-333333333333",
        intentRef: intentId,
        fingerprint: "fp-sq-pg-jpy",
        providerIdempotencyKey: "idem-sq-pg-jpy",
        money: { amountMinor: 4999, currency: "JPY" },
        mode: "test",
        purpose: "initial",
      }),
    ).rejects.toThrow("Unsupported Square payment input: SQUARE_UNSUPPORTED_CURRENCY");
    expect(fetchSpy.mock.calls.length).toBe(callsBefore);
  });
});
