# Customer.io Lifecycle Messaging (Track API v2) — Live Qualification Checklist

**Current status:** `offline-protocol-only`

This recipe has passed offline conformance (`runEcommerceEventsPortConformance` and `runConsentPushPortConformance`) and real-flow mount proof against `@openlup/platform/communications` without live Customer.io credentials. Before enabling live Track v2 event or consent sync, complete every item below against a real Customer.io workspace (US or EU data center).

## 1. Customer.io Workspace Credentials & Regional Egress Setup

- [ ] Provision a Track API v2 Site ID (`CUSTOMERIO_SITE_ID`) and API Key (`CUSTOMERIO_TRACK_API_KEY`) for the target workspace and confirm whether the workspace is hosted in the US (`https://track.customer.io`) or EU (`https://track-eu.customer.io`).
- [ ] Store secrets in the host secret manager and inject them explicitly into `createCustomerIoEcommerceEventsPort` and `createCustomerIoConsentPushPort`. Never read ambient `process.env` inside recipe modules.
- [ ] Allowlist outbound HTTPS egress strictly to the workspace's pinned origin (`https://track.customer.io`, `https://track-eu.customer.io`, and `https://api.customer.io` if App API is enabled).

## 2. Reporting Webhook Verification

- [ ] Configure `/api/bff/communications/webhooks/customerio` in Customer.io Reporting Webhooks and pass the signing secret (`CUSTOMERIO_WEBHOOK_SECRET`) to `createCustomerIoWebhookHandler`.
- [ ] Confirm valid `X-CIO-Timestamp` + `X-CIO-Signature` payloads normalize `email_unsubscribed`, `email_bounced`, `email_spammed`, `sms_unsubscribed`, `sms_delivered`, and `sms_failed`, while stale timestamps or tampered signatures return `401` with `0` mutations.

## 3. Sandbox & Production Smoke Tests

- [ ] Export `order.paid` and subscription lifecycle events via `EcommerceEventsPort.exportEvent` to `/api/v2/entity` and verify events attach to the target `identifiers.id`.
- [ ] Push email and SMS `grant` / `withdraw` consent mutations via `ConsentPushPort.push` and confirm idempotent replay returns the original receipt at zero I/O.
- [ ] Confirm `429` responses activate `RetryAfterCooldown` and no `CUSTOMERIO_TRACK_API_KEY` values leak into diagnostics.

## 4. Promotion Evidence

Record the staging verification date, Customer.io Workspace ID (non-secret identifier), data region (`us`/`eu`), and sanitized event IDs before updating `liveQualification.status` to `"dated-sandbox-receipt"`.
