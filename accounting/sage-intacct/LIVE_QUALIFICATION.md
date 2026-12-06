# Sage Intacct (Modern REST API v1) — Live Qualification Checklist

**Current status:** `offline-protocol-only`

This recipe has passed offline full-mode conformance (`runAccountingAdapterConformance(..., { mode: "full" })`) and real-flow outbox mount proof against `@openlup/platform/accounting` and `@openlup/platform/adapter-kit` without live Sage Intacct credentials. Before enabling live ERP ledger exports in a production adopter application, complete every item below against a Sage Intacct Sandbox company and your production Sage Intacct company.

## 1. Sage Intacct REST App, OAuth2 & Multi-Entity Setup

- [ ] Register an OAuth2 client application in the Sage Intacct Developer Portal with scopes covering General Ledger (`general-ledger`), Accounts Receivable (`accounts-receivable`), and Core Query (`services/core/query`).
- [ ] Complete the OAuth2 authorization-code grant against the target Sage Intacct company and store `clientId`, `clientSecret`, and `refreshToken` in the host secret manager; optionally pass `tokenCache` to `createSageIntacctHttpClient` to cache short-lived access tokens.
- [ ] For multi-entity companies, set `entityId` (sent as `X-IA-API-Param-Entity`) to target a specific operating entity, or omit `entityId` to post at the top level.
- [ ] Allowlist egress strictly to the pinned HTTPS origin declared in `recipe.json#egressOrigins`:
  - `https://api.intacct.com` (OAuth2 token endpoint `/ia/api/v1/oauth2/token` and REST API v1 endpoints)

## 2. GL Journals, AR Documents & Multi-Currency

- [ ] Configure `journalSymbol` (defaults to `"GJ"`) to match an active General Ledger journal symbol in Sage Intacct.
- [ ] Map every OpenLup ledger `accountCode` to an active Sage Intacct GL Account ID.
- [ ] Decide whether to run in `"journal"` mode (all entries to `objects/general-ledger/journal-entry`) or `"auto"` document mode (`sale` with `entityRef` -> `objects/accounts-receivable/invoice`, `refund` with `entityRef` -> `objects/accounts-receivable/adjustment`, others -> GL journal entry).
- [ ] Configure `supportedCurrencies` on `createSageIntacctAdapter` to match the company's base and enabled transaction currencies.

## 3. Sage Intacct Sandbox & Controlled Production Smoke Tests

- [ ] Verify OAuth2 token refresh (`POST https://api.intacct.com/ia/api/v1/oauth2/token`) and confirm `X-IA-API-Param-Entity` is transmitted when `entityId` is configured.
- [ ] Execute a balanced GL journal entry export (`POST /ia/api/v1/objects/general-ledger/journal-entry`) and, if using document mode, an AR invoice (`POST /ia/api/v1/objects/accounts-receivable/invoice`) and AR adjustment/credit memo (`POST /ia/api/v1/objects/accounts-receivable/adjustment`) with exact decimal amounts.
- [ ] Execute `readEntryByKey(exportKey)` (`POST /ia/api/v1/services/core/query` filtering on `referenceNumber`) and confirm it resolves the exact Sage Intacct record `key`/`id` when present and returns `absent` when missing.
- [ ] Verify that an intentionally unbalanced entry or missing `accountCode` is refused at zero HTTP calls (`validateAccountingExportRecord` preflight).
- [ ] Simulate an expired bearer token (HTTP 401) and confirm `createSageIntacctHttpClient` invalidates the cached token so the next attempt refreshes cleanly.
- [ ] Simulate an ambiguous failure (HTTP 408/409/429/5xx or timeout) and verify the host outbox transitions to `unknown` and reconciles via `readEntryByKey(exportKey)` before re-posting.
- [ ] Confirm `clientSecret`, `refreshToken`, and OAuth2 `access_token` values never appear in outbox persistence, operator diagnostics, or structured logs.

## 4. Promotion Evidence

Record the Sage Intacct Sandbox verification date, target `entityId`, created Sage Intacct `ia::result.key` values, and sanitized outbox reconciliation logs in the adopter's operational readiness ledger before updating `liveQualification.status` to `"dated-sandbox-receipt"` (with ISO-8601 `qualifiedAt` and `qualifiedPlatformVersion` matching `recipes/schema/recipe.schema.json`).
