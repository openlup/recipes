# Twilio Programmable Messaging (SMS REST 2010-04-01) — Live Qualification Checklist

**Current status:** `offline-protocol-only`

This recipe has passed offline conformance (`runSmsTransportConformance`) and real-flow mount proof against `@openlup/platform/communications/contracts` without live Twilio credentials. Before enabling live SMS traffic in an adopter application, complete every item below against a real Twilio account (Test Credentials / Staging and Production).

## 1. Twilio Account, A2P 10DLC / Toll-Free & Egress Setup

- [ ] Provision a Twilio Account SID (`AC...`), Auth Token, and either a verified E.164 sender number or an A2P 10DLC / Toll-Free registered Messaging Service SID (`MG...`).
- [ ] Store `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, and `TWILIO_MESSAGING_SERVICE_SID` in the host secret manager and inject them explicitly into `createTwilioSmsTransport`. Never read ambient `process.env` inside recipe modules.
- [ ] Allowlist outbound HTTPS egress strictly to `https://api.twilio.com`.

## 2. Webhook Signature & Inbound STOP Handling

- [ ] Configure the StatusCallback URL and inbound SMS webhook URL on the Twilio Messaging Service to point to `/api/bff/communications/webhooks/twilio`.
- [ ] Pass the exact public `https://` URL and active `authTokens` (supporting zero-downtime token rotation) into `createTwilioWebhookHandler`.
- [ ] Verify that `X-Twilio-Signature` validation succeeds for real Twilio status callbacks (`queued`, `sent`, `delivered`, `undelivered`, `failed`) and inbound `STOP` / `OptOutType=STOP` webhooks, while tampered or unsigned requests return `401` with `0` mutations.

## 3. Sandbox & Production Smoke Tests

- [ ] Send a transactional SMS to a verified test E.164 number using Twilio Test Credentials or staging number and confirm `ok: true` with a non-empty `SM...` `providerMessageId`.
- [ ] Confirm invalid E.164 numbers return `{ ok: false, reason: "invalid_recipient", retryable: false }` and marketing SMS without `consentVerified: true` return `{ ok: false, reason: "missing_consent", retryable: false }` with zero outbound HTTP calls.
- [ ] Confirm `429` responses activate `RetryAfterCooldown` and map to `{ ok: false, reason: "rate_limited", retryable: true }`.
- [ ] Confirm `TWILIO_AUTH_TOKEN` and recipient phone numbers never appear in logs or error diagnostics.

## 4. Promotion Evidence

Record the staging verification date, Twilio Account SID (non-secret identifier), Messaging Service SID, and sanitized `MessageSid` receipts before updating `liveQualification.status` to `"dated-sandbox-receipt"`.
