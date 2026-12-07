# Klarna Payments & Order Management API (v1) — Stage 4 Live Qualification Checklist

**Current status:** `offline-protocol-only` (Stages 1–3 proven offline with zero live credentials).

Before promoting `payments/klarna` to production traffic in an adopter store, complete and record each playground verification step against `https://api.playground.klarna.com` (EU) or `https://api-na.playground.klarna.com` (NA):

1. **Credentials & Regional Endpoint Pinning**
   - Provision a dedicated Klarna Playground API credential pair (`KLARNA_API_USERNAME` / `KLARNA_API_PASSWORD`) in the Klarna Merchant Portal.
   - Confirm `mode: "test"` targets `https://api.playground.klarna.com` (EU) or `https://api-na.playground.klarna.com` (NA) and `mode: "live"` targets `https://api.klarna.com` (EU) or `https://api-na.klarna.com` (NA) with HTTP Basic Auth (`username:password`).

2. **Interactive Klarna Payments Session**
   - Execute an `initial` attempt and confirm `POST /payments/v1/sessions` returns a valid `session_id` and `client_token` for `handoff.kind: "client-confirmed"`.
   - Complete a playground Pay Later / Pay Now checkout and confirm `customer_token` (when tokenized with `intent: "buy_and_tokenize"`) is persisted on capture.

3. **Unattended Customer-Token Recurring Order**
   - Execute a `renewal-unattended` attempt (`orderMode: "subscription_cycle"`) using a stored `customer_token` and confirm `POST /customer-token/v1/tokens/{token}/order` executes with `Klarna-Idempotency-Key`.
   - Verify `fraud_status: "REJECTED"` maps cleanly to a typed refusal without double-charging.

4. **Authoritative Order Readback, Capture Split, Refund Create & Cancel**
   - Verify `GET /ordermanagement/v1/orders/{order_id}` reconciles `CAPTURED`, `PART_CAPTURED`, `AUTHORIZED`, `CANCELLED`, and `EXPIRED` states.
   - Verify `captureAuthorization` invokes `POST /ordermanagement/v1/orders/{order_id}/captures` with `Klarna-Idempotency-Key` and refuses amounts exceeding `authorizedMoney`.
   - Verify `createRefund` invokes `POST /ordermanagement/v1/orders/{order_id}/refunds` with `Klarna-Idempotency-Key` and refuses non-positive amounts or empty idempotency keys.
   - Verify `close` invokes `POST /ordermanagement/v1/orders/{order_id}/cancel` cleanly on an uncaptured authorization.

5. **Readback-Authoritative Notification Ingress**
   - Deliver a notification carrying `{"order_id":"<id>"}` (or `order_id=<id>&refund_id=<refund_id>`) and confirm the verifier queries `GET /ordermanagement/v1/orders/{order_id}` before settling, rejects unknown/missing IDs with HTTP `400`, and deduplicates replays idempotently.
   - Confirm single/targeted refunds emit `event-delta` `PaymentRefundObservation`, multi-refund snapshots emit `cumulative-snapshot`, and disputes emit `disputed`.
