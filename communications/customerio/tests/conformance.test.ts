import { createHmac } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { MAX_WEBHOOK_BODY_BYTES } from "@openlup/platform/adapter-kit";
import { createConsentPushReceipt } from "@openlup/platform/communications";
import {
  runConsentPushPortConformance,
  runEcommerceEventsPortConformance,
  type ConsentPushConformanceSubject,
  type EcommerceEventsConformanceSubject,
} from "@openlup/platform/communications/testing";
import { validateRecipeManifest } from "@openlup/platform/recipe-guardrails";
import {
  CUSTOMERIO_API_VERSION,
  CUSTOMERIO_APP_API_ORIGIN,
  CUSTOMERIO_PROVIDER_KIND,
  CUSTOMERIO_TRACK_EU_ORIGIN,
  CUSTOMERIO_TRACK_US_ORIGIN,
  createCustomerIoConsentPushPort,
  createCustomerIoEcommerceEventsPort,
  createCustomerIoWebhookHandler,
  customerIoStaticCapabilities,
  projectCustomerIoStaticCapabilities,
  resolveCustomerIoTrackOrigin,
  type CustomerIoWebhookEvent,
} from "../server/index.js";
import {
  FIXTURE_AUDIENCE,
  FIXTURE_BINDING,
  FIXTURE_NOW_MS,
  FIXTURE_NOW_SECONDS,
  FIXTURE_SENSITIVE_CANARIES,
  FIXTURE_SITE_ID,
  SAMPLE_CONSENT_GRANT_EMAIL,
  SAMPLE_CONSENT_REFUSED_BINDING,
  SAMPLE_CONSENT_WITHDRAW_SMS,
  SAMPLE_ORDER_PAID_EXPORT,
  SAMPLE_REFUSED_EXPORT,
} from "./fixtures.js";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const RECIPE_ROOT = resolve(THIS_DIR, "..");

function collectRelativeFiles(dir: string, root: string): string[] {
  const entries = readdirSync(dir, { withFileTypes: true });
  const collected: string[] = [];
  for (const entry of entries) {
    const full = resolve(dir, entry.name);
    if (entry.isDirectory()) {
      collected.push(...collectRelativeFiles(full, root));
    } else if (entry.isFile()) {
      collected.push(relative(root, full).replace(/\\/gu, "/"));
    }
  }
  return collected.sort();
}

describe("recipes/communications/customerio — Stage 1 manifest, cold-import & schema parity", () => {
  it("validates recipe.json and rejects unknown non-x-* top-level keys", () => {
    const manifest = JSON.parse(readFileSync(resolve(RECIPE_ROOT, "recipe.json"), "utf8"));
    expect(validateRecipeManifest(manifest)).toEqual({ ok: true, errors: [] });

    const bad = validateRecipeManifest({
      ...manifest,
      egressOrigins: ["http://track.customer.io"],
      strayManifestField: "nope",
    });
    expect(bad.ok).toBe(false);
    expect(bad.errors.length).toBeGreaterThanOrEqual(2);
  });

  it("matches staticCapabilities and sorted disk allFiles inventory", () => {
    const manifest = JSON.parse(readFileSync(resolve(RECIPE_ROOT, "recipe.json"), "utf8"));
    expect(manifest.id).toBe("communications/customerio");
    expect(manifest.status).toBe("verified");
    expect(manifest.providerKind).toBe(CUSTOMERIO_PROVIDER_KIND);
    expect(manifest.staticCapabilities).toEqual(projectCustomerIoStaticCapabilities());
    expect(customerIoStaticCapabilities).toEqual(projectCustomerIoStaticCapabilities());

    const diskFiles = collectRelativeFiles(RECIPE_ROOT, RECIPE_ROOT);
    const manifestFiles = [...(manifest.files.allFiles as string[])];
    expect(manifestFiles).toEqual([...manifestFiles].sort());
    expect(manifestFiles).toEqual(diskFiles);
  });

  it("keeps server barrel import cold and inert and resolves US/EU track origins", () => {
    expect(CUSTOMERIO_API_VERSION).toBe("Track v2");
    expect(CUSTOMERIO_APP_API_ORIGIN).toBe("https://api.customer.io");
    expect(resolveCustomerIoTrackOrigin("us")).toBe(CUSTOMERIO_TRACK_US_ORIGIN);
    expect(resolveCustomerIoTrackOrigin("eu")).toBe(CUSTOMERIO_TRACK_EU_ORIGIN);
  });
});

