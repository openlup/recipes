# Square Payments (REST v2) — Stage 4 Live Qualification Checklist

**Current status:** `offline-protocol-only` (Stages 1–3 proven offline with zero live credentials).

Before promoting `payments/square` to production traffic in an adopter store, complete and record each sandbox verification step against `https://connect.squareupsandbox.com` (`Square-Version: 2025-01-23`):

1. **Credentials & Location Binding**
   - Provision a dedicated Square Sandbox application access token (`SQUARE_ACCESS_TOKEN`) and location ID (`SQUARE_LOCATION_ID`).
   - Confirm `mode: "test"` targets `https://connect.squareupsandbox.com` and `mode: "live"` targets `https://connect.squareup.com`.

2. **Interactive Checkout Payment Link**
   - Execute an `initial` attempt without a stored method and verify `POST /v2/online-checkout/payment-links` returns an HTTPS checkout link and sets `idempotency_key`.
   - Complete payment in Square Sandbox and verify `payment.completed` webhook settles the intent once.

3. **Card-on-File & Unattended Recurring Renewal**
   - Vault a sandbox card (`ccof:...`) linked to a Square `customer_id`.
   - Execute a `renewal-unattended` attempt (`orderMode: "subscription_cycle"`) and verify `POST /v2/payments` succeeds with `autocomplete: true` and `idempotency_key`.
   - Replay the same `idempotency_key` and confirm Square returns the original payment without double-charging.

4. **Readback & Synchronous Cancel**
   - Verify `GET /v2/payments/{payment_id}` reconciles `COMPLETED`, `PENDING`, `FAILED`, and `CANCELED` states.
   - Verify `POST /v2/payments/{payment_id}/cancel` cancels an open/approved payment cleanly.

5. **Webhook Signature Verification & Key Rotation**
   - Configure a Square webhook subscription pointing to `webhookNotificationUrl` for `payment.completed`, `payment.updated`, `refund.updated`, and `dispute.created`.
   - Confirm valid `x-square-hmacsha256-signature` events return HTTP `200`, tampered payloads or wrong `notificationUrl` return HTTP `400`, and dual-key rotation (`webhookSignatureKeys: [newKey, oldKey]`) accepts both keys during cutover.

6. **Refund & Dispute Observation**
   - Issue a partial refund in Square Sandbox and confirm `refund.updated` (`COMPLETED`) emits `outcome: "refunded"` with `event-delta`.
   - Trigger a sandbox dispute and confirm `dispute.created` emits `outcome: "disputed"` with `full-reversal`.
