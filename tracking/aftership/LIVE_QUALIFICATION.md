# AfterShip Tracking API (2024-10) — Live Qualification Checklist

**Current status:** `offline-protocol-only`

This recipe has passed offline conformance (`runCarrierTrackingPortConformance`) and real-flow mount proof against `@openlup/platform/shipping` without live AfterShip credentials. Offline protocol certification does **not** prove live AfterShip API quota, carrier slug activation, or production webhook delivery. Before switching to live traffic in an adopter application, complete every item below against a real AfterShip account.

## 1. AfterShip API Key & Webhook Secret Setup

- [ ] Provision an AfterShip Tracking API key (`as-api-key`) scoped to Tracking `2024-10` in the AfterShip Organization Admin portal.
- [ ] Store `AFTERSHIP_API_KEY` and `AFTERSHIP_WEBHOOK_SECRET` in the adopter's secret manager (never hardcode secrets in source, fixtures, or client bundles) and inject them explicitly into `createAfterShipCarrierTrackingAdapter` and `verifyAfterShipWebhook`.
- [ ] Allowlist outbound egress in host network policy strictly to the pinned HTTPS origin declared in `recipe.json#egressOrigins`:
  - `https://api.aftership.com`

## 2. Webhook Endpoint & Signature Verification

- [ ] Mount the webhook route at `/api/webhooks/aftership` (POST, raw body bytes preserved before JSON parsing) and verify every request with `verifyAfterShipWebhook` / `normalizeAfterShipWebhookEvent` against the `aftership-hmac-sha256` header.
- [ ] Verify that webhook secret rotation succeeds when both old and new secrets are passed in `secrets: [newSecret, oldSecret]`, and that tampered bodies or missing signatures are rejected with HTTP `401`.

## 3. Sandbox / Controlled Live Smoke Verification

- [ ] Register a test tracking number via `POST https://api.aftership.com/tracking/2024-10/trackings` and verify idempotent re-registration returns the same `providerTrackingId` and normalized `CarrierTrackingSnapshot`.
- [ ] Fetch tracking status via `GET https://api.aftership.com/tracking/2024-10/trackings` and confirm checkpoints are sorted oldest-to-newest with canonical statuses (`pre_transit`, `in_transit`, `out_for_delivery`, `delivery_attempted`, `delivered`, `available_for_pickup`, `exception`, `expired`).
- [ ] Verify that an unknown tracking number returns `{ ok: false, reason: "not_found", retryable: false }`, invalid API keys return `{ ok: false, reason: "configuration_error", retryable: false }` without leaking `as-api-key`, and HTTP `429` with `Retry-After` engages the cooldown window.

## 4. Promotion Evidence

Record the verification date, sanitized tracking ID, and webhook delivery receipt in the adopter's operational readiness ledger before updating `liveQualification.status` to `"dated-sandbox-receipt"` (with ISO-8601 `qualifiedAt` and `qualifiedPlatformVersion` matching `schema/recipe.schema.json`).
