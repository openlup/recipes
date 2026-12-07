import { createHmac } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { MAX_WEBHOOK_BODY_BYTES } from "@openlup/platform/adapter-kit";
import { createConsentPushReceipt } from "@openlup/platform/communications";
import {
  runConsentPushPortConformance,
  runSmsTransportConformance,
  type ConsentPushConformanceSubject,
  type SmsTransportConformanceSubject,
} from "@openlup/platform/communications/testing";
import { validateRecipeManifest } from "@openlup/platform/recipe-guardrails";
import {
  POSTSCRIPT_API_ORIGIN,
  POSTSCRIPT_MESSAGES_ENDPOINT,
  POSTSCRIPT_PROVIDER_KIND,
  POSTSCRIPT_SMS_CAPABILITIES,
  POSTSCRIPT_SUBSCRIBERS_ENDPOINT,
  POSTSCRIPT_UNSUBSCRIBE_ENDPOINT,
  createPostscriptConsentPushPort,
  createPostscriptSmsTransport,
  createPostscriptWebhookHandler,
  postscriptStaticCapabilities,
  projectPostscriptStaticCapabilities,
  type PostscriptWebhookEvent,
} from "../server/index.js";
import {
  FIXTURE_AUDIENCE,
  FIXTURE_BINDING,
  FIXTURE_KEYWORD_ID,
  FIXTURE_NOW_MS,
  FIXTURE_SENSITIVE_CANARIES,
  SAMPLE_CONSENT_GRANT_SMS,
  SAMPLE_CONSENT_UNSUPPORTED_EMAIL,
  SAMPLE_CONSENT_WITHDRAW_SMS,
  SAMPLE_SMS_INVALID_E164,
  SAMPLE_SMS_MARKETING_UNVERIFIED,
  SAMPLE_SMS_MARKETING_VERIFIED,
  SAMPLE_SMS_TRANSACTIONAL,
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

describe("recipes/communications/postscript — Stage 1 manifest, cold-import & schema parity", () => {
  it("validates recipe.json and rejects unknown non-x-* top-level keys", () => {
    const manifest = JSON.parse(readFileSync(resolve(RECIPE_ROOT, "recipe.json"), "utf8"));
    expect(validateRecipeManifest(manifest)).toEqual({ ok: true, errors: [] });

    const bad = validateRecipeManifest({
      ...manifest,
      egressOrigins: ["http://api.postscript.io"],
      unknownExtraField: 123,
    });
    expect(bad.ok).toBe(false);
    expect(bad.errors.length).toBeGreaterThanOrEqual(2);
  });

  it("matches staticCapabilities and sorted disk allFiles inventory", () => {
    const manifest = JSON.parse(readFileSync(resolve(RECIPE_ROOT, "recipe.json"), "utf8"));
    expect(manifest.id).toBe("communications/postscript");
    expect(manifest.status).toBe("verified");
    expect(manifest.providerKind).toBe(POSTSCRIPT_PROVIDER_KIND);
    expect(manifest.staticCapabilities).toEqual(projectPostscriptStaticCapabilities());
    expect(postscriptStaticCapabilities).toEqual(projectPostscriptStaticCapabilities());

    const diskFiles = collectRelativeFiles(RECIPE_ROOT, RECIPE_ROOT);
    const manifestFiles = [...(manifest.files.allFiles as string[])];
    expect(manifestFiles).toEqual([...manifestFiles].sort());
    expect(manifestFiles).toEqual(diskFiles);
  });

  it("keeps server barrel import cold and inert", () => {
    expect(POSTSCRIPT_API_ORIGIN).toBe("https://api.postscript.io");
    expect(POSTSCRIPT_SMS_CAPABILITIES.idempotencyKey).toBe(true);
    expect(POSTSCRIPT_SMS_CAPABILITIES.otp).toBe(false);
  });
});

describe("recipes/communications/postscript — Stage 2 SmsTransport & ConsentPushPort conformance", () => {
  it("passes runSmsTransportConformance with canary scanning (raw + URL-encoded)", async () => {
    let fixtureIndex = 0;
    const responses: readonly (() => Response)[] = [
      () =>
        new Response(JSON.stringify({ id: "ps_msg_001", status: "queued" }), {
          status: 201,
          headers: { "content-type": "application/json" },
        }),
      () =>
        new Response(JSON.stringify({ id: "ps_msg_002", status: "sent" }), {
          status: 201,
          headers: { "content-type": "application/json" },
        }),
      () => new Response("unexpected", { status: 500 }),
      () => new Response("unexpected", { status: 500 }),
      () =>
        new Response(
          JSON.stringify({
            error: `rate limited ${FIXTURE_SENSITIVE_CANARIES.apiKey} ${encodeURIComponent(FIXTURE_SENSITIVE_CANARIES.apiKey)}`,
          }),
          {
            status: 429,
            headers: { "content-type": "application/json", "retry-after": "25" },
          },
        ),
    ];

    const subject: SmsTransportConformanceSubject = {
      subjectId: "recipes-communications-postscript-sms",
      sensitiveValues: [
        FIXTURE_SENSITIVE_CANARIES.apiKey,
        encodeURIComponent(FIXTURE_SENSITIVE_CANARIES.apiKey),
        FIXTURE_SENSITIVE_CANARIES.recipientPhone,
      ],
      create: () => {
        const makeResp = responses[fixtureIndex++]!;
        let effects = 0;
        let forwardedKey: string | null = null;
        const adapter = createPostscriptSmsTransport({
          apiKey: FIXTURE_SENSITIVE_CANARIES.apiKey,
          defaultKeywordId: FIXTURE_KEYWORD_ID,
          clock: () => FIXTURE_NOW_MS,
          fetchImpl: async (input, init) => {
            effects += 1;
            expect(String(input)).toBe(POSTSCRIPT_MESSAGES_ENDPOINT);
            expect(init?.redirect).toBe("error");
            const headers = new Headers(init?.headers);
            expect(headers.get("authorization")).toBe(
              `Bearer ${FIXTURE_SENSITIVE_CANARIES.apiKey}`,
            );
            forwardedKey = headers.get("idempotency-key");
            return makeResp();
          },
        });
        return {
          adapter,
          readEffectCount: () => effects,
          readForwardedIdempotencyKey: () => forwardedKey,
        };
      },
      fixtures: [
        {
          input: SAMPLE_SMS_TRANSACTIONAL,
          expectedEffects: 1,
          expected: { ok: true, providerMessageId: "ps_msg_001", status: "queued" },
        },
        {
          input: SAMPLE_SMS_MARKETING_VERIFIED,
          expectedEffects: 1,
          expected: { ok: true, providerMessageId: "ps_msg_002", status: "sent" },
        },
        {
          input: SAMPLE_SMS_INVALID_E164,
          expectedEffects: 0,
          expected: {
            ok: false,
            reason: "invalid_recipient",
            retryable: false,
            message: "Recipient phone number must be a valid E.164 number.",
          },
        },
        {
          input: SAMPLE_SMS_MARKETING_UNVERIFIED,
          expectedEffects: 0,
          expected: {
            ok: false,
            reason: "missing_consent",
            retryable: false,
            message: "Marketing SMS requires verified opt-in consent before dispatch.",
          },
        },
        {
          input: { ...SAMPLE_SMS_TRANSACTIONAL, idempotencyKey: "ps-rl-1", purpose: "dunning" },
          expectedEffects: 1,
          expected: {
            ok: false,
            reason: "rate_limited",
            retryable: true,
            message: "Postscript rate limited the SMS request.",
          },
        },
      ],
    };

    const evidence = await runSmsTransportConformance([subject]);
    expect(evidence.subjects[0]!.providerKind).toBe("postscript");
  });

  it("passes runConsentPushPortConformance including SMS grant, withdraw, zero-I/O refusal, and idempotent replay", async () => {
    const subject: ConsentPushConformanceSubject = {
      subjectId: "recipes-communications-postscript-consent",
      sensitiveValues: [
        FIXTURE_SENSITIVE_CANARIES.apiKey,
        encodeURIComponent(FIXTURE_SENSITIVE_CANARIES.apiKey),
      ],
      create: () => {
        let effects = 0;
        const adapter = createPostscriptConsentPushPort({
          apiKey: FIXTURE_SENSITIVE_CANARIES.apiKey,
          binding: FIXTURE_BINDING,
          audience: FIXTURE_AUDIENCE,
          clock: () => FIXTURE_NOW_MS,
          fetchImpl: async (input, init) => {
            effects += 1;
            const url = String(input);
            expect(
              url === POSTSCRIPT_SUBSCRIBERS_ENDPOINT || url === POSTSCRIPT_UNSUBSCRIBE_ENDPOINT,
            ).toBe(true);
            expect(init?.redirect).toBe("error");
            return new Response(JSON.stringify({ ok: true }), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          },
        });
        return {
          adapter,
          readEffectCount: () => effects,
        };
      },
      fixtures: [
        {
          input: SAMPLE_CONSENT_GRANT_SMS,
          expectedEffects: 1,
          replay: true,
          expected: {
            binding: SAMPLE_CONSENT_GRANT_SMS.binding,
            operation: "consent.push",
            subjectReference: SAMPLE_CONSENT_GRANT_SMS.subjectReference,
            requestId: SAMPLE_CONSENT_GRANT_SMS.requestId,
            generation: SAMPLE_CONSENT_GRANT_SMS.generation,
            kind: "accepted",
            receipt: createConsentPushReceipt(SAMPLE_CONSENT_GRANT_SMS),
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
          input: SAMPLE_CONSENT_UNSUPPORTED_EMAIL,
          expectedEffects: 0,
          expected: {
            binding: SAMPLE_CONSENT_UNSUPPORTED_EMAIL.binding,
            operation: "consent.push",
            subjectReference: SAMPLE_CONSENT_UNSUPPORTED_EMAIL.subjectReference,
            requestId: SAMPLE_CONSENT_UNSUPPORTED_EMAIL.requestId,
            generation: SAMPLE_CONSENT_UNSUPPORTED_EMAIL.generation,
            kind: "refused",
            reason: "unsupported",
          },
        },
      ],
    };

    const evidence = await runConsentPushPortConformance([subject]);
    expect(evidence.subjects[0]!.cases).toEqual([
      "consent.push:sms:grant:accepted:replay",
      "consent.push:sms:withdraw:accepted",
      "consent.push:email:grant:refused",
    ]);
  });

  it("verifies raw-body HMAC-SHA256 webhooks and rejects tampered or oversized payloads", async () => {
    const events: PostscriptWebhookEvent[] = [];
    const handler = createPostscriptWebhookHandler({
      secrets: [FIXTURE_SENSITIVE_CANARIES.webhookSecret],
      clock: () => FIXTURE_NOW_MS,
      onEvent: (event) => {
        events.push(event);
      },
    });

    const body = JSON.stringify({
      type: "subscriber.opted_out",
      subscriber_id: "sub_ps_123",
      occurred_at: "2026-04-01T12:00:00.000Z",
    });
    const sig = createHmac("sha256", FIXTURE_SENSITIVE_CANARIES.webhookSecret)
      .update(body, "utf8")
      .digest("hex");

    expect(
      await handler({ rawBody: body, headers: { "X-Postscript-Signature": sig } }),
    ).toEqual({ status: 200, body: "ok" });
    expect(events).toEqual([
      {
        kind: "subscriber_opted_out",
        subscriberId: "sub_ps_123",
        occurredAt: "2026-04-01T12:00:00.000Z",
      },
    ]);

    expect(
      await handler({ rawBody: body, headers: { "X-Postscript-Signature": "deadbeef" } }),
    ).toEqual({ status: 401, body: { error: "Unauthorized" } });
    expect(
      await handler({
        rawBody: "x".repeat(MAX_WEBHOOK_BODY_BYTES + 1),
        headers: { "X-Postscript-Signature": sig },
      }),
    ).toEqual({ status: 413, body: { error: "Payload too large" } });
    expect(events).toHaveLength(1);
  });

  it("planted-defect negative control: duplicate-effect consent replay fails runConsentPushPortConformance", async () => {
    const base = createPostscriptConsentPushPort({
      apiKey: FIXTURE_SENSITIVE_CANARIES.apiKey,
      binding: FIXTURE_BINDING,
      audience: FIXTURE_AUDIENCE,
      clock: () => FIXTURE_NOW_MS,
      fetchImpl: async () => new Response("{}", { status: 200 }),
    });
    const brokenSubject: ConsentPushConformanceSubject = {
      subjectId: "planted-defect-no-replay-idempotency",
      sensitiveValues: [FIXTURE_SENSITIVE_CANARIES.apiKey],
      create: () => {
        let effects = 0;
        return {
          adapter: {
            capabilities: base.capabilities,
            async push(req) {
              if (req.payload.channel === "email") {
                return {
                  binding: req.binding,
                  operation: req.operation,
                  subjectReference: req.subjectReference,
                  requestId: req.requestId,
                  generation: req.generation,
                  kind: "refused",
                  reason: "unsupported",
                };
              }
              effects += 1;
              return {
                binding: req.binding,
                operation: req.operation,
                subjectReference: req.subjectReference,
                requestId: req.requestId,
                generation: req.generation,
                kind: "accepted",
                receipt: createConsentPushReceipt(req),
                journal: "confirmed",
                reconcileRequired: false,
              };
            },
          },
          readEffectCount: () => effects,
        };
      },
      fixtures: [
        {
          input: SAMPLE_CONSENT_GRANT_SMS,
          expectedEffects: 1,
          replay: true,
          expected: {
            binding: SAMPLE_CONSENT_GRANT_SMS.binding,
            operation: "consent.push",
            subjectReference: SAMPLE_CONSENT_GRANT_SMS.subjectReference,
            requestId: SAMPLE_CONSENT_GRANT_SMS.requestId,
            generation: SAMPLE_CONSENT_GRANT_SMS.generation,
            kind: "accepted",
            receipt: createConsentPushReceipt(SAMPLE_CONSENT_GRANT_SMS),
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
          input: SAMPLE_CONSENT_UNSUPPORTED_EMAIL,
          expectedEffects: 0,
          expected: {
            binding: SAMPLE_CONSENT_UNSUPPORTED_EMAIL.binding,
            operation: "consent.push",
            subjectReference: SAMPLE_CONSENT_UNSUPPORTED_EMAIL.subjectReference,
            requestId: SAMPLE_CONSENT_UNSUPPORTED_EMAIL.requestId,
            generation: SAMPLE_CONSENT_UNSUPPORTED_EMAIL.generation,
            kind: "refused",
            reason: "unsupported",
          },
        },
      ],
    };

    await expect(runConsentPushPortConformance([brokenSubject])).rejects.toThrow(
      /COMMUNICATIONS_CONFORMANCE:effect_count/u,
    );
  });
});
