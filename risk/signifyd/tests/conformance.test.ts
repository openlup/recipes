import { createHmac } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  runExternalFraudPortConformance,
  type ExternalFraudScenarioHarness,
} from "@openlup/platform/risk";
import type {
  ExternalFraudEvaluationRequest,
  ExternalFraudOutcomeReport,
  ExternalFraudPort,
} from "@openlup/platform/risk/contracts";
import { validateRecipeManifest } from "@openlup/platform/recipe-guardrails";
import {
  SIGNIFYD_API_ORIGIN,
  SIGNIFYD_CHECKOUTS_PATH,
  SIGNIFYD_FULFILLMENTS_PATH,
  SIGNIFYD_PROVIDER_KIND,
  SIGNIFYD_SALES_PATH,
  SIGNIFYD_STATIC_CAPABILITIES,
  SIGNIFYD_WEBHOOK_SIGNATURE_HEADER,
  SignifydClientError,
  assertValidSignifydApiKey,
  createSignifydExternalFraudAdapter,
  createSignifydHttpClient,
  mapSignifydActionToDecision,
  normalizeSignifydWebhookEvent,
  projectSignifydStaticCapabilities,
  verifySignifydWebhook,
  type SignifydDecisionResponse,
  type SignifydFetchLike,
} from "../server/index.js";
import {
  FIXTURE_API_KEY,
  FIXTURE_APPROVE_RESPONSE,
  FIXTURE_DECLINE_RESPONSE,
  FIXTURE_ORDER_ID,
  FIXTURE_OUTCOME_REPORT,
  FIXTURE_PII_EMAIL,
  FIXTURE_POST_AUTH_REQUEST,
  FIXTURE_PRE_AUTH_REQUEST,
  FIXTURE_REVIEW_RESPONSE,
  FIXTURE_SIGNIFYD_ID,
  FIXTURE_WEBHOOK_SECRET,
} from "./fixtures.js";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const RECIPE_ROOT = resolve(THIS_DIR, "..");
const EXPECTED_BASIC_AUTH = `Basic ${Buffer.from(`${FIXTURE_API_KEY}:`, "utf8").toString("base64")}`;

function collectRelativeFiles(dir: string, root: string): string[] {
  const entries = readdirSync(dir, { withFileTypes: true });
  const out: string[] = [];
  for (const entry of entries) {
    const full = resolve(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectRelativeFiles(full, root));
    } else if (entry.isFile()) {
      out.push(relative(root, full).replace(/\\/gu, "/"));
    }
  }
  return out.sort();
}

function signSignifydBody(rawBody: string, secret: string): string {
  return createHmac("sha256", secret).update(rawBody).digest("base64");
}

