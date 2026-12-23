import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { runPaymentAdapterConformance } from "@openlup/platform/payments/testing";
import { validateRecipeManifest } from "@openlup/platform/recipe-guardrails";
import {
  assertSafeBraintreeId,
  BRAINTREE_API_ORIGINS,
  BRAINTREE_API_VERSION,
  braintreeAmountToMinor,
  BraintreeTransportError,
  createBraintreeHttpClient,
  createBraintreePaymentAdapter,
  minorToBraintreeAmount,
  projectBraintreeStaticCapabilities,
} from "../server/index.ts";
import {
  BRAINTREE_TEST_CANARIES,
  BRAINTREE_TEST_OCCURRED_AT,
  buildBraintreeWebhookInput,
  createBraintreeSafetyFixture,
} from "./fixtures.ts";

const RECIPE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function listRecipeFilesOnDisk(dir: string, prefix = ""): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      results.push(...listRecipeFilesOnDisk(path.join(dir, entry.name), rel));
    } else {
      results.push(rel);
    }
  }
  return results.sort();
}

function assertNoCanaryLeak(surface: unknown, extraCanaries: readonly string[] = []): void {
  const serialized = JSON.stringify(surface);
  const canaries = [
    BRAINTREE_TEST_CANARIES.publicKey,
    BRAINTREE_TEST_CANARIES.privateKey,
    BRAINTREE_TEST_CANARIES.payerEmail,
    BRAINTREE_TEST_CANARIES.payerName,
    ...extraCanaries,
  ];
  for (const canary of canaries) {
    expect(serialized).not.toContain(canary);
    expect(serialized).not.toContain(encodeURIComponent(canary));
    expect(serialized).not.toContain(Buffer.from(canary, "utf8").toString("base64"));
  }
}

