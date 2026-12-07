import { describe, expect, it, vi } from "vitest";
import {
  createPaymentProviderRegistry,
  createPostgresProviderPaymentRail,
  createVerifiedPaymentIngress,
} from "@openlup/platform/payments";
import {
  createKlarnaHttpClient,
  createKlarnaPaymentAdapter,
} from "../server/index.js";
import {
  buildKlarnaWebhookInput,
  KLARNA_TEST_CANARIES,
  KLARNA_TEST_OCCURRED_AT,
} from "./fixtures.js";

/**
 * Stage 3 Real-Flow Mount Proof for payments/klarna.
 */
describe("recipes/payments/klarna — Stage 3 real-flow mount proof (+ negative controls)", () => {
  it("mounts Klarna into PaymentProviderRegistry and settles via createVerifiedPaymentIngress with REST readback auth", async () => {
    const fetchSpy = vi.fn(async (url: string | URL | Request) => {
      const urlStr = String(url);
      if (urlStr.endsWith("/ordermanagement/v1/orders/kl_ord_mount_01")) {
        return new Response(
          JSON.stringify({
            order_id: "kl_ord_mount_01",
            status: "CAPTURED",
            fraud_status: "ACCEPTED",
            order_amount: 6499,
            captured_amount: 6499,
            purchase_currency: "EUR",
            merchant_reference1: "intent-kl-mount-1",
            merchant_reference2: "attempt-kl-mount-1",
            customer_token: "kl_ctok_eu_99",
            initial_payment_method: { type: "pay_later" },
            last_modified_at: KLARNA_TEST_OCCURRED_AT,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("not found", { status: 404 });
    });

    const klarnaAdapter = createKlarnaPaymentAdapter({
      client: createKlarnaHttpClient({
        mode: "test",
        region: "EU",
        credentials: {
          username: KLARNA_TEST_CANARIES.username,
          password: KLARNA_TEST_CANARIES.password,
        },
        fetchImpl: fetchSpy as unknown as typeof fetch,
      }),
      mode: "test",
      supportedCurrencies: ["EUR", "USD"],
    });

    const registry = createPaymentProviderRegistry([klarnaAdapter]);
    expect(registry.kinds()).toEqual(["klarna"]);
    expect(registry.railHandoffKinds("klarna")).toEqual(["client-confirmed"]);
    expect(registry.readbackPorts()).toHaveProperty("klarna");

    const seenEvents = new Set<string>();
    const appliedKeys = new Set<string>();
    const appliedSettlements: Array<{ intentRef: string; status: string }> = [];
    const savedMethods: Array<{ methodRef: string; customerRef: string | null }> = [];

    const ingress = createVerifiedPaymentIngress({
      provider: "klarna",
      verifyPort: registry.requireAdapter("klarna").verifyPort,
      paymentControlPort: {
        async ingestPaymentEvent(input) {
          const key = `${input.provider}:${input.providerEventId}`;
          const replayed = seenEvents.has(key);
          seenEvents.add(key);
          return {
            paymentEventId: "evt_kl_1",
            paymentIntentId: input.paymentIntentId ?? "intent-kl-mount-1",
            paymentAttemptId: input.paymentAttemptId ?? "attempt-kl-mount-1",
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
      resolveSavedMethodOwner: async () => ({ clientId: "client-eu-1" }),
    });

    const first = await ingress.receive(buildKlarnaWebhookInput("kl_ord_mount_01"));
    expect(first.status).toBe(200);
    expect(appliedSettlements).toEqual([
      { intentRef: "intent-kl-mount-1", status: "succeeded" },
    ]);
    expect(savedMethods).toEqual([
      { methodRef: "kl_ctok_eu_99", customerRef: "kl_ctok_eu_99" },
    ]);

    // Replay dedupe
    const replay = await ingress.receive(
      buildKlarnaWebhookInput("kl_ord_mount_01", "2030-06-15T12:02:00.000Z"),
    );
    expect(replay.status).toBe(200);
    expect(appliedSettlements).toHaveLength(1);

    // Forged order ID returning 404 refuses with HTTP 400 and zero writes
    const forged = await ingress.receive(buildKlarnaWebhookInput("kl_ord_forged_404"));
    expect(forged.status).toBe(400);
    expect(seenEvents.size).toBe(1);

    // Negative control: unmounted provider fails lookup
    const emptyRegistry = createPaymentProviderRegistry([]);
    expect(() => emptyRegistry.requireAdapter("klarna")).toThrow();
  });

  it("executes mounted captureAuthorization, createRefund, and event-delta refund webhook through PaymentProviderRegistry", async () => {
    const fetchSpy = vi.fn(async (url: string | URL | Request) => {
      const urlStr = String(url);
      if (urlStr.endsWith("/captures")) {
        return new Response("", {
          status: 201,
          headers: { "capture-id": "kl_cap_mount_01" },
        });
      }
      if (urlStr.endsWith("/refunds")) {
        return new Response("", {
          status: 201,
          headers: { "refund-id": "kl_rf_mount_01" },
        });
      }
      if (urlStr.endsWith("/ordermanagement/v1/orders/kl_ord_mount_01")) {
        return new Response(
          JSON.stringify({
            order_id: "kl_ord_mount_01",
            status: "CAPTURED",
            fraud_status: "ACCEPTED",
            order_amount: 6499,
            captured_amount: 6499,
            refunded_amount: 2000,
            purchase_currency: "EUR",
            merchant_reference1: "intent-kl-mount-1",
            merchant_reference2: "attempt-kl-mount-1",
            refunds: [
              { refund_id: "kl_rf_mount_01", refunded_amount: 2000, created_at: KLARNA_TEST_OCCURRED_AT },
            ],
            last_modified_at: KLARNA_TEST_OCCURRED_AT,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      throw new Error(`Unexpected URL: ${urlStr}`);
    });

    const klarnaAdapter = createKlarnaPaymentAdapter({
      client: createKlarnaHttpClient({
        mode: "test",
        region: "EU",
        credentials: {
          username: KLARNA_TEST_CANARIES.username,
          password: KLARNA_TEST_CANARIES.password,
        },
        fetchImpl: fetchSpy as unknown as typeof fetch,
      }),
      mode: "test",
      supportedCurrencies: ["EUR"],
    });

    const registry = createPaymentProviderRegistry([klarnaAdapter]);
    const mounted = registry.requireAdapter("klarna");

    const captured = await mounted.captureAuthorization!({
      providerAuthorizationRef: "kl_ord_mount_01",
      providerIdempotencyKey: "idem-kl-mount-cap-1",
      money: { amountMinor: 6499, currency: "EUR" },
      authorizedMoney: { amountMinor: 6499, currency: "EUR" },
    });
    expect(captured).toMatchObject({
      kind: "captured",
      providerCaptureRef: "kl_cap_mount_01",
      status: "succeeded",
      money: { amountMinor: 6499, currency: "EUR" },
    });

    const refunded = await mounted.createRefund!({
      providerPaymentRef: "kl_ord_mount_01",
      providerIdempotencyKey: "idem-kl-mount-ref-1",
      money: { amountMinor: 2000, currency: "EUR" },
      reason: "partial_return",
    });
    expect(refunded).toMatchObject({
      kind: "accepted",
      providerRefundRef: "kl_rf_mount_01",
      status: "pending",
      money: { amountMinor: 2000, currency: "EUR" },
    });

    const verifiedRefund = await mounted.verifyPort.verifyAndNormalize({
      rawBody: new TextEncoder().encode(
        JSON.stringify({ order_id: "kl_ord_mount_01", refund_id: "kl_rf_mount_01" }),
      ),
      headers: { "content-type": "application/json" },
      receivedAt: KLARNA_TEST_OCCURRED_AT,
    });
    expect(verifiedRefund.kind).toBe("money");
    if (verifiedRefund.kind !== "money") throw new Error("expected money");
    expect(verifiedRefund.outcome).toBe("refunded");
    expect(verifiedRefund.refund).toEqual({
      kind: "event-delta",
      operationId: "kl_rf_mount_01",
      originalPaymentMoney: { amountMinor: 6499, currency: "EUR" },
      refundedMoney: { amountMinor: 2000, currency: "EUR" },
    });
  });

  it("mounts Klarna into createPostgresProviderPaymentRail and prevents secret/PII leakage into SQL", async () => {
    const fetchSpy = vi.fn(async () =>
      new Response(
        JSON.stringify({
          session_id: "kl_sess_pg_42",
          client_token: "kl_client_token_pg_42",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );

    const adapter = createKlarnaPaymentAdapter({
      client: createKlarnaHttpClient({
        mode: "test",
        region: "NA",
        credentials: {
          username: KLARNA_TEST_CANARIES.username,
          password: KLARNA_TEST_CANARIES.password,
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
      fingerprint: "fp-kl-pg-1",
      providerIdempotencyKey: "idem-kl-pg-1",
      money: { amountMinor: 4999, currency: "USD" },
      mode: "test",
      purpose: "initial",
      orderMode: "one_time",
      orderRef: "ORD-KL-42",
      clientId: "client-1",
      customerRef: "kl_cust_42",
      payer: { email: KLARNA_TEST_CANARIES.payerEmail, name: KLARNA_TEST_CANARIES.payerName },
    });

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(executed.execution.handoff?.kind).toBe("client-confirmed");
    if (executed.execution.handoff?.kind === "client-confirmed") {
      expect(JSON.parse(String(executed.execution.handoff.payload))).toMatchObject({
        sessionId: "kl_sess_pg_42",
        clientToken: "kl_client_token_pg_42",
      });
    }

    const serializedSql = JSON.stringify(recordedQueries);
    for (const canary of [
      KLARNA_TEST_CANARIES.username,
      KLARNA_TEST_CANARIES.password,
      KLARNA_TEST_CANARIES.payerEmail,
      KLARNA_TEST_CANARIES.payerName,
    ]) {
      expect(serializedSql).not.toContain(canary);
    }

    // Negative control: unsupported currency refuses before DB prepare & HTTP call.
    const callsBefore = fetchSpy.mock.calls.length;
    await expect(
      rail.execute({
        attemptRef: "33333333-3333-4333-8333-333333333333",
        intentRef: intentId,
        fingerprint: "fp-kl-pg-jpy",
        providerIdempotencyKey: "idem-kl-pg-jpy",
        money: { amountMinor: 4999, currency: "JPY" },
        mode: "test",
        purpose: "initial",
      }),
    ).rejects.toThrow("Unsupported Klarna payment input: KLARNA_UNSUPPORTED_CURRENCY");
    expect(fetchSpy.mock.calls.length).toBe(callsBefore);
  });
});
