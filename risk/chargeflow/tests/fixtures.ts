import type { DisputeSubmissionRequest } from "@openlup/platform/risk/contracts";
import type { ChargeflowDisputeRecord } from "../server/index.js";

export const FIXTURE_API_KEY = "cf_test_secret+key/canary=001";
export const FIXTURE_WEBHOOK_SECRET = "cf_whsec_canary+secret/002";
export const FIXTURE_PII_EMAIL = "buyer.canary+dispute@example.test";

export const FIXTURE_ORDER_ID = "ord_2026_8841";
export const FIXTURE_PAYMENT_DISPUTE_ID = "dp_psp_99281";
export const FIXTURE_DISPUTE_REFERENCE = "cf_disp_774102";

export const FIXTURE_SUBMIT_REQUEST: DisputeSubmissionRequest = {
  idempotencyKey: "idem-cf-submit-8841",
  orderId: FIXTURE_ORDER_ID,
  paymentDisputeId: FIXTURE_PAYMENT_DISPUTE_ID,
  amountMinor: 12900,
  currencyCode: "USD",
  reasonCode: "fraudulent",
  dueByIso: "2026-12-20T23:59:59Z",
  evidence: [
    {
      kind: "order_receipt",
      description: "Signed digital order confirmation receipt.",
      contentReference: "ev_ref_receipt_8841",
    },
    {
      kind: "delivery_confirmation",
      description: "Carrier proof of delivery signed at destination.",
      contentReference: "ev_ref_pod_8841",
    },
  ],
};

export const FIXTURE_SUBMITTED_RECORD: ChargeflowDisputeRecord = {
  id: FIXTURE_DISPUTE_REFERENCE,
  status: "evidence_submitted",
  updated_at: "2026-12-08T10:15:00Z",
};

export const FIXTURE_WON_RECORD: ChargeflowDisputeRecord = {
  id: FIXTURE_DISPUTE_REFERENCE,
  status: "won",
  updated_at: "2026-12-15T14:30:00Z",
};
