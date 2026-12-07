# Segment HTTP Tracking API (v1) — Live Qualification Checklist

**Current status:** `offline-protocol-only`

This recipe has passed offline conformance (`runConversionEventPortConformance`) and Stage 3 real-flow mount proof against `@openlup/platform/marketing` and `@openlup/platform/pricing` without live Segment credentials. Before enabling live conversion event delivery in a production adopter application, complete every item below against a real Segment HTTP API source.

## 1. Segment Write Key & Regional Endpoint Setup

- [ ] Provision a Segment HTTP API Source and obtain its Source Write Key.
- [ ] Store the Write Key in the adopter's secret manager and inject it via `writeKey` into `createSegmentHttpClient` (never read ambient runtime environment variables inside adapter code).
- [ ] Select the target regional ingestion origin (`https://api.segment.io` for US or `https://events.eu1.segmentapis.com` for EU) and pass it via `host`.
- [ ] Allowlist egress in host network policy strictly to the configured HTTPS origin declared in `recipe.json#egressOrigins`:
  - `https://api.segment.io`
  - `https://events.eu1.segmentapis.com`

## 2. Protocol, Hashing, Consent & Deduplication Verification

- [ ] Dispatch a staging `purchase` event to `POST {origin}/v1/batch` with HTTP Basic Auth (`writeKey:`) and confirm HTTP `200` with `{ success: true }`.
- [ ] Verify in the Segment Source Debugger that `messageId` equals `eventId` (enabling Segment's native event deduplication) and that `userId`/`anonymousId` and `context.traits` contain exclusively opaque/SHA-256 hashed identifiers (never raw email, phone, name, or postal code).
- [ ] Verify that `consent.marketingAnalytics === false` performs zero outbound I/O and returns `{ status: "skipped_no_consent" }`.
- [ ] Verify `401`/`403` invalid Write Key responses map to `{ status: "refused", reason: "authentication_failed", retryable: false }` and `429` activates the `Retry-After` cooldown without throwing into checkout flows.

## 3. Promotion Evidence

Record the staging verification date, Segment workspace/source ID and regional origin (never Write Keys), and sanitized event confirmation in the adopter's operational readiness ledger before updating `liveQualification.status` to `"dated-sandbox-receipt"` (with ISO-8601 `qualifiedAt` and `qualifiedPlatformVersion` matching `schema/recipe.schema.json`).
