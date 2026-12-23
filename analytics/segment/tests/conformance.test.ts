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
  SEGMENT_EU_ORIGIN,
  SEGMENT_STATIC_CAPABILITIES,
  SEGMENT_US_ORIGIN,
  SegmentClientError,
  assertValidSegmentOrigin,
  assertValidSegmentWriteKey,
  createSegmentConversionAdapter,
  createSegmentHttpClient,
  projectSegmentStaticCapabilities,
  type FetchLike,
  type SegmentBatchRequestBody,
  type SegmentTrackRecord,
} from "../server/index.ts";
import {
  FIXTURE_RAW_EMAIL,
  FIXTURE_RAW_FIRST_NAME,
  FIXTURE_RAW_LAST_NAME,
  FIXTURE_RAW_PHONE,
  FIXTURE_RAW_POSTAL,
  FIXTURE_SAMPLE_EVENT,
  FIXTURE_WRITE_KEY,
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

function makeSegmentHarness(options: { readonly host?: string } = {}): ConversionEventScenarioHarness {
  const expectedOrigin = options.host ?? SEGMENT_US_ORIGIN;
  const expectedAuth = `Basic ${Buffer.from(`${FIXTURE_WRITE_KEY}:`, "utf8").toString("base64")}`;
  let ioCount = 0;
  const sentEventBatches: (readonly SegmentTrackRecord[])[] = [];

  const fetchImpl: FetchLike = async (input, init) => {
    ioCount += 1;
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    expect(url.origin).toBe(expectedOrigin);
    expect(url.pathname).toBe("/v1/batch");
    expect(url.search).toBe("");
    expect(init?.method).toBe("POST");
    expect(init?.redirect).toBe("error");

    const headers = new Headers(init?.headers);
    expect(headers.get("authorization")).toBe(expectedAuth);

    const parsed = JSON.parse(String(init?.body ?? "{}")) as SegmentBatchRequestBody;
    expect(typeof parsed.sentAt).toBe("string");
    sentEventBatches.push(parsed.batch);

    return new Response(JSON.stringify({ success: true }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };

  const client = createSegmentHttpClient({
    writeKey: FIXTURE_WRITE_KEY,
    host: options.host,
    fetchImpl,
    clock: () => 1_700_000_000_000,
  });

  const adapter = createSegmentConversionAdapter({ client });

  return {
    adapter,
    sampleEvent: FIXTURE_SAMPLE_EVENT,
    readIoCount: () => ioCount,
    readSentPayloads: () => sentEventBatches,
  };
}

describe("analytics/segment — Stages 1 & 2 conformance", () => {
  it("Stage 1: cold-import and construction perform zero I/O and reject invalid config", () => {
    let fetchCalls = 0;
    const spyFetch: FetchLike = async () => {
      fetchCalls += 1;
      throw new Error("Unexpected network call");
    };

    const usClient = createSegmentHttpClient({
      writeKey: FIXTURE_WRITE_KEY,
      fetchImpl: spyFetch,
    });
    expect(usClient.origin).toBe(SEGMENT_US_ORIGIN);

    const euClient = createSegmentHttpClient({
      writeKey: FIXTURE_WRITE_KEY,
      host: SEGMENT_EU_ORIGIN,
      fetchImpl: spyFetch,
    });
    expect(euClient.origin).toBe(SEGMENT_EU_ORIGIN);

    const adapter = createSegmentConversionAdapter({ client: usClient });
    expect(fetchCalls).toBe(0);
    expect(adapter.capabilities).toEqual(SEGMENT_STATIC_CAPABILITIES);

    expect(() => assertValidSegmentWriteKey("")).toThrow(SegmentClientError);
    expect(() => assertValidSegmentWriteKey("bad:key")).toThrow(SegmentClientError);
    expect(() => assertValidSegmentWriteKey("bad\nkey")).toThrow(SegmentClientError);
    expect(() => assertValidSegmentOrigin("http://api.segment.io")).toThrow(SegmentClientError);
    expect(() => assertValidSegmentOrigin("https://api.segment.io/v1")).toThrow(SegmentClientError);
    expect(() => assertValidSegmentOrigin("https://user:pass@api.segment.io")).toThrow(
      SegmentClientError,
    );
    expect(fetchCalls).toBe(0);
  });

  it("Stage 2: passes runConversionEventPortConformance with raw and URL-encoded secret/PII canaries", async () => {
    const basicToken = Buffer.from(`${FIXTURE_WRITE_KEY}:`, "utf8").toString("base64");
    const subject: ConversionEventAdapterTestSubject = {
      id: "segment-http-v1",
      sensitiveValues: [
        FIXTURE_WRITE_KEY,
        encodeURIComponent(FIXTURE_WRITE_KEY),
        basicToken,
        FIXTURE_RAW_EMAIL,
        encodeURIComponent(FIXTURE_RAW_EMAIL),
        FIXTURE_RAW_PHONE,
        encodeURIComponent(FIXTURE_RAW_PHONE),
      ],
      createHarness: () => makeSegmentHarness({ host: SEGMENT_EU_ORIGIN }),
    };

    const evidence = await runConversionEventPortConformance([subject]);
    expect(evidence.contractVersion).toBe(CONVERSION_EVENT_CONTRACT_VERSION);
    expect(evidence.qualifications).toHaveLength(1);
    const qual = evidence.qualifications[0]!;
    expect(qual.providerKind).toBe("segment");
    expect(qual.ledger.some((entry) => entry.role === "happy" && entry.ioDelta === 1)).toBe(true);
    expect(qual.ledger.some((entry) => entry.role === "zero-io-consent" && entry.ioDelta === 0)).toBe(true);
    expect(qual.ledger.some((entry) => entry.role === "batch" && entry.ioDelta === 1)).toBe(true);
  });

  it("sets messageId, hashes PII and anonymousId when externalId is absent, uses Basic Auth, and enforces Retry-After cooldown", async () => {
    let nowMs = 1_700_000_000_000;
    const capturedBatches: SegmentBatchRequestBody[] = [];
    const capturedAuthHeaders: (string | null)[] = [];
    let callNum = 0;

    const fetchImpl: FetchLike = async (_input, init) => {
      callNum += 1;
      capturedAuthHeaders.push(new Headers(init?.headers).get("authorization"));
      if (callNum === 2) {
        return new Response("rate limited", {
          status: 429,
          headers: { "retry-after": "30" },
        });
      }
      if (callNum === 3) {
        return new Response("unauthorized", { status: 401 });
      }
      const parsed = JSON.parse(String(init?.body ?? "{}")) as SegmentBatchRequestBody;
      capturedBatches.push(parsed);
      return new Response(JSON.stringify({ success: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const client = createSegmentHttpClient({
      writeKey: FIXTURE_WRITE_KEY,
      host: SEGMENT_EU_ORIGIN,
      fetchImpl,
      clock: () => nowMs,
    });
    const adapter = createSegmentConversionAdapter({ client });

    // Send event without externalId to verify privacy-respecting hashed anonymousId fallback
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
      providerKind: "segment",
      providerEventId: FIXTURE_SAMPLE_EVENT.eventId,
    });

    const expectedAuth = `Basic ${Buffer.from(`${FIXTURE_WRITE_KEY}:`, "utf8").toString("base64")}`;
    expect(capturedAuthHeaders[0]).toBe(expectedAuth);

    const wireRecord = capturedBatches[0]!.batch[0]!;
    expect(wireRecord.type).toBe("track");
    expect(wireRecord.messageId).toBe(FIXTURE_SAMPLE_EVENT.eventId);
    expect(wireRecord.event).toBe("purchase");
    expect(wireRecord.userId).toBeUndefined();
    expect(wireRecord.anonymousId).toBe(`sha256:em:${normalizeAndHashEmail(FIXTURE_RAW_EMAIL)}`);
    expect(wireRecord.context.traits?.email_sha256).toBe(normalizeAndHashEmail(FIXTURE_RAW_EMAIL));
    expect(wireRecord.context.traits?.phone_sha256).toBe(normalizeAndHashPhone(FIXTURE_RAW_PHONE));
    expect(wireRecord.context.traits?.first_name_sha256).toBe(
      normalizeAndHashName(FIXTURE_RAW_FIRST_NAME),
    );
    expect(wireRecord.context.traits?.last_name_sha256).toBe(
      normalizeAndHashName(FIXTURE_RAW_LAST_NAME),
    );
    expect(wireRecord.context.traits?.postal_code_sha256).toBe(
      normalizeAndHashPostalCode(FIXTURE_RAW_POSTAL),
    );

    const serializedEvent = JSON.stringify(wireRecord);
    expect(serializedEvent).not.toContain(FIXTURE_RAW_EMAIL);
    expect(serializedEvent).not.toContain(FIXTURE_RAW_PHONE);
    expect(serializedEvent).not.toContain(FIXTURE_WRITE_KEY);

    const rateLimited = await adapter.sendEvent({
      ...FIXTURE_SAMPLE_EVENT,
      eventId: "evt-seg-rate-1",
    });
    expect(rateLimited).toMatchObject({
      status: "refused",
      reason: "rate_limited",
      retryable: true,
      retryAfterSeconds: 30,
    });
    expect(callNum).toBe(2);

    const cooledDown = await adapter.sendEvent({
      ...FIXTURE_SAMPLE_EVENT,
      eventId: "evt-seg-rate-2",
    });
    expect(cooledDown).toMatchObject({
      status: "refused",
      reason: "rate_limited",
      retryable: true,
    });
    expect(callNum).toBe(2);

    nowMs += 31_000;
    const authFailed = await adapter.sendEvent({
      ...FIXTURE_SAMPLE_EVENT,
      eventId: "evt-seg-auth-1",
    });
    expect(authFailed).toMatchObject({
      status: "refused",
      reason: "authentication_failed",
      retryable: false,
    });
    expect(JSON.stringify(authFailed)).not.toContain(FIXTURE_WRITE_KEY);
    expect(JSON.stringify(authFailed)).not.toContain(encodeURIComponent(FIXTURE_WRITE_KEY));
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
      projectSegmentStaticCapabilities(SEGMENT_STATIC_CAPABILITIES),
    );
    expect(manifest["staticCapabilities"]).toEqual(SEGMENT_STATIC_CAPABILITIES);

    const files = manifest["files"] as { allFiles: string[] };
    const diskFiles = collectRelativeFiles(RECIPE_ROOT, RECIPE_ROOT);
    expect(files.allFiles).toEqual(diskFiles);
    expect([...files.allFiles].sort()).toEqual(files.allFiles);
  });

  it("Negative control 1 (secret_leak): raw PII sent over the wire fails conformance", async () => {
    const sent: unknown[] = [];
    const leakyAdapter: ConversionEventPort = {
      capabilities: SEGMENT_STATIC_CAPABILITIES,
      async sendEvent(payload) {
        sent.push(payload);
        return { status: "sent", eventId: payload.eventId, providerKind: "segment" };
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
      capabilities: { ...SEGMENT_STATIC_CAPABILITIES, requiresHashedIdentifiers: false },
      async sendEvent(payload) {
        ioCount += 1;
        return { status: "sent", eventId: payload.eventId, providerKind: "segment" };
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
