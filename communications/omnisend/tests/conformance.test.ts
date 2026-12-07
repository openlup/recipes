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
  OMNISEND_API_ORIGIN,
  OMNISEND_API_VERSION,
  OMNISEND_CONTACTS_ENDPOINT,
  OMNISEND_EVENTS_ENDPOINT,
  OMNISEND_PROVIDER_KIND,
  createOmnisendConsentPushPort,
  createOmnisendEcommerceEventsPort,
  createOmnisendWebhookHandler,
  omnisendStaticCapabilities,
  projectOmnisendStaticCapabilities,
  type OmnisendWebhookEvent,
} from "../server/index.js";
import {
  FIXTURE_AUDIENCE,
  FIXTURE_BINDING,
  FIXTURE_NOW_MS,
  FIXTURE_SENSITIVE_CANARIES,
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

describe("recipes/communications/omnisend — Stage 1 manifest, cold-import & schema parity", () => {
  it("validates recipe.json and rejects unknown non-x-* top-level keys", () => {
    const manifest = JSON.parse(readFileSync(resolve(RECIPE_ROOT, "recipe.json"), "utf8"));
    expect(validateRecipeManifest(manifest)).toEqual({ ok: true, errors: [] });

    const bad = validateRecipeManifest({
      ...manifest,
      egressOrigins: ["http://api.omnisend.com"],
      unexpectedKey: true,
    });
    expect(bad.ok).toBe(false);
    expect(bad.errors.length).toBeGreaterThanOrEqual(2);
  });

  it("matches staticCapabilities and sorted disk allFiles inventory", () => {
    const manifest = JSON.parse(readFileSync(resolve(RECIPE_ROOT, "recipe.json"), "utf8"));
    expect(manifest.id).toBe("communications/omnisend");
    expect(manifest.status).toBe("verified");
    expect(manifest.providerKind).toBe(OMNISEND_PROVIDER_KIND);
    expect(manifest.staticCapabilities).toEqual(projectOmnisendStaticCapabilities());
    expect(omnisendStaticCapabilities).toEqual(projectOmnisendStaticCapabilities());

    const diskFiles = collectRelativeFiles(RECIPE_ROOT, RECIPE_ROOT);
    const manifestFiles = [...(manifest.files.allFiles as string[])];
    expect(manifestFiles).toEqual([...manifestFiles].sort());
    expect(manifestFiles).toEqual(diskFiles);
  });

  it("keeps server barrel import cold and inert", () => {
    expect(OMNISEND_API_ORIGIN).toBe("https://api.omnisend.com");
    expect(OMNISEND_API_VERSION).toBe("2026-03-15");
  });
});

describe("recipes/communications/omnisend — Stage 2 EcommerceEventsPort & ConsentPushPort conformance", () => {
  it("passes runEcommerceEventsPortConformance with canary scanning (raw + URL-encoded)", async () => {
    let fixtureIndex = 0;
    const responses: readonly (() => Response)[] = [
      () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
      () => new Response("unexpected", { status: 500 }),
      () =>
        new Response(
          `rate limit ${FIXTURE_SENSITIVE_CANARIES.apiKey} ${encodeURIComponent(FIXTURE_SENSITIVE_CANARIES.apiKey)}`,
          { status: 429, headers: { "retry-after": "45" } },
        ),
    ];

    const subject: EcommerceEventsConformanceSubject = {
      subjectId: "recipes-communications-omnisend-events",
      sensitiveValues: [
        FIXTURE_SENSITIVE_CANARIES.apiKey,
        encodeURIComponent(FIXTURE_SENSITIVE_CANARIES.apiKey),
      ],
      create: () => {
        const makeResp = responses[fixtureIndex++]!;
        let effects = 0;
        const adapter = createOmnisendEcommerceEventsPort({
          apiKey: FIXTURE_SENSITIVE_CANARIES.apiKey,
          binding: FIXTURE_BINDING,
          clock: () => FIXTURE_NOW_MS,
          fetchImpl: async (input, init) => {
            effects += 1;
            expect(String(input)).toBe(OMNISEND_EVENTS_ENDPOINT);
            expect(init?.redirect).toBe("error");
            const headers = new Headers(init?.headers);
            expect(headers.get("x-api-key")).toBe(FIXTURE_SENSITIVE_CANARIES.apiKey);
            expect(headers.get("omnisend-version")).toBe(OMNISEND_API_VERSION);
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
              sourceId: "evt_order_paid_429",
            },
          },
          expectedEffects: 1,
          expected: { kind: "retryable", reason: "provider", afterSeconds: 45 },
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

  it("passes runConsentPushPortConformance for email and SMS consent sync with replay", async () => {
    const subject: ConsentPushConformanceSubject = {
      subjectId: "recipes-communications-omnisend-consent",
      sensitiveValues: [
        FIXTURE_SENSITIVE_CANARIES.apiKey,
        encodeURIComponent(FIXTURE_SENSITIVE_CANARIES.apiKey),
      ],
      create: () => {
        let effects = 0;
        const adapter = createOmnisendConsentPushPort({
          apiKey: FIXTURE_SENSITIVE_CANARIES.apiKey,
          binding: FIXTURE_BINDING,
          audience: FIXTURE_AUDIENCE,
          clock: () => FIXTURE_NOW_MS,
          fetchImpl: async (input, init) => {
            effects += 1;
            expect(String(input).startsWith(`${OMNISEND_CONTACTS_ENDPOINT}/`)).toBe(true);
            expect(init?.method).toBe("PATCH");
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

  it("verifies raw-body HMAC-SHA256 webhooks and enforces byte caps", async () => {
    const events: OmnisendWebhookEvent[] = [];
    const handler = createOmnisendWebhookHandler({
      secrets: [FIXTURE_SENSITIVE_CANARIES.webhookSecret],
      clock: () => FIXTURE_NOW_MS,
      onEvent: (event) => {
        events.push(event);
      },
    });

    const body = JSON.stringify({
      event: "contact.unsubscribed",
      contactID: "cnt_omni_001",
      channel: "sms",
      occurredAt: "2026-04-01T12:00:00.000Z",
    });
    const sig = createHmac("sha256", FIXTURE_SENSITIVE_CANARIES.webhookSecret)
      .update(body, "utf8")
      .digest("hex");

    expect(
      await handler({ rawBody: body, headers: { "X-Omnisend-Signature": sig } }),
    ).toEqual({ status: 200, body: "ok" });
    expect(events).toEqual([
      {
        kind: "contact_unsubscribed",
        contactId: "cnt_omni_001",
        channel: "sms",
        occurredAt: "2026-04-01T12:00:00.000Z",
      },
    ]);

    expect(
      await handler({ rawBody: body, headers: { "X-Omnisend-Signature": "wrong" } }),
    ).toEqual({ status: 401, body: { error: "Unauthorized" } });
    expect(
      await handler({
        rawBody: "x".repeat(MAX_WEBHOOK_BODY_BYTES + 1),
        headers: { "X-Omnisend-Signature": sig },
      }),
    ).toEqual({ status: 413, body: { error: "Payload too large" } });
  });

  it("planted-defect negative control: refused export that performs I/O fails runEcommerceEventsPortConformance", async () => {
    const brokenSubject: EcommerceEventsConformanceSubject = {
      subjectId: "planted-defect-refusal-with-io",
      sensitiveValues: [FIXTURE_SENSITIVE_CANARIES.apiKey],
      create: () => {
        let effects = 0;
        return {
          adapter: {
            async exportEvent(req) {
              effects += 1;
              if (req.binding.account !== FIXTURE_BINDING.account) {
                return { kind: "refused", reason: "binding_mismatch" };
              }
              return { kind: "accepted" };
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
      /COMMUNICATIONS_CONFORMANCE:effect_count/u,
    );
  });
});
