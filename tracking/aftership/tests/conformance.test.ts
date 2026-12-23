import { createHmac } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type {
  CarrierTrackingLookupRequest,
  CarrierTrackingPort,
  CarrierTrackingRegisterRequest,
} from "@openlup/platform/shipping";
import {
  runCarrierTrackingPortConformance,
  type CarrierTrackingPortTestSubject,
  type CarrierTrackingScenarioHarness,
} from "@openlup/platform/shipping/testing";
import { validateRecipeManifest } from "@openlup/platform/recipe-guardrails";
import {
  AFTERSHIP_API_ORIGIN,
  AFTERSHIP_PROVIDER_KIND,
  AFTERSHIP_STATIC_CAPABILITIES,
  AFTERSHIP_TRACKINGS_PATH,
  AFTERSHIP_WEBHOOK_SIGNATURE_HEADER,
  AfterShipClientError,
  assertValidAfterShipApiKey,
  createAfterShipCarrierTrackingAdapter,
  createAfterShipHttpClient,
  mapAfterShipTagToStatus,
  normalizeAfterShipWebhookEvent,
  projectAfterShipStaticCapabilities,
  verifyAfterShipWebhook,
  type AfterShipFetchLike,
  type AfterShipTrackingPayload,
} from "../server/index.ts";
import {
  FIXTURE_API_KEY,
  FIXTURE_CARRIER_CODE,
  FIXTURE_DELIVERED_TRACKING_PAYLOAD,
  FIXTURE_IN_TRANSIT_TRACKING_PAYLOAD,
  FIXTURE_PII_EMAIL,
  FIXTURE_PROVIDER_TRACKING_ID,
  FIXTURE_TRACKING_NUMBER,
  FIXTURE_WEBHOOK_SECRET,
} from "./fixtures.ts";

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

function signAfterShipBody(rawBody: string, secret: string): string {
  return createHmac("sha256", secret).update(rawBody).digest("base64");
}

function makeLookupHarness(
  responseFactory: () => Response,
  request: CarrierTrackingLookupRequest = {
    trackingNumber: FIXTURE_TRACKING_NUMBER,
    carrierCode: FIXTURE_CARRIER_CODE,
  },
): CarrierTrackingScenarioHarness<CarrierTrackingLookupRequest> {
  let ioCount = 0;
  const fetchImpl: AfterShipFetchLike = async (input, init) => {
    ioCount += 1;
    const url = new URL(String(input));
    expect(url.origin).toBe(AFTERSHIP_API_ORIGIN);
    expect(url.pathname.startsWith(AFTERSHIP_TRACKINGS_PATH)).toBe(true);
    expect(init?.method).toBe("GET");
    expect(init?.redirect).toBe("error");
    const headers = new Headers(init?.headers);
    expect(headers.get("as-api-key")).toBe(FIXTURE_API_KEY);
    return responseFactory();
  };

  const adapter = createAfterShipCarrierTrackingAdapter({
    apiKey: FIXTURE_API_KEY,
    fetchImpl,
  });

  return {
    adapter,
    request,
    readIoCount: () => ioCount,
  };
}

