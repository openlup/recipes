import {
  createOpaqueSubjectReference,
  type ConsentPushRequest,
  type EcommerceEventExportRequest,
  type SyncAudience,
  type SyncBinding,
} from "@openlup/platform/communications";

export const FIXTURE_NOW_MS = Date.parse("2026-04-01T12:00:00.000Z");
export const FIXTURE_NOW_SECONDS = Math.floor(FIXTURE_NOW_MS / 1000);
export const FIXTURE_SITE_ID = "site_cio_us_001";

export const FIXTURE_SENSITIVE_CANARIES = {
  apiKey: "cio_track_secret_canary_2w3e4r+/",
  webhookSecret: "cio_whsec_canary_5t6y7u",
} as const;

export const FIXTURE_BINDING: SyncBinding = Object.freeze({
  account: "acct_customerio_us",
  environment: "staging",
  namespace: "lifecycle",
  mappingVersion: "1",
});

export const FIXTURE_OTHER_BINDING: SyncBinding = Object.freeze({
  account: "acct_other",
  environment: "staging",
  namespace: "lifecycle",
  mappingVersion: "1",
});

export const FIXTURE_AUDIENCE: Extract<SyncAudience, { readonly kind: "audience" }> = Object.freeze({
  kind: "audience",
  reference: "aud_cio_main",
});

export const FIXTURE_SUBJECT = createOpaqueSubjectReference("subj_cio_001");

export const SAMPLE_ORDER_PAID_EXPORT: EcommerceEventExportRequest = {
  binding: FIXTURE_BINDING,
  subjectReference: "subj_cio_001",
  profileId: "prof_cio_001",
  generation: 1,
  authorityReference: "auth_cio_order_1001",
  classification: "live",
  currencyExponent: 2,
  event: {
    schemaVersion: 1,
    sourceId: "evt_cio_order_paid_1001",
    sourceType: "order.paid",
    occurredAt: "2026-04-01T11:59:00.000Z",
    subject: { clientId: "client_cio_001" },
    data: {
      orderId: "ord_cio_1001",
      settlementIntentId: "si_cio_1001",
      purchaseKind: "renewal",
      amountMinor: 3900,
      currency: "USD",
      lines: [{ sku: "SKU-CIO-1", quantity: 1, amountMinor: 3900 }],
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
  requestId: "req-cio-grant-email-1",
  generation: 1,
  deadlineMs: FIXTURE_NOW_MS + 60_000,
  authorizationReference: "auth-cio-001",
  operation: "consent.push",
  payload: {
    action: "grant",
    consentEvidenceReference: "ev-cio-email-optin-001",
    channel: "email",
  },
};

export const SAMPLE_CONSENT_WITHDRAW_SMS: ConsentPushRequest = {
  binding: FIXTURE_BINDING,
  audience: { kind: "account-wide" },
  subjectReference: FIXTURE_SUBJECT,
  requestId: "req-cio-withdraw-sms-1",
  generation: 2,
  deadlineMs: FIXTURE_NOW_MS + 60_000,
  authorizationReference: "auth-cio-002",
  operation: "consent.push",
  payload: {
    action: "withdraw",
    consentEvidenceReference: "ev-cio-sms-stop-002",
    channel: "sms",
  },
};

export const SAMPLE_CONSENT_REFUSED_BINDING: ConsentPushRequest = {
  ...SAMPLE_CONSENT_GRANT_EMAIL,
  binding: FIXTURE_OTHER_BINDING,
  requestId: "req-cio-refused-binding-1",
};
