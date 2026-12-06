import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import {
  runPaymentAdapterConformance,
  ScriptedPaymentTransportError,
} from "@openlup/platform/payments/testing";
import { validateRecipeManifest } from "@openlup/platform/recipe-guardrails";
import {
  assertSafeSquareId,
  createSquareHttpClient,
  createSquarePaymentAdapter,
  projectSquareStaticCapabilities,
  SQUARE_API_ORIGINS,
  SQUARE_API_VERSION,
  SquareTransportError,
} from "../server/index.js";
import {
  buildSignedSquareWebhook,
  createSquareSafetyFixture,
  SQUARE_TEST_CANARIES,
  SQUARE_TEST_LOCATION_ID,
  SQUARE_TEST_OCCURRED_AT,
  SQUARE_TEST_REDIRECT_URL,
  SQUARE_TEST_WEBHOOK_URL,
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
    SQUARE_TEST_CANARIES.accessToken,
    SQUARE_TEST_CANARIES.webhookKeyPrimary,
    SQUARE_TEST_CANARIES.webhookKeySecondary,
    SQUARE_TEST_CANARIES.payerEmail,
    SQUARE_TEST_CANARIES.payerName,
    ...extraCanaries,
  ];
  for (const canary of canaries) {
    expect(serialized).not.toContain(canary);
    expect(serialized).not.toContain(encodeURIComponent(canary));
    expect(serialized).not.toContain(Buffer.from(canary, "utf8").toString("base64"));
  }
}

