import type { LoopReturnsRecordPayload } from "../server/index.js";

export const FIXTURE_API_KEY = "loop_test_key_9f8e7d6c5b4a+secret/value";
export const FIXTURE_WEBHOOK_SECRET = "whsec_loop_test_3a2b1c+secret/value";
export const FIXTURE_PII_EMAIL = "buyer.canary+loop@example.invalid";

export const FIXTURE_RMA_REFERENCE = "rma_loop_2026_0001";
export const FIXTURE_RMA_NUMBER = "RMA-2026-0001";
export const FIXTURE_ORDER_REF = "ORD-2026-9901";

export const FIXTURE_CREATED_RETURN_PAYLOAD: LoopReturnsRecordPayload = {
  id: FIXTURE_RMA_REFERENCE,
  rma_number: FIXTURE_RMA_NUMBER,
  state: "label_created",
  label_url: "https://labels.loopreturns.com/l/rma_loop_2026_0001.pdf",
  portal_url: "https://returns.loopreturns.com/status/rma_loop_2026_0001",
  created_at: "2026-11-10T10:00:00Z",
  updated_at: "2026-11-10T10:05:00Z",
};

export const FIXTURE_INSPECTED_RETURN_PAYLOAD: LoopReturnsRecordPayload = {
  id: FIXTURE_RMA_REFERENCE,
  rma_number: FIXTURE_RMA_NUMBER,
  state: "inspected",
  label_url: "https://labels.loopreturns.com/l/rma_loop_2026_0001.pdf",
  portal_url: "https://returns.loopreturns.com/status/rma_loop_2026_0001",
  created_at: "2026-11-10T10:00:00Z",
  updated_at: "2026-11-14T15:30:00Z",
};

export const FIXTURE_CANCELLED_RETURN_PAYLOAD: LoopReturnsRecordPayload = {
  id: FIXTURE_RMA_REFERENCE,
  rma_number: FIXTURE_RMA_NUMBER,
  state: "cancelled",
  updated_at: "2026-11-11T09:00:00Z",
};