function makeRegisterHarness(): CarrierTrackingScenarioHarness<CarrierTrackingRegisterRequest> {
  let ioCount = 0;
  let createdOnce = false;

  const fetchImpl: AfterShipFetchLike = async (input, init) => {
    ioCount += 1;
    const url = new URL(String(input));
    expect(url.origin).toBe(AFTERSHIP_API_ORIGIN);
    expect(init?.redirect).toBe("error");
    const headers = new Headers(init?.headers);
    expect(headers.get("as-api-key")).toBe(FIXTURE_API_KEY);

    if (init?.method === "POST" && url.pathname === AFTERSHIP_TRACKINGS_PATH) {
      if (!createdOnce) {
        createdOnce = true;
        return new Response(
          JSON.stringify({ meta: { code: 201 }, data: FIXTURE_IN_TRANSIT_TRACKING_PAYLOAD }),
          { status: 201, headers: { "content-type": "application/json" } },
        );
      }
      // Second duplicate POST simulates AfterShip 409 conflict, triggering idempotent readback
      return new Response(
        JSON.stringify({ meta: { code: 4003, message: "Tracking already exists" } }),
        { status: 409, headers: { "content-type": "application/json" } },
      );
    }

    if (init?.method === "GET" && url.pathname === AFTERSHIP_TRACKINGS_PATH) {
      return new Response(
        JSON.stringify({
          meta: { code: 200 },
          data: { trackings: [FIXTURE_IN_TRANSIT_TRACKING_PAYLOAD] },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }

    return new Response(JSON.stringify({ meta: { code: 404 } }), { status: 404 });
  };

  const adapter = createAfterShipCarrierTrackingAdapter({
    apiKey: FIXTURE_API_KEY,
    fetchImpl,
  });

  return {
    adapter,
    request: {
      trackingNumber: FIXTURE_TRACKING_NUMBER,
      carrierCode: FIXTURE_CARRIER_CODE,
      orderRef: "ord-2026-001",
      destinationCountryCode: "US",
      destinationPostalCode: "78701",
      idempotencyKey: "idem-register-001",
    },
    readIoCount: () => ioCount,
  };
}

describe("tracking/aftership — Stages 1 & 2 conformance", () => {
  it("Stage 1: cold-import and construction perform zero I/O and reject invalid API keys", () => {
    let fetchCalls = 0;
    const spyFetch: AfterShipFetchLike = async () => {
      fetchCalls += 1;
      throw new Error("Unexpected network call");
    };

    const client = createAfterShipHttpClient({
      apiKey: FIXTURE_API_KEY,
      fetchImpl: spyFetch,
    });
    const adapter = createAfterShipCarrierTrackingAdapter({ client });

    expect(fetchCalls).toBe(0);
    expect(adapter.providerKind).toBe(AFTERSHIP_PROVIDER_KIND);
    expect(adapter.capabilities).toEqual(AFTERSHIP_STATIC_CAPABILITIES);

    expect(() => assertValidAfterShipApiKey("")).toThrow(AfterShipClientError);
    expect(() => assertValidAfterShipApiKey("   ")).toThrow(AfterShipClientError);
    expect(() => assertValidAfterShipApiKey("bad\nkey")).toThrow(AfterShipClientError);
    expect(fetchCalls).toBe(0);
  });

  it("Stage 2: passes official runCarrierTrackingPortConformance with raw + URL-encoded canaries", async () => {
    const subject: CarrierTrackingPortTestSubject = {
      id: "tracking-aftership-2024-10",
      sensitiveValues: [
        FIXTURE_API_KEY,
        encodeURIComponent(FIXTURE_API_KEY),
        FIXTURE_WEBHOOK_SECRET,
        encodeURIComponent(FIXTURE_WEBHOOK_SECRET),
        FIXTURE_PII_EMAIL,
        encodeURIComponent(FIXTURE_PII_EMAIL),
      ],
      validLookup: () =>
        makeLookupHarness(
          () =>
            new Response(
              JSON.stringify({
                meta: { code: 200 },
                data: { trackings: [FIXTURE_DELIVERED_TRACKING_PAYLOAD] },
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            ),
        ),
      notFoundLookup: () =>
        makeLookupHarness(
          () =>
            new Response(
              JSON.stringify({
                meta: { code: 404, message: `Not found for ${FIXTURE_API_KEY}` },
                data: {},
              }),
              { status: 404, headers: { "content-type": "application/json" } },
            ),
        ),
      registerTracking: () => makeRegisterHarness(),
    };

    const evidence = await runCarrierTrackingPortConformance(subject);
    expect(evidence.subjectId).toBe("tracking-aftership-2024-10");
    expect(evidence.providerKind).toBe("aftership");
    expect(evidence.capabilities).toEqual(AFTERSHIP_STATIC_CAPABILITIES);
    expect(evidence.ledger.some((entry) => entry.role === "happy" && entry.ioDelta === 1)).toBe(
      true,
    );
    expect(
      evidence.ledger.some((entry) => entry.role === "zero-io-refusal" && entry.ioDelta === 0),
    ).toBe(true);
    expect(evidence.ledger.some((entry) => entry.role === "idempotency")).toBe(true);
  });

  it("maps every AfterShip tag to canonical CarrierTrackingStatus", () => {
    expect(mapAfterShipTagToStatus("Pending")).toBe("pre_transit");
    expect(mapAfterShipTagToStatus("InfoReceived")).toBe("pre_transit");
    expect(mapAfterShipTagToStatus("InTransit")).toBe("in_transit");
    expect(mapAfterShipTagToStatus("OutForDelivery")).toBe("out_for_delivery");
    expect(mapAfterShipTagToStatus("AttemptFail")).toBe("delivery_attempted");
    expect(mapAfterShipTagToStatus("Delivered")).toBe("delivered");
    expect(mapAfterShipTagToStatus("AvailableForPickup")).toBe("available_for_pickup");
    expect(mapAfterShipTagToStatus("Exception")).toBe("exception");
    expect(mapAfterShipTagToStatus("Exception", "Exception_010")).toBe("return_to_sender");
    expect(mapAfterShipTagToStatus("Expired")).toBe("expired");
    expect(mapAfterShipTagToStatus("UnrecognizedTag")).toBe("unknown");
    expect(mapAfterShipTagToStatus(undefined)).toBe("unknown");
  });

  it("enforces Retry-After cooldown on 429 and never leaks secrets on 401/500", async () => {
    let nowMs = 1_700_000_000_000;
    let fetchCount = 0;

    const rateLimitedAdapter = createAfterShipCarrierTrackingAdapter({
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
        return new Response(
          JSON.stringify({
            meta: { code: 200 },
            data: { trackings: [FIXTURE_DELIVERED_TRACKING_PAYLOAD] },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });

    const first = await rateLimitedAdapter.lookupTracking({
      trackingNumber: FIXTURE_TRACKING_NUMBER,
    });
    expect(first).toMatchObject({ ok: false, reason: "rate_limited", retryable: true });
    expect(JSON.stringify(first)).not.toContain(FIXTURE_API_KEY);
    expect(fetchCount).toBe(1);

    // During cooldown window: zero I/O
    nowMs += 10_000;
    const duringCooldown = await rateLimitedAdapter.lookupTracking({
      trackingNumber: FIXTURE_TRACKING_NUMBER,
    });
    expect(duringCooldown).toMatchObject({ ok: false, reason: "rate_limited", retryable: true });
    expect(fetchCount).toBe(1);

    // After cooldown expires: request proceeds
    nowMs += 25_000;
    const afterCooldown = await rateLimitedAdapter.lookupTracking({
      trackingNumber: FIXTURE_TRACKING_NUMBER,
    });
    expect(afterCooldown.ok).toBe(true);
    expect(fetchCount).toBe(2);

    // Auth failure (401) maps to configuration_error without leaking raw or URL-encoded key
    const authFailAdapter = createAfterShipCarrierTrackingAdapter({
      apiKey: FIXTURE_API_KEY,
      fetchImpl: async () =>
        new Response(`unauthorized ${FIXTURE_API_KEY} ${encodeURIComponent(FIXTURE_API_KEY)}`, {
          status: 401,
        }),
    });
    const authResult = await authFailAdapter.lookupTracking({
      trackingNumber: FIXTURE_TRACKING_NUMBER,
    });
    expect(authResult).toMatchObject({
      ok: false,
      reason: "configuration_error",
      retryable: false,
    });
    const serialized = JSON.stringify(authResult);
    expect(serialized).not.toContain(FIXTURE_API_KEY);
    expect(serialized).not.toContain(encodeURIComponent(FIXTURE_API_KEY));
  });

  it("verifies aftership-hmac-sha256 webhooks with rotation and normalizes payloads", () => {
    const rawBody = JSON.stringify({
      event_id: "evt_aftership_001",
      event: "tracking_update",
      msg: FIXTURE_DELIVERED_TRACKING_PAYLOAD,
    });
    const validSignature = signAfterShipBody(rawBody, FIXTURE_WEBHOOK_SECRET);

    expect(
      verifyAfterShipWebhook({
        rawBody,
        headers: { [AFTERSHIP_WEBHOOK_SIGNATURE_HEADER]: validSignature },
        secrets: ["whsec_newer_rotated_secret", FIXTURE_WEBHOOK_SECRET],
      }),
    ).toBe(true);

    expect(
      verifyAfterShipWebhook({
        rawBody: `${rawBody} `,
        headers: { [AFTERSHIP_WEBHOOK_SIGNATURE_HEADER]: validSignature },
        secrets: [FIXTURE_WEBHOOK_SECRET],
      }),
    ).toBe(false);

    expect(
      verifyAfterShipWebhook({
        rawBody,
        headers: {},
        secrets: [FIXTURE_WEBHOOK_SECRET],
      }),
    ).toBe(false);

    const normalized = normalizeAfterShipWebhookEvent({
      rawBody,
      headers: new Headers({ [AFTERSHIP_WEBHOOK_SIGNATURE_HEADER]: validSignature }),
      secrets: [FIXTURE_WEBHOOK_SECRET],
    });
    expect(normalized.ok).toBe(true);
    if (normalized.ok) {
      expect(normalized.eventId).toBe("evt_aftership_001");
      expect(normalized.eventType).toBe("tracking_update");
      expect(normalized.snapshot.trackingNumber).toBe(FIXTURE_TRACKING_NUMBER);
      expect(normalized.snapshot.status).toBe("delivered");
      expect(normalized.snapshot.providerTrackingId).toBe(FIXTURE_PROVIDER_TRACKING_ID);
      expect(normalized.snapshot.checkpoints).toHaveLength(4);
      expect(normalized.snapshot.checkpoints[0]!.status).toBe("pre_transit");
      expect(normalized.snapshot.checkpoints[3]!.status).toBe("delivered");
    }

    const badSig = normalizeAfterShipWebhookEvent({
      rawBody,
      headers: { [AFTERSHIP_WEBHOOK_SIGNATURE_HEADER]: "invalid_signature" },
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
    // Negative control: unknown non-x-* top-level manifest key must be rejected
    expect(validateRecipeManifest({ ...manifest, unknownTopLevelKey: "forbidden" }).ok).toBe(false);
    // Extension x-* key is allowed
    expect(validateRecipeManifest({ ...manifest, "x-custom-note": "allowed" }).ok).toBe(true);

    expect(manifest.id).toBe("tracking/aftership");
    expect(manifest.domain).toBe("tracking");
    expect(manifest.providerKind).toBe("aftership");
    expect(manifest.status).toBe("exemplar");
    expect(manifest.openlupPlatformRange).toBe("^1.17.0");
    expect(manifest.testedAgainstPlatformVersion).toBe("1.17.0");
    expect(manifest.sdkPolicy).toBe("zero-dep-fetch");
    expect(manifest.egressOrigins).toEqual([AFTERSHIP_API_ORIGIN]);
    expect(manifest.webhookAuth).toBe("hmac-sha256-raw");
    expect(manifest.staticCapabilities).toEqual(projectAfterShipStaticCapabilities());

    const diskFiles = collectRelativeFiles(RECIPE_ROOT, RECIPE_ROOT);
    expect(manifest.files.allFiles).toEqual(diskFiles);
    expect([...manifest.files.allFiles].sort()).toEqual(manifest.files.allFiles);
  });

  it("Negative control 1: non-monotonic checkpoints fail conformance", async () => {
    const defectiveAdapter: CarrierTrackingPort = {
      providerKind: AFTERSHIP_PROVIDER_KIND,
      capabilities: {
        registerTracking: false,
        lookupTracking: true,
        webhookNormalization: false,
      },
      async lookupTracking(req) {
        if (req.trackingNumber.trim().length === 0) {
          return {
            ok: false,
            reason: "invalid_tracking_number",
            retryable: false,
            message: "Blank tracking number.",
          };
        }
        return {
          ok: true,
          snapshot: {
            trackingNumber: req.trackingNumber.trim(),
            carrierCode: "ups",
            status: "delivered",
            checkpoints: [
              {
                occurredAtIso: "2026-11-12T16:45:00Z",
                status: "delivered",
                message: "Delivered",
              },
              {
                occurredAtIso: "2026-11-10T09:15:00Z",
                status: "pre_transit",
                message: "Label created (out of order!)",
              },
            ],
          },
        };
      },
    };

    await expect(
      runCarrierTrackingPortConformance({
        id: "planted-non-monotonic",
        validLookup: () => ({
          adapter: defectiveAdapter,
          request: { trackingNumber: FIXTURE_TRACKING_NUMBER },
          readIoCount: () => 1,
        }),
        notFoundLookup: () => ({
          adapter: defectiveAdapter,
          request: { trackingNumber: "UNKNOWN" },
          readIoCount: () => 1,
        }),
      }),
    ).rejects.toThrow(/CARRIER_TRACKING_CONFORMANCE:non_monotonic_checkpoints/u);
  });

  it("Negative control 2: secret canary leak in error message fails conformance", async () => {
    let io = 0;
    const leakyAdapter: CarrierTrackingPort = {
      providerKind: AFTERSHIP_PROVIDER_KIND,
      capabilities: {
        registerTracking: false,
        lookupTracking: true,
        webhookNormalization: false,
      },
      async lookupTracking(req) {
        if (req.trackingNumber.trim().length === 0) {
          return {
            ok: false,
            reason: "invalid_tracking_number",
            retryable: false,
            message: `Invalid key ${FIXTURE_API_KEY}`,
          };
        }
        io += 1;
        return {
          ok: true,
          snapshot: {
            trackingNumber: req.trackingNumber.trim(),
            carrierCode: "ups",
            status: "in_transit",
            checkpoints: [],
          },
        };
      },
    };

    await expect(
      runCarrierTrackingPortConformance({
        id: "planted-secret-leak",
        sensitiveValues: [FIXTURE_API_KEY],
        validLookup: () => ({
          adapter: leakyAdapter,
          request: { trackingNumber: FIXTURE_TRACKING_NUMBER },
          readIoCount: () => io,
        }),
        notFoundLookup: () => ({
          adapter: leakyAdapter,
          request: { trackingNumber: "UNKNOWN" },
          readIoCount: () => io,
        }),
      }),
    ).rejects.toThrow(/CARRIER_TRACKING_CONFORMANCE:secret_leak/u);
  });

  it("Negative control 3: blank tracking number performing I/O fails conformance", async () => {
    let io = 0;
    const ioOnBlankAdapter: CarrierTrackingPort = {
      providerKind: AFTERSHIP_PROVIDER_KIND,
      capabilities: {
        registerTracking: false,
        lookupTracking: true,
        webhookNormalization: false,
      },
      async lookupTracking(req) {
        io += 1; // Planted defect: performs I/O before checking blank tracking number
        if (req.trackingNumber.trim().length === 0) {
          return {
            ok: false,
            reason: "invalid_tracking_number",
            retryable: false,
            message: "Blank tracking number.",
          };
        }
        const payload: AfterShipTrackingPayload = FIXTURE_IN_TRANSIT_TRACKING_PAYLOAD;
        return {
          ok: true,
          snapshot: {
            trackingNumber: payload.tracking_number!,
            carrierCode: payload.slug!,
            status: "in_transit",
            checkpoints: [],
          },
        };
      },
    };

    await expect(
      runCarrierTrackingPortConformance({
        id: "planted-io-on-blank",
        validLookup: () => ({
          adapter: ioOnBlankAdapter,
          request: { trackingNumber: FIXTURE_TRACKING_NUMBER },
          readIoCount: () => io,
        }),
        notFoundLookup: () => ({
          adapter: ioOnBlankAdapter,
          request: { trackingNumber: "UNKNOWN" },
          readIoCount: () => io,
        }),
      }),
    ).rejects.toThrow(/CARRIER_TRACKING_CONFORMANCE:refusal_performed_io/u);
  });
});
