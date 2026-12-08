import { createHmac } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  runDisputeAutomationPortConformance,
  type DisputeAutomationScenarioHarness,
} from "@openlup/platform/risk";
import type {
  DisputeAutomationPort,
  DisputeStatusRequest,
  DisputeSubmissionRequest,
} from "@openlup/platform/risk/contracts";
import { validateRecipeManifest } from "@openlup/platform/recipe-guardrails";
import {
  CHARGEFLOW_API_ORIGIN,
  CHARGEFLOW_DISPUTES_PATH,
  CHARGEFLOW_PROVIDER_KIND,
  CHARGEFLOW_STATIC_CAPABILITIES,
  CHARGEFLOW_WEBHOOK_SIGNATURE_HEADER,
  ChargeflowClientError,
  assertValidChargeflowApiKey,
  createChargeflowDisputeAutomationAdapter,
  createChargeflowHttpClient,
  mapChargeflowStatusToDisputeStatus,
  normalizeChargeflowWebhookEvent,
  projectChargeflowStaticCapabilities,
  verifyChargeflowWebhook,
  type ChargeflowFetchLike,
} from "../server/index.js";
import {
  FIXTURE_API_KEY,
  FIXTURE_DISPUTE_REFERENCE,
  FIXTURE_PII_EMAIL,
  FIXTURE_SUBMIT_REQUEST,
  FIXTURE_SUBMITTED_RECORD,
  FIXTURE_WEBHOOK_SECRET,
  FIXTURE_WON_RECORD,
} from "./fixtures.js";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const RECIPE_ROOT = resolve(THIS_DIR, "..");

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

function signChargeflowBody(rawBody: string, secret: string): string {
  return createHmac("sha256", secret).update(rawBody).digest("hex");
}

