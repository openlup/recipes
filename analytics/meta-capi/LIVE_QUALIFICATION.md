# Meta Conversions API (Graph API v21.0) — Live Qualification Checklist

**Current status:** `offline-protocol-only`

This recipe has passed offline conformance (`runConversionEventPortConformance`) and Stage 3 real-flow mount proof against `@openlup/platform/marketing` and `@openlup/platform/pricing` without live Meta credentials. Before enabling live conversion event delivery in a production adopter application, complete every item below against a real Meta Events Manager dataset/pixel.

## 1. Meta Pixel & System User Access Token Setup

- [ ] Provision a Meta Pixel / Dataset ID (numeric string matching `/^[0-9]{5,32}$/u`) in Meta Business Manager.
- [ ] Generate a scoped Conversions API System User access token restricted to the target pixel.
- [ ] Store the access token in the adopter's secret manager and inject it via `accessToken` into `createMetaCapiHttpClient` (never read ambient runtime environment variables inside adapter code).
- [ ] For staging verification, obtain a `test_event_code` from Meta Events Manager → Test Events and pass it via `testEventCode`.
- [ ] Allowlist egress in host network policy strictly to the pinned HTTPS origin declared in `recipe.json#egressOrigins`:
  - `https://graph.facebook.com`

## 2. Protocol, Hashing, Consent & Deduplication Verification

- [ ] Dispatch a staging `purchase` event with `testEventCode` to `POST https://graph.facebook.com/v21.0/{pixelId}/events` using `Authorization: Bearer {accessToken}` and confirm HTTP `200` with `{ events_received: 1, fbtrace_id: ... }`.
- [ ] Verify in Meta Events Manager → Test Events that `event_id` matches the browser pixel event for deduplication and that `em`, `ph`, `fn`, `ln`, and `zp` arrive exclusively as lowercase 64-char SHA-256 hex digests.
- [ ] Verify that `consent.marketingAnalytics === false` performs zero outbound I/O and returns `{ status: "skipped_no_consent" }`.
- [ ] Verify that `consent.adPersonalization === false` emits `data_processing_options: ["LDU"]` for Limited Data Use compliance.
- [ ] Verify `401`/`403` invalid token responses map to `{ status: "refused", reason: "authentication_failed", retryable: false }` and `429` activates the `Retry-After` cooldown without throwing into checkout flows.

## 3. Promotion Evidence

Record the staging verification date, Meta Pixel ID (never access tokens), and sanitized `fbtrace_id` receipt in the adopter's operational readiness ledger before updating `liveQualification.status` to `"dated-sandbox-receipt"` (with ISO-8601 `qualifiedAt` and `qualifiedPlatformVersion` matching `schema/recipe.schema.json`).
