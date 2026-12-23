# Chargeflow Dispute Automation (v1) — Live Qualification Checklist

**Current status:** `offline-protocol-only`

This recipe has passed offline conformance (`runDisputeAutomationPortConformance`) and real-flow mount proof against `@openlup/platform/risk` without live Chargeflow credentials. Offline protocol certification does **not** prove live Chargeflow merchant provisioning, payment-processor integration, or production webhook delivery. Before switching to live traffic in an adopter application, complete every item below against a real Chargeflow sandbox or controlled merchant account.

## 1. Chargeflow API Key & Webhook Secret Setup

- [ ] Provision a Chargeflow API key (`x-api-key`) scoped to Disputes API `v1` in the Chargeflow dashboard.
- [ ] Store `CHARGEFLOW_API_KEY` and `CHARGEFLOW_WEBHOOK_SECRET` in the adopter's secret manager (never hardcode secrets in source, fixtures, or client bundles) and inject them explicitly into `createChargeflowDisputeAutomationAdapter` and `verifyChargeflowWebhook`.
- [ ] Allowlist outbound egress in host network policy strictly to the pinned HTTPS origin declared in `recipe.json#egressOrigins`:
  - `https://api.chargeflow.io`

## 2. Webhook Endpoint & Signature Verification

- [ ] Mount the webhook route at `/api/webhooks/chargeflow` (POST, raw body bytes preserved before JSON parsing) and verify every request with `verifyChargeflowWebhook` / `normalizeChargeflowWebhookEvent` against the `x-chargeflow-signature` header.
- [ ] Verify that webhook secret rotation succeeds when both old and new secrets are passed in `secrets: [newSecret, oldSecret]`, and that tampered bodies or missing signatures are rejected with HTTP `401`.

## 3. Sandbox / Controlled Live Smoke Verification

- [ ] Submit a test dispute with evidence via `POST https://api.chargeflow.io/v1/disputes` and confirm idempotent replay with the same `idempotency-key` returns the same `disputeReference`.
- [ ] Poll dispute status via `GET https://api.chargeflow.io/v1/disputes/{disputeReference}` and confirm status normalization (`open`, `evidence_submitted`, `won`, `lost`, `closed`).
- [ ] Verify that an unknown dispute reference returns `{ outcome: "not_found", retryable: false }`, invalid API keys return `{ outcome: "refused", retryable: false }` without leaking `x-api-key`, and HTTP `429` with `Retry-After` engages the cooldown window.

## 4. Promotion Evidence

Record the verification date, sanitized dispute reference, and webhook delivery receipt in the adopter's operational readiness ledger before updating `liveQualification.status` to `"dated-sandbox-receipt"` (with ISO-8601 `qualifiedAt` and `qualifiedPlatformVersion` matching `schema/recipe.schema.json`).
