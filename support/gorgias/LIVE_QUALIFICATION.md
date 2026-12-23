# Gorgias Helpdesk REST API (v1) — Live Qualification Checklist

**Current status:** `offline-protocol-only`

This recipe has passed offline conformance (`runHelpdeskPortConformance`) and real-flow mount proof against `@openlup/platform/account-support/contracts` without live Gorgias credentials. Offline protocol certification does **not** prove live Gorgias API quota, tenant HTTP Basic auth permissions, custom widget/timeline rendering, or production webhook delivery. Before switching to live traffic in an adopter application, complete every item below against a real Gorgias sandbox or staging workspace.

## 1. Gorgias Tenant & API Key Setup

- [ ] Provision a dedicated service user email (`GORGIAS_API_EMAIL`) and REST API key (`GORGIAS_API_KEY`) in Gorgias (`Settings -> REST API`).
- [ ] Record the tenant subdomain (`GORGIAS_SUBDOMAIN`, e.g. `acme-staging`) without protocol or `.gorgias.com` suffix.
- [ ] Store `GORGIAS_API_KEY` and `GORGIAS_WEBHOOK_SECRET` in the adopter's secret manager (never hardcode secrets in source, fixtures, or client bundles) and inject them explicitly into `createGorgiasHelpdeskAdapter` and `verifyGorgiasWebhook`.
- [ ] Allowlist outbound egress in host network policy strictly to the tenant origin declared in `recipe.json#egressOrigins`:
  - `https://{subdomain}.gorgias.com`

## 2. Webhook Endpoint & Signature Verification

- [ ] Mount the webhook route at `POST /api/webhooks/gorgias` with raw request body bytes preserved before JSON parsing, and verify every request with `verifyGorgiasWebhook` against the `X-Gorgias-Signature` header (`sha256=<hex>`).
- [ ] Confirm webhook secret rotation succeeds when both new and previous secrets are passed in `secrets: [newSecret, oldSecret]`, and that tampered bodies or missing signatures are rejected with HTTP `401`.

## 3. Sandbox / Controlled Live Smoke Verification

- [ ] Create a test ticket via `POST https://{subdomain}.gorgias.com/api/tickets` with an `Idempotency-Key` and verify duplicate retries return the same `ticketReference`.
- [ ] Read back the created ticket via `GET https://{subdomain}.gorgias.com/api/tickets/{id}` and confirm `subject`, `customerEmail`, `status`, `createdAtIso`, `updatedAtIso`, and `ticketUrl` normalize cleanly.
- [ ] Sync customer context via `POST https://{subdomain}.gorgias.com/api/customers` and confirm `externalCustomerReference` is returned idempotently.
- [ ] Verify unknown ticket references return `{ outcome: "not_found", retryable: false }`, invalid credentials return `{ outcome: "refused", reason: "configuration_error", retryable: false }` without leaking HTTP Basic auth credentials, and HTTP `429` with `Retry-After` engages the cooldown window.

## 4. Promotion Evidence

Record the verification date, sanitized ticket reference, and webhook delivery receipt in the adopter's operational readiness ledger before updating `liveQualification.status` to `"dated-sandbox-receipt"` (with ISO-8601 `qualifiedAt` and `qualifiedPlatformVersion` matching `schema/recipe.schema.json`).
