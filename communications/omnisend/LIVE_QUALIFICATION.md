# Omnisend Ecommerce Marketing (REST API 2026-03-15) — Live Qualification Checklist

**Current status:** `offline-protocol-only`

This recipe has passed offline conformance (`runEcommerceEventsPortConformance` and `runConsentPushPortConformance`) and real-flow mount proof against `@openlup/platform/communications` without live Omnisend credentials. Before enabling live marketing event or consent sync, complete every item below against a real Omnisend staging/live account.

## 1. Omnisend API Key & Egress Setup

- [ ] Provision an Omnisend REST API key (`OMNISEND_API_KEY`) scoped to Events and Contacts.
- [ ] Store secrets in the host secret manager and inject them explicitly into `createOmnisendEcommerceEventsPort` and `createOmnisendConsentPushPort`. Never read ambient `process.env` inside recipe modules.
- [ ] Allowlist outbound HTTPS egress strictly to `https://api.omnisend.com` and verify `Omnisend-Version: 2026-03-15` is accepted.

## 2. Webhook Verification

- [ ] Register `/api/bff/communications/webhooks/omnisend` and pass `OMNISEND_WEBHOOK_SECRET` into `createOmnisendWebhookHandler`.
- [ ] Confirm valid `X-Omnisend-Signature` payloads normalize `contact.subscribed`, `contact.unsubscribed`, and `contact.bounced` while tampered payloads return `401` with `0` mutations.

## 3. Sandbox & Production Smoke Tests

- [ ] Export `order.paid` and subscription lifecycle events via `EcommerceEventsPort.exportEvent` and verify they appear on the target Omnisend contact ID without implicit email upsert.
- [ ] Push email and SMS `grant` / `withdraw` consent updates via `ConsentPushPort.push` and confirm idempotent replay returns the original receipt at zero I/O.
- [ ] Verify `429` responses trigger `RetryAfterCooldown` and return `{ kind: "retryable", afterSeconds }`.

## 4. Promotion Evidence

Record the staging verification date, Omnisend Brand ID (non-secret identifier), and sanitized event IDs before updating `liveQualification.status` to `"dated-sandbox-receipt"`.
