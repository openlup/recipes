import {
  createOpaqueSubjectReference,
  type ConsentPushRequest,
  type SyncAudience,
  type SyncBinding,
} from "@openlup/platform/communications";
import type { SmsSendRequest } from "@openlup/platform/communications/contracts";

export const FIXTURE_NOW_MS = Date.parse("2026-04-01T12:00:00.000Z");
export const FIXTURE_TO_E164 = "+14155550188";
export const FIXTURE_KEYWORD_ID = "kw_tcpa_us_main";

export const FIXTURE_SENSITIVE_CANARIES = {
  apiKey: "ps_live_secret_canary_7k8l9m+/",
  webhookSecret: "ps_whsec_canary_abc123xyz",
  recipientPhone: FIXTURE_TO_E164,
} as const;

export const FIXTURE_BINDING: SyncBinding = Object.freeze({
  account: "acct_postscript_us",
  environment: "staging",
  namespace: "sms-marketing",
  mappingVersion: "1",
});

export const FIXTURE_AUDIENCE: Extract<SyncAudience, { readonly kind: "audience" }> = Object.freeze({
  kind: "audience",
  reference: FIXTURE_KEYWORD_ID,
});

export const FIXTURE_SUBJECT = createOpaqueSubjectReference("subj_ps_001");

export const SAMPLE_SMS_TRANSACTIONAL: SmsSendRequest = {
  idempotencyKey: "ps-tx-1001",
  toE164: FIXTURE_TO_E164,
  body: "Your subscription renewal ships tomorrow.",
  purpose: "transactional",
};

export const SAMPLE_SMS_MARKETING_VERIFIED: SmsSendRequest = {
  idempotencyKey: "ps-mkt-1002",
  toE164: FIXTURE_TO_E164,
  body: "VIP drop is open. Reply STOP to unsubscribe.",
  purpose: "marketing",
  consentVerified: true,
};

export const SAMPLE_SMS_MARKETING_UNVERIFIED: SmsSendRequest = {
  idempotencyKey: "ps-mkt-1003",
  toE164: FIXTURE_TO_E164,
  body: "VIP drop is open.",
  purpose: "marketing",
  consentVerified: false,
};

export const SAMPLE_SMS_INVALID_E164: SmsSendRequest = {
  idempotencyKey: "ps-bad-1004",
  toE164: "555-0188",
  body: "Invalid phone",
  purpose: "transactional",
};

export const SAMPLE_CONSENT_GRANT_SMS: ConsentPushRequest = {
  binding: FIXTURE_BINDING,
  audience: FIXTURE_AUDIENCE,
  subjectReference: FIXTURE_SUBJECT,
  requestId: "req-ps-grant-1",
  generation: 1,
  deadlineMs: FIXTURE_NOW_MS + 60_000,
  authorizationReference: "auth-tcpa-001",
  operation: "consent.push",
  payload: {
    action: "grant",
    consentEvidenceReference: "ev-tcpa-optin-001",
    channel: "sms",
  },
};

export const SAMPLE_CONSENT_WITHDRAW_SMS: ConsentPushRequest = {
  binding: FIXTURE_BINDING,
  audience: { kind: "account-wide" },
  subjectReference: FIXTURE_SUBJECT,
  requestId: "req-ps-withdraw-1",
  generation: 2,
  deadlineMs: FIXTURE_NOW_MS + 60_000,
  authorizationReference: "auth-tcpa-002",
  operation: "consent.push",
  payload: {
    action: "withdraw",
    consentEvidenceReference: "ev-tcpa-stop-002",
    channel: "sms",
  },
};

export const SAMPLE_CONSENT_UNSUPPORTED_EMAIL: ConsentPushRequest = {
  binding: FIXTURE_BINDING,
  audience: FIXTURE_AUDIENCE,
  subjectReference: FIXTURE_SUBJECT,
  requestId: "req-ps-email-unsupported-1",
  generation: 3,
  deadlineMs: FIXTURE_NOW_MS + 60_000,
  authorizationReference: "auth-email-003",
  operation: "consent.push",
  payload: {
    action: "grant",
    consentEvidenceReference: "ev-email-003",
    channel: "email",
  },
};
