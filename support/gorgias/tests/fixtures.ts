import { Buffer } from "node:buffer";
import type { GorgiasCustomerPayload, GorgiasTicketPayload } from "../server/index.js";

export const FIXTURE_SUBDOMAIN = "openlup-demo";
export const FIXTURE_ORIGIN = `https://${FIXTURE_SUBDOMAIN}.gorgias.com` as const;
export const FIXTURE_API_EMAIL = "ops-bot@openlup-demo.invalid";
export const FIXTURE_API_KEY = "gorgias_test_api_key_8a7b6c5d+secret/value";
export const FIXTURE_BASIC_AUTH = Buffer.from(
  `${FIXTURE_API_EMAIL}:${FIXTURE_API_KEY}`,
  "utf8",
).toString("base64");
export const FIXTURE_WEBHOOK_SECRET = "whsec_gorgias_test_9d8e7f+secret/value";
export const FIXTURE_PII_CANARY = "canary-pii+gorgias@example.invalid";

export const FIXTURE_CUSTOMER_EMAIL = "customer@example.com";
export const FIXTURE_TICKET_ID = "482910";
export const FIXTURE_CUSTOMER_ID = "910244";
export const FIXTURE_ORDER_REF = "ORD-2026-4402";
export const FIXTURE_SUBSCRIPTION_REF = "SUB-2026-1108";

export const FIXTURE_TICKET_PAYLOAD: GorgiasTicketPayload = {
  id: 482910,
  subject: "Delayed subscription parcel",
  status: "open",
  priority: "high",
  customer: {
    email: FIXTURE_CUSTOMER_EMAIL,
    name: "Alex Mercer",
  },
  tags: [{ name: "subscription" }, { name: "shipping" }],
  meta: {
    order_ref: FIXTURE_ORDER_REF,
    subscription_ref: FIXTURE_SUBSCRIPTION_REF,
  },
  created_datetime: "2026-11-12T10:00:00Z",
  updated_datetime: "2026-11-12T10:05:00Z",
};

export const FIXTURE_CUSTOMER_PAYLOAD: GorgiasCustomerPayload = {
  id: 910244,
  email: FIXTURE_CUSTOMER_EMAIL,
  external_id: "cust_openlup_001",
};
