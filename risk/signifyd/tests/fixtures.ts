import type {
  ExternalFraudEvaluationRequest,
  ExternalFraudOutcomeReport,
} from "@openlup/platform/risk/contracts";
import type { SignifydDecisionResponse } from "../server/index.js";

export const FIXTURE_API_KEY = "sig_test_secret+key/canary=001";
export const FIXTURE_WEBHOOK_SECRET = "sig_whsec_canary+secret/002";
export const FIXTURE_PII_EMAIL = "customer.canary+fraud@example.test";

export const FIXTURE_ORDER_ID = "ord_2026_5519";
export const FIXTURE_SIGNIFYD_ID = "sig_case_9918442";

export const FIXTURE_PRE_AUTH_REQUEST: ExternalFraudEvaluationRequest = {
  idempotencyKey: "idem-sig-eval-5519",
  orderId: FIXTURE_ORDER_ID,
  amountMinor: 18500,
  currencyCode: "USD",
  phase: "pre_auth",
  customerId: "cust_5519",
  customerEmailHash: "sha256:9f86d081884c7d659a2feaa0c55ad015",
  ipAddressHash: "sha256:4e07408562bedb8b60ce05c1decfe3ad",
  billingAddress: {
    countryCode: "US",
    postalCode: "78701",
    city: "Austin",
    subdivision: "TX",
  },
  shippingAddress: {
    countryCode: "US",
    postalCode: "78701",
    city: "Austin",
    subdivision: "TX",
  },
  paymentMethodKind: "PAYMENT_CARD",
  items: [
    {
      sku: "SUB-BOX-PRO",
      quantity: 1,
      unitAmountMinor: 18500,
      category: "subscription",
    },
  ],
  metadata: {
    channel: "web",
    recurring: true,
  },
};

export const FIXTURE_POST_AUTH_REQUEST: ExternalFraudEvaluationRequest = {
  ...FIXTURE_PRE_AUTH_REQUEST,
  idempotencyKey: "idem-sig-sale-5519",
  phase: "post_auth",
};

export const FIXTURE_OUTCOME_REPORT: ExternalFraudOutcomeReport = {
  idempotencyKey: "idem-sig-outcome-5519",
  orderId: FIXTURE_ORDER_ID,
  providerReference: FIXTURE_SIGNIFYD_ID,
  outcomeKind: "fulfilled",
  occurredAtIso: "2026-12-08T12:00:00Z",
};

export const FIXTURE_APPROVE_RESPONSE: SignifydDecisionResponse = {
  signifydId: FIXTURE_SIGNIFYD_ID,
  orderId: FIXTURE_ORDER_ID,
  decision: {
    checkpointAction: "ACCEPT",
    checkpointActionReason: "GUARANTEE_APPROVED",
    score: 942,
    reasonCodes: ["LOW_RISK_PROFILE"],
  },
  coverage: {
    fraudChargebacks: {
      amount: 185,
      currency: "USD",
    },
  },
  guaranteeDisposition: "APPROVED",
};

export const FIXTURE_REVIEW_RESPONSE: SignifydDecisionResponse = {
  signifydId: "sig_case_9918443",
  orderId: FIXTURE_ORDER_ID,
  decision: {
    checkpointAction: "HOLD",
    checkpointActionReason: "MANUAL_REVIEW_REQUIRED",
    score: 520,
    reasonCodes: ["VELOCITY_SPIKE"],
  },
  guaranteeDisposition: "PENDING",
};

export const FIXTURE_DECLINE_RESPONSE: SignifydDecisionResponse = {
  signifydId: "sig_case_9918444",
  orderId: FIXTURE_ORDER_ID,
  decision: {
    checkpointAction: "REJECT",
    checkpointActionReason: "HIGH_FRAUD_RISK",
    score: 85,
    reasonCodes: ["STOLEN_CARD_SIGNAL", "PROXY_MISMATCH"],
  },
  guaranteeDisposition: "DECLINED",
};