describe("recipes/payments/square — Stage 1 & Stage 2 conformance + security invariants", () => {
  it("passes the official @openlup/platform/payments/testing safety conformance suite", async () => {
    const fixture = createSquareSafetyFixture();
    const report = await runPaymentAdapterConformance(fixture.subjects);

    expect(report.subjects.map((row) => row.subjectId)).toEqual(["attempt-us-usd", "attempt-ca-cad"]);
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
    expect(manifest.providerApiVersion).toBe(SQUARE_API_VERSION);

    // Negative control: insecure egress origin + unknown top-level key must fail.
    const invalidResult = validateRecipeManifest({
      ...manifest,
      egressOrigins: ["http://insecure.example.com"],
      unknownTopLevelKey: true,
    });
    expect(invalidResult.ok).toBe(false);
    expect(invalidResult.errors.length).toBeGreaterThanOrEqual(2);

    expect(manifest.staticCapabilities).toEqual(projectSquareStaticCapabilities());

    const files = manifest.files as { allFiles: string[] };
    for (const relPath of files.allFiles) {
      expect(existsSync(path.join(RECIPE_DIR, relPath)), `missing declared recipe file: ${relPath}`).toBe(true);
    }
    expect([...files.allFiles].sort()).toEqual(listRecipeFilesOnDisk(RECIPE_DIR));
  });

  it("enforces cold-import zero-I/O, Square-Version header, idempotency_key, and pre-dispatch refusals", async () => {
    const fetchSpy = vi.fn(async () => {
      throw new Error("should not be called");
    });

    const lazyAdapter = createSquarePaymentAdapter({
      client: createSquareHttpClient({
        mode: "test",
        accessToken: () => "",
        fetchImpl: fetchSpy as unknown as typeof fetch,
      }),
      locationId: SQUARE_TEST_LOCATION_ID,
      redirectUrl: SQUARE_TEST_REDIRECT_URL,
      webhookNotificationUrl: SQUARE_TEST_WEBHOOK_URL,
      webhookSignatureKeys: [SQUARE_TEST_CANARIES.webhookKeyPrimary],
      mode: "test",
      supportedCurrencies: ["USD", "CAD"],
    });
    expect(fetchSpy).not.toHaveBeenCalled();

    const missingCreds = await lazyAdapter.attemptPort.execute({
      attemptRef: "att-1",
      intentRef: "int-1",
      fingerprint: "fp-1",
      providerIdempotencyKey: "idem-1",
      money: { amountMinor: 2500, currency: "USD" },
      mode: "test",
      purpose: "initial",
    });
    expect(missingCreds.dispatch).toMatchObject({
      kind: "notDispatched",
      evidence: { exact: true, phase: "before-dispatch" },
    });
    expect(missingCreds.diagnostics.diagnosticCode).toBe("SQUARE_CREDENTIALS_MISSING");
    expect(fetchSpy).not.toHaveBeenCalled();

    // Path traversal guard on payment IDs.
    expect(() => assertSafeSquareId("../evil")).toThrow(SquareTransportError);

    // Real HTTP client call for recurring unattended payment via POST /v2/payments.
    const calls: Array<{ url: string; init: RequestInit | undefined; body: Record<string, unknown> | null }> = [];
    const liveFetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const urlStr = String(url);
      const parsedBody = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : null;
      calls.push({ url: urlStr, init, body: parsedBody });
      return new Response(
        JSON.stringify({
          payment: {
            id: "sq_pay_recurring_01",
            status: "COMPLETED",
            amount_money: { amount: 1999, currency: "USD" },
            source_type: "CARD",
            source_id: "ccof:card_01",
            customer_id: "sq_cust_01",
            created_at: SQUARE_TEST_OCCURRED_AT,
            updated_at: SQUARE_TEST_OCCURRED_AT,
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const wiredAdapter = createSquarePaymentAdapter({
      client: createSquareHttpClient({
        mode: "test",
        accessToken: SQUARE_TEST_CANARIES.accessToken,
        fetchImpl: liveFetch as unknown as typeof fetch,
      }),
      locationId: SQUARE_TEST_LOCATION_ID,
      redirectUrl: SQUARE_TEST_REDIRECT_URL,
      webhookNotificationUrl: SQUARE_TEST_WEBHOOK_URL,
      webhookSignatureKeys: [SQUARE_TEST_CANARIES.webhookKeyPrimary],
      mode: "test",
      supportedCurrencies: ["USD"],
    });

    const recurringExec = await wiredAdapter.attemptPort.execute({
      attemptRef: "att-rec-1",
      intentRef: "int-rec-1",
      fingerprint: "fp-rec-1",
      providerIdempotencyKey: "idem-rec-1",
      money: { amountMinor: 1999, currency: "USD" },
      mode: "test",
      purpose: "renewal-unattended",
      orderMode: "subscription_cycle",
      customerRef: "sq_cust_01",
      storedMethod: { reference: "ccof:card_01", mandate: {} },
      payer: { email: SQUARE_TEST_CANARIES.payerEmail, name: SQUARE_TEST_CANARIES.payerName },
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(`${SQUARE_API_ORIGINS.test}/v2/payments`);
    expect(calls[0]!.init?.redirect).toBe("error");
    const sentHeaders = new Headers(calls[0]!.init?.headers);
    expect(sentHeaders.get("square-version")).toBe(SQUARE_API_VERSION);
    expect(sentHeaders.get("authorization")).toBe(`Bearer ${SQUARE_TEST_CANARIES.accessToken}`);
    expect(calls[0]!.body).toMatchObject({
      idempotency_key: "idem-rec-1",
      source_id: "ccof:card_01",
      amount_money: { amount: 1999, currency: "USD" },
      location_id: SQUARE_TEST_LOCATION_ID,
      customer_id: "sq_cust_01",
      autocomplete: true,
    });
    expect(recurringExec.dispatch).toEqual({
      kind: "dispatched",
      providerPaymentRef: "sq_pay_recurring_01",
    });
    assertNoCanaryLeak(recurringExec);
  });

  it("verifies HMAC-SHA256 webhook signatures with key rotation, rejects wrong URL/signature, and redacts transport errors", async () => {
    const adapter = createSquarePaymentAdapter({
      client: {
        async createPayment() {
          throw new ScriptedPaymentTransportError("provider-5xx");
        },
        async createPaymentLink() {
          throw new ScriptedPaymentTransportError("provider-5xx");
        },
        async getPayment() {
          throw new SquareTransportError({ diagnosticCode: "SQUARE_REQUEST_TIMEOUT", httpStatus: null, phase: "unknown" });
        },
        async cancelPayment() {
          throw new SquareTransportError({ diagnosticCode: "SQUARE_HTTP_422", httpStatus: 422, phase: "before-dispatch" });
        },
      },
      locationId: SQUARE_TEST_LOCATION_ID,
      redirectUrl: SQUARE_TEST_REDIRECT_URL,
      webhookNotificationUrl: SQUARE_TEST_WEBHOOK_URL,
      webhookSignatureKeys: [
        SQUARE_TEST_CANARIES.webhookKeyPrimary,
        SQUARE_TEST_CANARIES.webhookKeySecondary,
      ],
      mode: "test",
      supportedCurrencies: ["USD"],
    });

    const payload = {
      event_id: "evt_rot_01",
      type: "payment.completed",
      created_at: SQUARE_TEST_OCCURRED_AT,
      data: {
        object: {
          payment: {
            id: "sq_pay_rot_01",
            status: "COMPLETED",
            amount_money: { amount: 2500, currency: "USD" },
            source_type: "CARD",
            customer_id: "sq_cust_99",
            card_details: { card: { id: "ccof:card_99" } },
            reference_id: "int-rot-1",
            note: "intentRef=int-rot-1;attemptRef=att-rot-1",
            updated_at: SQUARE_TEST_OCCURRED_AT,
          },
        },
      },
    };

    // Secondary rotation key succeeds and extracts reusableMethod.
    const secondaryEv = await adapter.verifyPort.verifyAndNormalize(
      buildSignedSquareWebhook(payload, { signatureKey: SQUARE_TEST_CANARIES.webhookKeySecondary }),
    );
    expect(secondaryEv.kind).toBe("money");
    if (secondaryEv.kind !== "money") throw new Error("expected money");
    expect(secondaryEv.reusableMethod).toEqual({
      providerCustomerRef: "sq_cust_99",
      providerMethodRef: "ccof:card_99",
      providerMandateRef: "ccof:card_99",
      methodKind: "card",
      status: "active",
    });

    // Wrong notification URL fails signature check.
    const wrongUrl = await adapter.verifyPort.verifyAndNormalize(
      buildSignedSquareWebhook(payload, { notificationUrl: "https://evil.example.test/webhook" }),
    );
    expect(wrongUrl).toEqual({ kind: "refusal", reason: "signature" });

    // Missing signature header fails signature check.
    const missingSig = await adapter.verifyPort.verifyAndNormalize({
      rawBody: new TextEncoder().encode(JSON.stringify(payload)),
      headers: {},
      receivedAt: SQUARE_TEST_OCCURRED_AT,
    });
    expect(missingSig).toEqual({ kind: "refusal", reason: "signature" });

    // Redacted HTTP error never leaks canaries.
    const errClient = createSquareHttpClient({
      mode: "test",
      accessToken: SQUARE_TEST_CANARIES.accessToken,
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({ errors: [{ detail: `${SQUARE_TEST_CANARIES.accessToken} ${SQUARE_TEST_CANARIES.payerEmail}` }] }),
          { status: 500, headers: { "content-type": "application/json" } },
        )) as unknown as typeof fetch,
    });
    let caught: unknown;
    try {
      await errClient.getPayment("sq_pay_err");
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(SquareTransportError);
    assertNoCanaryLeak({ message: (caught as Error).message });
  });

  it("rejects planted-defect negative controls in runPaymentAdapterConformance", async () => {
    const fixture = createSquareSafetyFixture();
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
