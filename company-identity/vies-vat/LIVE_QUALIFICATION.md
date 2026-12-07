# European Commission VIES VAT REST API (v1) — Live Qualification Checklist

**Current status:** `offline-protocol-only`

This recipe has passed offline contract verification, zero-I/O refusal checks, canary-leak assertions, and Stage 3 real-flow mount proofs without live network access. Complete every checklist item below against the public European Commission VIES VAT REST endpoint before enabling live B2B VAT lookups in production.

## 1. Network Egress & Optional Requester Setup

- [ ] Allowlist outbound HTTPS egress strictly to the pinned origin declared in `recipe.json#egressOrigins`:
  - `https://ec.europa.eu`
- [ ] Confirm no API secrets are required (`credentials: []`). If the adopter requires a VIES consultation number for VAT reverse-charge audit trails, configure `requesterMemberStateCode` and `requesterNumber` explicitly in `createViesVatCompanyIdentityAdapter`.

## 2. Live VIES Endpoint Smoke Tests

- [ ] Execute `POST https://ec.europa.eu/taxation_customs/vies/rest-api/check-vat-number` via `createViesVatCompanyIdentityAdapter` for a known active EU VAT ID (e.g. `PL` or `DE`) and verify `status: "found"` (or `"partial"` for member states such as `DE` that omit name/address) with `vatStatus: "active"` and SHA-256 `evidenceHash`.
- [ ] Verify a Greek VAT lookup (`country: "GR"`) translates to VIES `countryCode: "EL"` on the wire and maps back to ISO `country: "GR"`.
- [ ] Verify an unregistered VAT ID returns `status: "not_found"` and non-EU countries (e.g. `US`) refuse at `0` HTTP calls with `status: "unsupported_country"`.
- [ ] Confirm member-state unavailability (`userError: "MS_UNAVAILABLE"` / `"MS_MAX_CONCURRENT_REQ"`) and `429` / `5xx` responses return `status: "provider_unavailable"` without throwing and honor `RetryAfterCooldown`.

## 3. Production Readiness Evidence

- [ ] Verify that buyer PII and raw VIES error payloads never appear in operator logs or failure diagnostics.
- [ ] Record the live smoke-test date and sanitized evidence hashes in the adopter's operational readiness ledger before switching `liveQualification.status` to `"dated-sandbox-receipt"` (with ISO-8601 `qualifiedAt` and `qualifiedPlatformVersion` matching `schema/recipe.schema.json`).
