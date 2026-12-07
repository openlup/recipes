import { describe, expect, it } from "vitest";
import type { ConsentPushPort, ConsentPushRequest } from "@openlup/platform/communications";
import {
  withSmsSendGuards,
  type SmsSendRequest,
  type SmsTransport,
} from "@openlup/platform/communications/contracts";
import {
  POSTSCRIPT_MESSAGES_ENDPOINT,
  POSTSCRIPT_SUBSCRIBERS_ENDPOINT,
  createPostscriptConsentPushPort,
  createPostscriptSmsTransport,
} from "../server/index.js";
import {
  FIXTURE_AUDIENCE,
  FIXTURE_BINDING,
  FIXTURE_KEYWORD_ID,
  FIXTURE_NOW_MS,
  FIXTURE_SENSITIVE_CANARIES,
  SAMPLE_CONSENT_GRANT_SMS,
  SAMPLE_SMS_MARKETING_VERIFIED,
} from "./fixtures.js";

function createMountedPostscriptSeams(ports: {
  readonly sms: SmsTransport | null;
  readonly consent: ConsentPushPort | null;
}) {
  return {
    async sendSms(req: SmsSendRequest) {
      if (!ports.sms) throw new Error("POSTSCRIPT_SMS_NOT_MOUNTED");
      return withSmsSendGuards(ports.sms).send(req);
    },
    async syncConsent(req: ConsentPushRequest) {
      if (!ports.consent) throw new Error("POSTSCRIPT_CONSENT_NOT_MOUNTED");
      return ports.consent.push(req);
    },
  };
}

describe("recipes/communications/postscript — Stage 3 real-flow mount proof", () => {
  it("mounts Postscript SmsTransport and ConsentPushPort together through owned seams", async () => {
    const calledUrls: string[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      calledUrls.push(String(input));
      expect(init?.redirect).toBe("error");
      if (String(input) === POSTSCRIPT_MESSAGES_ENDPOINT) {
        return new Response(JSON.stringify({ id: "ps_mount_1", status: "queued" }), {
          status: 201,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const sms = createPostscriptSmsTransport({
      apiKey: FIXTURE_SENSITIVE_CANARIES.apiKey,
      defaultKeywordId: FIXTURE_KEYWORD_ID,
      fetchImpl,
      clock: () => FIXTURE_NOW_MS,
    });
    const consent = createPostscriptConsentPushPort({
      apiKey: FIXTURE_SENSITIVE_CANARIES.apiKey,
      binding: FIXTURE_BINDING,
      audience: FIXTURE_AUDIENCE,
      fetchImpl,
      clock: () => FIXTURE_NOW_MS,
    });

    const seams = createMountedPostscriptSeams({ sms, consent });
    const consentRes = await seams.syncConsent(SAMPLE_CONSENT_GRANT_SMS);
    expect(consentRes.kind).toBe("accepted");

    const smsRes = await seams.sendSms(SAMPLE_SMS_MARKETING_VERIFIED);
    expect(smsRes).toEqual({ ok: true, providerMessageId: "ps_mount_1", status: "queued" });
    expect(calledUrls).toEqual([POSTSCRIPT_SUBSCRIBERS_ENDPOINT, POSTSCRIPT_MESSAGES_ENDPOINT]);
  });

  it("negative control: unmounting Postscript ports fails dispatch", async () => {
    const unmounted = createMountedPostscriptSeams({ sms: null, consent: null });
    await expect(unmounted.sendSms(SAMPLE_SMS_MARKETING_VERIFIED)).rejects.toThrow(
      "POSTSCRIPT_SMS_NOT_MOUNTED",
    );
    await expect(unmounted.syncConsent(SAMPLE_CONSENT_GRANT_SMS)).rejects.toThrow(
      "POSTSCRIPT_CONSENT_NOT_MOUNTED",
    );
  });
});