function makeValidSubmitHarness(): DisputeAutomationScenarioHarness<DisputeSubmissionRequest> {
  let ioCount = 0;
  let submittedOnce = false;

  const fetchImpl: ChargeflowFetchLike = async (input, init) => {
    ioCount += 1;
    const url = new URL(String(input));
    expect(url.origin).toBe(CHARGEFLOW_API_ORIGIN);
    expect(init?.redirect).toBe("error");
    const headers = new Headers(init?.headers);
    expect(headers.get("x-api-key")).toBe(FIXTURE_API_KEY);

    if (init?.method === "POST" && url.pathname === CHARGEFLOW_DISPUTES_PATH) {
      expect(headers.get("idempotency-key")).toBe(FIXTURE_SUBMIT_REQUEST.idempotencyKey);
      if (!submittedOnce) {
        submittedOnce = true;
        return new Response(JSON.stringify({ data: FIXTURE_SUBMITTED_RECORD }), {
          status: 201,
          headers: { "content-type": "application/json" },
        });
      }
      // Second duplicate POST simulates 409 conflict, triggering idempotent readback
      return new Response(
        JSON.stringify({ error: "dispute_already_exists", message: `Conflict ${FIXTURE_API_KEY}` }),
        { status: 409, headers: { "content-type": "application/json" } },
      );
    }

    if (
      init?.method === "GET" &&
      url.pathname === CHARGEFLOW_DISPUTES_PATH &&
      url.searchParams.get("payment_dispute_id") === FIXTURE_SUBMIT_REQUEST.paymentDisputeId
    ) {
      return new Response(JSON.stringify({ data: { disputes: [FIXTURE_SUBMITTED_RECORD] } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }

    if (
      init?.method === "GET" &&
      url.pathname === `${CHARGEFLOW_DISPUTES_PATH}/${FIXTURE_DISPUTE_REFERENCE}`
    ) {
      return new Response(JSON.stringify({ data: FIXTURE_SUBMITTED_RECORD }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }

    return new Response(JSON.stringify({ error: "not_found" }), { status: 404 });
  };

  const adapter = createChargeflowDisputeAutomationAdapter({
    apiKey: FIXTURE_API_KEY,
    fetchImpl,
  });

  return {
    adapter,
    request: FIXTURE_SUBMIT_REQUEST,
    readIoCount: () => ioCount,
  };
}

function makeNotFoundStatusHarness(): DisputeAutomationScenarioHarness<DisputeStatusRequest> {
  let ioCount = 0;
  const fetchImpl: ChargeflowFetchLike = async (input, init) => {
    ioCount += 1;
    const url = new URL(String(input));
    expect(url.origin).toBe(CHARGEFLOW_API_ORIGIN);
    expect(init?.method).toBe("GET");
    expect(init?.redirect).toBe("error");
    return new Response(
      JSON.stringify({
        error: "not_found",
        detail: `No dispute for ${FIXTURE_API_KEY} ${encodeURIComponent(FIXTURE_API_KEY)} ${FIXTURE_PII_EMAIL}`,
      }),
      { status: 404, headers: { "content-type": "application/json" } },
    );
  };

  return {
    adapter: createChargeflowDisputeAutomationAdapter({
      apiKey: FIXTURE_API_KEY,
      fetchImpl,
    }),
    request: { disputeReference: "cf_disp_unknown_404" },
    readIoCount: () => ioCount,
  };
}

function makeTransientFailureSubmitHarness(): DisputeAutomationScenarioHarness<DisputeSubmissionRequest> {
  let ioCount = 0;
  const fetchImpl: ChargeflowFetchLike = async (input, init) => {
    ioCount += 1;
    const url = new URL(String(input));
    expect(url.origin).toBe(CHARGEFLOW_API_ORIGIN);
    expect(init?.redirect).toBe("error");
    return new Response(
      JSON.stringify({
        error: "service_unavailable",
        debug: `${FIXTURE_API_KEY} ${encodeURIComponent(FIXTURE_API_KEY)} ${FIXTURE_PII_EMAIL}`,
      }),
      { status: 503, headers: { "content-type": "application/json" } },
    );
  };

  return {
    adapter: createChargeflowDisputeAutomationAdapter({
      apiKey: FIXTURE_API_KEY,
      fetchImpl,
    }),
    request: FIXTURE_SUBMIT_REQUEST,
    readIoCount: () => ioCount,
  };
}

describe("risk/chargeflow — Stages 1 & 2 conformance", () => {
  it("Stage 1: cold-import and construction perform zero I/O and reject invalid API keys", () => {
    let fetchCalls = 0;
    const spyFetch: ChargeflowFetchLike = async () => {
      fetchCalls += 1;
      throw new Error("Unexpected network call");
    };

    const client = createChargeflowHttpClient({
      apiKey: FIXTURE_API_KEY,
      fetchImpl: spyFetch,
    });
    const adapter = createChargeflowDisputeAutomationAdapter({ client });

    expect(fetchCalls).toBe(0);
    expect(adapter.capabilities()).toEqual(CHARGEFLOW_STATIC_CAPABILITIES);
    expect(adapter.capabilities().providerKind).toBe(CHARGEFLOW_PROVIDER_KIND);

    expect(() => assertValidChargeflowApiKey("")).toThrow(ChargeflowClientError);
    expect(() => assertValidChargeflowApiKey("   ")).toThrow(ChargeflowClientError);
    expect(() => assertValidChargeflowApiKey("bad\nkey")).toThrow(ChargeflowClientError);
    expect(fetchCalls).toBe(0);
  });

  it("Stage 2: passes official runDisputeAutomationPortConformance with raw + URL-encoded canaries", async () => {
    const evidence = await runDisputeAutomationPortConformance({
      id: "risk-chargeflow-v1",
      sensitiveValues: [
        FIXTURE_API_KEY,
        encodeURIComponent(FIXTURE_API_KEY),
        FIXTURE_WEBHOOK_SECRET,
        encodeURIComponent(FIXTURE_WEBHOOK_SECRET),
        FIXTURE_PII_EMAIL,
        encodeURIComponent(FIXTURE_PII_EMAIL),
      ],
      validSubmit: () => makeValidSubmitHarness(),
      notFoundStatus: () => makeNotFoundStatusHarness(),
      transientFailureSubmit: () => makeTransientFailureSubmitHarness(),
    });

    expect(evidence.subjectId).toBe("risk-chargeflow-v1");
    expect(evidence.providerKind).toBe("chargeflow");
    expect(evidence.capabilities).toEqual(CHARGEFLOW_STATIC_CAPABILITIES);
    expect(evidence.ledger.some((e) => e.role === "idempotency")).toBe(true);
    expect(evidence.ledger.some((e) => e.role === "status-readback" && e.ioDelta === 1)).toBe(true);
    expect(evidence.ledger.some((e) => e.role === "not-found" && e.ioDelta === 1)).toBe(true);
    expect(evidence.ledger.some((e) => e.role === "zero-io-refusal" && e.ioDelta === 0)).toBe(true);
    expect(evidence.ledger.some((e) => e.role === "transient-failure")).toBe(true);
  });

  it("maps Chargeflow statuses to canonical DisputeStatus values", () => {
    expect(mapChargeflowStatusToDisputeStatus("open")).toBe("open");
    expect(mapChargeflowStatusToDisputeStatus("needs_response")).toBe("open");
    expect(mapChargeflowStatusToDisputeStatus("evidence_submitted")).toBe("evidence_submitted");
    expect(mapChargeflowStatusToDisputeStatus("under_review")).toBe("evidence_submitted");
    expect(mapChargeflowStatusToDisputeStatus("won")).toBe("won");
    expect(mapChargeflowStatusToDisputeStatus("lost")).toBe("lost");
    expect(mapChargeflowStatusToDisputeStatus("accepted")).toBe("lost");
    expect(mapChargeflowStatusToDisputeStatus("closed")).toBe("closed");
    expect(mapChargeflowStatusToDisputeStatus(undefined)).toBe("open");
  });

  it("enforces Retry-After cooldown on 429 and redacts secrets on 401/500", async () => {
    let nowMs = 1_700_000_000_000;
    let fetchCount = 0;

    const rateLimitedAdapter = createChargeflowDisputeAutomationAdapter({
      apiKey: FIXTURE_API_KEY,
      clock: () => nowMs,
      fetchImpl: async () => {
        fetchCount += 1;
        if (fetchCount === 1) {
          return new Response(
            JSON.stringify({ error: `rate limited ${FIXTURE_API_KEY} ${encodeURIComponent(FIXTURE_API_KEY)}` }),
            { status: 429, headers: { "retry-after": "30", "content-type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ data: FIXTURE_SUBMITTED_RECORD }), {
          status: 201,
          headers: { "content-type": "application/json" },
        });
      },
    });

    const first = await rateLimitedAdapter.submitDispute(FIXTURE_SUBMIT_REQUEST);
    expect(first).toMatchObject({ outcome: "refused", retryable: true });
    expect(JSON.stringify(first)).not.toContain(FIXTURE_API_KEY);
    expect(JSON.stringify(first)).not.toContain(encodeURIComponent(FIXTURE_API_KEY));
    expect(fetchCount).toBe(1);

    // During cooldown: zero I/O
    nowMs += 10_000;
    const duringCooldown = await rateLimitedAdapter.submitDispute(FIXTURE_SUBMIT_REQUEST);
    expect(duringCooldown).toMatchObject({ outcome: "refused", retryable: true });
    expect(fetchCount).toBe(1);

    // After cooldown expires: request proceeds
    nowMs += 25_000;
    const afterCooldown = await rateLimitedAdapter.submitDispute(FIXTURE_SUBMIT_REQUEST);
    expect(afterCooldown.outcome).toBe("submitted");
    expect(fetchCount).toBe(2);

    // Auth failure (401) returns non-retryable refusal without leaking raw or URL-encoded key
    const authFailAdapter = createChargeflowDisputeAutomationAdapter({
      apiKey: FIXTURE_API_KEY,
      fetchImpl: async () =>
        new Response(`unauthorized ${FIXTURE_API_KEY} ${encodeURIComponent(FIXTURE_API_KEY)}`, {
          status: 401,
        }),
    });
    const authResult = await authFailAdapter.submitDispute(FIXTURE_SUBMIT_REQUEST);
    expect(authResult).toMatchObject({ outcome: "refused", retryable: false });
    const serialized = JSON.stringify(authResult);
    expect(serialized).not.toContain(FIXTURE_API_KEY);
    expect(serialized).not.toContain(encodeURIComponent(FIXTURE_API_KEY));
  });

  it("verifies x-chargeflow-signature webhooks with rotation and normalizes payloads", () => {
    const rawBody = JSON.stringify({
      event_id: "evt_cf_001",
      event: "dispute.won",
      data: FIXTURE_WON_RECORD,
    });
    const validSignature = signChargeflowBody(rawBody, FIXTURE_WEBHOOK_SECRET);

    expect(
      verifyChargeflowWebhook({
        rawBody,
        headers: { [CHARGEFLOW_WEBHOOK_SIGNATURE_HEADER]: `sha256=${validSignature}` },
        secrets: ["cf_whsec_newer_rotated", FIXTURE_WEBHOOK_SECRET],
      }),
    ).toBe(true);

    expect(
      verifyChargeflowWebhook({
        rawBody: `${rawBody} `,
        headers: { [CHARGEFLOW_WEBHOOK_SIGNATURE_HEADER]: validSignature },
        secrets: [FIXTURE_WEBHOOK_SECRET],
      }),
    ).toBe(false);

    expect(
      verifyChargeflowWebhook({
        rawBody,
        headers: {},
        secrets: [FIXTURE_WEBHOOK_SECRET],
      }),
    ).toBe(false);

    const normalized = normalizeChargeflowWebhookEvent({
      rawBody,
      headers: new Headers({ [CHARGEFLOW_WEBHOOK_SIGNATURE_HEADER]: validSignature }),
      secrets: [FIXTURE_WEBHOOK_SECRET],
    });
    expect(normalized).toEqual({
      ok: true,
      eventId: "evt_cf_001",
      eventType: "dispute.won",
      disputeReference: FIXTURE_DISPUTE_REFERENCE,
      status: "won",
      updatedAtIso: "2026-12-15T14:30:00Z",
    });

    const badSig = normalizeChargeflowWebhookEvent({
      rawBody,
      headers: { [CHARGEFLOW_WEBHOOK_SIGNATURE_HEADER]: "0000" },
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

    expect(manifest.id).toBe("risk/chargeflow");
    expect(manifest.domain).toBe("risk");
    expect(manifest.providerKind).toBe("chargeflow");
    expect(manifest.status).toBe("exemplar");
    expect(manifest.openlupPlatformRange).toBe(">=1.9.0 <2.0.0");
    expect(manifest.testedAgainstPlatformVersion).toBe("1.9.0");
    expect(manifest.sdkPolicy).toBe("zero-dep-fetch");
    expect(manifest.egressOrigins).toEqual([CHARGEFLOW_API_ORIGIN]);
    expect(manifest.webhookAuth).toBe("hmac-sha256-raw");
    expect(manifest.staticCapabilities).toEqual(projectChargeflowStaticCapabilities());
    expect(manifest.liveQualification.status).toBe("offline-protocol-only");

    const diskFiles = collectRelativeFiles(RECIPE_ROOT, RECIPE_ROOT);
    expect(manifest.files.allFiles).toEqual(diskFiles);
    expect([...manifest.files.allFiles].sort()).toEqual(manifest.files.allFiles);
  });

  it("Negative control 1: non-idempotent disputeReference fails conformance", async () => {
    let callNum = 0;
    const nonIdempotentAdapter: DisputeAutomationPort = {
      capabilities: () => CHARGEFLOW_STATIC_CAPABILITIES,
      async submitDispute() {
        callNum += 1;
        return {
          outcome: "submitted",
          disputeReference: `cf_disp_different_${callNum}`,
          status: "open",
          retryable: false,
        };
      },
      async getDisputeStatus(req) {
        return {
          outcome: "found",
          disputeReference: req.disputeReference,
          status: "open",
          retryable: false,
        };
      },
    };

    await expect(
      runDisputeAutomationPortConformance({
        id: "planted-non-idempotent",
        validSubmit: () => ({
          adapter: nonIdempotentAdapter,
          request: FIXTURE_SUBMIT_REQUEST,
          readIoCount: () => callNum,
        }),
        notFoundStatus: () => makeNotFoundStatusHarness(),
        transientFailureSubmit: () => makeTransientFailureSubmitHarness(),
      }),
    ).rejects.toThrow(/DISPUTE_AUTOMATION_CONFORMANCE:submit_idempotency_reference_mismatch/u);
  });

  it("Negative control 2: secret canary leak in error output fails conformance", async () => {
    let io = 0;
    const leakyAdapter: DisputeAutomationPort = {
      capabilities: () => CHARGEFLOW_STATIC_CAPABILITIES,
      async submitDispute(req) {
        if (req.idempotencyKey.trim().length === 0) {
          return {
            outcome: "refused",
            retryable: false,
            message: `Invalid request for ${FIXTURE_API_KEY}`,
          };
        }
        io += 1;
        return {
          outcome: "submitted",
          disputeReference: FIXTURE_DISPUTE_REFERENCE,
          status: "open",
          retryable: false,
        };
      },
      async getDisputeStatus(req) {
        io += 1;
        return {
          outcome: "found",
          disputeReference: req.disputeReference,
          status: "open",
          retryable: false,
        };
      },
    };

    await expect(
      runDisputeAutomationPortConformance({
        id: "planted-secret-leak",
        sensitiveValues: [FIXTURE_API_KEY],
        validSubmit: () => ({
          adapter: leakyAdapter,
          request: FIXTURE_SUBMIT_REQUEST,
          readIoCount: () => io,
        }),
        notFoundStatus: () => makeNotFoundStatusHarness(),
        transientFailureSubmit: () => makeTransientFailureSubmitHarness(),
      }),
    ).rejects.toThrow(/DISPUTE_AUTOMATION_CONFORMANCE:secret_leak/u);
  });

  it("Negative control 3: invalid input performing I/O fails conformance", async () => {
    let io = 0;
    const ioOnInvalidAdapter: DisputeAutomationPort = {
      capabilities: () => CHARGEFLOW_STATIC_CAPABILITIES,
      async submitDispute(req) {
        io += 1; // Planted defect: performs I/O before validating input
        if (req.idempotencyKey.trim().length === 0) {
          return { outcome: "refused", retryable: false, message: "Blank idempotencyKey." };
        }
        return {
          outcome: "submitted",
          disputeReference: FIXTURE_DISPUTE_REFERENCE,
          status: "open",
          retryable: false,
        };
      },
      async getDisputeStatus(req) {
        io += 1;
        return {
          outcome: "found",
          disputeReference: req.disputeReference,
          status: "open",
          retryable: false,
        };
      },
    };

    await expect(
      runDisputeAutomationPortConformance({
        id: "planted-io-on-invalid",
        validSubmit: () => ({
          adapter: ioOnInvalidAdapter,
          request: FIXTURE_SUBMIT_REQUEST,
          readIoCount: () => io,
        }),
        notFoundStatus: () => makeNotFoundStatusHarness(),
        transientFailureSubmit: () => makeTransientFailureSubmitHarness(),
      }),
    ).rejects.toThrow(/DISPUTE_AUTOMATION_CONFORMANCE:refusal_performed_io/u);
  });
});
