# UPS Rating API (REST v2409) — Live Qualification Checklist

**Current status:** `offline-protocol-only`

This recipe has passed the full-mode `@openlup/platform/shipping/testing` conformance runner (`runShippingRateAdapterConformance(..., { mode: "full" })`) and Stage 3 real-flow mount proofs without live UPS Developer Portal credentials. Complete every checklist item below against the UPS Customer Integration Environment (`wwwcie.ups.com`) and Production (`onlinetools.ups.com`) before promoting to production.

## 1. UPS Developer Portal & OAuth2 Setup

- [ ] Register an application in the UPS Developer Portal (`developer.ups.com`) and enable the **OAuth Client Credentials** and **Rating** (`v2409`) API products.
- [ ] Provision separate CIE sandbox (`wwwcie.ups.com`) and Production (`onlinetools.ups.com`) OAuth2 credentials (`clientId`, `clientSecret`, and optional shipper `accountNumber`) in the adopting application's secret manager and inject them explicitly into `createUpsHttpClient` (never read ambient environment variables inside the recipe).
- [ ] Allowlist outbound HTTPS egress strictly to the pinned origins declared in `recipe.json#egressOrigins`:
  - `https://wwwcie.ups.com` (CIE sandbox)
  - `https://onlinetools.ups.com` (Production)
- [ ] Confirm `supportedCurrencies` configured on `createUpsCarrierRateAdapter` match the billing currency of the merchant's UPS shipper account.

## 2. CIE Sandbox (`wwwcie.ups.com`) Smoke Tests

- [ ] Request an OAuth2 token from `POST https://wwwcie.ups.com/security/v1/oauth/token` (`grant_type=client_credentials` with HTTP Basic auth) and verify concurrent calls share a single in-flight token request and refresh proactively within `refreshSkewSeconds`.
- [ ] Execute `POST https://wwwcie.ups.com/api/rating/v2409/Shop` via `createUpsCarrierRateAdapter` for a valid US domestic lane and an international lane, confirming returned `quoted` rates sort ascending by integer `amountMinor` with expected UPS service codes (`03` Ground, `02` 2nd Day Air, `01` Next Day Air, etc.).
- [ ] Verify `serviceFilter` narrows returned `CarrierRateOption` entries to the requested UPS service codes and returns `no_rates` when no service matches.
- [ ] Verify invalid US/CA postal codes and unsupported currencies refuse at `0` HTTP calls.
- [ ] Simulate an expired or revoked Bearer token (`401`) and confirm `createUpsHttpClient` invalidates the cached OAuth2 token so the subsequent quote fetches a fresh token without leaking credentials or raw error bodies.
- [ ] Confirm `429` responses preserve `Retry-After` as `retryAfterSeconds` with `retryable: true` and `5xx` / timeout faults return structured `provider_unavailable` / `timeout` refusals without throwing.

## 3. Production (`onlinetools.ups.com`) Cutover & Promotion Evidence

- [ ] Repeat the live Rating Shop check against `https://onlinetools.ups.com/api/rating/v2409/Shop` using production OAuth2 credentials and verify negotiated rates (if enabled with `accountNumber`) match the merchant's UPS tariff.
- [ ] Confirm `clientId`, `clientSecret`, Bearer access tokens, and raw UPS error payloads never appear in logs, quote snapshots, or operator diagnostics.
- [ ] Record the CIE and Production qualification dates and sanitized transaction IDs in the adopter's operational readiness ledger before switching `liveQualification.status` to `"dated-sandbox-receipt"` (with ISO-8601 `qualifiedAt` and `qualifiedPlatformVersion` matching `schema/recipe.schema.json`).
