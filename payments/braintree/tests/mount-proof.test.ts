import { describe, expect, it, vi } from "vitest";
import {
  createPaymentProviderRegistry,
  createPostgresProviderPaymentRail,
  createVerifiedPaymentIngress,
} from "@openlup/platform/payments";
import {
  createBraintreeHttpClient,
  createBraintreePaymentAdapter,
} from "../server/index.js";
import {
  BRAINTREE_TEST_CANARIES,
  BRAINTREE_TEST_OCCURRED_AT,
  buildBraintreeWebhookInput,
} from "./fixtures.js";

/**
 * Stage 3 Real-Flow Mount Proof for payments/braintree.
 */
describe("recipes/payments/braintree — Stage 3 real-flow mount proof (+ negative controls)", () => {
  it("mounts Braintree into PaymentProviderRegistry and settles via createVerifiedPaymentIngress with GraphQL readback auth", async () => {
    const fetchSpy = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { variables?: { id?: string } };
      if (body.variables?.id === "bt_tx_mount_01") {
        return new Response(
          JSON.stringify({
            data: {
              node: {
                id: "bt_tx_mount_01",
                status: "SETTLED",
                amount: { value: "64.99", currencyCode: "USD" },
                orderId: "intent-bt-mount-1",
                customFields: [
                  { name: "intentRef", value: "intent-bt-mount-1" },
                  { name: "attemptRef", value: "attempt-bt-mount-1" },
                ],
                customer: { id: "bt_cust_us_1" },
                paymentMethod: {
                  id: "bt_pm_paypal_99",
                  details: { __typename: "PayPalAccountDetails" },
                },
                updatedAt: BRAINTREE_TEST_OCCURRED_AT,
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ data: { node: null } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    const braintreeAdapter = createBraintreePaymentAdapter({
      client: createBraintreeHttpClient({
        mode: "test",
        credentials: {
          publicKey: BRAINTREE_TEST_CANARIES.publicKey,
          privateKey: BRAINTREE_TEST_CANARIES.privateKey,
        },
        fetchImpl: fetchSpy as unknown as typeof fetch,
      }),
      mode: "test",
      supportedCurrencies: ["USD", "GBP"],
    });

    const registry = createPaymentProviderRegistry([braintreeAdapter]);
    expect(registry.kinds()).toEqual(["braintree"]);
    expect(registry.railHandoffKinds("braintree")).toEqual(["client-confirmed"]);
    expect(registry.readbackPorts()).toHaveProperty("braintree");

    const seenEvents = new Set<string>();
    const appliedKeys = new Set<string>();
    const appliedSettlements: Array<{ intentRef: string; status: string }> = [];
    const savedMethods: Array<{ methodRef: string; customerRef: string | null }> = [];

    const ingress = createVerifiedPaymentIngress({
      provider: "braintree",
      verifyPort: registry.requireAdapter("braintree").verifyPort,
      paymentControlPort: {
        async ingestPaymentEvent(input) {
          const key = `${input.provider}:${input.providerEventId}`;
          const replayed = seenEvents.has(key);
          seenEvents.add(key);
          return {
            paymentEventId: "evt_bt_1",
            paymentIntentId: input.paymentIntentId ?? "intent-bt-mount-1",
            paymentAttemptId: input.paymentAttemptId ?? "attempt-bt-mount-1",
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

    const first = await ingress.receive(buildBraintreeWebhookInput("bt_tx_mount_01"));
    expect(first.status).toBe(200);
    expect(appliedSettlements).toEqual([
      { intentRef: "intent-bt-mount-1", status: "succeeded" },
    ]);
    expect(savedMethods).toEqual([
      { methodRef: "bt_pm_paypal_99", customerRef: "bt_cust_us_1" },
    ]);

    // Replay dedupe
    const replay = await ingress.receive(
      buildBraintreeWebhookInput("bt_tx_mount_01", "2030-06-15T12:02:00.000Z"),
    );
    expect(replay.status).toBe(200);
    expect(appliedSettlements).toHaveLength(1);

    // Forged transaction ID returning node: null refuses with HTTP 400 and zero writes
    const forged = await ingress.receive(buildBraintreeWebhookInput("bt_tx_forged_404"));
    expect(forged.status).toBe(400);
    expect(seenEvents.size).toBe(1);

    // Negative control: unmounted provider fails lookup
    const emptyRegistry = createPaymentProviderRegistry([]);
    expect(() => emptyRegistry.requireAdapter("braintree")).toThrow();
  });

  it("executes mounted createRefund, captureAuthorization, and event-delta refund webhook through PaymentProviderRegistry", async () => {
    const fetchSpy = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { query: string; variables?: Record<string, unknown> };
      if (body.query.includes("captureTransaction")) {
        return new Response(
          JSON.stringify({
            data: {
              captureTransaction: {
                transaction: {
                  id: "bt_cap_mount_01",
                  status: "SETTLED",
                  amount: { value: "64.99", currencyCode: "USD" },
                  updatedAt: BRAINTREE_TEST_OCCURRED_AT,
                },
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (body.query.includes("refundTransaction")) {
        return new Response(
          JSON.stringify({
            data: {
              refundTransaction: {
                refund: {
                  id: "bt_rf_mount_01",
                  status: "SUBMITTED_FOR_SETTLEMENT",
                  amount: { value: "20.00", currencyCode: "USD" },
                },
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (body.query.includes("node(id: $id)")) {
        return new Response(
          JSON.stringify({
            data: {
              node: {
                id: "bt_tx_mount_01",
                status: "SETTLED",
                amount: { value: "64.99", currencyCode: "USD" },
                orderId: "intent-bt-mount-1",
                customFields: [
                  { name: "intentRef", value: "intent-bt-mount-1" },
                  { name: "attemptRef", value: "attempt-bt-mount-1" },
                ],
                refunds: [
                  { id: "bt_rf_mount_01", status: "SETTLED", amount: { value: "20.00", currencyCode: "USD" } },
                ],
                updatedAt: BRAINTREE_TEST_OCCURRED_AT,
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      throw new Error(`Unexpected GraphQL query: ${body.query}`);
    });

    const braintreeAdapter = createBraintreePaymentAdapter({
      client: createBraintreeHttpClient({
        mode: "test",
        credentials: {
          publicKey: BRAINTREE_TEST_CANARIES.publicKey,
          privateKey: BRAINTREE_TEST_CANARIES.privateKey,
        },
        fetchImpl: fetchSpy as unknown as typeof fetch,
      }),
      mode: "test",
      supportedCurrencies: ["USD"],
    });

    const registry = createPaymentProviderRegistry([braintreeAdapter]);
    const mounted = registry.requireAdapter("braintree");

    const captured = await mounted.captureAuthorization!({
      providerAuthorizationRef: "bt_tx_mount_01",
      providerIdempotencyKey: "idem-bt-mount-cap-1",
      money: { amountMinor: 6499, currency: "USD" },
      authorizedMoney: { amountMinor: 6499, currency: "USD" },
    });
    expect(captured).toMatchObject({
      kind: "captured",
      providerCaptureRef: "bt_cap_mount_01",
      status: "succeeded",
      money: { amountMinor: 6499, currency: "USD" },
    });

    const refunded = await mounted.createRefund!({
      providerPaymentRef: "bt_tx_mount_01",
      providerIdempotencyKey: "idem-bt-mount-ref-1",
      money: { amountMinor: 2000, currency: "USD" },
      reason: "partial_return",
    });
    expect(refunded).toMatchObject({
      kind: "accepted",
      providerRefundRef: "bt_rf_mount_01",
      status: "pending",
      money: { amountMinor: 2000, currency: "USD" },
    });

    const verifiedRefund = await mounted.verifyPort.verifyAndNormalize({
      rawBody: new TextEncoder().encode("transaction_id=bt_tx_mount_01&refund_id=bt_rf_mount_01"),
      headers: { "content-type": "application/x-www-form-urlencoded" },
      receivedAt: BRAINTREE_TEST_OCCURRED_AT,
    });
    expect(verifiedRefund.kind).toBe("money");
    if (verifiedRefund.kind !== "money") throw new Error("expected money");
    expect(verifiedRefund.outcome).toBe("refunded");
    expect(verifiedRefund.refund).toEqual({
      kind: "event-delta",
      operationId: "bt_rf_mount_01",
      originalPaymentMoney: { amountMinor: 6499, currency: "USD" },
      refundedMoney: { amountMinor: 2000, currency: "USD" },
    });
  });

  it("mounts Braintree into createPostgresProviderPaymentRail and prevents secret/PII leakage into SQL", async () => {
    const fetchSpy = vi.fn(async () =>
      new Response(
        JSON.stringify({
          data: {
            createClientToken: {
              clientToken: "bt_client_token_pg_42",
            },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );

    const adapter = createBraintreePaymentAdapter({
      client: createBraintreeHttpClient({
        mode: "test",
        credentials: {
          publicKey: BRAINTREE_TEST_CANARIES.publicKey,
          privateKey: BRAINTREE_TEST_CANARIES.privateKey,
        },
        fetchImpl: fetchSpy as unknown as typeof fetch,
      }),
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
      fingerprint: "fp-bt-pg-1",
      providerIdempotencyKey: "idem-bt-pg-1",
      money: { amountMinor: 4999, currency: "USD" },
      mode: "test",
      purpose: "initial",
      orderMode: "one_time",
      orderRef: "ORD-BT-42",
      clientId: "client-1",
      customerRef: "bt_cust_42",
      payer: { email: BRAINTREE_TEST_CANARIES.payerEmail, name: BRAINTREE_TEST_CANARIES.payerName },
    });

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(executed.execution.handoff?.kind).toBe("client-confirmed");
    if (executed.execution.handoff?.kind === "client-confirmed") {
      expect(JSON.parse(String(executed.execution.handoff.payload))).toMatchObject({
        clientToken: "bt_client_token_pg_42",
      });
    }

    const serializedSql = JSON.stringify(recordedQueries);
    for (const canary of [
      BRAINTREE_TEST_CANARIES.publicKey,
      BRAINTREE_TEST_CANARIES.privateKey,
      BRAINTREE_TEST_CANARIES.payerEmail,
      BRAINTREE_TEST_CANARIES.payerName,
    ]) {
      expect(serializedSql).not.toContain(canary);
    }

    // Negative control: unsupported currency refuses before DB prepare & HTTP call.
    const callsBefore = fetchSpy.mock.calls.length;
    await expect(
      rail.execute({
        attemptRef: "33333333-3333-4333-8333-333333333333",
        intentRef: intentId,
        fingerprint: "fp-bt-pg-jpy",
        providerIdempotencyKey: "idem-bt-pg-jpy",
        money: { amountMinor: 4999, currency: "JPY" },
        mode: "test",
        purpose: "initial",
      }),
    ).rejects.toThrow("Unsupported Braintree payment input: BRAINTREE_UNSUPPORTED_CURRENCY");
    expect(fetchSpy.mock.calls.length).toBe(callsBefore);
  });
});
