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
  GOOGLE_CONVERSIONS_ORIGIN,
  GOOGLE_CONVERSIONS_STATIC_CAPABILITIES,
  GoogleConversionsClientError,
  assertValidGoogleApiSecret,
  assertValidGoogleMeasurementId,
  createGoogleConversionsAdapter,
  createGoogleConversionsHttpClient,
  projectGoogleConversionsStaticCapabilities,
  type FetchLike,
  type GoogleGa4RequestBody,
} from "../server/index.ts";
import {
  FIXTURE_API_SECRET,
  FIXTURE_MEASUREMENT_ID,
  FIXTURE_RAW_EMAIL,
  FIXTURE_RAW_FIRST_NAME,
  FIXTURE_RAW_LAST_NAME,
  FIXTURE_RAW_PHONE,
  FIXTURE_RAW_POSTAL,
  FIXTURE_SAMPLE_EVENT,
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

function makeGoogleConversionsHarness(): ConversionEventScenarioHarness {
  let ioCount = 0;
  const sentPayloads: GoogleGa4RequestBody[] = [];

  const fetchImpl: FetchLike = async (input, init) => {
    ioCount += 1;
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    expect(url.origin).toBe(GOOGLE_CONVERSIONS_ORIGIN);
    expect(url.pathname).toBe("/mp/collect");
    expect(url.searchParams.get("measurement_id")).toBe(FIXTURE_MEASUREMENT_ID);
    expect(url.searchParams.get("api_secret")).toBe(FIXTURE_API_SECRET);
    expect(init?.method).toBe("POST");
    expect(init?.redirect).toBe("error");

    const parsed = JSON.parse(String(init?.body ?? "{}")) as GoogleGa4RequestBody;
    sentPayloads.push(parsed);

    return new Response(null, { status: 204 });
  };

  const client = createGoogleConversionsHttpClient({
    measurementId: FIXTURE_MEASUREMENT_ID,
    apiSecret: FIXTURE_API_SECRET,
    fetchImpl,
  });

  const adapter = createGoogleConversionsAdapter({ client });

  return {
    adapter,
    sampleEvent: FIXTURE_SAMPLE_EVENT,
    readIoCount: () => ioCount,
    readSentPayloads: () => sentPayloads,
  };
}

describe("analytics/google-conversions — Stages 1 & 2 conformance", () => {
  it("Stage 1: cold-import and construction perform zero I/O and reject invalid config", () => {
    let fetchCalls = 0;
    const spyFetch: FetchLike = async () => {
      fetchCalls += 1;
      throw new Error("Unexpected network call");
    };

    const client = createGoogleConversionsHttpClient({
      measurementId: FIXTURE_MEASUREMENT_ID,
      apiSecret: FIXTURE_API_SECRET,
      fetchImpl: spyFetch,
    });
    const adapter = createGoogleConversionsAdapter({ client });

    expect(fetchCalls).toBe(0);
    expect(adapter.capabilities).toEqual(GOOGLE_CONVERSIONS_STATIC_CAPABILITIES);

    expect(() => assertValidGoogleMeasurementId("")).toThrow(GoogleConversionsClientError);
    expect(() => assertValidGoogleMeasurementId("UA-12345-1")).toThrow(GoogleConversionsClientError);
    expect(() => assertValidGoogleApiSecret("")).toThrow(GoogleConversionsClientError);
    expect(() => assertValidGoogleApiSecret("bad\nsecret")).toThrow(GoogleConversionsClientError);
    expect(fetchCalls).toBe(0);
  });

  it("Stage 2: passes runConversionEventPortConformance with raw and URL-encoded secret/PII canaries", async () => {
    const subject: ConversionEventAdapterTestSubject = {
      id: "google-ga4-mp-v2",
      sensitiveValues: [
        FIXTURE_API_SECRET,
        encodeURIComponent(FIXTURE_API_SECRET),
        FIXTURE_RAW_EMAIL,
        encodeURIComponent(FIXTURE_RAW_EMAIL),
        FIXTURE_RAW_PHONE,
        encodeURIComponent(FIXTURE_RAW_PHONE),
      ],
      createHarness: () => makeGoogleConversionsHarness(),
    };

    const evidence = await runConversionEventPortConformance([subject]);
    expect(evidence.contractVersion).toBe(CONVERSION_EVENT_CONTRACT_VERSION);
    expect(evidence.qualifications).toHaveLength(1);
    const qual = evidence.qualifications[0]!;
    expect(qual.providerKind).toBe("google_conversions");
    expect(qual.ledger.some((entry) => entry.role === "happy" && entry.ioDelta === 1)).toBe(true);
    expect(qual.ledger.some((entry) => entry.role === "zero-io-consent" && entry.ioDelta === 0)).toBe(true);
    expect(qual.ledger.some((entry) => entry.role === "batch" && entry.ioDelta === 1)).toBe(true);
  });

  it("hashes Enhanced Conversions user_data, maps Consent Mode v2, and enforces Retry-After cooldown without leaking apiSecret", async () => {
    let nowMs = 1_700_000_000_000;
    const capturedBodies: GoogleGa4RequestBody[] = [];
    let callNum = 0;

    const fetchImpl: FetchLike = async (_input, init) => {
      callNum += 1;
      if (callNum === 2) {
        return new Response("rate limited", {
          status: 429,
          headers: { "retry-after": "20" },
        });
      }
      if (callNum === 3) {
        return new Response("forbidden", { status: 403 });
      }
      const parsed = JSON.parse(String(init?.body ?? "{}")) as GoogleGa4RequestBody;
      capturedBodies.push(parsed);
      return new Response(null, { status: 204 });
    };

    const client = createGoogleConversionsHttpClient({
      measurementId: FIXTURE_MEASUREMENT_ID,
      apiSecret: FIXTURE_API_SECRET,
      fetchImpl,
      clock: () => nowMs,
    });
    const adapter = createGoogleConversionsAdapter({ client });

    const res = await adapter.sendEvent({
      ...FIXTURE_SAMPLE_EVENT,
      consent: { marketingAnalytics: true, adUserData: true, adPersonalization: false },
    });
    expect(res).toEqual({
      status: "sent",
      eventId: FIXTURE_SAMPLE_EVENT.eventId,
      providerKind: "google_conversions",
      providerEventId: FIXTURE_SAMPLE_EVENT.orderId,
    });

    const wireBody = capturedBodies[0]!;
    expect(wireBody.consent).toEqual({
      ad_user_data: "GRANTED",
      ad_personalization: "DENIED",
    });
    expect(wireBody.user_data?.sha256_email_address).toEqual([normalizeAndHashEmail(FIXTURE_RAW_EMAIL)]);
    expect(wireBody.user_data?.sha256_phone_number).toEqual([normalizeAndHashPhone(FIXTURE_RAW_PHONE)]);
    expect(wireBody.user_data?.address?.[0]).toEqual({
      sha256_first_name: normalizeAndHashName(FIXTURE_RAW_FIRST_NAME),
      sha256_last_name: normalizeAndHashName(FIXTURE_RAW_LAST_NAME),
      postal_code: normalizeAndHashPostalCode(FIXTURE_RAW_POSTAL),
      country: "US",
    });
    expect(wireBody.events[0]?.params["transaction_id"]).toBe(FIXTURE_SAMPLE_EVENT.orderId);
    expect(wireBody.events[0]?.params["event_id"]).toBe(FIXTURE_SAMPLE_EVENT.eventId);

    const serialized = JSON.stringify(wireBody);
    expect(serialized).not.toContain(FIXTURE_API_SECRET);
    expect(serialized).not.toContain(encodeURIComponent(FIXTURE_API_SECRET));
    expect(serialized).not.toContain(FIXTURE_RAW_EMAIL);
    expect(serialized).not.toContain(FIXTURE_RAW_PHONE);

    const rateLimited = await adapter.sendEvent({
      ...FIXTURE_SAMPLE_EVENT,
      eventId: "evt-ga4-rate-1",
    });
    expect(rateLimited).toMatchObject({
      status: "refused",
      reason: "rate_limited",
      retryable: true,
      retryAfterSeconds: 20,
    });
    expect(callNum).toBe(2);

    const cooledDown = await adapter.sendEvent({
      ...FIXTURE_SAMPLE_EVENT,
      eventId: "evt-ga4-rate-2",
    });
    expect(cooledDown).toMatchObject({
      status: "refused",
      reason: "rate_limited",
      retryable: true,
    });
    expect(callNum).toBe(2);

    nowMs += 21_000;
    const authFailed = await adapter.sendEvent({
      ...FIXTURE_SAMPLE_EVENT,
      eventId: "evt-ga4-auth-1",
    });
    expect(authFailed).toMatchObject({
      status: "refused",
      reason: "authentication_failed",
      retryable: false,
    });
    expect(JSON.stringify(authFailed)).not.toContain(FIXTURE_API_SECRET);
    expect(JSON.stringify(authFailed)).not.toContain(encodeURIComponent(FIXTURE_API_SECRET));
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
      projectGoogleConversionsStaticCapabilities(GOOGLE_CONVERSIONS_STATIC_CAPABILITIES),
    );
    expect(manifest["staticCapabilities"]).toEqual(GOOGLE_CONVERSIONS_STATIC_CAPABILITIES);

    const files = manifest["files"] as { allFiles: string[] };
    const diskFiles = collectRelativeFiles(RECIPE_ROOT, RECIPE_ROOT);
    expect(files.allFiles).toEqual(diskFiles);
    expect([...files.allFiles].sort()).toEqual(files.allFiles);
  });

  it("Negative control 1 (secret_leak): raw PII sent over the wire fails conformance", async () => {
    const sent: unknown[] = [];
    const leakyAdapter: ConversionEventPort = {
      capabilities: GOOGLE_CONVERSIONS_STATIC_CAPABILITIES,
      async sendEvent(payload) {
        sent.push(payload);
        return { status: "sent", eventId: payload.eventId, providerKind: "google_conversions" };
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
      capabilities: { ...GOOGLE_CONVERSIONS_STATIC_CAPABILITIES, requiresHashedIdentifiers: false },
      async sendEvent(payload) {
        ioCount += 1;
        return { status: "sent", eventId: payload.eventId, providerKind: "google_conversions" };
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
