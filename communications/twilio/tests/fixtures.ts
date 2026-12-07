import type { SmsSendRequest } from "@openlup/platform/communications/contracts";

export const FIXTURE_ACCOUNT_SID = `${"AC"}${"0".repeat(32)}`;
export const FIXTURE_MESSAGING_SERVICE_SID = `${"MG"}${"0".repeat(32)}`;
export const FIXTURE_FROM_E164 = "+14155550100";
export const FIXTURE_TO_E164 = "+14155550199";
export const FIXTURE_WEBHOOK_URL = "https://store.example.com/api/bff/communications/webhooks/twilio";
export const FIXTURE_NOW_MS = Date.parse("2026-04-01T12:00:00.000Z");

export const FIXTURE_SENSITIVE_CANARIES = {
  authToken: "twilio_live_secret_token_canary_9x8y7z+/",
  secondaryAuthToken: "twilio_rotated_secret_token_canary_1a2b3c",
  recipientPhone: FIXTURE_TO_E164,
} as const;

export const SAMPLE_TRANSACTIONAL_SMS: SmsSendRequest = {
  idempotencyKey: "sms-tx-order-1001",
  toE164: FIXTURE_TO_E164,
  fromOrMessagingServiceId: FIXTURE_MESSAGING_SERVICE_SID,
  body: "Your order #1001 has shipped.",
  purpose: "transactional",
};

export const SAMPLE_MARKETING_SMS_VERIFIED: SmsSendRequest = {
  idempotencyKey: "sms-mkt-promo-2001",
  toE164: FIXTURE_TO_E164,
  fromOrMessagingServiceId: FIXTURE_FROM_E164,
  body: "Spring restock is live. Reply STOP to opt out.",
  purpose: "marketing",
  consentVerified: true,
};

export const SAMPLE_MARKETING_SMS_UNVERIFIED: SmsSendRequest = {
  idempotencyKey: "sms-mkt-unverified-2002",
  toE164: FIXTURE_TO_E164,
  fromOrMessagingServiceId: FIXTURE_FROM_E164,
  body: "Spring restock is live.",
  purpose: "marketing",
  consentVerified: false,
};

export const SAMPLE_INVALID_RECIPIENT_SMS: SmsSendRequest = {
  idempotencyKey: "sms-bad-phone-3001",
  toE164: "415-555-0199",
  fromOrMessagingServiceId: FIXTURE_FROM_E164,
  body: "Invalid phone format",
  purpose: "transactional",
};
