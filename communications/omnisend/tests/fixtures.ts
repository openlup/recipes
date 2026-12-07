import {
  createOpaqueSubjectReference,
  type ConsentPushRequest,
  type EcommerceEventExportRequest,
  type SyncAudience,
  type SyncBinding,
} from "@openlup/platform/communications";

export const FIXTURE_NOW_MS = Date.parse("2026-04-01T12:00:00.000Z");

export const FIXTURE_SENSITIVE_CANARIES = {
  apiKey: "omnisend_live_key_canary_4p5q6r+/",
  webhookSecret: "omnisend_whsec_canary_9z8y7x",
} as const;

export const FIXTURE_BINDING: SyncBinding = Object.freeze({
  account: "acct_omnisend_us",
  environment: "staging",
  namespace: "marketing",
  mappingVersion: "1",
});

export const FIXTURE_OTHER_BINDING: SyncBinding = Object.freeze({
  account: "acct_other",
  environment: "staging",
  namespace: "marketing",
  mappingVersion: "1",
});

export const FIXTURE_AUDIENCE: Extract<SyncAudience, { readonly kind: "audience" }> = Object.freeze({
  kind: "audience",
  reference: "aud_omnisend_main",
});

export const FIXTURE_SUBJECT = createOpaqueSubjectReference("subj_omni_001");

export const SAMPLE_ORDER_PAID_EXPORT: EcommerceEventExportRequest = {
  binding: FIXTURE_BINDING,
  subjectReference: "subj_omni_001",
  profileId: "prof_omni_001",
  generation: 1,
  authorityReference: "auth_order_1001",
  classification: "live",
  currencyExponent: 2,
  event: {
    schemaVersion: 1,
    sourceId: "evt_order_paid_1001",
    sourceType: "order.paid",
    occurredAt: "2026-04-01T11:59:00.000Z",
    subject: { clientId: "client_omni_001" },
    data: {
      orderId: "ord_1001",
      settlementIntentId: "si_1001",
      purchaseKind: "subscription_initial",
      amountMinor: 4995,
      currency: "USD",
      lines: [{ sku: "SKU-001", quantity: 1, amountMinor: 4995 }],
    },
  },
};

export const SAMPLE_REFUSED_EXPORT: EcommerceEventExportRequest = {
  ...SAMPLE_ORDER_PAID_EXPORT,
  binding: FIXTURE_OTHER_BINDING,
};

export const SAMPLE_CONSENT_GRANT_EMAIL: ConsentPushRequest = {
  binding: FIXTURE_BINDING,
  audience: FIXTURE_AUDIENCE,
  subjectReference: FIXTURE_SUBJECT,
  requestId: "req-omni-grant-email-1",
  generation: 1,
  deadlineMs: FIXTURE_NOW_MS + 60_000,
  authorizationReference: "auth-omni-001",
  operation: "consent.push",
  payload: {
    action: "grant",
    consentEvidenceReference: "ev-omni-email-optin-001",
    channel: "email",
  },
};

export const SAMPLE_CONSENT_WITHDRAW_SMS: ConsentPushRequest = {
  binding: FIXTURE_BINDING,
  audience: { kind: "account-wide" },
  subjectReference: FIXTURE_SUBJECT,
  requestId: "req-omni-withdraw-sms-1",
  generation: 2,
  deadlineMs: FIXTURE_NOW_MS + 60_000,
  authorizationReference: "auth-omni-002",
  operation: "consent.push",
  payload: {
    action: "withdraw",
    consentEvidenceReference: "ev-omni-sms-stop-002",
    channel: "sms",
  },
};

export const SAMPLE_CONSENT_REFUSED_BINDING: ConsentPushRequest = {
  ...SAMPLE_CONSENT_GRANT_EMAIL,
  binding: FIXTURE_OTHER_BINDING,
  requestId: "req-omni-refused-binding-1",
};
