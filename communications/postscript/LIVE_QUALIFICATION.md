# Postscript SMS Marketing (API v2) — Live Qualification Checklist

**Current status:** `offline-protocol-only`

This recipe has passed offline conformance (`runSmsTransportConformance` and `runConsentPushPortConformance`) and real-flow mount proof against `@openlup/platform/communications` without live Postscript credentials. Before enabling live US SMS traffic or TCPA consent sync, complete every item below against a real Postscript staging/live shop.

## 1. Postscript API Key, Keyword & Egress Setup

- [ ] Generate a Postscript API v2 private key (`POSTSCRIPT_API_KEY`) and configure a TCPA-compliant opt-in keyword (`POSTSCRIPT_KEYWORD_ID`).
- [ ] Store secrets in the host secret manager and inject them explicitly into `createPostscriptSmsTransport` and `createPostscriptConsentPushPort`. Never read ambient `process.env` inside recipe modules.
- [ ] Allowlist outbound HTTPS egress strictly to `https://api.postscript.io`.

## 2. Webhook Verification

- [ ] Register `/api/bff/communications/webhooks/postscript` in Postscript and configure the signing secret (`POSTSCRIPT_WEBHOOK_SECRET`) on `createPostscriptWebhookHandler`.
- [ ] Confirm valid `X-Postscript-Signature` requests normalize `subscriber.opted_in`, `subscriber.opted_out`, `message.delivered`, and `message.failed`, while invalid signatures return `401` with `0` side effects.

## 3. Sandbox & Production Smoke Tests

- [ ] Verify SMS sends with valid E.164 recipients return `{ ok: true, providerMessageId, status }` and unverified marketing SMS / invalid E.164 numbers are refused at zero I/O.
- [ ] Verify `ConsentPushPort.push` for SMS `grant` and `withdraw` actions, confirm email-channel requests are refused with `reason: "unsupported"` at zero I/O, and confirm idempotent replay returns the original receipt at zero I/O.
- [ ] Confirm `429` responses trigger `RetryAfterCooldown` and no API keys or phone numbers leak into diagnostics.

## 4. Promotion Evidence

Record the staging verification date, Postscript Shop ID (non-secret identifier), keyword ID, and sanitized receipts before updating `liveQualification.status` to `"dated-sandbox-receipt"`.
