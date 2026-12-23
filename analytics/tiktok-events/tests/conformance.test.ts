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
  normalizeAndHashPhone,
} from "@openlup/platform/marketing/server";
import {
  runConversionEventPortConformance,
  type ConversionEventAdapterTestSubject,
  type ConversionEventScenarioHarness,
} from "@openlup/platform/marketing/testing";
import { validateRecipeManifest } from "@openlup/platform/recipe-guardrails";
import {
  TIKTOK_EVENTS_API_VERSION,
  TIKTOK_EVENTS_ORIGIN,
  TIKTOK_EVENTS_STATIC_CAPABILITIES,
  TikTokEventsClientError,
  assertValidTikTokAccessToken,
  assertValidTikTokPixelCode,
  assertValidTikTokTestEventCode,
  createTikTokEventsAdapter,
  createTikTokEventsHttpClient,
  projectTikTokEventsStaticCapabilities,
  type FetchLike,
  type TikTokEventsRequestBody,
} from "../server/index.ts";
import {
  FIXTURE_ACCESS_TOKEN,
  FIXTURE_PIXEL_CODE,
  FIXTURE_RAW_EMAIL,
  FIXTURE_RAW_PHONE,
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

function makeTikTokHarness(options: { readonly testEventCode?: string } = {}): ConversionEventScenarioHarness {
  let ioCount = 0;
  const sentPayloads: TikTokEventsRequestBody[] = [];

  const fetchImpl: FetchLike = async (input, init) => {
    ioCount += 1;
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    expect(url.origin).toBe(TIKTOK_EVENTS_ORIGIN);
    expect(url.pathname).toBe(`/open_api/${TIKTOK_EVENTS_API_VERSION}/event/track/`);
    expect(url.search).toBe("");
    expect(init?.method).toBe("POST");
    expect(init?.redirect).toBe("error");

    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    expect(headers["access-token"]).toBe(FIXTURE_ACCESS_TOKEN);
    expect(headers["content-type"]).toBe("application/json");

    const parsed = JSON.parse(String(init?.body ?? "{}")) as TikTokEventsRequestBody;
    sentPayloads.push(parsed);

    return new Response(
      JSON.stringify({
        code: 0,
        message: "OK",
        request_id: `tt-req-${ioCount}`,
      }),
      {
        status: 200,
        headers: { "content-type": "application/json" },
      },
    );
  };

  const client = createTikTokEventsHttpClient({
    pixelCode: FIXTURE_PIXEL_CODE,
    accessToken: FIXTURE_ACCESS_TOKEN,
    testEventCode: options.testEventCode,
    fetchImpl,
  });

  const adapter = createTikTokEventsAdapter({ client });

  return {
    adapter,
    sampleEvent: FIXTURE_SAMPLE_EVENT,
    readIoCount: () => ioCount,
    readSentPayloads: () => sentPayloads,
  };
}

describe("analytics/tiktok-events — Stages 1 & 2 conformance", () => {
  it("Stage 1: cold-import and construction perform zero I/O and reject invalid config", () => {
    let fetchCalls = 0;
    const spyFetch: FetchLike = async () => {
      fetchCalls += 1;
      throw new Error("Unexpected network call");
    };

    const client = createTikTokEventsHttpClient({
      pixelCode: FIXTURE_PIXEL_CODE,
      accessToken: FIXTURE_ACCESS_TOKEN,
      testEventCode: FIXTURE_TEST_EVENT_CODE,
      fetchImpl: spyFetch,
    });
    const adapter = createTikTokEventsAdapter({ client });

    expect(fetchCalls).toBe(0);
    expect(adapter.capabilities).toEqual(TIKTOK_EVENTS_STATIC_CAPABILITIES);

    expect(() => assertValidTikTokPixelCode("")).toThrow(TikTokEventsClientError);
    expect(() => assertValidTikTokPixelCode("bad pixel!")).toThrow(TikTokEventsClientError);
    expect(() => assertValidTikTokAccessToken("")).toThrow(TikTokEventsClientError);
    expect(() => assertValidTikTokAccessToken("bad\ntoken")).toThrow(TikTokEventsClientError);
    expect(() => assertValidTikTokTestEventCode("bad code!")).toThrow(TikTokEventsClientError);
    expect(fetchCalls).toBe(0);
  });

  it("Stage 2: passes runConversionEventPortConformance with raw and URL-encoded secret/PII canaries", async () => {
    const subject: ConversionEventAdapterTestSubject = {
      id: "tiktok-events-v1-3",
      sensitiveValues: [
        FIXTURE_ACCESS_TOKEN,
        encodeURIComponent(FIXTURE_ACCESS_TOKEN),
        FIXTURE_RAW_EMAIL,
        encodeURIComponent(FIXTURE_RAW_EMAIL),
        FIXTURE_RAW_PHONE,
        encodeURIComponent(FIXTURE_RAW_PHONE),
      ],
      createHarness: () => makeTikTokHarness({ testEventCode: FIXTURE_TEST_EVENT_CODE }),
    };

    const evidence = await runConversionEventPortConformance([subject]);
    expect(evidence.contractVersion).toBe(CONVERSION_EVENT_CONTRACT_VERSION);
    expect(evidence.qualifications).toHaveLength(1);
    const qual = evidence.qualifications[0]!;
    expect(qual.providerKind).toBe("tiktok_events");
    expect(qual.ledger.some((entry) => entry.role === "happy" && entry.ioDelta === 1)).toBe(true);
    expect(qual.ledger.some((entry) => entry.role === "zero-io-consent" && entry.ioDelta === 0)).toBe(true);
    expect(qual.ledger.some((entry) => entry.role === "batch" && entry.ioDelta === 1)).toBe(true);
  });

  it("hashes PII, sends event_source web and test_event_code, maps TikTok API error codes, and enforces cooldown", async () => {
    let nowMs = 1_700_000_000_000;
    const capturedBodies: TikTokEventsRequestBody[] = [];
    let callNum = 0;

    const fetchImpl: FetchLike = async (_input, init) => {
      callNum += 1;
      if (callNum === 2) {
        return new Response(JSON.stringify({ code: 40100, message: "Too Many Requests" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (callNum === 3) {
        return new Response(JSON.stringify({ code: 40001, message: "Invalid access token" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      const parsed = JSON.parse(String(init?.body ?? "{}")) as TikTokEventsRequestBody;
      capturedBodies.push(parsed);
      return new Response(JSON.stringify({ code: 0, message: "OK", request_id: "tt-ok-1" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const client = createTikTokEventsHttpClient({
      pixelCode: FIXTURE_PIXEL_CODE,
      accessToken: FIXTURE_ACCESS_TOKEN,
      testEventCode: FIXTURE_TEST_EVENT_CODE,
      fetchImpl,
      clock: () => nowMs,
    });
    const adapter = createTikTokEventsAdapter({ client });

    const res = await adapter.sendEvent({
      ...FIXTURE_SAMPLE_EVENT,
      consent: { marketingAnalytics: true, adUserData: true, adPersonalization: false },
    });
    expect(res).toEqual({
      status: "sent",
      eventId: FIXTURE_SAMPLE_EVENT.eventId,
      providerKind: "tiktok_events",
      providerEventId: "tt-ok-1",
    });

    const wireBody = capturedBodies[0]!;
    expect(wireBody.event_source).toBe("web");
    expect(wireBody.event_source_id).toBe(FIXTURE_PIXEL_CODE);
    expect(wireBody.test_event_code).toBe(FIXTURE_TEST_EVENT_CODE);
    const wireEvent = wireBody.data[0]!;
    expect(wireEvent.event).toBe("CompletePayment");
    expect(wireEvent.event_id).toBe(FIXTURE_SAMPLE_EVENT.eventId);
    expect(wireEvent.limited_data_use).toBe(true);
    expect(wireEvent.user.email).toBe(normalizeAndHashEmail(FIXTURE_RAW_EMAIL));
    expect(wireEvent.user.phone).toBe(normalizeAndHashPhone(FIXTURE_RAW_PHONE));

    const serialized = JSON.stringify(wireBody);
    expect(serialized).not.toContain(FIXTURE_ACCESS_TOKEN);
    expect(serialized).not.toContain(encodeURIComponent(FIXTURE_ACCESS_TOKEN));
    expect(serialized).not.toContain(FIXTURE_RAW_EMAIL);
    expect(serialized).not.toContain(FIXTURE_RAW_PHONE);

    const rateLimited = await adapter.sendEvent({
      ...FIXTURE_SAMPLE_EVENT,
      eventId: "evt-tt-rate-1",
    });
    expect(rateLimited).toMatchObject({
      status: "refused",
      reason: "rate_limited",
      retryable: true,
    });
    expect(callNum).toBe(2);

    const cooledDown = await adapter.sendEvent({
      ...FIXTURE_SAMPLE_EVENT,
      eventId: "evt-tt-rate-2",
    });
    expect(cooledDown).toMatchObject({
      status: "refused",
      reason: "rate_limited",
      retryable: true,
    });
    expect(callNum).toBe(2);

    nowMs += 61_000;
    const authFailed = await adapter.sendEvent({
      ...FIXTURE_SAMPLE_EVENT,
      eventId: "evt-tt-auth-1",
    });
    expect(authFailed).toMatchObject({
      status: "refused",
      reason: "authentication_failed",
      retryable: false,
    });
    expect(JSON.stringify(authFailed)).not.toContain(FIXTURE_ACCESS_TOKEN);
  });

  it("recipe.json matches Manifest v1.1 schema, rejects unknown non-x-* keys, and matches staticCapabilities and allFiles", () => {
    const manifest = JSON.parse(readFileSync(resolve(RECIPE_ROOT, "recipe.json"), "utf8")) as Record<
      string,
      unknown
    >;
    expect(validateRecipeManifest(manifest)).toEqual({ ok: true, errors: [] });
    expect(validateRecipeManifest({ ...manifest, unknownTopLevelKey: true }).ok).toBe(false);
    expect(manifest["status"]).toBe("verified");
    expect(manifest["openlupPlatformRange"]).toBe("^1.17.0");
    expect(manifest["testedAgainstPlatformVersion"]).toBe("1.17.0");
    expect(manifest["staticCapabilities"]).toEqual(
      projectTikTokEventsStaticCapabilities(TIKTOK_EVENTS_STATIC_CAPABILITIES),
    );
    expect(manifest["staticCapabilities"]).toEqual(TIKTOK_EVENTS_STATIC_CAPABILITIES);

    const files = manifest["files"] as { allFiles: string[] };
    const diskFiles = collectRelativeFiles(RECIPE_ROOT, RECIPE_ROOT);
    expect(files.allFiles).toEqual(diskFiles);
    expect([...files.allFiles].sort()).toEqual(files.allFiles);
  });

  it("Negative control 1 (secret_leak): raw PII sent over the wire fails conformance", async () => {
    const sent: unknown[] = [];
    const leakyAdapter: ConversionEventPort = {
      capabilities: TIKTOK_EVENTS_STATIC_CAPABILITIES,
      async sendEvent(payload) {
        sent.push(payload);
        return { status: "sent", eventId: payload.eventId, providerKind: "tiktok_events" };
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
      capabilities: { ...TIKTOK_EVENTS_STATIC_CAPABILITIES, requiresHashedIdentifiers: false },
      async sendEvent(payload) {
        ioCount += 1;
        return { status: "sent", eventId: payload.eventId, providerKind: "tiktok_events" };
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
