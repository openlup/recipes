# Zoho Books (REST API v3) — Live Qualification Checklist

**Current status:** `offline-protocol-only`

This recipe has passed offline full-mode conformance (`runAccountingAdapterConformance(..., { mode: "full" })`) and real-flow outbox mount proof against `@openlup/platform/accounting` and `@openlup/platform/adapter-kit` without live Zoho Books credentials. Before enabling live accounting exports in a production adopter application, complete every item below against a Zoho Books test organization and your production Zoho Books organization.

## 1. Zoho API Console, OAuth2 Refresh Token & Data Center Pinning

- [ ] Register a Server-based Application (or Self Client) in the Zoho API Console for the target data center (`us`, `eu`, `uk`, `in`, or `au`) with `ZohoBooks.fullaccess.all` (or least-privilege `ZohoBooks.accountants.CREATE/READ`, `ZohoBooks.invoices.CREATE/READ`, `ZohoBooks.creditnotes.CREATE/READ`).
- [ ] Generate a permanent `refreshToken` via the OAuth2 authorization-code exchange and store `clientId`, `clientSecret`, and `refreshToken` in the host secret manager; optionally pass `tokenCache` to `createZohoBooksHttpClient`.
- [ ] Record the numeric `organizationId` (1–32 ASCII digits, validated strictly at client construction time) and set `dataCenter` to match the organization's Zoho region.
- [ ] Allowlist egress strictly to the pinned HTTPS origins for your chosen data center declared in `recipe.json#egressOrigins` (e.g., `https://www.zohoapis.com` + `https://accounts.zoho.com` for `us`).

## 2. Chart of Accounts, Currencies & Document Mode

- [ ] Map every OpenLup ledger `accountCode` to an active Zoho Books Account `account_id` in your Chart of Accounts.
- [ ] Decide whether to run in `"journal"` mode (all entries posted to `/books/v3/journals`) or `"auto"` document mode (`sale` with `entityRef` -> `/books/v3/invoices`, `refund` with `entityRef` -> `/books/v3/creditnotes`, others -> `/books/v3/journals`).
- [ ] Configure `supportedCurrencies` on `createZohoBooksAdapter` to match the currencies configured in your Zoho Books organization.

## 3. Zoho Books Sandbox / Test Organization Smoke Tests

- [ ] Verify OAuth2 refresh (`POST https://accounts.zoho.<tld>/oauth/v2/token`) and confirm `Authorization: Zoho-oauthtoken <access_token>` and `organization_id=<orgId>` are sent on every `/books/v3/*` request.
- [ ] Execute a balanced journal export (`POST /books/v3/journals?organization_id=<orgId>`) and, if using document mode, an invoice (`POST /books/v3/invoices`) and credit note (`POST /books/v3/creditnotes`) with exact decimal amounts.
- [ ] Execute `readEntryByKey(exportKey)` (`GET /books/v3/journals?organization_id=<orgId>&reference_number=<exportKey>`) and confirm it resolves the exact Zoho record ID when present and returns `absent` when missing.
- [ ] Verify that an intentionally unbalanced entry or missing `accountCode` is refused at zero HTTP calls (`validateAccountingExportRecord` preflight).
- [ ] Simulate an expired bearer token (HTTP 401) and confirm `createZohoBooksHttpClient` invalidates the cached token so the next attempt refreshes cleanly.
- [ ] Simulate an ambiguous failure (HTTP 408/409/429/5xx or timeout) and verify the host outbox transitions to `unknown` and reconciles via `readEntryByKey(exportKey)` before re-posting.
- [ ] Confirm `clientSecret`, `refreshToken`, and OAuth2 `access_token` values never appear in outbox persistence, operator diagnostics, or structured logs.

## 4. Promotion Evidence

Record the Zoho Books test organization verification date, `dataCenter`, `organizationId`, created Zoho Books journal/invoice/credit-note IDs, and sanitized outbox reconciliation logs in the adopter's operational readiness ledger before updating `liveQualification.status` to `"dated-sandbox-receipt"` (with ISO-8601 `qualifiedAt` and `qualifiedPlatformVersion` matching `recipes/schema/recipe.schema.json`).
