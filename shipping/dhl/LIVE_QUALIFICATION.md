# DHL Express MyDHL API (v2) — Live Qualification Checklist

**Current status:** `offline-protocol-only`

This recipe has passed the full-mode `@openlup/platform/shipping/testing` conformance runner (`runShippingRateAdapterConformance(..., { mode: "full" })`) and Stage 3 real-flow mount proofs without live DHL Developer Portal credentials. Complete every checklist item below against the DHL Express MyDHL API sandbox (`/mydhlapi/test/rates`) and production (`/mydhlapi/rates`) endpoints before promoting to production.

## 1. DHL Developer Portal & Credentials Setup

- [ ] Register an application in the DHL Developer Portal (`developer.dhl.com`) and request access to **DHL Express - MyDHL API (v2)**.
- [ ] Provision separate sandbox and production Basic Auth credentials (`apiKey`, `apiSecret`, and optional shipper `accountNumber`) in the adopting application's secret manager and inject them explicitly into `createDhlHttpClient` (never read ambient environment variables inside the recipe).
- [ ] Allowlist outbound HTTPS egress strictly to the pinned origin declared in `recipe.json#egressOrigins`:
  - `https://express.api.dhl.com`
- [ ] Confirm `supportedCurrencies` configured on `createDhlCarrierRateAdapter` match the billing currency (`BILLC`) returned by the merchant's DHL Express shipper account.

## 2. Sandbox (`/mydhlapi/test/rates`) Smoke Tests

- [ ] Execute `POST https://express.api.dhl.com/mydhlapi/test/rates` via `createDhlCarrierRateAdapter` for an EU cross-border lane (e.g. `PL` -> `DE`) and an international lane, confirming returned `quoted` rates sort ascending by integer `amountMinor` with expected DHL product codes (`U`, `P`, `K`, `T`, etc.).
- [ ] Verify `serviceFilter` narrows returned `CarrierRateOption` entries to the requested DHL product codes and returns `no_rates` when no product matches.
- [ ] Verify invalid `PL`, `DE`, and `US` postal codes and unsupported currencies refuse at `0` HTTP calls.
- [ ] Simulate invalid Basic Auth credentials (`401`/`403`) and confirm `createDhlCarrierRateAdapter` returns `refused` with `reason: "authentication_failed"` without leaking credentials or raw error bodies.
- [ ] Confirm `429` responses preserve `Retry-After` as `retryAfterSeconds` with `retryable: true`, activate the local `RetryAfterCooldown`, and `5xx` / timeout faults return structured `provider_unavailable` / `timeout` refusals without throwing.

## 3. Production (`/mydhlapi/rates`) Cutover & Promotion Evidence

- [ ] Repeat the live rate check against `https://express.api.dhl.com/mydhlapi/rates` using production Basic Auth credentials and shipper `accountNumber`, verifying account-specific billing currency (`BILLC`) rates match the merchant's DHL Express tariff.
- [ ] Confirm `apiKey`, `apiSecret`, Basic Authorization headers, and raw DHL error payloads never appear in logs, quote snapshots, or operator diagnostics.
- [ ] Record the sandbox and production qualification dates and sanitized message references in the adopter's operational readiness ledger before switching `liveQualification.status` to `"dated-sandbox-receipt"` (with ISO-8601 `qualifiedAt` and `qualifiedPlatformVersion` matching `schema/recipe.schema.json`).
