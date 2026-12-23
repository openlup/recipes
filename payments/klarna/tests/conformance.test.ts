import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { runPaymentAdapterConformance } from "@openlup/platform/payments/testing";
import { validateRecipeManifest } from "@openlup/platform/recipe-guardrails";
import {
  assertSafeKlarnaId,
  createKlarnaHttpClient,
  createKlarnaPaymentAdapter,
  KLARNA_API_ORIGINS,
  KLARNA_API_VERSION,
  KlarnaTransportError,
  projectKlarnaStaticCapabilities,
} from "../server/index.ts";
import {
  buildKlarnaWebhookInput,
  createKlarnaSafetyFixture,
  KLARNA_TEST_CANARIES,
  KLARNA_TEST_OCCURRED_AT,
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
    KLARNA_TEST_CANARIES.username,
    KLARNA_TEST_CANARIES.password,
    KLARNA_TEST_CANARIES.payerEmail,
    KLARNA_TEST_CANARIES.payerName,
    ...extraCanaries,
  ];
  for (const canary of canaries) {
    expect(serialized).not.toContain(canary);
    expect(serialized).not.toContain(encodeURIComponent(canary));
    expect(serialized).not.toContain(Buffer.from(canary, "utf8").toString("base64"));
  }
}

describe("recipes/payments/klarna — Stage 1 & Stage 2 conformance + security invariants", () => {
  it("passes the official @openlup/platform/payments/testing safety conformance suite", async () => {
    const fixture = createKlarnaSafetyFixture();
    const report = await runPaymentAdapterConformance(fixture.subjects);

    expect(report.subjects.map((row) => row.subjectId)).toEqual(["attempt-eu-eur", "attempt-us-usd"]);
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
    expect(manifest.providerApiVersion).toBe(KLARNA_API_VERSION);
    expect(manifest.webhookAuth).toBe("none");
    expect(manifest.openlupPlatformRange).toBe("^1.17.0");
    expect(manifest.testedAgainstPlatformVersion).toBe("1.17.0");

    const invalidResult = validateRecipeManifest({
      ...manifest,
      egressOrigins: ["http://insecure.example.com"],
      unknownTopLevelKey: true,
    });
    expect(invalidResult.ok).toBe(false);
    expect(invalidResult.errors.length).toBeGreaterThanOrEqual(2);

    expect(manifest.staticCapabilities).toEqual(projectKlarnaStaticCapabilities());

    const files = manifest.files as { allFiles: string[] };
    for (const relPath of files.allFiles) {
      expect(existsSync(path.join(RECIPE_DIR, relPath)), `missing declared recipe file: ${relPath}`).toBe(true);
    }
    expect([...files.allFiles].sort()).toEqual(listRecipeFilesOnDisk(RECIPE_DIR));
  });

  it("enforces cold-import zero-I/O, regional HTTPS origins, Basic Auth, Retry-After cooldown, and error redaction", async () => {
    const fetchSpy = vi.fn(async () => {
      throw new Error("should not be called");
    });

    const euLiveClient = createKlarnaHttpClient({
      mode: "live",
      region: "EU",
      credentials: { username: KLARNA_TEST_CANARIES.username, password: KLARNA_TEST_CANARIES.password },
      fetchImpl: fetchSpy as unknown as typeof fetch,
    });
    expect(euLiveClient.origin).toBe(KLARNA_API_ORIGINS.live.EU);

    const naTestClient = createKlarnaHttpClient({
      mode: "test",
      region: "NA",
      credentials: () => ({ username: "", password: "" }),
      fetchImpl: fetchSpy as unknown as typeof fetch,
    });
    expect(naTestClient.origin).toBe(KLARNA_API_ORIGINS.test.NA);

    const lazyAdapter = createKlarnaPaymentAdapter({
      client: naTestClient,
      mode: "test",
      supportedCurrencies: ["USD"],
    });
    expect(fetchSpy).not.toHaveBeenCalled();

    const missingCreds = await lazyAdapter.attemptPort.execute({
      attemptRef: "att-kl-1",
      intentRef: "int-kl-1",
      fingerprint: "fp-kl-1",
      providerIdempotencyKey: "idem-kl-1",
      money: { amountMinor: 2500, currency: "USD" },
      mode: "test",
      purpose: "initial",
    });
    expect(missingCreds.dispatch).toMatchObject({
      kind: "notDispatched",
      evidence: { exact: true, phase: "before-dispatch" },
    });
    expect(missingCreds.diagnostics.diagnosticCode).toBe("KLARNA_CREDENTIALS_MISSING");
    expect(fetchSpy).not.toHaveBeenCalled();

    expect(() => assertSafeKlarnaId("../evil")).toThrow(KlarnaTransportError);

    // Real REST HTTP call for recurring unattended customer-token order + Retry-After cooldown.
    let nowMs = 1_700_000_000_000;
    let callCount = 0;
    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
    const liveFetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      callCount += 1;
      calls.push({ url: String(url), init });
      if (callCount === 2) {
        return new Response("rate limited", {
          status: 429,
          headers: { "retry-after": "20" },
        });
      }
      return new Response(
        JSON.stringify({
          order_id: "kl_ord_rec_01",
          fraud_status: "ACCEPTED",
          authorized_payment_method: { type: "pay_later" },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const wiredAdapter = createKlarnaPaymentAdapter({
      client: createKlarnaHttpClient({
        mode: "test",
        region: "NA",
        credentials: {
          username: KLARNA_TEST_CANARIES.username,
          password: KLARNA_TEST_CANARIES.password,
        },
        fetchImpl: liveFetch as unknown as typeof fetch,
        clock: () => nowMs,
      }),
      mode: "test",
      supportedCurrencies: ["USD"],
    });

    const recExec = await wiredAdapter.attemptPort.execute({
      attemptRef: "att-kl-rec-1",
      intentRef: "int-kl-rec-1",
      fingerprint: "fp-kl-rec-1",
      providerIdempotencyKey: "idem-kl-rec-1",
      money: { amountMinor: 1999, currency: "USD" },
      mode: "test",
      purpose: "renewal-unattended",
      orderMode: "subscription_cycle",
      customerRef: "kl_cust_01",
      storedMethod: { reference: "kl_tok_01", mandate: {} },
      payer: { email: KLARNA_TEST_CANARIES.payerEmail, name: KLARNA_TEST_CANARIES.payerName },
    });

    const expectedBasic = `Basic ${Buffer.from(
      `${KLARNA_TEST_CANARIES.username}:${KLARNA_TEST_CANARIES.password}`,
      "utf8",
    ).toString("base64")}`;

    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(`${KLARNA_API_ORIGINS.test.NA}/customer-token/v1/tokens/kl_tok_01/order`);
    expect(calls[0]!.init?.redirect).toBe("error");
    const sentHeaders = new Headers(calls[0]!.init?.headers);
    expect(sentHeaders.get("authorization")).toBe(expectedBasic);
    expect(sentHeaders.get("klarna-idempotency-key")).toBe("idem-kl-rec-1");
    expect(recExec.dispatch).toEqual({
      kind: "dispatched",
      providerPaymentRef: "kl_ord_rec_01",
    });
    assertNoCanaryLeak(recExec);

    // Trigger 429 cooldown
    const rateLimited = await wiredAdapter.attemptPort.execute({
      attemptRef: "att-kl-rec-2",
      intentRef: "int-kl-rec-2",
      fingerprint: "fp-kl-rec-2",
      providerIdempotencyKey: "idem-kl-rec-2",
      money: { amountMinor: 1999, currency: "USD" },
      mode: "test",
      purpose: "renewal-unattended",
      orderMode: "subscription_cycle",
      customerRef: "kl_cust_01",
      storedMethod: { reference: "kl_tok_01", mandate: {} },
    });
    expect(rateLimited.diagnostics.diagnosticCode).toBe("KLARNA_HTTP_429");
    expect(callCount).toBe(2);

    // Subsequent call during cooldown short-circuits before dispatch with zero I/O
    const cooledDown = await wiredAdapter.attemptPort.execute({
      attemptRef: "att-kl-rec-3",
      intentRef: "int-kl-rec-3",
      fingerprint: "fp-kl-rec-3",
      providerIdempotencyKey: "idem-kl-rec-3",
      money: { amountMinor: 1999, currency: "USD" },
      mode: "test",
      purpose: "renewal-unattended",
      orderMode: "subscription_cycle",
      customerRef: "kl_cust_01",
      storedMethod: { reference: "kl_tok_01", mandate: {} },
    });
    expect(cooledDown.dispatch).toMatchObject({ kind: "notDispatched" });
    expect(callCount).toBe(2);

    nowMs += 21_000;
  });

  it("enforces readback-authoritative webhook guards: zero-I/O malformed, confused-deputy, and reusableMethod gating", async () => {
    let getCalls = 0;
    let nextOrder: Record<string, unknown> | null = null;

    const adapter = createKlarnaPaymentAdapter({
      client: {
        async createSession() {
          throw new Error("unused");
        },
        async createCustomerTokenOrder() {
          throw new Error("unused");
        },
        async getOrder() {
          getCalls += 1;
          return nextOrder as never;
        },
        async cancelOrder() {
          throw new Error("unused");
        },
        async captureOrder() {
          throw new Error("unused");
        },
        async refundOrder() {
          throw new Error("unused");
        },
      },
      mode: "test",
      supportedCurrencies: ["EUR", "USD"],
    });

    // Zero-I/O malformed bodies
    for (const rawBody of [
      new Uint8Array(0),
      new TextEncoder().encode("foo=bar"),
      new TextEncoder().encode("order_id=a&order_id=b"),
      new TextEncoder().encode("order_id=../evil"),
    ]) {
      const res = await adapter.verifyPort.verifyAndNormalize({
        rawBody,
        headers: {},
        receivedAt: KLARNA_TEST_OCCURRED_AT,
      });
      expect(res).toEqual({ kind: "refusal", reason: "malformed" });
    }
    expect(getCalls).toBe(0);

    // Confused deputy: webhook asks for kl_ord_1, readback returns kl_ord_other -> signature refusal
    nextOrder = {
      order_id: "kl_ord_other",
      status: "CAPTURED",
      fraud_status: "ACCEPTED",
      order_amount: 2500,
      purchase_currency: "EUR",
      last_modified_at: KLARNA_TEST_OCCURRED_AT,
    };
    expect(
      await adapter.verifyPort.verifyAndNormalize(buildKlarnaWebhookInput("kl_ord_1")),
    ).toEqual({ kind: "refusal", reason: "signature" });

    // Captured order with customer_token attaches reusableMethod
    nextOrder = {
      order_id: "kl_ord_tok_1",
      status: "CAPTURED",
      fraud_status: "ACCEPTED",
      order_amount: 2500,
      purchase_currency: "EUR",
      customer_token: "kl_ctok_99",
      initial_payment_method: { type: "direct_bank_transfer" },
      last_modified_at: KLARNA_TEST_OCCURRED_AT,
    };
    const ev = await adapter.verifyPort.verifyAndNormalize(buildKlarnaWebhookInput("kl_ord_tok_1"));
    expect(ev.kind).toBe("money");
    if (ev.kind !== "money") throw new Error("expected money");
    expect(ev.reusableMethod).toEqual({
      providerCustomerRef: "kl_ctok_99",
      providerMethodRef: "kl_ctok_99",
      providerMandateRef: "kl_ctok_99",
      methodKind: "bank-redirect",
      status: "active",
    });

    // Targeted refund_id notification emits event-delta; unknown refund_id refuses as signature.
    nextOrder = {
      order_id: "kl_ord_multi_ref",
      status: "CAPTURED",
      fraud_status: "ACCEPTED",
      order_amount: 5000,
      purchase_currency: "EUR",
      refunds: [
        { refund_id: "kl_rf_a", refunded_amount: 1000, created_at: KLARNA_TEST_OCCURRED_AT },
        { refund_id: "kl_rf_b", refunded_amount: 1500, created_at: KLARNA_TEST_OCCURRED_AT },
      ],
      last_modified_at: KLARNA_TEST_OCCURRED_AT,
    };
    const targetedDelta = await adapter.verifyPort.verifyAndNormalize({
      rawBody: new TextEncoder().encode(
        JSON.stringify({ order_id: "kl_ord_multi_ref", refund_id: "kl_rf_b" }),
      ),
      headers: { "content-type": "application/json" },
      receivedAt: KLARNA_TEST_OCCURRED_AT,
    });
    expect(targetedDelta.kind).toBe("money");
    if (targetedDelta.kind !== "money") throw new Error("expected money");
    expect(targetedDelta.outcome).toBe("refunded");
    expect(targetedDelta.refund).toEqual({
      kind: "event-delta",
      operationId: "kl_rf_b",
      originalPaymentMoney: { amountMinor: 5000, currency: "EUR" },
      refundedMoney: { amountMinor: 1500, currency: "EUR" },
    });

    expect(
      await adapter.verifyPort.verifyAndNormalize({
        rawBody: new TextEncoder().encode("order_id=kl_ord_multi_ref&refund_id=kl_rf_unknown"),
        headers: { "content-type": "application/x-www-form-urlencoded" },
        receivedAt: KLARNA_TEST_OCCURRED_AT,
      }),
    ).toEqual({ kind: "refusal", reason: "signature" });

    // Multi-refund snapshot without refund_id falls back to cumulative-snapshot.
    const multiSnapshot = await adapter.verifyPort.verifyAndNormalize(
      buildKlarnaWebhookInput("kl_ord_multi_ref"),
    );
    expect(multiSnapshot.kind).toBe("money");
    if (multiSnapshot.kind !== "money") throw new Error("expected money");
    expect(multiSnapshot.refund).toEqual({
      kind: "cumulative-snapshot",
      operationId: "klarna:refund:kl_ord_multi_ref:2500",
      originalPaymentMoney: { amountMinor: 5000, currency: "EUR" },
      refundedMoney: { amountMinor: 2500, currency: "EUR" },
    });
  });

  it("executes REST captureOrder and refundOrder with Klarna-Idempotency-Key and zero-I/O pre-dispatch refusals", async () => {
    const calls: Array<{ url: string; method: string; headers: Headers; body: Record<string, unknown> }> = [];
    const liveFetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const urlStr = String(url);
      const headers = new Headers(init?.headers);
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      calls.push({ url: urlStr, method: init?.method ?? "GET", headers, body });

      if (urlStr.endsWith("/captures")) {
        return new Response("", {
          status: 201,
          headers: { "capture-id": "kl_cap_http_01" },
        });
      }
      if (urlStr.endsWith("/refunds")) {
        return new Response("", {
          status: 201,
          headers: { "refund-id": "kl_rf_http_01" },
        });
      }
      throw new Error(`Unexpected URL: ${urlStr}`);
    });

    const adapter = createKlarnaPaymentAdapter({
      client: createKlarnaHttpClient({
        mode: "test",
        region: "EU",
        credentials: {
          username: KLARNA_TEST_CANARIES.username,
          password: KLARNA_TEST_CANARIES.password,
        },
        fetchImpl: liveFetch as unknown as typeof fetch,
      }),
      mode: "test",
      supportedCurrencies: ["EUR"],
    });

    // 1. captureAuthorization via POST /ordermanagement/v1/orders/{order_id}/captures
    const captureRes = await adapter.captureAuthorization!({
      providerAuthorizationRef: "kl_ord_auth_01",
      providerIdempotencyKey: "idem-kl-cap-1",
      money: { amountMinor: 4250, currency: "EUR" },
      authorizedMoney: { amountMinor: 4250, currency: "EUR" },
      finalCapture: true,
    });
    expect(captureRes).toMatchObject({
      kind: "captured",
      providerCaptureRef: "kl_cap_http_01",
      status: "succeeded",
      money: { amountMinor: 4250, currency: "EUR" },
    });
    expect(calls[0]!.url).toBe(`${KLARNA_API_ORIGINS.test.EU}/ordermanagement/v1/orders/kl_ord_auth_01/captures`);
    expect(calls[0]!.headers.get("klarna-idempotency-key")).toBe("idem-kl-cap-1");
    expect(calls[0]!.body.captured_amount).toBe(4250);

    // 2. createRefund via POST /ordermanagement/v1/orders/{order_id}/refunds
    const refundRes = await adapter.createRefund!({
      providerPaymentRef: "kl_ord_auth_01",
      providerIdempotencyKey: "idem-kl-ref-1",
      money: { amountMinor: 1250, currency: "EUR" },
      reason: "partial_return",
    });
    expect(refundRes).toMatchObject({
      kind: "accepted",
      providerRefundRef: "kl_rf_http_01",
      status: "pending",
      money: { amountMinor: 1250, currency: "EUR" },
    });
    expect(calls[1]!.url).toBe(`${KLARNA_API_ORIGINS.test.EU}/ordermanagement/v1/orders/kl_ord_auth_01/refunds`);
    expect(calls[1]!.headers.get("klarna-idempotency-key")).toBe("idem-kl-ref-1");
    expect(calls[1]!.body.refunded_amount).toBe(1250);

    // 3. Zero-I/O refusal when capture exceeds authorizedMoney
    const callsBefore = calls.length;
    const exceeded = await adapter.captureAuthorization!({
      providerAuthorizationRef: "kl_ord_auth_01",
      providerIdempotencyKey: "idem-kl-cap-over",
      money: { amountMinor: 4251, currency: "EUR" },
      authorizedMoney: { amountMinor: 4250, currency: "EUR" },
    });
    expect(exceeded.kind).toBe("refused");
    expect(calls.length).toBe(callsBefore);
    assertNoCanaryLeak({ captureRes, refundRes, exceeded });
  });

  it("rejects planted-defect negative controls in runPaymentAdapterConformance", async () => {
    const fixture = createKlarnaSafetyFixture();
    const brokenSubjects = fixture.subjects.map((subject) => {
      const { createRefund: _removed, ...adapter } = subject.adapter;
      return { ...subject, adapter };
    });
    await expect(runPaymentAdapterConformance(brokenSubjects)).rejects.toThrow(
      "payment_adapter_conformance:refundCreate method present",
    );
  });
});
