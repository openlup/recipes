# Oracle NetSuite (REST Web Services + SuiteQL) — Live Qualification Checklist

**Current status:** `offline-protocol-only`

This recipe has passed offline full-mode conformance (`runAccountingAdapterConformance(..., { mode: "full" })`) and real-flow outbox mount proof against `@openlup/platform/accounting` and `@openlup/platform/adapter-kit` without live Oracle NetSuite credentials. Before enabling live ERP ledger exports in a production adopter application, complete every item below against a NetSuite Sandbox account (`<accountId>-sb1`) and your production NetSuite account.

## 1. NetSuite Integration Record, OAuth2 M2M Certificate & Role Setup

- [ ] Enable **REST Web Services**, **OAuth 2.0**, and **SuiteAnalytics Workbook / SuiteQL** in NetSuite (`Setup > Company > Enable Features > SuiteCloud`).
- [ ] Create an Integration Record with **Client Credentials (Machine to Machine) Grant** enabled and record the `consumerKey` (Client ID).
- [ ] Generate an RSA keypair (2048-bit or 4096-bit) and upload the X.509 public certificate in `Setup > Integration > OAuth 2.0 Client Credentials (M2M) Setup`, mapping it to a least-privilege Integration Role; record the assigned `certificateId` (`kid`).
- [ ] Store `privateKeyPem` in the host secret manager and inject it into `createNetSuiteHttpClient`; optionally pass `tokenCache` to cache short-lived OAuth2 access tokens across requests.
- [ ] Normalize the NetSuite account ID to lowercase hyphenated subdomain form (e.g. `1234567-sb1` for sandbox, `1234567` for production) and allowlist egress strictly to `https://<accountId>.suitetalk.api.netsuite.com`.

## 2. Chart of Accounts, Subsidiaries & Document Mapping

- [ ] Map every OpenLup ledger `accountCode` to an active NetSuite Account internal ID (or configured chart-of-accounts mapping) and set `subsidiaryId` for OneWorld multi-subsidiary accounts.
- [ ] Verify whether your host uses `"journal"` mode (all entries as `journalEntry`) or `"auto"` document mode (`sale` with `entityRef` -> `invoice`, `refund` with `entityRef` -> `creditMemo`, other entries -> `journalEntry`).
- [ ] Configure `supportedCurrencies` on `createNetSuiteAdapter` to match the currencies enabled in NetSuite (`Lists > Accounting > Currencies`).

## 3. NetSuite Sandbox & Controlled Production Smoke Tests

- [ ] Verify OAuth2 M2M JWT token exchange (`POST /services/rest/auth/oauth2/v1/token`) with both `PS256` (default) and `RS256` if required by your NetSuite certificate policy.
- [ ] Execute an idempotent upsert (`PUT /services/rest/record/v1/journalEntry/eid:<exportKey>`) and confirm the created transaction appears in NetSuite with exact decimal amounts for 2-decimal (`USD`), 0-decimal (`JPY`), and 3-decimal (`BHD`) currencies.
- [ ] Execute `readEntryByKey(exportKey)` (`POST /services/rest/query/v1/suiteql` with `Prefer: transient`) and confirm it resolves the NetSuite internal transaction `id` when present and returns `absent` when missing.
- [ ] Verify that an intentionally unbalanced entry or missing `accountCode` is refused at zero HTTP calls (`validateAccountingExportRecord` preflight).
- [ ] Simulate an expired bearer token (HTTP 401) and confirm the client invalidates the cached token so the next request mints a fresh M2M JWT assertion.
- [ ] Simulate an ambiguous failure (HTTP 408/409/429/5xx or timeout) and verify the host outbox transitions to `unknown` and reconciles via SuiteQL `readEntryByKey(exportKey)` before re-posting.
- [ ] Confirm `privateKeyPem`, JWT assertions, and OAuth2 `access_token` values never appear in outbox persistence, operator diagnostics, or structured logs.

## 4. Promotion Evidence

Record the NetSuite Sandbox verification date, sandbox `accountId`, NetSuite transaction internal IDs, and sanitized outbox reconciliation logs in the adopter's operational readiness ledger before updating `liveQualification.status` to `"dated-sandbox-receipt"` (with ISO-8601 `qualifiedAt` and `qualifiedPlatformVersion` matching `recipes/schema/recipe.schema.json`).
