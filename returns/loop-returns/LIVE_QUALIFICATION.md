# Loop Returns API (v1) — Live Qualification Checklist

**Current status:** `offline-protocol-only`

This recipe has passed offline conformance (`runReturnsPortConformance`) and real-flow mount proof against `@openlup/platform/fulfillment/contracts` without live Loop Returns credentials. Offline protocol certification does **not** prove live Loop Returns API quota, merchant portal rules, carrier label generation, or production webhook delivery. Before switching to live traffic in an adopter application, complete every item below against a real Loop Returns sandbox or staging merchant account.

## 1. Loop Returns API Key & Webhook Secret Setup

- [ ] Provision a Loop Returns REST API key scoped to Returns v1 in the Loop Admin portal (`Developers -> API Keys`).
- [ ] Store `LOOP_RETURNS_API_KEY` and `LOOP_RETURNS_WEBHOOK_SECRET` in the adopter's secret manager (never hardcode secrets in source, fixtures, or client bundles) and inject them explicitly into `createLoopReturnsAdapter` and `verifyLoopReturnsWebhook`.
- [ ] Allowlist outbound egress in host network policy strictly to the pinned HTTPS origin declared in `recipe.json#egressOrigins`:
  - `https://api.loopreturns.com`

## 2. Webhook Endpoint & Signature Verification

- [ ] Mount the webhook route at `POST /api/webhooks/loop-returns` with raw request body bytes preserved before JSON parsing, and verify every request with `verifyLoopReturnsWebhook` / `normalizeLoopReturnsWebhookEvent` against the `X-Loop-Signature` header.
- [ ] Confirm webhook secret rotation succeeds when both new and previous secrets are passed in `secrets: [newSecret, oldSecret]`, and that tampered bodies or missing signatures are rejected with HTTP `401`.

## 3. Sandbox / Controlled Live Smoke Verification

- [ ] Create a test RMA via `POST https://api.loopreturns.com/api/v1/returns` with an `Idempotency-Key` and verify duplicate retries return the same `rmaReference` and `rmaNumber`.
- [ ] Poll return status via `GET https://api.loopreturns.com/api/v1/returns/{id}` and confirm Loop states map to canonical `ReturnStatus` values (`requested`, `approved`, `label_issued`, `in_transit`, `received`, `inspected`, `refunded`, `rejected`, `cancelled`) and `labelUrl` / `portalUrl` are valid `https://` URLs.
- [ ] Cancel an open test RMA via `POST https://api.loopreturns.com/api/v1/returns/{id}/cancel` and confirm idempotent replay succeeds while cancelling an already-settled return refuses with `not_cancellable`.
- [ ] Verify unknown RMAs return `{ outcome: "refused", reason: "not_found", retryable: false }`, invalid API keys return `{ outcome: "refused", reason: "configuration_error", retryable: false }` without leaking `X-Authorization`, and HTTP `429` with `Retry-After` engages the cooldown window.

## 4. Promotion Evidence

Record the verification date, sanitized RMA reference, and webhook delivery receipt in the adopter's operational readiness ledger before updating `liveQualification.status` to `"dated-sandbox-receipt"` (with ISO-8601 `qualifiedAt` and `qualifiedPlatformVersion` matching `schema/recipe.schema.json`).
