# Poland CEIDG v2 & MF VAT White List — Live Qualification Checklist

**Current status:** `offline-protocol-only`

This recipe has passed offline contract verification, NIP/REGON checksum validation, zero-I/O refusal checks, canary-leak assertions, and Stage 3 real-flow mount proofs without live network access. Complete every checklist item below against the Polish Ministry of Finance VAT White List API and CEIDG v2 API before promoting to production.

## 1. Network Egress & Optional CEIDG Token Setup

- [ ] Allowlist outbound HTTPS egress strictly to the pinned origins declared in `recipe.json#egressOrigins`:
  - `https://wl-api.mf.gov.pl` (public Ministry of Finance VAT White List API)
  - `https://dane.biznes.gov.pl` (optional CEIDG v2 API for sole-proprietorship enrichment)
- [ ] If sole-proprietorship enrichment via CEIDG v2 is desired, generate a CEIDG API v2 JWT token in the Biznes.gov.pl developer portal, store it in the adopting application's secret manager, and inject it explicitly as `ceidgApiToken` into `createCeidgHttpClient` (never read ambient environment variables inside the recipe).

## 2. Live Registry Smoke Tests

- [ ] Query a known active Polish VAT-registered company NIP via `createCeidgCompanyIdentityAdapter` and verify `GET https://wl-api.mf.gov.pl/api/search/nip/{nip}?date=YYYY-MM-DD` returns `status: "found"`, `vatStatus: "active"`, `regon`, and parsed `registeredAddress`.
- [ ] Query a known 9-digit or 14-digit Polish REGON and verify `GET https://wl-api.mf.gov.pl/api/search/regon/{regon}?date=YYYY-MM-DD` resolves cleanly.
- [ ] Query a non-VAT-registered sole proprietorship with `ceidgApiToken` configured and verify fallback enrichment from `GET https://dane.biznes.gov.pl/api/ceidg/v2/firmy?nip={nip}` returns `status: "found"` with `Authorization: Bearer` header.
- [ ] Verify invalid NIP/REGON checksums and non-`PL` countries refuse at `0` HTTP calls.
- [ ] Confirm `429` responses activate `RetryAfterCooldown` and `5xx` / timeout faults return `status: "provider_unavailable"` without throwing or leaking `ceidgApiToken`.

## 3. Production Readiness Evidence

- [ ] Confirm `ceidgApiToken`, raw authorization headers, and raw upstream error bodies never appear in logs or operator diagnostics.
- [ ] Record the live smoke-test date and sanitized evidence hashes in the adopter's operational readiness ledger before switching `liveQualification.status` to `"dated-sandbox-receipt"` (with ISO-8601 `qualifiedAt` and `qualifiedPlatformVersion` matching `schema/recipe.schema.json`).
