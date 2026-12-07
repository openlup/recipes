# Google GA4 Measurement Protocol (Enhanced Conversions) — Live Qualification Checklist

**Current status:** `offline-protocol-only`

This recipe has passed offline conformance (`runConversionEventPortConformance`) and Stage 3 real-flow mount proof against `@openlup/platform/marketing` and `@openlup/platform/pricing` without live Google credentials. Before enabling live conversion event delivery in a production adopter application, complete every item below against a real GA4 web data stream.

## 1. GA4 Data Stream & API Secret Setup

- [ ] Provision a GA4 Web Data Stream Measurement ID matching `/^G-[A-Z0-9]{6,20}$/u`.
- [ ] Create a Measurement Protocol API secret under GA4 Admin → Data Streams → Measurement Protocol API secrets.
- [ ] Store the API secret in the adopter's secret manager and inject it via `apiSecret` into `createGoogleConversionsHttpClient` (never read ambient runtime environment variables inside adapter code).
- [ ] Allowlist egress in host network policy strictly to the pinned HTTPS origin declared in `recipe.json#egressOrigins`:
  - `https://www.google-analytics.com`

## 2. Validation, Enhanced Conversions Hashing & Consent Verification

- [ ] Execute a staging `purchase` event with `debugMode: true` against `POST https://www.google-analytics.com/debug/mp/collect` and confirm zero `validationMessages`.
- [ ] Execute a staging `purchase` event with `debugMode: false` against `POST https://www.google-analytics.com/mp/collect` and confirm HTTP `204`.
- [ ] Verify in GA4 DebugView that `transaction_id` / `event_id` deduplicate against browser `gtag` events and that `user_data` contains exclusively SHA-256 digests (`sha256_email_address`, `sha256_phone_number`, `address[].sha256_first_name`, `address[].sha256_last_name`, `address[].postal_code`).
- [ ] Verify Consent Mode v2 fields (`consent.ad_user_data`, `consent.ad_personalization`) reflect `GRANTED`/`DENIED` and that `consent.marketingAnalytics === false` performs zero outbound I/O.
- [ ] Verify `401`/`403` and `429` responses return structured refusals without leaking `apiSecret` in logs or errors.

## 3. Promotion Evidence

Record the staging verification date, GA4 Measurement ID (never `apiSecret`), and sanitized DebugView confirmation in the adopter's operational readiness ledger before updating `liveQualification.status` to `"dated-sandbox-receipt"` (with ISO-8601 `qualifiedAt` and `qualifiedPlatformVersion` matching `schema/recipe.schema.json`).
