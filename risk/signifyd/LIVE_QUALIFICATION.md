# Signifyd Fraud Protection (v3) — Live Qualification Checklist

**Current status:** `offline-protocol-only`

This recipe has passed offline conformance (`runExternalFraudPortConformance`) and real-flow mount proof against `@openlup/platform/risk` without live Signifyd credentials. Offline protocol certification does **not** prove live Signifyd team activation, chargeback guarantee contract terms, or production webhook delivery. Before switching to live traffic in an adopter application, complete every item below against a real Signifyd sandbox or test team.

## 1. Signifyd API Key & Webhook Secret Setup

- [ ] Provision a Signifyd v3 API key in the Signifyd Console for the target team (test/sandbox first, then live).
- [ ] Store `SIGNIFYD_API_KEY` and `SIGNIFYD_WEBHOOK_SECRET` in the adopter's secret manager (never hardcode secrets in source, fixtures, or client bundles) and inject them explicitly into `createSignifydExternalFraudAdapter` and `verifySignifydWebhook`.
- [ ] Allowlist outbound egress in host network policy strictly to the pinned HTTPS origin declared in `recipe.json#egressOrigins`:
  - `https://api.signifyd.com`

## 2. Webhook Endpoint & Signature Verification

- [ ] Mount the webhook route at `/api/webhooks/signifyd` (POST, raw body bytes preserved before JSON parsing) and verify every request with `verifySignifydWebhook` / `normalizeSignifydWebhookEvent` against the `x-signifyd-sec-hmac-sha256` header.
- [ ] Verify that webhook secret rotation succeeds when both old and new secrets are passed in `secrets: [newSecret, oldSecret]`, and that tampered bodies or missing signatures are rejected with HTTP `401`.

## 3. Sandbox / Controlled Live Smoke Verification

- [ ] Submit a test pre-auth checkout evaluation (`POST https://api.signifyd.com/v3/orders/events/checkouts`) and a post-auth sale evaluation (`POST https://api.signifyd.com/v3/orders/events/sales`) and confirm `approve` / `review` / `decline` decisions, `score`, `guaranteeEligible`, and `providerReference` normalization.
- [ ] Submit outcome reports (`fulfilled`, `cancelled`, `refunded`) via `reportOutcome` and confirm Signifyd records them cleanly.
- [ ] Verify that invalid API keys return `{ outcome: "refused", retryable: false }` without leaking `SIGNIFYD_API_KEY` or the `Authorization` header, and that HTTP `429` with `Retry-After` engages the cooldown window.

## 4. Promotion Evidence

Record the verification date, sanitized Signifyd case ID, and webhook delivery receipt in the adopter's operational readiness ledger before updating `liveQualification.status` to `"dated-sandbox-receipt"` (with ISO-8601 `qualifiedAt` and `qualifiedPlatformVersion` matching `schema/recipe.schema.json`).
