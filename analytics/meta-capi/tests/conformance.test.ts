import { readdirSync, readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  CONVERSION_EVENT_CONTRACT_VERSION,
  type ConversionEventPort,
} from "@openlup/platform/marketing";
import {
  normalizeAndHashEmail,
  normalizeAndHashName,
  normalizeAndHashPhone,
  normalizeAndHashPostalCode,
} from "@openlup/platform/marketing/server";
import {
  runConversionEventPortConformance,
  type ConversionEventAdapterTestSubject,
  type ConversionEventScenarioHarness,
} from "@openlup/platform/marketing/testing";
import { validateRecipeManifest } from "@openlup/platform/recipe-guardrails";
import {
  META_CAPI_API_VERSION,
  META_CAPI_ORIGIN,
  META_CAPI_STATIC_CAPABILITIES,
  MetaCapiClientError,
  assertValidMetaAccessToken,
  assertValidMetaPixelId,
  assertValidMetaTestEventCode,
  createMetaCapiConversionAdapter,
  createMetaCapiHttpClient,
  projectMetaCapiStaticCapabilities,
  type FetchLike,
  type MetaCapiRequestBody,
} from "../server/index.ts";
import {
  FIXTURE_ACCESS_TOKEN,
  FIXTURE_PIXEL_ID,
  FIXTURE_RAW_EMAIL,
  FIXTURE_RAW_FIRST_NAME,
  FIXTURE_RAW_LAST_NAME,
  FIXTURE_RAW_PHONE,
  FIXTURE_RAW_POSTAL,
  FIXTURE_SAMPLE_EVENT,
  FIXTURE_TEST_EVENT_CODE,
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

function makeMetaCapiHarness(options: { readonly testEventCode?: string } = {}): ConversionEventScenarioHarness {
  let ioCount = 0;
  const sentPayloads: MetaCapiRequestBody[] = [];

  const fetchImpl: FetchLike = async (input, init) => {
    ioCount += 1;
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    expect(url.origin).toBe(META_CAPI_ORIGIN);
    expect(url.pathname).toBe(`/${META_CAPI_API_VERSION}/${FIXTURE_PIXEL_ID}/events`);
    expect(url.search).toBe("");
    expect(init?.method).toBe("POST");
    expect(init?.redirect).toBe("error");

    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    expect(headers["authorization"]).toBe(`Bearer ${FIXTURE_ACCESS_TOKEN}`);
    expect(headers["content-type"]).toBe("application/json");

    const parsed = JSON.parse(String(init?.body ?? "{}")) as MetaCapiRequestBody;
    sentPayloads.push(parsed);

    return new Response(
      JSON.stringify({
        events_received: parsed.data.length,
        fbtrace_id: `fbtrace-${ioCount}`,
      }),
      {
        status: 200,
        headers: { "content-type": "application/json" },
      },
    );
  };

  const client = createMetaCapiHttpClient({
    pixelId: FIXTURE_PIXEL_ID,
    accessToken: FIXTURE_ACCESS_TOKEN,
    testEventCode: options.testEventCode,
    fetchImpl,
  });

  const adapter = createMetaCapiConversionAdapter({ client });

  return {
    adapter,
    sampleEvent: FIXTURE_SAMPLE_EVENT,
    readIoCount: () => ioCount,
    readSentPayloads: () => sentPayloads,
  };
}

describe("analytics/meta-capi — Stages 1 & 2 conformance", () => {
  it("Stage 1: cold-import and construction perform zero I/O and reject invalid config", () => {
    let fetchCalls = 0;
    const spyFetch: FetchLike = async () => {
      fetchCalls += 1;
      throw new Error("Unexpected network call");
    };

    const client = createMetaCapiHttpClient({
      pixelId: FIXTURE_PIXEL_ID,
      accessToken: FIXTURE_ACCESS_TOKEN,
      testEventCode: FIXTURE_TEST_EVENT_CODE,
      fetchImpl: spyFetch,
    });
    const adapter = createMetaCapiConversionAdapter({ client });

    expect(fetchCalls).toBe(0);
    expect(adapter.capabilities).toEqual(META_CAPI_STATIC_CAPABILITIES);

    expect(() => assertValidMetaPixelId("")).toThrow(MetaCapiClientError);
    expect(() => assertValidMetaPixelId("not-a-pixel")).toThrow(MetaCapiClientError);
    expect(() => assertValidMetaAccessToken("")).toThrow(MetaCapiClientError);
    expect(() => assertValidMetaAccessToken("bad\ntoken")).toThrow(MetaCapiClientError);
    expect(() => assertValidMetaTestEventCode("bad code!")).toThrow(MetaCapiClientError);
    expect(fetchCalls).toBe(0);
  });

  it("Stage 2: passes runConversionEventPortConformance with raw and URL-encoded secret/PII canaries", async () => {
    const subject: ConversionEventAdapterTestSubject = {
      id: "meta-capi-v21",
      sensitiveValues: [
        FIXTURE_ACCESS_TOKEN,
        encodeURIComponent(FIXTURE_ACCESS_TOKEN),
        FIXTURE_RAW_EMAIL,
        encodeURIComponent(FIXTURE_RAW_EMAIL),
        FIXTURE_RAW_PHONE,
        encodeURIComponent(FIXTURE_RAW_PHONE),
      ],
      createHarness: () => makeMetaCapiHarness({ testEventCode: FIXTURE_TEST_EVENT_CODE }),
    };

    const evidence = await runConversionEventPortConformance([subject]);
    expect(evidence.contractVersion).toBe(CONVERSION_EVENT_CONTRACT_VERSION);
    expect(evidence.qualifications).toHaveLength(1);
    const qual = evidence.qualifications[0]!;
    expect(qual.providerKind).toBe("meta_capi");
    expect(qual.ledger.some((entry) => entry.role === "happy" && entry.ioDelta === 1)).toBe(true);
    expect(qual.ledger.some((entry) => entry.role === "zero-io-consent" && entry.ioDelta === 0)).toBe(true);
    expect(qual.ledger.some((entry) => entry.role === "batch" && entry.ioDelta === 1)).toBe(true);
  });

  it("hashes all PII deterministically, sends test_event_code, respects LDU, and enforces Retry-After cooldown", async () => {
    let nowMs = 1_700_000_000_000;
    const capturedBodies: MetaCapiRequestBody[] = [];
    let callNum = 0;

    const fetchImpl: FetchLike = async (_input, init) => {
      callNum += 1;
      if (callNum === 2) {
        return new Response(JSON.stringify({ error: { message: "rate_limited" } }), {
          status: 429,
          headers: {
            "content-type": "application/json",
            "retry-after": "30",
          },
        });
      }
      if (callNum === 3) {
        return new Response(JSON.stringify({ error: { message: "unauthorized" } }), {
          status: 401,
          headers: { "content-type": "application/json" },
        });
      }
      const parsed = JSON.parse(String(init?.body ?? "{}")) as MetaCapiRequestBody;
      capturedBodies.push(parsed);
      return new Response(JSON.stringify({ events_received: parsed.data.length, fbtrace_id: "trace-ok" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const client = createMetaCapiHttpClient({
      pixelId: FIXTURE_PIXEL_ID,
      accessToken: FIXTURE_ACCESS_TOKEN,
      testEventCode: FIXTURE_TEST_EVENT_CODE,
      fetchImpl,
      clock: () => nowMs,
    });
    const adapter = createMetaCapiConversionAdapter({ client });

    // 1. Happy send with LDU (adPersonalization: false)
    const firstRes = await adapter.sendEvent({
      ...FIXTURE_SAMPLE_EVENT,
      consent: { marketingAnalytics: true, adUserData: true, adPersonalization: false },
    });
    expect(firstRes).toEqual({
      status: "sent",
      eventId: FIXTURE_SAMPLE_EVENT.eventId,
      providerKind: "meta_capi",
      providerEventId: "trace-ok",
    });

    const wireBody = capturedBodies[0]!;
    expect(wireBody.test_event_code).toBe(FIXTURE_TEST_EVENT_CODE);
    const wireEvent = wireBody.data[0]!;
    expect(wireEvent.event_name).toBe("Purchase");
    expect(wireEvent.event_id).toBe(FIXTURE_SAMPLE_EVENT.eventId);
    expect(wireEvent.user_data.em).toEqual([normalizeAndHashEmail(FIXTURE_RAW_EMAIL)]);
    expect(wireEvent.user_data.ph).toEqual([normalizeAndHashPhone(FIXTURE_RAW_PHONE)]);
    expect(wireEvent.user_data.fn).toEqual([normalizeAndHashName(FIXTURE_RAW_FIRST_NAME)]);
    expect(wireEvent.user_data.ln).toEqual([normalizeAndHashName(FIXTURE_RAW_LAST_NAME)]);
    expect(wireEvent.user_data.zp).toEqual([normalizeAndHashPostalCode(FIXTURE_RAW_POSTAL)]);
    expect(wireEvent.data_processing_options).toEqual(["LDU"]);

    const serialized = JSON.stringify(wireBody);
    expect(serialized).not.toContain(FIXTURE_ACCESS_TOKEN);
    expect(serialized).not.toContain(encodeURIComponent(FIXTURE_ACCESS_TOKEN));
    expect(serialized).not.toContain(FIXTURE_RAW_EMAIL);
    expect(serialized).not.toContain(FIXTURE_RAW_PHONE);

    // 2. 429 triggers Retry-After cooldown (next call does 0 I/O while cooling down)
    const rateLimited = await adapter.sendEvent({
      ...FIXTURE_SAMPLE_EVENT,
      eventId: "evt-meta-rate-1",
    });
    expect(rateLimited).toMatchObject({
      status: "refused",
      eventId: "evt-meta-rate-1",
      reason: "rate_limited",
      retryable: true,
      retryAfterSeconds: 30,
    });
    expect(callNum).toBe(2);

    const cooledDown = await adapter.sendEvent({
      ...FIXTURE_SAMPLE_EVENT,
      eventId: "evt-meta-rate-2",
    });
    expect(cooledDown).toMatchObject({
      status: "refused",
      eventId: "evt-meta-rate-2",
      reason: "rate_limited",
      retryable: true,
    });
    expect(callNum).toBe(2);

    // Advance clock past cooldown -> 401 auth failure without leaking accessToken
    nowMs += 31_000;
    const authFailed = await adapter.sendEvent({
      ...FIXTURE_SAMPLE_EVENT,
      eventId: "evt-meta-auth-1",
    });
    expect(authFailed).toMatchObject({
      status: "refused",
      eventId: "evt-meta-auth-1",
      reason: "authentication_failed",
      retryable: false,
    });
    expect(JSON.stringify(authFailed)).not.toContain(FIXTURE_ACCESS_TOKEN);
    expect(JSON.stringify(authFailed)).not.toContain(encodeURIComponent(FIXTURE_ACCESS_TOKEN));
  });

  it("recipe.json matches Manifest v1.1 schema, rejects unknown non-x-* keys, and matches staticCapabilities and allFiles", () => {
    const manifest = JSON.parse(readFileSync(resolve(RECIPE_ROOT, "recipe.json"), "utf8")) as Record<
      string,
      unknown
    >;
    expect(validateRecipeManifest(manifest)).toEqual({ ok: true, errors: [] });
    expect(validateRecipeManifest({ ...manifest, unknownTopLevelKey: true }).ok).toBe(false);
    expect(manifest["status"]).toBe("exemplar");
    expect(manifest["openlupPlatformRange"]).toBe("^1.17.0");
    expect(manifest["testedAgainstPlatformVersion"]).toBe("1.17.0");
    expect(manifest["staticCapabilities"]).toEqual(
      projectMetaCapiStaticCapabilities(META_CAPI_STATIC_CAPABILITIES),
    );
    expect(manifest["staticCapabilities"]).toEqual(META_CAPI_STATIC_CAPABILITIES);

    const files = manifest["files"] as { allFiles: string[] };
    const diskFiles = collectRelativeFiles(RECIPE_ROOT, RECIPE_ROOT);
    expect(files.allFiles).toEqual(diskFiles);
    expect([...files.allFiles].sort()).toEqual(files.allFiles);
  });

  it("Negative control 1 (secret_leak): raw PII sent over the wire fails conformance", async () => {
    const sent: unknown[] = [];
    const leakyAdapter: ConversionEventPort = {
      capabilities: META_CAPI_STATIC_CAPABILITIES,
      async sendEvent(payload) {
        sent.push(payload);
        return { status: "sent", eventId: payload.eventId, providerKind: "meta_capi" };
      },
    };

    await expect(
      runConversionEventPortConformance([
        {
          id: "planted-pii-leak",
          createHarness: () => ({
            adapter: leakyAdapter,
            sampleEvent: FIXTURE_SAMPLE_EVENT,
            readIoCount: () => sent.length,
            readSentPayloads: () => sent,
          }),
        },
      ]),
    ).rejects.toThrow(/CONVERSION_EVENT_CONFORMANCE:secret_leak/u);
  });

  it("Negative control 2 (consent_refusal_failed): sending when consent is denied fails conformance", async () => {
    let ioCount = 0;
    const consentIgnoringAdapter: ConversionEventPort = {
      capabilities: { ...META_CAPI_STATIC_CAPABILITIES, requiresHashedIdentifiers: false },
      async sendEvent(payload) {
        ioCount += 1;
        return { status: "sent", eventId: payload.eventId, providerKind: "meta_capi" };
      },
    };

    await expect(
      runConversionEventPortConformance([
        {
          id: "planted-consent-bypass",
          createHarness: () => ({
            adapter: consentIgnoringAdapter,
            sampleEvent: FIXTURE_SAMPLE_EVENT,
            readIoCount: () => ioCount,
          }),
        },
      ]),
    ).rejects.toThrow(/CONVERSION_EVENT_CONFORMANCE:consent_refusal_failed/u);
  });
});
