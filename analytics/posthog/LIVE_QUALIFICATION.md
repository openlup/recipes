# PostHog Capture & Batch API — Live Qualification Checklist

**Current status:** `offline-protocol-only`

This recipe has passed offline conformance (`runConversionEventPortConformance`) and Stage 3 real-flow mount proof against `@openlup/platform/marketing` and `@openlup/platform/pricing` without live PostHog credentials. Before enabling live conversion event delivery in a production adopter application, complete every item below against a real PostHog project.

## 1. PostHog Project API Key & Host Setup

- [ ] Provision a PostHog project and obtain its Project API Key (`phc_...`).
- [ ] Store the Project API Key in the adopter's secret manager and inject it via `apiKey` into `createPostHogHttpClient` (never read ambient runtime environment variables inside adapter code).
- [ ] Select the target ingestion host (`https://us.i.posthog.com`, `https://eu.i.posthog.com`, or a validated self-hosted HTTPS origin) and pass it via `host`.
- [ ] Allowlist egress in host network policy strictly to the configured HTTPS origin declared in `recipe.json#egressOrigins` (or the adopter's self-hosted PostHog origin):
  - `https://us.i.posthog.com`
  - `https://eu.i.posthog.com`

## 2. Protocol, Hashing, Consent & Deduplication Verification

- [ ] Dispatch a staging `purchase` event to `POST {origin}/batch/` and confirm HTTP `200` with `{ status: 1 }`.
- [ ] Verify in PostHog Activity / Events Explorer that `$insert_id` equals `eventId` (preventing duplicate event ingestion) and that `distinct_id` and user properties contain exclusively opaque/SHA-256 hashed identifiers (never raw email, phone, name, or postal code).
- [ ] Verify that `consent.marketingAnalytics === false` performs zero outbound I/O and returns `{ status: "skipped_no_consent" }`.
- [ ] Verify `401`/`403` invalid API key responses map to `{ status: "refused", reason: "authentication_failed", retryable: false }` and `429` activates the `Retry-After` cooldown without throwing into checkout flows.

## 3. Promotion Evidence

Record the staging verification date, PostHog project ID and host (never API keys), and sanitized event confirmation in the adopter's operational readiness ledger before updating `liveQualification.status` to `"dated-sandbox-receipt"` (with ISO-8601 `qualifiedAt` and `qualifiedPlatformVersion` matching `schema/recipe.schema.json`).
