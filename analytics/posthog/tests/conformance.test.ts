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
  POSTHOG_EU_ORIGIN,
  POSTHOG_STATIC_CAPABILITIES,
  POSTHOG_US_ORIGIN,
  PostHogClientError,
  assertValidPostHogApiKey,
  assertValidPostHogOrigin,
  createPostHogConversionAdapter,
  createPostHogHttpClient,
  projectPostHogStaticCapabilities,
  type FetchLike,
  type PostHogBatchRequestBody,
  type PostHogEventRecord,
} from "../server/index.ts";
import {
  FIXTURE_API_KEY,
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

function makePostHogHarness(options: { readonly host?: string } = {}): ConversionEventScenarioHarness {
  const expectedOrigin = options.host ?? POSTHOG_US_ORIGIN;
  let ioCount = 0;
  const sentEventBatches: (readonly PostHogEventRecord[])[] = [];

  const fetchImpl: FetchLike = async (input, init) => {
    ioCount += 1;
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    expect(url.origin).toBe(expectedOrigin);
    expect(url.pathname).toBe("/batch/");
    expect(url.search).toBe("");
    expect(init?.method).toBe("POST");
    expect(init?.redirect).toBe("error");

    const parsed = JSON.parse(String(init?.body ?? "{}")) as PostHogBatchRequestBody;
    expect(parsed.api_key).toBe(FIXTURE_API_KEY);
    sentEventBatches.push(parsed.batch);

    return new Response(JSON.stringify({ status: 1 }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };

  const client = createPostHogHttpClient({
    apiKey: FIXTURE_API_KEY,
    host: options.host,
    fetchImpl,
  });

  const adapter = createPostHogConversionAdapter({ client });

  return {
    adapter,
    sampleEvent: FIXTURE_SAMPLE_EVENT,
    readIoCount: () => ioCount,
    readSentPayloads: () => sentEventBatches,
  };
}

describe("analytics/posthog — Stages 1 & 2 conformance", () => {
  it("Stage 1: cold-import and construction perform zero I/O and reject invalid config", () => {
    let fetchCalls = 0;
    const spyFetch: FetchLike = async () => {
      fetchCalls += 1;
      throw new Error("Unexpected network call");
    };

    const usClient = createPostHogHttpClient({
      apiKey: FIXTURE_API_KEY,
      fetchImpl: spyFetch,
    });
    expect(usClient.origin).toBe(POSTHOG_US_ORIGIN);

    const euClient = createPostHogHttpClient({
      apiKey: FIXTURE_API_KEY,
      host: POSTHOG_EU_ORIGIN,
      fetchImpl: spyFetch,
    });
    expect(euClient.origin).toBe(POSTHOG_EU_ORIGIN);

    const adapter = createPostHogConversionAdapter({ client: usClient });
    expect(fetchCalls).toBe(0);
    expect(adapter.capabilities).toEqual(POSTHOG_STATIC_CAPABILITIES);

    expect(() => assertValidPostHogApiKey("")).toThrow(PostHogClientError);
    expect(() => assertValidPostHogApiKey("bad\nkey")).toThrow(PostHogClientError);
    expect(() => assertValidPostHogOrigin("http://us.i.posthog.com")).toThrow(PostHogClientError);
    expect(() => assertValidPostHogOrigin("https://us.i.posthog.com/path")).toThrow(PostHogClientError);
    expect(() => assertValidPostHogOrigin("https://user:pass@us.i.posthog.com")).toThrow(
      PostHogClientError,
    );
    expect(fetchCalls).toBe(0);
  });

  it("Stage 2: passes runConversionEventPortConformance with raw and URL-encoded secret/PII canaries", async () => {
    const subject: ConversionEventAdapterTestSubject = {
      id: "posthog-batch-v1",
      sensitiveValues: [
        FIXTURE_API_KEY,
        encodeURIComponent(FIXTURE_API_KEY),
        FIXTURE_RAW_EMAIL,
        encodeURIComponent(FIXTURE_RAW_EMAIL),
        FIXTURE_RAW_PHONE,
        encodeURIComponent(FIXTURE_RAW_PHONE),
      ],
      createHarness: () => makePostHogHarness({ host: POSTHOG_EU_ORIGIN }),
    };

    const evidence = await runConversionEventPortConformance([subject]);
    expect(evidence.contractVersion).toBe(CONVERSION_EVENT_CONTRACT_VERSION);
    expect(evidence.qualifications).toHaveLength(1);
    const qual = evidence.qualifications[0]!;
    expect(qual.providerKind).toBe("posthog");
    expect(qual.ledger.some((entry) => entry.role === "happy" && entry.ioDelta === 1)).toBe(true);
    expect(qual.ledger.some((entry) => entry.role === "zero-io-consent" && entry.ioDelta === 0)).toBe(true);
    expect(qual.ledger.some((entry) => entry.role === "batch" && entry.ioDelta === 1)).toBe(true);
  });

  it("sets $insert_id, hashes PII and distinct_id when externalId is absent, and enforces Retry-After cooldown", async () => {
    let nowMs = 1_700_000_000_000;
    const capturedBatches: PostHogBatchRequestBody[] = [];
    let callNum = 0;

    const fetchImpl: FetchLike = async (_input, init) => {
      callNum += 1;
      if (callNum === 2) {
        return new Response("rate limited", {
          status: 429,
          headers: { "retry-after": "25" },
        });
      }
      if (callNum === 3) {
        return new Response("unauthorized", { status: 401 });
      }
      const parsed = JSON.parse(String(init?.body ?? "{}")) as PostHogBatchRequestBody;
      capturedBatches.push(parsed);
      return new Response(JSON.stringify({ status: 1 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const client = createPostHogHttpClient({
      apiKey: FIXTURE_API_KEY,
      host: POSTHOG_EU_ORIGIN,
      fetchImpl,
      clock: () => nowMs,
    });
    const adapter = createPostHogConversionAdapter({ client });

    // Send event without externalId to verify privacy-respecting hashed distinct_id fallback
    const res = await adapter.sendEvent({
      ...FIXTURE_SAMPLE_EVENT,
      user: {
        email: FIXTURE_RAW_EMAIL,
        phone: FIXTURE_RAW_PHONE,
        firstName: FIXTURE_RAW_FIRST_NAME,
        lastName: FIXTURE_RAW_LAST_NAME,
        postalCode: FIXTURE_RAW_POSTAL,
        countryCode: "US",
      },
    });
    expect(res).toEqual({
      status: "sent",
      eventId: FIXTURE_SAMPLE_EVENT.eventId,
      providerKind: "posthog",
      providerEventId: FIXTURE_SAMPLE_EVENT.eventId,
    });

    const wireRecord = capturedBatches[0]!.batch[0]!;
    expect(wireRecord.event).toBe("purchase");
    expect(wireRecord.distinct_id).toBe(`sha256:em:${normalizeAndHashEmail(FIXTURE_RAW_EMAIL)}`);
    expect(wireRecord.properties.$insert_id).toBe(FIXTURE_SAMPLE_EVENT.eventId);
    expect(wireRecord.properties.email_sha256).toBe(normalizeAndHashEmail(FIXTURE_RAW_EMAIL));
    expect(wireRecord.properties.phone_sha256).toBe(normalizeAndHashPhone(FIXTURE_RAW_PHONE));
    expect(wireRecord.properties.first_name_sha256).toBe(normalizeAndHashName(FIXTURE_RAW_FIRST_NAME));
    expect(wireRecord.properties.last_name_sha256).toBe(normalizeAndHashName(FIXTURE_RAW_LAST_NAME));
    expect(wireRecord.properties.postal_code_sha256).toBe(
      normalizeAndHashPostalCode(FIXTURE_RAW_POSTAL),
    );

    const serializedEvent = JSON.stringify(wireRecord);
    expect(serializedEvent).not.toContain(FIXTURE_RAW_EMAIL);
    expect(serializedEvent).not.toContain(FIXTURE_RAW_PHONE);
    expect(serializedEvent).not.toContain(FIXTURE_API_KEY);

    const rateLimited = await adapter.sendEvent({
      ...FIXTURE_SAMPLE_EVENT,
      eventId: "evt-ph-rate-1",
    });
    expect(rateLimited).toMatchObject({
      status: "refused",
      reason: "rate_limited",
      retryable: true,
      retryAfterSeconds: 25,
    });
    expect(callNum).toBe(2);

    const cooledDown = await adapter.sendEvent({
      ...FIXTURE_SAMPLE_EVENT,
      eventId: "evt-ph-rate-2",
    });
    expect(cooledDown).toMatchObject({
      status: "refused",
      reason: "rate_limited",
      retryable: true,
    });
    expect(callNum).toBe(2);

    nowMs += 26_000;
    const authFailed = await adapter.sendEvent({
      ...FIXTURE_SAMPLE_EVENT,
      eventId: "evt-ph-auth-1",
    });
    expect(authFailed).toMatchObject({
      status: "refused",
      reason: "authentication_failed",
      retryable: false,
    });
    expect(JSON.stringify(authFailed)).not.toContain(FIXTURE_API_KEY);
    expect(JSON.stringify(authFailed)).not.toContain(encodeURIComponent(FIXTURE_API_KEY));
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
      projectPostHogStaticCapabilities(POSTHOG_STATIC_CAPABILITIES),
    );
    expect(manifest["staticCapabilities"]).toEqual(POSTHOG_STATIC_CAPABILITIES);

    const files = manifest["files"] as { allFiles: string[] };
    const diskFiles = collectRelativeFiles(RECIPE_ROOT, RECIPE_ROOT);
    expect(files.allFiles).toEqual(diskFiles);
    expect([...files.allFiles].sort()).toEqual(files.allFiles);
  });

  it("Negative control 1 (secret_leak): raw PII sent over the wire fails conformance", async () => {
    const sent: unknown[] = [];
    const leakyAdapter: ConversionEventPort = {
      capabilities: POSTHOG_STATIC_CAPABILITIES,
      async sendEvent(payload) {
        sent.push(payload);
        return { status: "sent", eventId: payload.eventId, providerKind: "posthog" };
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
      capabilities: { ...POSTHOG_STATIC_CAPABILITIES, requiresHashedIdentifiers: false },
      async sendEvent(payload) {
        ioCount += 1;
        return { status: "sent", eventId: payload.eventId, providerKind: "posthog" };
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
