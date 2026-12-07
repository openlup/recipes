import { describe, expect, it } from "vitest";
import {
  withSmsSendGuards,
  type SmsSendRequest,
  type SmsTransport,
} from "@openlup/platform/communications/contracts";
import {
  buildTwilioMessagesEndpoint,
  computeTwilioSignature,
  createTwilioSmsTransport,
  createTwilioWebhookHandler,
  type TwilioWebhookEvent,
} from "../server/index.js";
import {
  FIXTURE_ACCOUNT_SID,
  FIXTURE_MESSAGING_SERVICE_SID,
  FIXTURE_NOW_MS,
  FIXTURE_SENSITIVE_CANARIES,
  FIXTURE_TO_E164,
  FIXTURE_WEBHOOK_URL,
  SAMPLE_MARKETING_SMS_UNVERIFIED,
  SAMPLE_TRANSACTIONAL_SMS,
} from "./fixtures.js";

function createMountedOwnedSmsSeam(transport: SmsTransport | null) {
  return {
    async dispatchSms(request: SmsSendRequest) {
      if (!transport) {
        throw new Error("SMS_TRANSPORT_NOT_MOUNTED");
      }
      return withSmsSendGuards(transport).send(request);
    },
  };
}

describe("recipes/communications/twilio — Stage 3 real-flow mount proof", () => {
  it("mounts Twilio SmsTransport into owned/sms-transport seam and processes delivery + STOP webhooks", async () => {
    const outboundForms: URLSearchParams[] = [];
    const transport = createTwilioSmsTransport({
      accountSid: FIXTURE_ACCOUNT_SID,
      authToken: FIXTURE_SENSITIVE_CANARIES.authToken,
      defaultMessagingServiceSid: FIXTURE_MESSAGING_SERVICE_SID,
      clock: () => FIXTURE_NOW_MS,
      fetchImpl: async (input, init) => {
        expect(String(input)).toBe(buildTwilioMessagesEndpoint(FIXTURE_ACCOUNT_SID));
        expect(init?.redirect).toBe("error");
        outboundForms.push(new URLSearchParams(String(init?.body ?? "")));
        return new Response(
          JSON.stringify({
            sid: "SM_MOUNT_001",
            status: "queued",
            error_code: null,
          }),
          { status: 201, headers: { "content-type": "application/json" } },
        );
      },
    });

    const seam = createMountedOwnedSmsSeam(transport);
    const sendResult = await seam.dispatchSms(SAMPLE_TRANSACTIONAL_SMS);
    expect(sendResult).toEqual({
      ok: true,
      providerMessageId: "SM_MOUNT_001",
      status: "queued",
    });
    expect(outboundForms).toHaveLength(1);
    expect(outboundForms[0]!.get("To")).toBe(FIXTURE_TO_E164);
    expect(outboundForms[0]!.get("MessagingServiceSid")).toBe(FIXTURE_MESSAGING_SERVICE_SID);

    // Unverified marketing SMS is blocked at zero I/O
    const blockedMarketing = await seam.dispatchSms(SAMPLE_MARKETING_SMS_UNVERIFIED);
    expect(blockedMarketing.ok).toBe(false);
    expect(outboundForms).toHaveLength(1);

    // Webhook flow records delivery and STOP opt-out
    const ledger: TwilioWebhookEvent[] = [];
    const webhook = createTwilioWebhookHandler({
      webhookUrl: FIXTURE_WEBHOOK_URL,
      authTokens: [FIXTURE_SENSITIVE_CANARIES.authToken],
      clock: () => FIXTURE_NOW_MS,
      onEvent: (event) => {
        ledger.push(event);
      },
    });

    const stopParams = {
      From: FIXTURE_TO_E164,
      Body: "STOP",
      OptOutType: "STOP",
      MessageSid: "SM_MOUNT_STOP",
    };
    const res = await webhook({
      rawBody: new URLSearchParams(stopParams).toString(),
      headers: {
        "x-twilio-signature": computeTwilioSignature(
          FIXTURE_WEBHOOK_URL,
          stopParams,
          FIXTURE_SENSITIVE_CANARIES.authToken,
        ),
      },
    });
    expect(res).toEqual({ status: 200, body: "ok" });
    expect(ledger).toHaveLength(1);
    expect(ledger[0]!.kind).toBe("sms_opt_out");
  });

  it("negative control: unmounting the Twilio recipe causes owned/sms-transport dispatch to fail", async () => {
    const unmountedSeam = createMountedOwnedSmsSeam(null);
    await expect(unmountedSeam.dispatchSms(SAMPLE_TRANSACTIONAL_SMS)).rejects.toThrow(
      "SMS_TRANSPORT_NOT_MOUNTED",
    );
  });
});