describe("recipes/payments/braintree — Stage 1 & Stage 2 conformance + security invariants", () => {
  it("passes the official @openlup/platform/payments/testing safety conformance suite", async () => {
    const fixture = createBraintreeSafetyFixture();
    const report = await runPaymentAdapterConformance(fixture.subjects);

    expect(report.subjects.map((row) => row.subjectId)).toEqual(["attempt-us-usd", "attempt-gb-gbp"]);
    expect(report.cases.every((row) => row.passed)).toBe(true);
    expect(report.cases.filter((row) => row.name.includes("never settles"))).toHaveLength(6);

    for (const subject of report.subjects) {
      expect(subject.execution.dispatch.kind).toBe("dispatched");
      expect(subject.readback.kind).toBe("succeeded");
    }

    expect(fixture.cancelRequests.length).toBeGreaterThanOrEqual(2);
    expect(fixture.unattendedRequests.length).toBeGreaterThan(0);
    expect(fixture.refundRequests.length).toBeGreaterThanOrEqual(2);
    expect(fixture.captureRequests.length).toBeGreaterThanOrEqual(2);

    expect(typeof fixture.adapter.createRefund).toBe("function");
    expect(typeof fixture.adapter.captureAuthorization).toBe("function");
    expect(report.cases.filter((row) => row.name === "refundCreate capability and refusals")).toHaveLength(2);
    expect(report.cases.filter((row) => row.name === "authorizationCaptureSplit capability and refusals")).toHaveLength(2);

    assertNoCanaryLeak(report);
    fixture.fake.assertDrained();
  });

  it("validates recipe.json against Manifest v1.1 schema, exact disk inventory, and staticCapabilities parity", () => {
    const manifest = JSON.parse(readFileSync(path.join(RECIPE_DIR, "recipe.json"), "utf8")) as Record<string, unknown>;

    expect(validateRecipeManifest(manifest)).toEqual({ ok: true, errors: [] });
    expect((manifest.summary as string).length).toBeLessThanOrEqual(240);
    expect(manifest.providerApiVersion).toBe(BRAINTREE_API_VERSION);
    expect(manifest.webhookAuth).toBe("none");

    const invalidResult = validateRecipeManifest({
      ...manifest,
      egressOrigins: ["http://insecure.example.com"],
      unknownTopLevelKey: true,
    });
    expect(invalidResult.ok).toBe(false);
    expect(invalidResult.errors.length).toBeGreaterThanOrEqual(2);

    expect(manifest.staticCapabilities).toEqual(projectBraintreeStaticCapabilities());

    const files = manifest.files as { allFiles: string[] };
    for (const relPath of files.allFiles) {
      expect(existsSync(path.join(RECIPE_DIR, relPath)), `missing declared recipe file: ${relPath}`).toBe(true);
    }
    expect([...files.allFiles].sort()).toEqual(listRecipeFilesOnDisk(RECIPE_DIR));
  });

  it("converts exact integer minor units and Braintree decimal strings without IEEE-754 float math", () => {
    expect(minorToBraintreeAmount(1299, "USD")).toBe("12.99");
    expect(minorToBraintreeAmount(5, "USD")).toBe("0.05");
    expect(minorToBraintreeAmount(1000, "JPY")).toBe("1000");

    expect(braintreeAmountToMinor("12.99", "USD")).toBe(1299);
    expect(braintreeAmountToMinor("0.05", "USD")).toBe(5);
    expect(braintreeAmountToMinor("1000", "JPY")).toBe(1000);
    expect(braintreeAmountToMinor("12.9", "USD")).toBeNull();
    expect(braintreeAmountToMinor("-12.99", "USD")).toBeNull();
  });

  it("enforces cold-import zero-I/O, Basic Auth + Braintree-Version header, GraphQL endpoint, and error redaction", async () => {
    const fetchSpy = vi.fn(async () => {
      throw new Error("should not be called");
    });

    const lazyAdapter = createBraintreePaymentAdapter({
      client: createBraintreeHttpClient({
        mode: "test",
        credentials: () => ({ publicKey: "", privateKey: "" }),
        fetchImpl: fetchSpy as unknown as typeof fetch,
      }),
      mode: "test",
      supportedCurrencies: ["USD"],
    });
    expect(fetchSpy).not.toHaveBeenCalled();

    const missingCreds = await lazyAdapter.attemptPort.execute({
      attemptRef: "att-bt-1",
      intentRef: "int-bt-1",
      fingerprint: "fp-bt-1",
      providerIdempotencyKey: "idem-bt-1",
      money: { amountMinor: 2500, currency: "USD" },
      mode: "test",
      purpose: "initial",
    });
    expect(missingCreds.dispatch).toMatchObject({
      kind: "notDispatched",
      evidence: { exact: true, phase: "before-dispatch" },
    });
    expect(missingCreds.diagnostics.diagnosticCode).toBe("BRAINTREE_CREDENTIALS_MISSING");
    expect(fetchSpy).not.toHaveBeenCalled();

    expect(() => assertSafeBraintreeId("../evil")).toThrow(BraintreeTransportError);

    // Real GraphQL HTTP call for recurring unattended charge.
    const calls: Array<{ url: string; init: RequestInit | undefined; body: Record<string, unknown> | null }> = [];
    const liveFetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const urlStr = String(url);
      const parsedBody = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : null;
      calls.push({ url: urlStr, init, body: parsedBody });
      return new Response(
        JSON.stringify({
          data: {
            chargePaymentMethod: {
              transaction: {
                id: "bt_tx_rec_01",
                status: "SUBMITTED_FOR_SETTLEMENT",
                amount: { value: "19.99", currencyCode: "USD" },
                createdAt: BRAINTREE_TEST_OCCURRED_AT,
                updatedAt: BRAINTREE_TEST_OCCURRED_AT,
              },
            },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const wiredAdapter = createBraintreePaymentAdapter({
      client: createBraintreeHttpClient({
        mode: "test",
        credentials: {
          publicKey: BRAINTREE_TEST_CANARIES.publicKey,
          privateKey: BRAINTREE_TEST_CANARIES.privateKey,
        },
        fetchImpl: liveFetch as unknown as typeof fetch,
      }),
      mode: "test",
      merchantAccountId: "merchant-usd-1",
      supportedCurrencies: ["USD"],
    });

    const recExec = await wiredAdapter.attemptPort.execute({
      attemptRef: "att-bt-rec-1",
      intentRef: "int-bt-rec-1",
      fingerprint: "fp-bt-rec-1",
      providerIdempotencyKey: "idem-bt-rec-1",
      money: { amountMinor: 1999, currency: "USD" },
      mode: "test",
      purpose: "renewal-unattended",
      orderMode: "subscription_cycle",
      customerRef: "bt_cust_01",
      storedMethod: { reference: "bt_pm_paypal_01", mandate: {} },
      payer: { email: BRAINTREE_TEST_CANARIES.payerEmail, name: BRAINTREE_TEST_CANARIES.payerName },
    });

    const expectedBasic = `Basic ${Buffer.from(
      `${BRAINTREE_TEST_CANARIES.publicKey}:${BRAINTREE_TEST_CANARIES.privateKey}`,
      "utf8",
    ).toString("base64")}`;

    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(`${BRAINTREE_API_ORIGINS.test}/graphql`);
    expect(calls[0]!.init?.redirect).toBe("error");
    const sentHeaders = new Headers(calls[0]!.init?.headers);
    expect(sentHeaders.get("braintree-version")).toBe(BRAINTREE_API_VERSION);
    expect(sentHeaders.get("authorization")).toBe(expectedBasic);
    expect(recExec.dispatch).toEqual({
      kind: "dispatched",
      providerPaymentRef: "bt_tx_rec_01",
    });
    assertNoCanaryLeak(recExec);
  });

  it("enforces readback-authoritative webhook guards: zero-I/O malformed, confused-deputy, and reusableMethod gating", async () => {
    let getCalls = 0;
    let nextTx: Record<string, unknown> | null = null;

    const adapter = createBraintreePaymentAdapter({
      client: {
        async chargePaymentMethod() {
          throw new Error("unused");
        },
        async chargeUsBankAccount() {
          throw new Error("unused");
        },
        async createClientToken() {
          throw new Error("unused");
        },
        async getTransaction() {
          getCalls += 1;
          return nextTx as never;
        },
        async reverseTransaction() {
          throw new Error("unused");
        },
        async refundTransaction() {
          throw new Error("unused");
        },
        async captureTransaction() {
          throw new Error("unused");
        },
      },
      mode: "test",
      supportedCurrencies: ["USD"],
    });

    // Zero-I/O malformed bodies
    for (const rawBody of [
      new Uint8Array(0),
      new TextEncoder().encode("foo=bar"),
      new TextEncoder().encode("transaction_id=a&transaction_id=b"),
      new TextEncoder().encode("transaction_id=../evil"),
    ]) {
      const res = await adapter.verifyPort.verifyAndNormalize({
        rawBody,
        headers: {},
        receivedAt: BRAINTREE_TEST_OCCURRED_AT,
      });
      expect(res).toEqual({ kind: "refusal", reason: "malformed" });
    }
    expect(getCalls).toBe(0);

    // Confused deputy: webhook asks for bt_tx_1, GraphQL returns bt_tx_other -> signature refusal
    nextTx = {
      id: "bt_tx_other",
      status: "SETTLED",
      amount: { value: "25.00", currencyCode: "USD" },
      updatedAt: BRAINTREE_TEST_OCCURRED_AT,
    };
    expect(
      await adapter.verifyPort.verifyAndNormalize(buildBraintreeWebhookInput("bt_tx_1")),
    ).toEqual({ kind: "refusal", reason: "signature" });

    // Settled PayPal/Venmo transaction attaches reusableMethod
    nextTx = {
      id: "bt_tx_venmo_1",
      status: "SETTLED",
      amount: { value: "25.00", currencyCode: "USD" },
      customer: { id: "bt_cust_99" },
      paymentMethod: { id: "bt_pm_venmo_99", details: { __typename: "VenmoAccountDetails" } },
      updatedAt: BRAINTREE_TEST_OCCURRED_AT,
    };
    const ev = await adapter.verifyPort.verifyAndNormalize({
      rawBody: new TextEncoder().encode(JSON.stringify({ transactionId: "bt_tx_venmo_1" })),
      headers: { "content-type": "application/json" },
      receivedAt: BRAINTREE_TEST_OCCURRED_AT,
    });
    expect(ev.kind).toBe("money");
    if (ev.kind !== "money") throw new Error("expected money");
    expect(ev.reusableMethod).toEqual({
      providerCustomerRef: "bt_cust_99",
      providerMethodRef: "bt_pm_venmo_99",
      providerMandateRef: "bt_pm_venmo_99",
      methodKind: "venmo",
      status: "active",
    });

    // Targeted refund_id notification emits event-delta for the matching refund node; unknown refund_id refuses as signature.
    nextTx = {
      id: "bt_tx_multi_ref",
      status: "SETTLED",
      amount: { value: "50.00", currencyCode: "USD" },
      refunds: [
        { id: "bt_rf_a", status: "SETTLED", amount: { value: "10.00", currencyCode: "USD" } },
        { id: "bt_rf_b", status: "SETTLED", amount: { value: "15.00", currencyCode: "USD" } },
      ],
      updatedAt: BRAINTREE_TEST_OCCURRED_AT,
    };
    const targetedDelta = await adapter.verifyPort.verifyAndNormalize({
      rawBody: new TextEncoder().encode(
        JSON.stringify({ transactionId: "bt_tx_multi_ref", refundId: "bt_rf_b" }),
      ),
      headers: { "content-type": "application/json" },
      receivedAt: BRAINTREE_TEST_OCCURRED_AT,
    });
    expect(targetedDelta.kind).toBe("money");
    if (targetedDelta.kind !== "money") throw new Error("expected money");
    expect(targetedDelta.outcome).toBe("refunded");
    expect(targetedDelta.refund).toEqual({
      kind: "event-delta",
      operationId: "bt_rf_b",
      originalPaymentMoney: { amountMinor: 5000, currency: "USD" },
      refundedMoney: { amountMinor: 1500, currency: "USD" },
    });

    expect(
      await adapter.verifyPort.verifyAndNormalize({
        rawBody: new TextEncoder().encode("transaction_id=bt_tx_multi_ref&refund_id=bt_rf_unknown"),
        headers: { "content-type": "application/x-www-form-urlencoded" },
        receivedAt: BRAINTREE_TEST_OCCURRED_AT,
      }),
    ).toEqual({ kind: "refusal", reason: "signature" });

    // Multi-refund snapshot without refund_id falls back to cumulative-snapshot.
    const multiSnapshot = await adapter.verifyPort.verifyAndNormalize(
      buildBraintreeWebhookInput("bt_tx_multi_ref"),
    );
    expect(multiSnapshot.kind).toBe("money");
    if (multiSnapshot.kind !== "money") throw new Error("expected money");
    expect(multiSnapshot.refund).toEqual({
      kind: "cumulative-snapshot",
      operationId: "braintree:refund:bt_tx_multi_ref:2500",
      originalPaymentMoney: { amountMinor: 5000, currency: "USD" },
      refundedMoney: { amountMinor: 2500, currency: "USD" },
    });
  });

  it("executes GraphQL chargeUsBankAccount (ACH), refundTransaction, and captureTransaction with zero-I/O pre-dispatch refusals", async () => {
    const calls: Array<{ query: string; variables: Record<string, unknown> }> = [];
    const liveFetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        query: string;
        variables: Record<string, unknown>;
      };
      calls.push(body);
      if (body.query.includes("chargeUsBankAccount")) {
        return new Response(
          JSON.stringify({
            data: {
              chargeUsBankAccount: {
                transaction: {
                  id: "bt_tx_ach_01",
                  status: "SUBMITTED_FOR_SETTLEMENT",
                  amount: { value: "42.50", currencyCode: "USD" },
                  paymentMethod: { id: "bt_pm_ach_01", details: { __typename: "UsBankAccountDetails" } },
                  createdAt: BRAINTREE_TEST_OCCURRED_AT,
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
                  id: "bt_rf_http_01",
                  status: "SUBMITTED_FOR_SETTLEMENT",
                  amount: { value: "12.50", currencyCode: "USD" },
                },
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (body.query.includes("captureTransaction")) {
        return new Response(
          JSON.stringify({
            data: {
              captureTransaction: {
                transaction: {
                  id: "bt_cap_http_01",
                  status: "SETTLED",
                  amount: { value: "42.50", currencyCode: "USD" },
                  updatedAt: BRAINTREE_TEST_OCCURRED_AT,
                },
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      throw new Error(`Unexpected GraphQL query: ${body.query}`);
    });

    const adapter = createBraintreePaymentAdapter({
      client: createBraintreeHttpClient({
        mode: "test",
        credentials: {
          publicKey: BRAINTREE_TEST_CANARIES.publicKey,
          privateKey: BRAINTREE_TEST_CANARIES.privateKey,
        },
        fetchImpl: liveFetch as unknown as typeof fetch,
      }),
      mode: "test",
      supportedCurrencies: ["USD"],
    });

    // 1. ACH vault charge via chargeUsBankAccount
    const achExec = await adapter.attemptPort.execute({
      attemptRef: "att-bt-ach-1",
      intentRef: "int-bt-ach-1",
      fingerprint: "fp-bt-ach-1",
      providerIdempotencyKey: "idem-bt-ach-1",
      money: { amountMinor: 4250, currency: "USD" },
      mode: "test",
      purpose: "renewal-unattended",
      orderMode: "subscription_cycle",
      customerRef: "bt_cust_ach_1",
      methodSelection: { family: "ach" },
      storedMethod: { reference: "bt_pm_ach_01", mandate: {} },
    });
    expect(achExec.dispatch).toEqual({ kind: "dispatched", providerPaymentRef: "bt_tx_ach_01" });
    expect(calls[0]!.query).toContain("chargeUsBankAccount");

    // 2. createRefund via refundTransaction
    const refundRes = await adapter.createRefund!({
      providerPaymentRef: "bt_tx_ach_01",
      providerIdempotencyKey: "idem-bt-ref-1",
      money: { amountMinor: 1250, currency: "USD" },
      reason: "duplicate_charge",
    });
    expect(refundRes).toMatchObject({
      kind: "accepted",
      providerRefundRef: "bt_rf_http_01",
      status: "pending",
      money: { amountMinor: 1250, currency: "USD" },
    });
    expect(calls[1]!.query).toContain("refundTransaction");

    // 3. captureAuthorization via captureTransaction
    const captureRes = await adapter.captureAuthorization!({
      providerAuthorizationRef: "bt_tx_ach_01",
      providerIdempotencyKey: "idem-bt-cap-1",
      money: { amountMinor: 4250, currency: "USD" },
      authorizedMoney: { amountMinor: 4250, currency: "USD" },
      finalCapture: true,
    });
    expect(captureRes).toMatchObject({
      kind: "captured",
      providerCaptureRef: "bt_cap_http_01",
      status: "succeeded",
      money: { amountMinor: 4250, currency: "USD" },
    });
    expect(calls[2]!.query).toContain("captureTransaction");

    // 4. Zero-I/O refusal when capture exceeds authorizedMoney
    const callsBefore = calls.length;
    const exceeded = await adapter.captureAuthorization!({
      providerAuthorizationRef: "bt_tx_ach_01",
      providerIdempotencyKey: "idem-bt-cap-over",
      money: { amountMinor: 4251, currency: "USD" },
      authorizedMoney: { amountMinor: 4250, currency: "USD" },
    });
    expect(exceeded.kind).toBe("refused");
    expect(calls.length).toBe(callsBefore);
    assertNoCanaryLeak({ achExec, refundRes, captureRes, exceeded });
  });

  it("rejects planted-defect negative controls in runPaymentAdapterConformance", async () => {
    const fixture = createBraintreeSafetyFixture();
    const brokenSubjects = fixture.subjects.map((subject) => {
      const { createRefund: _removed, ...adapter } = subject.adapter;
      return { ...subject, adapter };
    });
    await expect(runPaymentAdapterConformance(brokenSubjects)).rejects.toThrow(
      "payment_adapter_conformance:refundCreate method present",
    );
  });
});
