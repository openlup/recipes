import { createHmac } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type {
  CancelReturnRequest,
  CreateReturnRequest,
  GetReturnStatusRequest,
  ReturnsPort,
} from "@openlup/platform/fulfillment/contracts";
import {
  runReturnsPortConformance,
  type ReturnsPortTestSubject,
  type ReturnsScenarioHarness,
} from "@openlup/platform/fulfillment/testing";
import { validateRecipeManifest } from "@openlup/platform/recipe-guardrails";
import {
  LOOP_RETURNS_API_ORIGIN,
  LOOP_RETURNS_BASE_PATH,
  LOOP_RETURNS_PROVIDER_KIND,
  LOOP_RETURNS_STATIC_CAPABILITIES,
  LOOP_RETURNS_WEBHOOK_SIGNATURE_HEADER,
  LoopReturnsClientError,
  assertValidLoopReturnsApiKey,
  createLoopReturnsAdapter,
  createLoopReturnsHttpClient,
  mapLoopReturnsStateToStatus,
  normalizeLoopReturnsWebhookEvent,
  projectLoopReturnsStaticCapabilities,
  verifyLoopReturnsWebhook,
  type LoopReturnsFetchLike,
} from "../server/index.js";
import {
  FIXTURE_API_KEY,
  FIXTURE_CANCELLED_RETURN_PAYLOAD,
  FIXTURE_CREATED_RETURN_PAYLOAD,
  FIXTURE_INSPECTED_RETURN_PAYLOAD,
  FIXTURE_ORDER_REF,
  FIXTURE_PII_EMAIL,
  FIXTURE_RMA_NUMBER,
  FIXTURE_RMA_REFERENCE,
  FIXTURE_WEBHOOK_SECRET,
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
  return out.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function signLoopBody(rawBody: string, secret: string): string {
  return createHmac("sha256", secret).update(rawBody).digest("base64");
}

function makeCreateHarness(): ReturnsScenarioHarness<CreateReturnRequest> {
  let ioCount = 0;
  const createdByIdemKey = new Map<string, typeof FIXTURE_CREATED_RETURN_PAYLOAD>();

  const fetchImpl: LoopReturnsFetchLike = async (input, init) => {
    ioCount += 1;
    const url = new URL(String(input));
    expect(url.origin).toBe(LOOP_RETURNS_API_ORIGIN);
    expect(url.pathname).toBe(LOOP_RETURNS_BASE_PATH);
    expect(init?.method).toBe("POST");
    expect(init?.redirect).toBe("error");
    const headers = new Headers(init?.headers);
    expect(headers.get("x-authorization")).toBe(FIXTURE_API_KEY);
    const idemKey = headers.get("idempotency-key");
    expect(idemKey).toBeTruthy();

    const existing = createdByIdemKey.get(idemKey!);
    if (existing) {
      return new Response(JSON.stringify({ return: existing }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    createdByIdemKey.set(idemKey!, FIXTURE_CREATED_RETURN_PAYLOAD);
    return new Response(JSON.stringify({ return: FIXTURE_CREATED_RETURN_PAYLOAD }), {
      status: 201,
      headers: { "content-type": "application/json" },
    });
  };

  const adapter = createLoopReturnsAdapter({
    apiKey: FIXTURE_API_KEY,
    fetchImpl,
  });

  return {
    adapter,
    request: {
      idempotencyKey: "idem-rma-create-001",
      orderRef: FIXTURE_ORDER_REF,
      items: [{ sku: "SKU-WIDGET-01", quantity: 1, reason: "damaged_in_transit" }],
      countryCode: "US",
      customerEmail: FIXTURE_PII_EMAIL,
      resolution: "refund",
    },
    readIoCount: () => ioCount,
  };
}

function makeStatusHarness(
  responseFactory: () => Response,
  rmaReference: string = FIXTURE_RMA_REFERENCE,
): ReturnsScenarioHarness<GetReturnStatusRequest> {
  let ioCount = 0;
  const fetchImpl: LoopReturnsFetchLike = async (input, init) => {
    ioCount += 1;
    const url = new URL(String(input));
    expect(url.origin).toBe(LOOP_RETURNS_API_ORIGIN);
    expect(url.pathname).toBe(`${LOOP_RETURNS_BASE_PATH}/${encodeURIComponent(rmaReference)}`);
    expect(init?.method).toBe("GET");
    expect(init?.redirect).toBe("error");
    const headers = new Headers(init?.headers);
    expect(headers.get("x-authorization")).toBe(FIXTURE_API_KEY);
    return responseFactory();
  };

  const adapter = createLoopReturnsAdapter({
    apiKey: FIXTURE_API_KEY,
    fetchImpl,
  });

  return {
    adapter,
    request: { rmaReference },
    readIoCount: () => ioCount,
  };
}

function makeCancelHarness(): ReturnsScenarioHarness<CancelReturnRequest> {
  let ioCount = 0;
  const fetchImpl: LoopReturnsFetchLike = async (input, init) => {
    ioCount += 1;
    const url = new URL(String(input));
    expect(url.origin).toBe(LOOP_RETURNS_API_ORIGIN);
    expect(url.pathname).toBe(
      `${LOOP_RETURNS_BASE_PATH}/${encodeURIComponent(FIXTURE_RMA_REFERENCE)}/cancel`,
    );
    expect(init?.method).toBe("POST");
    expect(init?.redirect).toBe("error");
    const headers = new Headers(init?.headers);
    expect(headers.get("x-authorization")).toBe(FIXTURE_API_KEY);
    expect(headers.get("idempotency-key")).toBeTruthy();

    return new Response(JSON.stringify({ return: FIXTURE_CANCELLED_RETURN_PAYLOAD }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };

  const adapter = createLoopReturnsAdapter({
    apiKey: FIXTURE_API_KEY,
    fetchImpl,
  });

  return {
    adapter,
    request: {
      rmaReference: FIXTURE_RMA_REFERENCE,
      idempotencyKey: "idem-rma-cancel-001",
      reason: "customer_changed_mind",
    },
    readIoCount: () => ioCount,
  };
}

function makeTransientFailureHarness(): ReturnsScenarioHarness<CreateReturnRequest> {
  let ioCount = 0;
  const fetchImpl: LoopReturnsFetchLike = async () => {
    ioCount += 1;
    return new Response(
      JSON.stringify({
        error: `upstream 503 for ${FIXTURE_API_KEY} ${encodeURIComponent(FIXTURE_API_KEY)} ${FIXTURE_PII_EMAIL}`,
      }),
      { status: 503, headers: { "content-type": "application/json" } },
    );
  };

  const adapter = createLoopReturnsAdapter({
    apiKey: FIXTURE_API_KEY,
    fetchImpl,
  });

  return {
    adapter,
    request: {
      idempotencyKey: "idem-rma-transient-001",
      orderRef: FIXTURE_ORDER_REF,
      items: [{ sku: "SKU-WIDGET-01", quantity: 1, reason: "wrong_item" }],
      customerEmail: FIXTURE_PII_EMAIL,
    },
    readIoCount: () => ioCount,
  };
}

describe("returns/loop-returns — Stages 1 & 2 conformance", () => {
  it("Stage 1: cold-import and construction perform zero I/O and reject invalid API keys", () => {
    let fetchCalls = 0;
    const spyFetch: LoopReturnsFetchLike = async () => {
      fetchCalls += 1;
      throw new Error("Unexpected network call");
    };

    const client = createLoopReturnsHttpClient({
      apiKey: FIXTURE_API_KEY,
      fetchImpl: spyFetch,
    });
    const adapter = createLoopReturnsAdapter({ client });

    expect(fetchCalls).toBe(0);
    expect(adapter.capabilities()).toEqual(LOOP_RETURNS_STATIC_CAPABILITIES);
    expect(adapter.capabilities().providerKind).toBe(LOOP_RETURNS_PROVIDER_KIND);

    expect(() => assertValidLoopReturnsApiKey("")).toThrow(LoopReturnsClientError);
    expect(() => assertValidLoopReturnsApiKey("   ")).toThrow(LoopReturnsClientError);
    expect(() => assertValidLoopReturnsApiKey("bad\r\nkey")).toThrow(LoopReturnsClientError);
    expect(fetchCalls).toBe(0);
  });

  it("Stage 2: passes official runReturnsPortConformance with raw + URL-encoded canaries", async () => {
    const subject: ReturnsPortTestSubject = {
      id: "returns-loop-returns-v1",
      sensitiveValues: [
        FIXTURE_API_KEY,
        encodeURIComponent(FIXTURE_API_KEY),
        FIXTURE_WEBHOOK_SECRET,
        encodeURIComponent(FIXTURE_WEBHOOK_SECRET),
        FIXTURE_PII_EMAIL,
        encodeURIComponent(FIXTURE_PII_EMAIL),
      ],
      validCreate: () => makeCreateHarness(),
      statusReadback: () =>
        makeStatusHarness(
          () =>
            new Response(JSON.stringify({ return: FIXTURE_INSPECTED_RETURN_PAYLOAD }), {
              status: 200,
              headers: { "content-type": "application/json" },
            }),
        ),
      notFoundStatus: () =>
        makeStatusHarness(
          () =>
            new Response(
              JSON.stringify({
                error: `not found ${FIXTURE_API_KEY} ${FIXTURE_PII_EMAIL}`,
              }),
              { status: 404, headers: { "content-type": "application/json" } },
            ),
          "rma_missing_9999",
        ),
      transientFailure: () => makeTransientFailureHarness(),
      cancelReturn: () => makeCancelHarness(),
    };

    const evidence = await runReturnsPortConformance(subject);
    expect(evidence.subjectId).toBe("returns-loop-returns-v1");
    expect(evidence.providerKind).toBe("loop_returns");
    expect(evidence.capabilities).toEqual(LOOP_RETURNS_STATIC_CAPABILITIES);
    expect(evidence.ledger.some((e) => e.role === "happy" && e.ioDelta === 1)).toBe(true);
    expect(evidence.ledger.some((e) => e.role === "idempotency")).toBe(true);
    expect(evidence.ledger.some((e) => e.role === "readback" && e.ioDelta === 1)).toBe(true);
    expect(evidence.ledger.some((e) => e.role === "not-found")).toBe(true);
    expect(evidence.ledger.some((e) => e.role === "zero-io-refusal" && e.ioDelta === 0)).toBe(true);
    expect(evidence.ledger.some((e) => e.role === "transient-failure")).toBe(true);
    expect(evidence.ledger.some((e) => e.role === "cancel")).toBe(true);
  });

  it("maps Loop Returns states to canonical ReturnStatus values", () => {
    expect(mapLoopReturnsStateToStatus("open")).toBe("requested");
    expect(mapLoopReturnsStateToStatus("approved")).toBe("approved");
    expect(mapLoopReturnsStateToStatus("label_created")).toBe("label_issued");
    expect(mapLoopReturnsStateToStatus("in_transit")).toBe("in_transit");
    expect(mapLoopReturnsStateToStatus("delivered")).toBe("received");
    expect(mapLoopReturnsStateToStatus("inspected")).toBe("inspected");
    expect(mapLoopReturnsStateToStatus("closed")).toBe("refunded");
    expect(mapLoopReturnsStateToStatus("rejected")).toBe("rejected");
    expect(mapLoopReturnsStateToStatus("cancelled")).toBe("cancelled");
  });

  it("enforces Retry-After cooldown on 429 and redacts secrets on 401", async () => {
    let nowMs = 1_700_000_000_000;
    let fetchCount = 0;

    const adapter = createLoopReturnsAdapter({
      apiKey: FIXTURE_API_KEY,
      clock: () => nowMs,
      fetchImpl: async () => {
        fetchCount += 1;
        if (fetchCount === 1) {
          return new Response(
            JSON.stringify({ message: `rate limited ${FIXTURE_API_KEY}` }),
            {
              status: 429,
              headers: { "retry-after": "30", "content-type": "application/json" },
            },
          );
        }
        return new Response(JSON.stringify({ return: FIXTURE_INSPECTED_RETURN_PAYLOAD }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });

    const first = await adapter.getReturnStatus({ rmaReference: FIXTURE_RMA_REFERENCE });
    expect(first).toMatchObject({ outcome: "refused", reason: "rate_limited", retryable: true });
    expect(JSON.stringify(first)).not.toContain(FIXTURE_API_KEY);
    expect(fetchCount).toBe(1);

    nowMs += 10_000;
    const cooling = await adapter.getReturnStatus({ rmaReference: FIXTURE_RMA_REFERENCE });
    expect(cooling).toMatchObject({ outcome: "refused", reason: "rate_limited", retryable: true });
    expect(fetchCount).toBe(1);

    nowMs += 25_000;
    const recovered = await adapter.getReturnStatus({ rmaReference: FIXTURE_RMA_REFERENCE });
    expect(recovered.outcome).toBe("found");
    expect(fetchCount).toBe(2);

    const authFailAdapter = createLoopReturnsAdapter({
      apiKey: FIXTURE_API_KEY,
      fetchImpl: async () =>
        new Response(
          `unauthorized ${FIXTURE_API_KEY} ${encodeURIComponent(FIXTURE_API_KEY)} ${FIXTURE_PII_EMAIL}`,
          { status: 401 },
        ),
    });
    const authRes = await authFailAdapter.getReturnStatus({ rmaReference: FIXTURE_RMA_REFERENCE });
    expect(authRes).toMatchObject({
      outcome: "refused",
      reason: "configuration_error",
      retryable: false,
    });
    const serialized = JSON.stringify(authRes);
    expect(serialized).not.toContain(FIXTURE_API_KEY);
    expect(serialized).not.toContain(encodeURIComponent(FIXTURE_API_KEY));
    expect(serialized).not.toContain(FIXTURE_PII_EMAIL);
  });

  it("verifies X-Loop-Signature webhooks with rotation and normalizes payloads", () => {
    const rawBody = JSON.stringify({
      topic: "return/updated",
      return: FIXTURE_INSPECTED_RETURN_PAYLOAD,
    });
    const sig = signLoopBody(rawBody, FIXTURE_WEBHOOK_SECRET);

    expect(
      verifyLoopReturnsWebhook({
        rawBody,
        headers: { [LOOP_RETURNS_WEBHOOK_SIGNATURE_HEADER]: sig },
        secrets: ["whsec_rotated_new", FIXTURE_WEBHOOK_SECRET],
      }),
    ).toBe(true);

    expect(
      verifyLoopReturnsWebhook({
        rawBody: `${rawBody} `,
        headers: { [LOOP_RETURNS_WEBHOOK_SIGNATURE_HEADER]: sig },
        secrets: [FIXTURE_WEBHOOK_SECRET],
      }),
    ).toBe(false);

    const normalized = normalizeLoopReturnsWebhookEvent({
      rawBody,
      headers: new Headers({ [LOOP_RETURNS_WEBHOOK_SIGNATURE_HEADER]: sig }),
      secrets: [FIXTURE_WEBHOOK_SECRET],
    });
    expect(normalized).toEqual({
      ok: true,
      topic: "return/updated",
      rmaReference: FIXTURE_RMA_REFERENCE,
      rmaNumber: FIXTURE_RMA_NUMBER,
      status: "inspected",
      updatedAtIso: "2026-11-14T15:30:00Z",
    });

    const badSig = normalizeLoopReturnsWebhookEvent({
      rawBody,
      headers: { [LOOP_RETURNS_WEBHOOK_SIGNATURE_HEADER]: "bad_sig" },
      secrets: [FIXTURE_WEBHOOK_SECRET],
    });
    expect(badSig).toMatchObject({ ok: false, reason: "invalid_signature" });
  });

  it("recipe.json matches Manifest v1.1 schema, staticCapabilities, and rejects unknown non-x-* keys", () => {
    const manifest = JSON.parse(readFileSync(resolve(RECIPE_ROOT, "recipe.json"), "utf8")) as {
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
      files: { allFiles: string[] };
    };

    expect(validateRecipeManifest(manifest)).toEqual({ ok: true, errors: [] });
    expect(validateRecipeManifest({ ...manifest, unknownTopLevelKey: "forbidden" }).ok).toBe(false);
    expect(validateRecipeManifest({ ...manifest, "x-custom-note": "allowed" }).ok).toBe(true);

    expect(manifest.id).toBe("returns/loop-returns");
    expect(manifest.domain).toBe("returns");
    expect(manifest.providerKind).toBe("loop_returns");
    expect(manifest.status).toBe("exemplar");
    expect(manifest.openlupPlatformRange).toBe(">=1.9.0 <2.0.0");
    expect(manifest.testedAgainstPlatformVersion).toBe("1.9.0");
    expect(manifest.sdkPolicy).toBe("zero-dep-fetch");
    expect(manifest.egressOrigins).toEqual([LOOP_RETURNS_API_ORIGIN]);
    expect(manifest.webhookAuth).toBe("hmac-sha256-raw");
    expect(manifest.staticCapabilities).toEqual(projectLoopReturnsStaticCapabilities());

    const diskFiles = collectRelativeFiles(RECIPE_ROOT, RECIPE_ROOT);
    expect(manifest.files.allFiles).toEqual(diskFiles);
    expect([...manifest.files.allFiles].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))).toEqual(
      manifest.files.allFiles,
    );
  });

  it("Negative control 1: planted secret leak in error message fails conformance", async () => {
    const leakyAdapter: ReturnsPort = {
      capabilities: () => projectLoopReturnsStaticCapabilities(),
      async createReturn() {
        return {
          outcome: "refused",
          reason: "provider_unavailable",
          retryable: true,
          message: `Leaked secret ${FIXTURE_API_KEY}`,
        };
      },
      async getReturnStatus(req) {
        return {
          outcome: "found",
          rmaReference: req.rmaReference,
          status: "requested",
          retryable: false,
        };
      },
    };

    await expect(
      runReturnsPortConformance({
        id: "planted-secret-leak",
        sensitiveValues: [FIXTURE_API_KEY],
        validCreate: () => ({
          adapter: leakyAdapter,
          request: {
            idempotencyKey: "idem-1",
            orderRef: FIXTURE_ORDER_REF,
            items: [{ sku: "SKU-1", quantity: 1, reason: "damaged" }],
          },
          readIoCount: () => 0,
        }),
        statusReadback: () => ({
          adapter: leakyAdapter,
          request: { rmaReference: FIXTURE_RMA_REFERENCE },
          readIoCount: () => 0,
        }),
        transientFailure: () => ({
          adapter: leakyAdapter,
          request: {
            idempotencyKey: "idem-2",
            orderRef: FIXTURE_ORDER_REF,
            items: [{ sku: "SKU-1", quantity: 1, reason: "damaged" }],
          },
          readIoCount: () => 0,
        }),
      }),
    ).rejects.toThrow(/RETURNS_PORT_CONFORMANCE:secret_leak/u);
  });

  it("Negative control 2: performing I/O on invalid createReturn input fails conformance", async () => {
    let io = 0;
    const ioOnInvalidAdapter: ReturnsPort = {
      capabilities: () => projectLoopReturnsStaticCapabilities(),
      async createReturn(req) {
        io += 1; // Planted defect: performs I/O before checking orderRef/items
        if (req.orderRef.trim().length === 0) {
          return {
            outcome: "refused",
            reason: "invalid_input",
            retryable: false,
            message: "Blank orderRef.",
          };
        }
        return {
          outcome: "created",
          rmaReference: FIXTURE_RMA_REFERENCE,
          status: "requested",
          retryable: false,
        };
      },
      async getReturnStatus(req) {
        return {
          outcome: "found",
          rmaReference: req.rmaReference,
          status: "requested",
          retryable: false,
        };
      },
    };

    await expect(
      runReturnsPortConformance({
        id: "planted-io-on-invalid",
        validCreate: () => ({
          adapter: ioOnInvalidAdapter,
          request: {
            idempotencyKey: "idem-1",
            orderRef: FIXTURE_ORDER_REF,
            items: [{ sku: "SKU-1", quantity: 1, reason: "damaged" }],
          },
          readIoCount: () => io,
        }),
        statusReadback: () => ({
          adapter: ioOnInvalidAdapter,
          request: { rmaReference: FIXTURE_RMA_REFERENCE },
          readIoCount: () => io,
        }),
        transientFailure: () => ({
          adapter: ioOnInvalidAdapter,
          request: {
            idempotencyKey: "idem-2",
            orderRef: FIXTURE_ORDER_REF,
            items: [{ sku: "SKU-1", quantity: 1, reason: "damaged" }],
          },
          readIoCount: () => io,
        }),
      }),
    ).rejects.toThrow(/RETURNS_PORT_CONFORMANCE:refusal_performed_io/u);
  });
});
