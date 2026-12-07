import { readdirSync, readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  runSmsTransportConformance,
  type SmsTransportConformanceSubject,
} from "@openlup/platform/communications/testing";
import { MAX_WEBHOOK_BODY_BYTES } from "@openlup/platform/adapter-kit";
import { validateRecipeManifest } from "@openlup/platform/recipe-guardrails";
import {
  TWILIO_API_ORIGIN,
  TWILIO_API_VERSION,
  TWILIO_IDEMPOTENCY_HEADER,
  TWILIO_PROVIDER_KIND,
  TWILIO_SMS_CAPABILITIES,
  buildTwilioMessagesEndpoint,
  computeTwilioSignature,
  createTwilioHttpClient,
  createTwilioSmsTransport,
  createTwilioWebhookHandler,
  projectTwilioStaticCapabilities,
  twilioStaticCapabilities,
  verifyTwilioSignature,
  type TwilioWebhookEvent,
} from "../server/index.js";
import {
  FIXTURE_ACCOUNT_SID,
  FIXTURE_FROM_E164,
  FIXTURE_MESSAGING_SERVICE_SID,
  FIXTURE_NOW_MS,
  FIXTURE_SENSITIVE_CANARIES,
  FIXTURE_TO_E164,
  FIXTURE_WEBHOOK_URL,
  SAMPLE_INVALID_RECIPIENT_SMS,
  SAMPLE_MARKETING_SMS_UNVERIFIED,
  SAMPLE_MARKETING_SMS_VERIFIED,
  SAMPLE_TRANSACTIONAL_SMS,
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

describe("recipes/communications/twilio — Stage 1 manifest, cold-import & schema parity", () => {
  it("validates recipe.json and rejects unknown non-x-* top-level keys and insecure origins", () => {
    const manifest = JSON.parse(readFileSync(resolve(RECIPE_ROOT, "recipe.json"), "utf8"));
    expect(validateRecipeManifest(manifest)).toEqual({ ok: true, errors: [] });

    const badManifest = {
      ...manifest,
      egressOrigins: ["http://api.twilio.com"],
      unexpectedTopLevelKey: "planted-defect",
    };
    const badResult = validateRecipeManifest(badManifest);
    expect(badResult.ok).toBe(false);
    expect(badResult.errors.length).toBeGreaterThanOrEqual(2);
  });

  it("matches staticCapabilities and sorted disk allFiles inventory", () => {
    const manifest = JSON.parse(readFileSync(resolve(RECIPE_ROOT, "recipe.json"), "utf8"));
    expect(manifest.id).toBe("communications/twilio");
    expect(manifest.status).toBe("exemplar");
    expect(manifest.providerKind).toBe(TWILIO_PROVIDER_KIND);
    expect(manifest.staticCapabilities).toEqual(projectTwilioStaticCapabilities());
    expect(twilioStaticCapabilities).toEqual(projectTwilioStaticCapabilities());

    const diskFiles = collectRelativeFiles(RECIPE_ROOT, RECIPE_ROOT);
    const manifestFiles = [...(manifest.files.allFiles as string[])];
    expect(manifestFiles).toEqual([...manifestFiles].sort());
    expect(manifestFiles).toEqual(diskFiles);
  });

  it("keeps server barrel import cold and inert (zero ambient I/O)", () => {
    expect(TWILIO_API_ORIGIN).toBe("https://api.twilio.com");
    expect(TWILIO_API_VERSION).toBe("2010-04-01");
    expect(TWILIO_SMS_CAPABILITIES).toEqual({
      transactional: true,
      marketing: true,
      otp: true,
      dunning: true,
      messagingServiceId: true,
      idempotencyKey: true,
    });
    expect(buildTwilioMessagesEndpoint(FIXTURE_ACCOUNT_SID)).toBe(
      `https://api.twilio.com/2010-04-01/Accounts/${FIXTURE_ACCOUNT_SID}/Messages.json`,
    );
  });
});

describe("recipes/communications/twilio — Stage 2 official SmsTransport conformance & security", () => {
  it("passes runSmsTransportConformance with canary scanning (raw + URL-encoded)", async () => {
    let fixtureIndex = 0;
    const responses: readonly (() => Response)[] = [
      () =>
        new Response(
          JSON.stringify({
            sid: "SM00000000000000000000000000000001",
            status: "queued",
            error_code: null,
          }),
          { status: 201, headers: { "content-type": "application/json" } },
        ),
      () =>
        new Response(
          JSON.stringify({
            sid: "SM00000000000000000000000000000002",
            status: "sent",
            error_code: null,
          }),
          { status: 201, headers: { "content-type": "application/json" } },
        ),
      // zero-I/O invalid recipient (never invoked)
      () => new Response("should not be called", { status: 500 }),
      // zero-I/O unverified marketing (never invoked)
      () => new Response("should not be called", { status: 500 }),
      // 429 rate-limited response containing secret canary to verify redaction
      () =>
        new Response(
          JSON.stringify({
            code: 20429,
            message: `Too many requests for ${FIXTURE_SENSITIVE_CANARIES.authToken} ${encodeURIComponent(FIXTURE_SENSITIVE_CANARIES.authToken)}`,
          }),
          {
            status: 429,
            headers: {
              "content-type": "application/json",
              "retry-after": "30",
            },
          },
        ),
    ];

    const subject: SmsTransportConformanceSubject = {
      subjectId: "recipes-communications-twilio",
      sensitiveValues: [
        FIXTURE_SENSITIVE_CANARIES.authToken,
        encodeURIComponent(FIXTURE_SENSITIVE_CANARIES.authToken),
        FIXTURE_SENSITIVE_CANARIES.recipientPhone,
      ],
      create: () => {
        const makeResp = responses[fixtureIndex++]!;
        let effects = 0;
        let forwardedIdempotencyKey: string | null = null;
        const fetchImpl: typeof fetch = async (input, init) => {
          effects += 1;
          expect(String(input)).toBe(buildTwilioMessagesEndpoint(FIXTURE_ACCOUNT_SID));
          expect(init?.redirect).toBe("error");
          const headers = new Headers(init?.headers);
          forwardedIdempotencyKey = headers.get(TWILIO_IDEMPOTENCY_HEADER);
          expect(headers.get("authorization")).toBe(
            `Basic ${Buffer.from(`${FIXTURE_ACCOUNT_SID}:${FIXTURE_SENSITIVE_CANARIES.authToken}`, "utf8").toString("base64")}`,
          );
          expect(headers.get("content-type")).toBe("application/x-www-form-urlencoded");
          return makeResp();
        };
        const adapter = createTwilioSmsTransport({
          accountSid: FIXTURE_ACCOUNT_SID,
          authToken: FIXTURE_SENSITIVE_CANARIES.authToken,
          fetchImpl,
          clock: () => FIXTURE_NOW_MS,
          defaultFrom: FIXTURE_FROM_E164,
        });
        return {
          adapter,
          readEffectCount: () => effects,
          readForwardedIdempotencyKey: () => forwardedIdempotencyKey,
        };
      },
      fixtures: [
        {
          input: SAMPLE_TRANSACTIONAL_SMS,
          expectedEffects: 1,
          expected: {
            ok: true,
            providerMessageId: "SM00000000000000000000000000000001",
            status: "queued",
          },
        },
        {
          input: SAMPLE_MARKETING_SMS_VERIFIED,
          expectedEffects: 1,
          expected: {
            ok: true,
            providerMessageId: "SM00000000000000000000000000000002",
            status: "sent",
          },
        },
        {
          input: SAMPLE_INVALID_RECIPIENT_SMS,
          expectedEffects: 0,
          expected: {
            ok: false,
            reason: "invalid_recipient",
            retryable: false,
            message: "Recipient phone number must be a valid E.164 number.",
          },
        },
        {
          input: SAMPLE_MARKETING_SMS_UNVERIFIED,
          expectedEffects: 0,
          expected: {
            ok: false,
            reason: "missing_consent",
            retryable: false,
            message: "Marketing SMS requires verified opt-in consent before dispatch.",
          },
        },
        {
          input: {
            ...SAMPLE_TRANSACTIONAL_SMS,
            idempotencyKey: "sms-rate-limit-4001",
            purpose: "dunning",
          },
          expectedEffects: 1,
          expected: {
            ok: false,
            reason: "rate_limited",
            retryable: true,
            message: "Twilio rate limited the SMS request.",
          },
        },
      ],
    };

    const evidence = await runSmsTransportConformance([subject]);
    expect(evidence.subjects).toHaveLength(1);
    expect(evidence.subjects[0]!.providerKind).toBe("twilio");
    expect(evidence.subjects[0]!.cases).toEqual([
      "sms:transactional:queued",
      "sms:marketing:sent",
      "sms:transactional:invalid_recipient",
      "sms:marketing:missing_consent",
      "sms:dunning:rate_limited",
    ]);
  });

  it("enforces Retry-After cooldown at zero I/O after a 429 response", async () => {
    let nowMs = FIXTURE_NOW_MS;
    let calls = 0;
    const client = createTwilioHttpClient({
      accountSid: FIXTURE_ACCOUNT_SID,
      authToken: FIXTURE_SENSITIVE_CANARIES.authToken,
      clock: () => nowMs,
      fetchImpl: async () => {
        calls += 1;
        if (calls === 1) {
          return new Response("Rate limit", {
            status: 429,
            headers: { "retry-after": "20" },
          });
        }
        return new Response(
          JSON.stringify({ sid: "SM_AFTER_COOLDOWN", status: "queued", error_code: null }),
          { status: 201, headers: { "content-type": "application/json" } },
        );
      },
    });
    const transport = createTwilioSmsTransport({
      client,
      defaultMessagingServiceSid: FIXTURE_MESSAGING_SERVICE_SID,
    });

    const first = await transport.send(SAMPLE_TRANSACTIONAL_SMS);
    expect(first).toEqual({
      ok: false,
      reason: "rate_limited",
      retryable: true,
      message: "Twilio rate limited the SMS request.",
    });
    expect(calls).toBe(1);

    // Still inside 20s cooldown -> 0 additional HTTP calls
    nowMs += 10_000;
    const second = await transport.send(SAMPLE_TRANSACTIONAL_SMS);
    expect(second.ok).toBe(false);
    expect(calls).toBe(1);

    // After cooldown expires -> succeeds
    nowMs += 15_000;
    const third = await transport.send(SAMPLE_TRANSACTIONAL_SMS);
    expect(third).toEqual({
      ok: true,
      providerMessageId: "SM_AFTER_COOLDOWN",
      status: "queued",
    });
    expect(calls).toBe(2);
  });

  it("verifies X-Twilio-Signature HMAC-SHA1 with key rotation, byte caps, status callbacks, and STOP opt-outs", async () => {
    const events: TwilioWebhookEvent[] = [];
    const handler = createTwilioWebhookHandler({
      webhookUrl: FIXTURE_WEBHOOK_URL,
      authTokens: [
        FIXTURE_SENSITIVE_CANARIES.authToken,
        FIXTURE_SENSITIVE_CANARIES.secondaryAuthToken,
      ],
      clock: () => FIXTURE_NOW_MS,
      onEvent: (event) => {
        events.push(event);
      },
    });

    // Delivery status signed with primary token
    const statusParams = {
      MessageSid: "SM00000000000000000000000000000099",
      MessageStatus: "delivered",
      To: FIXTURE_TO_E164,
    };
    const statusBody = new URLSearchParams(statusParams).toString();
    const statusSig = computeTwilioSignature(
      FIXTURE_WEBHOOK_URL,
      statusParams,
      FIXTURE_SENSITIVE_CANARIES.authToken,
    );

    expect(
      verifyTwilioSignature({
        webhookUrl: FIXTURE_WEBHOOK_URL,
        params: statusParams,
        signature: statusSig,
        authTokens: [FIXTURE_SENSITIVE_CANARIES.authToken],
      }),
    ).toBe(true);

    const statusRes = await handler({
      rawBody: statusBody,
      headers: { "X-Twilio-Signature": statusSig },
    });
    expect(statusRes).toEqual({ status: 200, body: "ok" });
    expect(events).toEqual([
      {
        kind: "delivery_status",
        providerMessageId: "SM00000000000000000000000000000099",
        status: "delivered",
        errorCode: null,
        occurredAt: new Date(FIXTURE_NOW_MS).toISOString(),
      },
    ]);

    // Inbound STOP signed with rotated secondary token
    const stopParams = {
      From: FIXTURE_TO_E164,
      Body: "STOP",
      OptOutType: "STOP",
      MessageSid: "SM00000000000000000000000000000100",
    };
    const stopSig = computeTwilioSignature(
      FIXTURE_WEBHOOK_URL,
      stopParams,
      FIXTURE_SENSITIVE_CANARIES.secondaryAuthToken,
    );
    const stopRes = await handler({
      rawBody: new URLSearchParams(stopParams).toString(),
      headers: { "x-twilio-signature": stopSig },
    });
    expect(stopRes).toEqual({ status: 200, body: "ok" });
    expect(events[1]).toEqual({
      kind: "sms_opt_out",
      fromE164: FIXTURE_TO_E164,
      keyword: "STOP",
      providerMessageId: "SM00000000000000000000000000000100",
      occurredAt: new Date(FIXTURE_NOW_MS).toISOString(),
    });

    // Tampered signature -> 401 with 0 new events
    const badRes = await handler({
      rawBody: statusBody,
      headers: { "x-twilio-signature": "invalid-signature-base64==" },
    });
    expect(badRes).toEqual({ status: 401, body: { error: "Unauthorized" } });
    expect(events).toHaveLength(2);

    // Oversized body -> 413 with 0 new events
    const hugeRes = await handler({
      rawBody: `Body=${"a".repeat(MAX_WEBHOOK_BODY_BYTES + 1)}`,
      headers: { "x-twilio-signature": statusSig },
    });
    expect(hugeRes).toEqual({ status: 413, body: { error: "Payload too large" } });
    expect(events).toHaveLength(2);
  });

  it("planted-defect negative control: unguarded SMS transport fails runSmsTransportConformance", async () => {
    const brokenSubject: SmsTransportConformanceSubject = {
      subjectId: "planted-defect-unguarded-sms",
      sensitiveValues: [FIXTURE_SENSITIVE_CANARIES.authToken],
      create: () => {
        let effects = 0;
        return {
          adapter: {
            providerKind: TWILIO_PROVIDER_KIND,
            capabilities: TWILIO_SMS_CAPABILITIES,
            async send() {
              effects += 1;
              return { ok: true, providerMessageId: "SM_DEFECT", status: "sent" };
            },
          },
          readEffectCount: () => effects,
          readForwardedIdempotencyKey: () => null,
        };
      },
      fixtures: [
        {
          input: SAMPLE_TRANSACTIONAL_SMS,
          expectedEffects: 1,
          expected: { ok: true, providerMessageId: "SM_DEFECT", status: "sent" },
        },
        {
          input: SAMPLE_INVALID_RECIPIENT_SMS,
          expectedEffects: 0,
          expected: {
            ok: false,
            reason: "invalid_recipient",
            retryable: false,
            message: "invalid",
          },
        },
        {
          input: SAMPLE_MARKETING_SMS_UNVERIFIED,
          expectedEffects: 0,
          expected: {
            ok: false,
            reason: "missing_consent",
            retryable: false,
            message: "missing consent",
          },
        },
        {
          input: { ...SAMPLE_TRANSACTIONAL_SMS, purpose: "dunning" },
          expectedEffects: 1,
          expected: {
            ok: false,
            reason: "rate_limited",
            retryable: true,
            message: "rate limited",
          },
        },
      ],
    };

    await expect(runSmsTransportConformance([brokenSubject])).rejects.toThrow(
      /COMMUNICATIONS_CONFORMANCE:/u,
    );
  });
});
