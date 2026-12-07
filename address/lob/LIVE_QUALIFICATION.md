# Lob US Address Verification (v1) — Live Qualification Checklist

**Current status:** `offline-protocol-only`

This recipe has passed offline conformance (`runAddressValidationPortConformance`) and real-flow mount proof against `@openlup/platform/shipping` without live Lob API keys. Offline protocol certification does **not** prove live Lob account quota, CASS/NCOALink entitlement, or production availability. Before switching to live traffic in an adopter application, complete every item below against a real Lob test and live account.

## 1. Lob Test & Live API Key Setup

- [ ] Provision a Lob **Test API Key** (`test_...`) for sandbox verification and a separate **Live API Key** (`live_...`) for production US verification from the Lob Dashboard.
- [ ] Store `LOB_API_KEY` in the adopter's secret manager (never hardcode keys in source, fixtures, or client bundles) and inject it explicitly into `createLobAddressValidationAdapter` (sent as HTTP Basic Auth `Authorization: Basic <base64(apiKey + ":")>`).
- [ ] Allowlist outbound egress in host network policy strictly to the pinned HTTPS origin declared in `recipe.json#egressOrigins`:
  - `https://api.lob.com`

## 2. Country Routing & Checkout Policy

- [ ] Route only `US` shipping addresses to `address/lob` (non-US ISO-2 countries are refused at zero I/O with `reason: "unsupported_country"`).
- [ ] Decide checkout policy for `deliverable_missing_secondary`, `deliverable_incorrect_secondary`, and `undeliverable` verdicts (e.g., prompt customer to add/correct apartment number or confirm standardized ZIP+4 address).

## 3. Sandbox / Controlled Live Smoke Verification

- [ ] Issue a sandbox `POST https://api.lob.com/v1/us_verifications` request with Lob's documented test addresses (`deliverable`, `deliverable_missing_unit`, `deliverable_incorrect_unit`, `deliverable_unnecessary_unit`, and `undeliverable`) and verify normalized `line1`, `city`, `subdivision`, `postalCode`, `postalCodeExtension`, `residential`, `dpvCodes`, and `warnings`.
- [ ] Verify that invalid credentials return HTTP `401`/`403` and map to `{ ok: false, reason: "configuration_error", retryable: false }` without leaking `LOB_API_KEY` or raw upstream response bodies.
- [ ] Verify that HTTP `429` with `Retry-After` engages the cooldown window and returns `{ ok: false, reason: "rate_limited", retryable: true }`.

## 4. Promotion Evidence

Record the verification date, Lob environment, and sanitized `us_ver_...` verification ID in the adopter's operational readiness ledger before updating `liveQualification.status` to `"dated-sandbox-receipt"` (with ISO-8601 `qualifiedAt` and `qualifiedPlatformVersion` matching `schema/recipe.schema.json`).
