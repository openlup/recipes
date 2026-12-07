# TikTok Events API (v1.3) — Live Qualification Checklist

**Current status:** `offline-protocol-only`

This recipe has passed offline conformance (`runConversionEventPortConformance`) and Stage 3 real-flow mount proof against `@openlup/platform/marketing` and `@openlup/platform/pricing` without live TikTok credentials. Before enabling live conversion event delivery in a production adopter application, complete every item below against a real TikTok Events Manager pixel.

## 1. TikTok Pixel & Events API Access Token Setup

- [ ] Provision a TikTok Pixel Code (`event_source_id`, matching `/^[A-Za-z0-9_-]{6,64}$/u`) in TikTok Events Manager.
- [ ] Generate a scoped Events API access token in TikTok Events Manager → Settings → Events API.
- [ ] Store the access token in the adopter's secret manager and inject it via `accessToken` into `createTikTokEventsHttpClient` (never read ambient runtime environment variables inside adapter code).
- [ ] For staging verification, obtain a `test_event_code` from TikTok Events Manager → Test Events and pass it via `testEventCode`.
- [ ] Allowlist egress in host network policy strictly to the pinned HTTPS origin declared in `recipe.json#egressOrigins`:
  - `https://business-api.tiktok.com`

## 2. Protocol, Hashing, Consent & Deduplication Verification

- [ ] Dispatch a staging `purchase` (`CompletePayment`) event with `testEventCode` to `POST https://business-api.tiktok.com/open_api/v1.3/event/track/` with header `Access-Token` and confirm HTTP `200` with `{ code: 0, message: "OK", request_id: ... }`.
- [ ] Verify in TikTok Events Manager → Test Events that `event_id` deduplicates against browser pixel events and that `user.email` and `user.phone` arrive exclusively as SHA-256 hex digests.
- [ ] Verify that `consent.marketingAnalytics === false` performs zero outbound I/O and returns `{ status: "skipped_no_consent" }`.
- [ ] Verify that `consent.adPersonalization === false` sets `limited_data_use: true`.
- [ ] Verify API error codes (`40001`/`40105` auth, `40100` rate limit) and HTTP `429`/`5xx` map to structured refusals without throwing into checkout flows.

## 3. Promotion Evidence

Record the staging verification date, TikTok Pixel Code (never access tokens), and sanitized `request_id` receipt in the adopter's operational readiness ledger before updating `liveQualification.status` to `"dated-sandbox-receipt"` (with ISO-8601 `qualifiedAt` and `qualifiedPlatformVersion` matching `schema/recipe.schema.json`).