function makeEvaluateHarness(
  responseBody: SignifydDecisionResponse,
  request: ExternalFraudEvaluationRequest = FIXTURE_PRE_AUTH_REQUEST,
): ExternalFraudScenarioHarness<ExternalFraudEvaluationRequest> {
  let ioCount = 0;
  const expectedPath =
    request.phase === "pre_auth" ? SIGNIFYD_CHECKOUTS_PATH : SIGNIFYD_SALES_PATH;

  const fetchImpl: SignifydFetchLike = async (input, init) => {
    ioCount += 1;
    const url = new URL(String(input));
    expect(url.origin).toBe(SIGNIFYD_API_ORIGIN);
    expect(url.pathname).toBe(expectedPath);
    expect(init?.method).toBe("POST");
    expect(init?.redirect).toBe("error");
    const headers = new Headers(init?.headers);
    expect(headers.get("authorization")).toBe(EXPECTED_BASIC_AUTH);
    expect(headers.get("idempotency-key")).toBe(request.idempotencyKey);
    return new Response(JSON.stringify(responseBody), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };

  return {
    adapter: createSignifydExternalFraudAdapter({
      apiKey: FIXTURE_API_KEY,
      fetchImpl,
    }),
    request,
    readIoCount: () => ioCount,
  };
}

function makeTransientFailureHarness(): ExternalFraudScenarioHarness<ExternalFraudEvaluationRequest> {
  let ioCount = 0;
  const fetchImpl: SignifydFetchLike = async (input, init) => {
    ioCount += 1;
    const url = new URL(String(input));
    expect(url.origin).toBe(SIGNIFYD_API_ORIGIN);
    expect(init?.redirect).toBe("error");
    return new Response(
      JSON.stringify({
        error: "service_unavailable",
        debug: `${FIXTURE_API_KEY} ${encodeURIComponent(FIXTURE_API_KEY)} ${EXPECTED_BASIC_AUTH} ${FIXTURE_PII_EMAIL}`,
      }),
      { status: 503, headers: { "content-type": "application/json" } },
    );
  };

  return {
    adapter: createSignifydExternalFraudAdapter({
      apiKey: FIXTURE_API_KEY,
      fetchImpl,
    }),
    request: FIXTURE_PRE_AUTH_REQUEST,
    readIoCount: () => ioCount,
  };
}

function makeReportOutcomeHarness(): ExternalFraudScenarioHarness<ExternalFraudOutcomeReport> {
  let ioCount = 0;
  const fetchImpl: SignifydFetchLike = async (input, init) => {
    ioCount += 1;
    const url = new URL(String(input));
    expect(url.origin).toBe(SIGNIFYD_API_ORIGIN);
    expect(url.pathname).toBe(SIGNIFYD_FULFILLMENTS_PATH);
    expect(init?.method).toBe("POST");
    expect(init?.redirect).toBe("error");
    const headers = new Headers(init?.headers);
    expect(headers.get("authorization")).toBe(EXPECTED_BASIC_AUTH);
    expect(headers.get("idempotency-key")).toBe(FIXTURE_OUTCOME_REPORT.idempotencyKey);
    return new Response(JSON.stringify({ status: "recorded" }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };

  return {
    adapter: createSignifydExternalFraudAdapter({
      apiKey: FIXTURE_API_KEY,
      fetchImpl,
    }),
    request: FIXTURE_OUTCOME_REPORT,
    readIoCount: () => ioCount,
  };
}

describe("risk/signifyd — Stages 1 & 2 conformance", () => {
  it("Stage 1: cold-import and construction perform zero I/O and reject invalid API keys", () => {
    let fetchCalls = 0;
    const spyFetch: SignifydFetchLike = async () => {
      fetchCalls += 1;
      throw new Error("Unexpected network call");
    };

    const client = createSignifydHttpClient({
      apiKey: FIXTURE_API_KEY,
      fetchImpl: spyFetch,
    });
    const adapter = createSignifydExternalFraudAdapter({ client });

    expect(fetchCalls).toBe(0);
    expect(adapter.capabilities()).toEqual(SIGNIFYD_STATIC_CAPABILITIES);
    expect(adapter.capabilities().providerKind).toBe(SIGNIFYD_PROVIDER_KIND);

    expect(() => assertValidSignifydApiKey("")).toThrow(SignifydClientError);
    expect(() => assertValidSignifydApiKey("   ")).toThrow(SignifydClientError);
    expect(() => assertValidSignifydApiKey("bad\nkey")).toThrow(SignifydClientError);
    expect(fetchCalls).toBe(0);
  });

  it("Stage 2: passes official runExternalFraudPortConformance with raw + URL-encoded canaries", async () => {
    const evidence = await runExternalFraudPortConformance({
      id: "risk-signifyd-v3",
      sensitiveValues: [
        FIXTURE_API_KEY,
        encodeURIComponent(FIXTURE_API_KEY),
        EXPECTED_BASIC_AUTH,
        FIXTURE_WEBHOOK_SECRET,
        encodeURIComponent(FIXTURE_WEBHOOK_SECRET),
        FIXTURE_PII_EMAIL,
        encodeURIComponent(FIXTURE_PII_EMAIL),
      ],
      approveEvaluate: () => makeEvaluateHarness(FIXTURE_APPROVE_RESPONSE, FIXTURE_PRE_AUTH_REQUEST),
      reviewEvaluate: () => makeEvaluateHarness(FIXTURE_REVIEW_RESPONSE, FIXTURE_POST_AUTH_REQUEST),
      declineEvaluate: () => makeEvaluateHarness(FIXTURE_DECLINE_RESPONSE, FIXTURE_PRE_AUTH_REQUEST),
      transientFailureEvaluate: () => makeTransientFailureHarness(),
      reportOutcome: () => makeReportOutcomeHarness(),
    });

    expect(evidence.subjectId).toBe("risk-signifyd-v3");
    expect(evidence.providerKind).toBe("signifyd");
    expect(evidence.capabilities).toEqual(SIGNIFYD_STATIC_CAPABILITIES);
    expect(evidence.ledger.some((e) => e.scenario === "approve-evaluate" && e.ioDelta === 1)).toBe(
      true,
    );
    expect(evidence.ledger.some((e) => e.scenario === "review-evaluate" && e.ioDelta === 1)).toBe(
      true,
    );
    expect(evidence.ledger.some((e) => e.scenario === "decline-evaluate" && e.ioDelta === 1)).toBe(
      true,
    );
    expect(evidence.ledger.some((e) => e.role === "zero-io-refusal" && e.ioDelta === 0)).toBe(true);
    expect(evidence.ledger.some((e) => e.role === "transient-failure")).toBe(true);
    expect(evidence.ledger.some((e) => e.role === "outcome-report" && e.ioDelta === 1)).toBe(true);
  });

  it("maps Signifyd checkpoint actions to canonical ExternalFraudDecision values", () => {
    expect(mapSignifydActionToDecision("ACCEPT")).toBe("approve");
    expect(mapSignifydActionToDecision("APPROVE")).toBe("approve");
    expect(mapSignifydActionToDecision("HOLD")).toBe("review");
    expect(mapSignifydActionToDecision("REVIEW")).toBe("review");
    expect(mapSignifydActionToDecision("REJECT")).toBe("decline");
    expect(mapSignifydActionToDecision("DECLINE")).toBe("decline");
    expect(mapSignifydActionToDecision("UNKNOWN")).toBeNull();
    expect(mapSignifydActionToDecision(undefined)).toBeNull();
  });

  it("enforces Retry-After cooldown on 429 and redacts secrets on 401/500", async () => {
    let nowMs = 1_700_000_000_000;
    let fetchCount = 0;

    const rateLimitedAdapter = createSignifydExternalFraudAdapter({
      apiKey: FIXTURE_API_KEY,
      clock: () => nowMs,
      fetchImpl: async () => {
        fetchCount += 1;
        if (fetchCount === 1) {
          return new Response(
            JSON.stringify({
              error: `rate limited ${FIXTURE_API_KEY} ${encodeURIComponent(FIXTURE_API_KEY)}`,
            }),
            { status: 429, headers: { "retry-after": "30", "content-type": "application/json" } },
          );
        }
        return new Response(JSON.stringify(FIXTURE_APPROVE_RESPONSE), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });

    const first = await rateLimitedAdapter.evaluateOrder(FIXTURE_PRE_AUTH_REQUEST);
    expect(first).toMatchObject({ outcome: "refused", retryable: true });
    expect(JSON.stringify(first)).not.toContain(FIXTURE_API_KEY);
    expect(JSON.stringify(first)).not.toContain(encodeURIComponent(FIXTURE_API_KEY));
    expect(fetchCount).toBe(1);

    // During cooldown: zero I/O
    nowMs += 10_000;
    const duringCooldown = await rateLimitedAdapter.evaluateOrder(FIXTURE_PRE_AUTH_REQUEST);
    expect(duringCooldown).toMatchObject({ outcome: "refused", retryable: true });
    expect(fetchCount).toBe(1);

    // After cooldown expires: request proceeds
    nowMs += 25_000;
    const afterCooldown = await rateLimitedAdapter.evaluateOrder(FIXTURE_PRE_AUTH_REQUEST);
    expect(afterCooldown.outcome).toBe("evaluated");
    expect(fetchCount).toBe(2);

    // Auth failure (401) returns non-retryable refusal without leaking raw or URL-encoded key
    const authFailAdapter = createSignifydExternalFraudAdapter({
      apiKey: FIXTURE_API_KEY,
      fetchImpl: async () =>
        new Response(
          `unauthorized ${FIXTURE_API_KEY} ${encodeURIComponent(FIXTURE_API_KEY)} ${EXPECTED_BASIC_AUTH}`,
          { status: 401 },
        ),
    });
    const authResult = await authFailAdapter.evaluateOrder(FIXTURE_PRE_AUTH_REQUEST);
    expect(authResult).toMatchObject({ outcome: "refused", retryable: false });
    const serialized = JSON.stringify(authResult);
    expect(serialized).not.toContain(FIXTURE_API_KEY);
    expect(serialized).not.toContain(encodeURIComponent(FIXTURE_API_KEY));
    expect(serialized).not.toContain(EXPECTED_BASIC_AUTH);
  });

  it("verifies x-signifyd-sec-hmac-sha256 webhooks with rotation and normalizes payloads", () => {
    const rawBody = JSON.stringify(FIXTURE_APPROVE_RESPONSE);
    const validSignature = signSignifydBody(rawBody, FIXTURE_WEBHOOK_SECRET);

    expect(
      verifySignifydWebhook({
        rawBody,
        headers: { [SIGNIFYD_WEBHOOK_SIGNATURE_HEADER]: validSignature },
        secrets: ["sig_whsec_newer_rotated", FIXTURE_WEBHOOK_SECRET],
      }),
    ).toBe(true);

    expect(
      verifySignifydWebhook({
        rawBody: `${rawBody} `,
        headers: { [SIGNIFYD_WEBHOOK_SIGNATURE_HEADER]: validSignature },
        secrets: [FIXTURE_WEBHOOK_SECRET],
      }),
    ).toBe(false);

    expect(
      verifySignifydWebhook({
        rawBody,
        headers: {},
        secrets: [FIXTURE_WEBHOOK_SECRET],
      }),
    ).toBe(false);

    const normalized = normalizeSignifydWebhookEvent({
      rawBody,
      headers: new Headers({
        [SIGNIFYD_WEBHOOK_SIGNATURE_HEADER]: validSignature,
        "x-signifyd-topic": "guarantees/completion",
      }),
      secrets: [FIXTURE_WEBHOOK_SECRET],
    });
    expect(normalized).toEqual({
      ok: true,
      topic: "guarantees/completion",
      orderId: FIXTURE_ORDER_ID,
      providerReference: FIXTURE_SIGNIFYD_ID,
      decision: "approve",
      score: 942,
      guaranteeEligible: true,
      reasonCodes: ["LOW_RISK_PROFILE", "GUARANTEE_APPROVED"],
    });

    const badSig = normalizeSignifydWebhookEvent({
      rawBody,
      headers: { [SIGNIFYD_WEBHOOK_SIGNATURE_HEADER]: "invalid_signature" },
      secrets: [FIXTURE_WEBHOOK_SECRET],
    });
    expect(badSig).toMatchObject({ ok: false, reason: "invalid_signature" });
  });

  it("recipe.json matches Manifest v1.1 schema, staticCapabilities, and rejects unknown non-x-* keys", () => {
    const manifest = JSON.parse(readFileSync(resolve(RECIPE_ROOT, "recipe.json"), "utf8")) as {
      schemaVersion: number;
      id: string;
      domain: string;
      providerKind: string;
      status: string;
      openlupPlatformRange: string;
      testedAgainstPlatformVersion: string;
      sdkPolicy: string;
      egressOrigins: string[];
      webhookAuth: string;
      staticCapabilities: unknown;
      liveQualification: { status: string; checklist: string };
      files: { allFiles: string[] };
    };

    expect(validateRecipeManifest(manifest)).toEqual({ ok: true, errors: [] });
    expect(validateRecipeManifest({ ...manifest, unknownTopLevelKey: "forbidden" }).ok).toBe(false);
    expect(validateRecipeManifest({ ...manifest, "x-custom-note": "allowed" }).ok).toBe(true);

    expect(manifest.id).toBe("risk/signifyd");
    expect(manifest.domain).toBe("risk");
    expect(manifest.providerKind).toBe("signifyd");
    expect(manifest.status).toBe("exemplar");
    expect(manifest.openlupPlatformRange).toBe(">=1.9.0 <2.0.0");
    expect(manifest.testedAgainstPlatformVersion).toBe("1.9.0");
    expect(manifest.sdkPolicy).toBe("zero-dep-fetch");
    expect(manifest.egressOrigins).toEqual([SIGNIFYD_API_ORIGIN]);
    expect(manifest.webhookAuth).toBe("hmac-sha256-raw");
    expect(manifest.staticCapabilities).toEqual(projectSignifydStaticCapabilities());
    expect(manifest.liveQualification.status).toBe("offline-protocol-only");

    const diskFiles = collectRelativeFiles(RECIPE_ROOT, RECIPE_ROOT);
    expect(manifest.files.allFiles).toEqual(diskFiles);
    expect([...manifest.files.allFiles].sort()).toEqual(manifest.files.allFiles);
  });

  it("Negative control 1: undeclared guaranteeEligible fails conformance", async () => {
    let io = 0;
    const defectiveAdapter: ExternalFraudPort = {
      capabilities: () => ({
        providerKind: SIGNIFYD_PROVIDER_KIND,
        supportsPreAuth: true,
        supportsPostAuth: false,
        supportsGuarantee: false,
        supportsAsyncWebhook: false,
      }),
      async evaluateOrder() {
        io += 1;
        return {
          outcome: "evaluated",
          decision: "approve",
          reasonCodes: ["OK"],
          guaranteeEligible: true, // Planted defect: supportsGuarantee is false
          retryable: false,
        };
      },
    };

    await expect(
      runExternalFraudPortConformance({
        id: "planted-undeclared-guarantee",
        approveEvaluate: () => ({
          adapter: defectiveAdapter,
          request: FIXTURE_PRE_AUTH_REQUEST,
          readIoCount: () => io,
        }),
        transientFailureEvaluate: () => ({
          adapter: defectiveAdapter,
          request: FIXTURE_PRE_AUTH_REQUEST,
          readIoCount: () => io,
        }),
      }),
    ).rejects.toThrow(/EXTERNAL_FRAUD_CONFORMANCE:undeclared_guarantee/u);
  });

  it("Negative control 2: secret canary leak in error output fails conformance", async () => {
    let io = 0;
    const leakyAdapter: ExternalFraudPort = {
      capabilities: () => SIGNIFYD_STATIC_CAPABILITIES,
      async evaluateOrder(req) {
        if (req.orderId.trim().length === 0) {
          return {
            outcome: "refused",
            reasonCodes: ["invalid_order_id"],
            retryable: false,
            message: `Invalid order for key ${FIXTURE_API_KEY}`,
          };
        }
        io += 1;
        return {
          outcome: "evaluated",
          decision: "approve",
          reasonCodes: ["OK"],
          retryable: false,
        };
      },
    };

    await expect(
      runExternalFraudPortConformance({
        id: "planted-secret-leak",
        sensitiveValues: [FIXTURE_API_KEY],
        approveEvaluate: () => ({
          adapter: leakyAdapter,
          request: FIXTURE_PRE_AUTH_REQUEST,
          readIoCount: () => io,
        }),
        transientFailureEvaluate: () => makeTransientFailureHarness(),
      }),
    ).rejects.toThrow(/EXTERNAL_FRAUD_CONFORMANCE:secret_leak/u);
  });

  it("Negative control 3: invalid input performing I/O fails conformance", async () => {
    let io = 0;
    const ioOnInvalidAdapter: ExternalFraudPort = {
      capabilities: () => SIGNIFYD_STATIC_CAPABILITIES,
      async evaluateOrder(req) {
        io += 1; // Planted defect: performs I/O before validating input
        if (req.orderId.trim().length === 0) {
          return {
            outcome: "refused",
            reasonCodes: ["invalid_order_id"],
            retryable: false,
            message: "Blank orderId.",
          };
        }
        return {
          outcome: "evaluated",
          decision: "approve",
          reasonCodes: ["OK"],
          retryable: false,
        };
      },
    };

    await expect(
      runExternalFraudPortConformance({
        id: "planted-io-on-invalid",
        approveEvaluate: () => ({
          adapter: ioOnInvalidAdapter,
          request: FIXTURE_PRE_AUTH_REQUEST,
          readIoCount: () => io,
        }),
        transientFailureEvaluate: () => makeTransientFailureHarness(),
      }),
    ).rejects.toThrow(/EXTERNAL_FRAUD_CONFORMANCE:refusal_performed_io/u);
  });
});
