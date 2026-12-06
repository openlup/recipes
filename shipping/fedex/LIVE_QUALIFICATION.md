# FedEx Rate & Transit Times (REST v1) — Live Qualification Checklist

**Current status:** `offline-protocol-only`

This recipe has passed the full-mode `@openlup/platform/shipping/testing` conformance runner (`runShippingRateAdapterConformance(..., { mode: "full" })`) and Stage 3 real-flow mount proofs without live FedEx Developer Portal credentials. Complete every checklist item below against the FedEx Sandbox (`apis-sandbox.fedex.com`) and Production (`apis.fedex.com`) environments before promoting to production.

## 1. FedEx Developer Portal & OAuth2 Setup

- [ ] Register a project in the FedEx Developer Portal (`developer.fedex.com`) and enable the **Authorization (OAuth 2.0)** and **Rates and Transit Times API** (`v1`).
- [ ] Provision separate Sandbox (`apis-sandbox.fedex.com`) and Production (`apis.fedex.com`) OAuth2 credentials (`clientId`, `clientSecret`) and shipper `accountNumber` in the adopting application's secret manager and inject them explicitly into `createFedExHttpClient` / `createFedExCarrierRateAdapter` (never read ambient environment variables inside the recipe).
- [ ] Allowlist outbound HTTPS egress strictly to the pinned origins declared in `recipe.json#egressOrigins`:
  - `https://apis-sandbox.fedex.com` (Sandbox)
  - `https://apis.fedex.com` (Production)
- [ ] Confirm `supportedCurrencies` configured on `createFedExCarrierRateAdapter` match the billing currency of the merchant's FedEx account.

## 2. Sandbox (`apis-sandbox.fedex.com`) Smoke Tests

- [ ] Request an OAuth2 token from `POST https://apis-sandbox.fedex.com/oauth/token` (`grant_type=client_credentials` form-encoded body) and verify concurrent calls share a single in-flight token request and refresh proactively within `refreshSkewSeconds`.
- [ ] Execute `POST https://apis-sandbox.fedex.com/rate/v1/rates/quotes` via `createFedExCarrierRateAdapter` for a valid US domestic lane and an international lane, confirming returned `quoted` rates sort ascending by integer `amountMinor` with expected FedEx service types (`FEDEX_GROUND`, `FEDEX_2_DAY`, `PRIORITY_OVERNIGHT`, etc.).
- [ ] Verify `serviceFilter` narrows returned `CarrierRateOption` entries to the requested FedEx `serviceType` values and returns `no_rates` when no service matches.
- [ ] Verify invalid US/CA postal codes and unsupported currencies refuse at `0` HTTP calls.
- [ ] Simulate an expired or revoked Bearer token (`401`) and confirm `createFedExHttpClient` invalidates the cached OAuth2 token so the subsequent quote fetches a fresh token without leaking credentials or raw error bodies.
- [ ] Confirm `429` responses preserve `Retry-After` as `retryAfterSeconds` with `retryable: true` and `5xx` / timeout faults return structured `provider_unavailable` / `timeout` refusals without throwing.

## 3. Production (`apis.fedex.com`) Cutover & Promotion Evidence

- [ ] Repeat the live Rate & Transit Times quote check against `https://apis.fedex.com/rate/v1/rates/quotes` using production OAuth2 credentials and verify `ACCOUNT` rates match the merchant's FedEx tariff.
- [ ] Confirm `clientId`, `clientSecret`, Bearer access tokens, and raw FedEx error payloads never appear in logs, quote snapshots, or operator diagnostics.
- [ ] Record the Sandbox and Production qualification dates and sanitized `transactionId` references in the adopter's operational readiness ledger before switching `liveQualification.status` to `"dated-sandbox-receipt"` (with ISO-8601 `qualifiedAt` and `qualifiedPlatformVersion` matching `schema/recipe.schema.json`).
