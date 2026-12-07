# InPost ShipX API (v1) — Live Qualification Checklist

**Current status:** `offline-protocol-only`

This recipe has passed the full-mode `@openlup/platform/shipping/testing` conformance runner (`runShippingRateAdapterConformance(..., { mode: "full" })`) and Stage 3 real-flow mount proofs without live InPost ShipX credentials. Complete every checklist item below against the InPost ShipX sandbox (`https://sandbox-api-shipx-pl.easypack24.net`) and production (`https://api-shipx-pl.easypack24.net`) APIs before promoting to production.

## 1. InPost ShipX Organization & Credentials Setup

- [ ] Provision separate sandbox and production ShipX API Bearer tokens (`apiToken`) and organization IDs (`organizationId`) in the InPost Manager / ShipX portal.
- [ ] Store `apiToken` and `organizationId` in the adopting application's secret manager and inject them explicitly into `createInpostHttpClient` (never read ambient environment variables inside the recipe).
- [ ] Allowlist outbound HTTPS egress strictly to the pinned origins declared in `recipe.json#egressOrigins`:
  - `https://api-shipx-pl.easypack24.net` (production)
  - `https://sandbox-api-shipx-pl.easypack24.net` (sandbox)
- [ ] Confirm `supportedCurrencies` configured on `createInpostCarrierRateAdapter` match the billing currency (`PLN` / `EUR`) enabled on the ShipX organization.

## 2. Sandbox (`https://sandbox-api-shipx-pl.easypack24.net`) Smoke Tests

- [ ] Execute `POST /v1/organizations/{organizationId}/shipments/calculate` via `createInpostCarrierRateAdapter` for a domestic `PL` -> `PL` lane and verify both parcel locker (`inpost_locker_standard`, `deliveryKind: "parcel-locker"`) and courier (`inpost_courier_standard`, `deliveryKind: "courier"`) live rate quotes return ascending by integer `amountMinor`.
- [ ] Verify `serviceFilter` narrows returned `CarrierRateOption` entries to `["inpost_locker_standard"]` or `["inpost_courier_standard"]` and returns `no_rates` when no service matches.
- [ ] Verify invalid `PL` / `DE` postal codes, missing `apiToken` or `organizationId`, and unsupported currencies refuse at `0` HTTP calls.
- [ ] Simulate invalid Bearer credentials (`401`/`403`) and confirm `createInpostCarrierRateAdapter` returns `refused` with `reason: "authentication_failed"` without leaking `apiToken`, `organizationId`, or raw error bodies.
- [ ] Confirm `429` responses preserve `Retry-After` as `retryAfterSeconds` with `retryable: true`, activate the local `RetryAfterCooldown`, and `5xx` / timeout faults return structured `provider_unavailable` / `timeout` refusals without throwing.

## 3. Production (`https://api-shipx-pl.easypack24.net`) Cutover & Promotion Evidence

- [ ] Repeat the live rate check against `https://api-shipx-pl.easypack24.net/v1/organizations/{organizationId}/shipments/calculate` using production credentials, verifying `inpost_locker_standard` and `inpost_courier_standard` pricing matches the merchant's InPost contract tariff.
- [ ] Confirm `apiToken`, `Authorization` headers, and raw ShipX error payloads never appear in logs, quote snapshots, or operator diagnostics.
- [ ] Record the sandbox and production qualification dates and sanitized request references in the adopter's operational readiness ledger before switching `liveQualification.status` to `"dated-sandbox-receipt"` (with ISO-8601 `qualifiedAt` and `qualifiedPlatformVersion` matching `schema/recipe.schema.json`).