describe("recipes/communications/customerio — Stage 2 EcommerceEventsPort & ConsentPushPort conformance", () => {
  it("passes runEcommerceEventsPortConformance with canary scanning (raw + URL-encoded)", async () => {
    let fixtureIndex = 0;
    const responses: readonly (() => Response)[] = [
      () => new Response(JSON.stringify({}), { status: 200 }),
      () => new Response("unexpected", { status: 500 }),
      () =>
        new Response(
          `rate limit ${FIXTURE_SENSITIVE_CANARIES.apiKey} ${encodeURIComponent(FIXTURE_SENSITIVE_CANARIES.apiKey)}`,
          { status: 429, headers: { "retry-after": "30" } },
        ),
    ];

    const expectedAuth = `Basic ${Buffer.from(`${FIXTURE_SITE_ID}:${FIXTURE_SENSITIVE_CANARIES.apiKey}`, "utf8").toString("base64")}`;

    const subject: EcommerceEventsConformanceSubject = {
      subjectId: "recipes-communications-customerio-events",
      sensitiveValues: [
        FIXTURE_SENSITIVE_CANARIES.apiKey,
        encodeURIComponent(FIXTURE_SENSITIVE_CANARIES.apiKey),
      ],
      create: () => {
        const makeResp = responses[fixtureIndex++]!;
        let effects = 0;
        const adapter = createCustomerIoEcommerceEventsPort({
          siteId: FIXTURE_SITE_ID,
          apiKey: FIXTURE_SENSITIVE_CANARIES.apiKey,
          region: "us",
          binding: FIXTURE_BINDING,
          clock: () => FIXTURE_NOW_MS,
          fetchImpl: async (input, init) => {
            effects += 1;
            expect(String(input)).toBe(`${CUSTOMERIO_TRACK_US_ORIGIN}/api/v2/entity`);
            expect(init?.redirect).toBe("error");
            const headers = new Headers(init?.headers);
            expect(headers.get("authorization")).toBe(expectedAuth);
            return makeResp();
          },
        });
        return { adapter, readEffectCount: () => effects };
      },
      fixtures: [
        {
          input: SAMPLE_ORDER_PAID_EXPORT,
          expectedEffects: 1,
          expected: { kind: "accepted" },
        },
        {
          input: SAMPLE_REFUSED_EXPORT,
          expectedEffects: 0,
          expected: { kind: "refused", reason: "binding_mismatch" },
        },
        {
          input: {
            ...SAMPLE_ORDER_PAID_EXPORT,
            event: {
              ...SAMPLE_ORDER_PAID_EXPORT.event,
              sourceId: "evt_cio_429",
            },
          },
          expectedEffects: 1,
          expected: { kind: "retryable", reason: "provider", afterSeconds: 30 },
        },
      ],
    };

    const evidence = await runEcommerceEventsPortConformance([subject]);
    expect(evidence.subjects[0]!.cases).toEqual([
      "order.paid:accepted",
      "order.paid:refused",
      "order.paid:retryable",
    ]);
  });

  it("passes runConsentPushPortConformance with EU region origin pinning and idempotent replay", async () => {
    const subject: ConsentPushConformanceSubject = {
      subjectId: "recipes-communications-customerio-consent",
      sensitiveValues: [
        FIXTURE_SENSITIVE_CANARIES.apiKey,
        encodeURIComponent(FIXTURE_SENSITIVE_CANARIES.apiKey),
      ],
      create: () => {
        let effects = 0;
        const adapter = createCustomerIoConsentPushPort({
          siteId: FIXTURE_SITE_ID,
          apiKey: FIXTURE_SENSITIVE_CANARIES.apiKey,
          region: "eu",
          binding: FIXTURE_BINDING,
          audience: FIXTURE_AUDIENCE,
          clock: () => FIXTURE_NOW_MS,
          fetchImpl: async (input, init) => {
            effects += 1;
            expect(String(input)).toBe(`${CUSTOMERIO_TRACK_EU_ORIGIN}/api/v2/entity`);
            expect(init?.redirect).toBe("error");
            return new Response(null, { status: 204 });
          },
        });
        return { adapter, readEffectCount: () => effects };
      },
      fixtures: [
        {
          input: SAMPLE_CONSENT_GRANT_EMAIL,
          expectedEffects: 1,
          replay: true,
          expected: {
            binding: SAMPLE_CONSENT_GRANT_EMAIL.binding,
            operation: "consent.push",
            subjectReference: SAMPLE_CONSENT_GRANT_EMAIL.subjectReference,
            requestId: SAMPLE_CONSENT_GRANT_EMAIL.requestId,
            generation: SAMPLE_CONSENT_GRANT_EMAIL.generation,
            kind: "accepted",
            receipt: createConsentPushReceipt(SAMPLE_CONSENT_GRANT_EMAIL),
            journal: "confirmed",
            reconcileRequired: false,
          },
        },
        {
          input: SAMPLE_CONSENT_WITHDRAW_SMS,
          expectedEffects: 1,
          expected: {
            binding: SAMPLE_CONSENT_WITHDRAW_SMS.binding,
            operation: "consent.push",
            subjectReference: SAMPLE_CONSENT_WITHDRAW_SMS.subjectReference,
            requestId: SAMPLE_CONSENT_WITHDRAW_SMS.requestId,
            generation: SAMPLE_CONSENT_WITHDRAW_SMS.generation,
            kind: "accepted",
            receipt: createConsentPushReceipt(SAMPLE_CONSENT_WITHDRAW_SMS),
            journal: "confirmed",
            reconcileRequired: false,
          },
        },
        {
          input: SAMPLE_CONSENT_REFUSED_BINDING,
          expectedEffects: 0,
          expected: {
            binding: SAMPLE_CONSENT_REFUSED_BINDING.binding,
            operation: "consent.push",
            subjectReference: SAMPLE_CONSENT_REFUSED_BINDING.subjectReference,
            requestId: SAMPLE_CONSENT_REFUSED_BINDING.requestId,
            generation: SAMPLE_CONSENT_REFUSED_BINDING.generation,
            kind: "refused",
            reason: "binding",
          },
        },
      ],
    };

    const evidence = await runConsentPushPortConformance([subject]);
    expect(evidence.subjects[0]!.cases).toEqual([
      "consent.push:email:grant:accepted:replay",
      "consent.push:sms:withdraw:accepted",
      "consent.push:email:grant:refused",
    ]);
  });

  it("verifies canonical v0:timestamp:rawBody HMAC-SHA256 webhooks with timestamp skew guard", async () => {
    const events: CustomerIoWebhookEvent[] = [];
    const handler = createCustomerIoWebhookHandler({
      secrets: [FIXTURE_SENSITIVE_CANARIES.webhookSecret],
      clock: () => FIXTURE_NOW_MS,
      onEvent: (event) => {
        events.push(event);
      },
    });

    const body = JSON.stringify({
      event_id: "cio_evt_001",
      metric: "sms_unsubscribed",
      timestamp: FIXTURE_NOW_SECONDS,
      data: { customer_id: "cust_cio_001" },
    });
    const ts = String(FIXTURE_NOW_SECONDS);
    const sig = createHmac("sha256", FIXTURE_SENSITIVE_CANARIES.webhookSecret)
      .update(`v0:${ts}:${body}`, "utf8")
      .digest("hex");

    expect(
      await handler({
        rawBody: body,
        headers: { "X-CIO-Timestamp": ts, "X-CIO-Signature": sig },
      }),
    ).toEqual({ status: 200, body: "ok" });
    expect(events).toEqual([
      {
        kind: "sms_unsubscribed",
        customerId: "cust_cio_001",
        eventId: "cio_evt_001",
        occurredAt: new Date(FIXTURE_NOW_SECONDS * 1000).toISOString(),
      },
    ]);

    // Stale timestamp (>300s skew) -> 401
    const staleTs = String(FIXTURE_NOW_SECONDS - 600);
    const staleSig = createHmac("sha256", FIXTURE_SENSITIVE_CANARIES.webhookSecret)
      .update(`v0:${staleTs}:${body}`, "utf8")
      .digest("hex");
    expect(
      await handler({
        rawBody: body,
        headers: { "X-CIO-Timestamp": staleTs, "X-CIO-Signature": staleSig },
      }),
    ).toEqual({ status: 401, body: { error: "Unauthorized" } });

    // Oversized body -> 413
    expect(
      await handler({
        rawBody: "x".repeat(MAX_WEBHOOK_BODY_BYTES + 1),
        headers: { "X-CIO-Timestamp": ts, "X-CIO-Signature": sig },
      }),
    ).toEqual({ status: 413, body: { error: "Payload too large" } });
    expect(events).toHaveLength(1);
  });

  it("planted-defect negative control: zero retry delay fails runEcommerceEventsPortConformance", async () => {
    const brokenSubject: EcommerceEventsConformanceSubject = {
      subjectId: "planted-defect-zero-retry-delay",
      sensitiveValues: [FIXTURE_SENSITIVE_CANARIES.apiKey],
      create: () => {
        let effects = 0;
        return {
          adapter: {
            async exportEvent(req) {
              if (req.binding.account !== FIXTURE_BINDING.account) {
                return { kind: "refused", reason: "binding_mismatch" };
              }
              effects += 1;
              return { kind: "retryable", reason: "provider", afterSeconds: 0 };
            },
          },
          readEffectCount: () => effects,
        };
      },
      fixtures: [
        { input: SAMPLE_ORDER_PAID_EXPORT, expectedEffects: 1, expected: { kind: "accepted" } },
        {
          input: SAMPLE_REFUSED_EXPORT,
          expectedEffects: 0,
          expected: { kind: "refused", reason: "binding_mismatch" },
        },
        {
          input: SAMPLE_ORDER_PAID_EXPORT,
          expectedEffects: 1,
          expected: { kind: "retryable", reason: "provider", afterSeconds: 10 },
        },
      ],
    };

    await expect(runEcommerceEventsPortConformance([brokenSubject])).rejects.toThrow(
      /COMMUNICATIONS_CONFORMANCE:retry_delay/u,
    );
  });
});
