# DPD GeoPost Parcel Shipping Rate API (v1) — Live Qualification Checklist

**Current status:** `offline-protocol-only`

This recipe has passed the full-mode `@openlup/platform/shipping/testing` conformance runner (`runShippingRateAdapterConformance(..., { mode: "full" })`) and Stage 3 real-flow mount proofs without live DPD GeoPost credentials. Complete every checklist item below against the DPD GeoPost Parcel Shipping Rate API sandbox (`/shipping/v1/sandbox/rates`) and production (`/shipping/v1/rates`) endpoints before promoting to production.

## 1. DPD GeoPost Portal & Credentials Setup

- [ ] Provision a DPD GeoPost API integration with access to **Parcel Shipping Rate API (v1)**.
- [ ] Store separate sandbox and production Bearer / API key credentials (`apiKey` and optional `accountNumber`) in the adopting application's secret manager and inject them explicitly into `createDpdHttpClient` (never read ambient environment variables inside the recipe).
- [ ] Allowlist outbound HTTPS egress strictly to the pinned origin declared in `recipe.json#egressOrigins`:
  - `https://api.dpd.com`
- [ ] Confirm `supportedCurrencies` configured on `createDpdCarrierRateAdapter` match the billing currency returned by the merchant's DPD GeoPost contract.

## 2. Sandbox (`/shipping/v1/sandbox/rates`) Smoke Tests

- [ ] Execute `POST https://api.dpd.com/shipping/v1/sandbox/rates` via `createDpdCarrierRateAdapter` for an EU domestic lane (e.g. `PL` -> `PL`) and an EU cross-border lane (e.g. `PL` -> `DE`), confirming returned `quoted` rates sort ascending by integer `amountMinor` with expected DPD service codes (`DPD_CLASSIC`, `DPD_HOME`, `DPD_EXPRESS_12`, etc.).
- [ ] Verify `serviceFilter` narrows returned `CarrierRateOption` entries to the requested DPD service codes and returns `no_rates` when no service matches.
- [ ] Verify invalid `PL`, `DE`, `FR`, and `NL` postal codes and unsupported currencies refuse at `0` HTTP calls.
- [ ] Simulate invalid Bearer / API key credentials (`401`/`403`) and confirm `createDpdCarrierRateAdapter` returns `refused` with `reason: "authentication_failed"` without leaking credentials or raw error bodies.
- [ ] Confirm `429` responses preserve `Retry-After` as `retryAfterSeconds` with `retryable: true`, activate the local `RetryAfterCooldown`, and `5xx` / timeout faults return structured `provider_unavailable` / `timeout` refusals without throwing.

## 3. Production (`/shipping/v1/rates`) Cutover & Promotion Evidence

- [ ] Repeat the live rate check against `https://api.dpd.com/shipping/v1/rates` using production Bearer / API key credentials and `accountNumber`, verifying account-specific contract tariffs match the merchant's DPD rate card.
- [ ] Confirm `apiKey`, `Authorization` headers, and raw DPD error payloads never appear in logs, quote snapshots, or operator diagnostics.
- [ ] Record the sandbox and production qualification dates and sanitized correlation references in the adopter's operational readiness ledger before switching `liveQualification.status` to `"dated-sandbox-receipt"` (with ISO-8601 `qualifiedAt` and `qualifiedPlatformVersion` matching `schema/recipe.schema.json`).
