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
} from "../server/index.js";
import {
  BRAINTREE_TEST_CANARIES,
  BRAINTREE_TEST_OCCURRED_AT,
  buildBraintreeWebhookInput,
  createBraintreeSafetyFixture,
} from "./fixtures.js";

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

    expect("refundCreate" in fixture.adapter).toBe(false);
    expect("refundCreate" in fixture.adapter.attemptPort).toBe(false);
    expect("refundCreate" in fixture.adapter.readbackPort).toBe(false);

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
  });

  it("rejects planted-defect negative controls in runPaymentAdapterConformance", async () => {
    const fixture = createBraintreeSafetyFixture();
    const brokenSubjects = fixture.subjects.map((subject) => ({
      ...subject,
      adapter: {
        ...subject.adapter,
        readbackPort: {
          ...subject.adapter.readbackPort,
          refundCreate: async () => undefined,
        },
      },
    }));
    await expect(runPaymentAdapterConformance(brokenSubjects)).rejects.toThrow(
      "payment_adapter_conformance:refundCreate structurally unsupported",
    );
  });
});
