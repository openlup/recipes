# Fakturownia REST API (v1) — Live Qualification Checklist

**Current status:** `offline-protocol-only`

This recipe has passed the official `@openlup/platform/invoicing` conformance runner (`runInvoiceAdapterConformance`) and Stage 3 real-flow mount proofs without live Fakturownia API credentials. Complete every checklist item below against a dedicated Fakturownia test account before enabling production issuance.

## 1. Account & Credential Setup

- [ ] Provision a dedicated Fakturownia test account subdomain (`{account}.fakturownia.pl`) and API token (`Settings -> Account settings -> Integration -> API authorization code`).
- [ ] Store `accountSubdomain`, `apiToken`, and optional `departmentId` in the adopting application's secret manager and inject them explicitly into `createFakturowniaHttpClient` (never read ambient environment variables inside the recipe).
- [ ] Allowlist outbound HTTPS egress strictly to the pinned tenant origin matching `recipe.json#egressOrigins`:
  - `https://{account}.fakturownia.pl`
- [ ] Confirm seller tax ID, department numbering series, and VAT rate labels in the host `InvoiceFacts` match the configured Fakturownia department.

## 2. Test Account Smoke Tests

- [ ] Issue a VAT invoice (`POST /invoices.json`) via `createFakturowniaInvoiceProvider.issue` and verify the returned `providerDocumentRef`, `providerDocumentNumber`, and `oid` stored on Fakturownia match `identity.providerCreateIdentity`.
- [ ] Re-run `issue` with `recoveryLookupRequired: true` and verify `GET /invoices.json?oid=...` recovers the existing invoice (`replayed: true`) with `0` additional `POST` writes.
- [ ] Query `read` for an unused `providerCreateIdentity` and verify exact complete absence (`kind: "absent"`, `evidence.exact === true`, `evidence.complete === true`).
- [ ] Issue a full-reversal correction (`correct`) referencing the original `providerDocumentRef`, and verify retry with `recoveryLookupRequired: true` recovers without duplicate creation and refuses a mismatched `parentProviderDocumentRef` (`code: "parent_mismatch"`).
- [ ] Verify `void` always returns `kind: "unsupported"` at `0` HTTP calls.
- [ ] Confirm `429` responses activate `RetryAfterCooldown` and `5xx` / timeout faults return `kind: "unknown"` (`effectMayHaveSucceeded: true` on writes, no `effectMayHaveSucceeded` on reads) without throwing.

## 3. Production Cutover & Promotion Evidence

- [ ] Repeat the issuance, recovery readback, and correction checks against the production Fakturownia account using a test department/series or controlled internal order.
- [ ] Confirm `apiToken`, buyer PII, and raw Fakturownia HTTP payloads never appear in logs, proofs, or operator diagnostics.
- [ ] Record the qualification date and sanitized evidence references in the adopter's operational readiness ledger before switching `liveQualification.status` to `"dated-sandbox-receipt"` (with ISO-8601 `qualifiedAt` and `qualifiedPlatformVersion` matching `schema/recipe.schema.json`).
