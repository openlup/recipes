# Extensiv 3PL Central (WMS REST + OAuth2) — Live Qualification Checklist

**Current status:** `offline-protocol-only`

This recipe has passed offline full-mode conformance (`runFulfillmentAdapterConformance(..., { mode: "full" })`) and real-flow mount proof against `@openlup/platform/fulfillment` without live Extensiv 3PL Central credentials. Before enabling `selected: true` and `ready: true` in a production adopter application, complete every item below against a real 3PL Central warehouse tenant.

## 1. Extensiv 3PL Central OAuth2 & Tenant Scoping

- [ ] Provision Extensiv 3PL Central REST API credentials (`clientId`, `clientSecret`, `tplGuid`, `userLoginId`) from your 3PL partner.
- [ ] Confirm the numeric `customerId` and `facilityId` assigned to your merchant account and inject them into `createExtensivHttpClient` and `createExtensivFulfillmentAdapter`.
- [ ] Store `clientSecret` in the adopter's secret manager and allowlist egress strictly to the pinned HTTPS origin declared in `recipe.json#egressOrigins`:
  - `https://secure-wms.com`

## 2. Sandbox & Controlled Production Smoke Tests

- [ ] Verify OAuth2 token exchange against `POST https://secure-wms.com/AuthServer/api/Token` (`grant_type: "client_credentials"`, HTTP Basic auth with `clientId:clientSecret`, JSON body including `tpl` and `user_login_id`) and automatic caching via `createOAuth2TokenManager`.
- [ ] Execute a `POST /orders` dispatch scoped by `customerIdentifier` / `facilityIdentifier` with a US shipping address (`recipient.subdivision` forwarded to `shipTo.state`) and verify `GET /orders/{id}` readback returns expected status and shipment tracking.
- [ ] Verify that `POST /orders/{id}/canceler` cancels an open unshipped test order cleanly.
- [ ] Verify that HTTP 400/422 maps to `not_dispatched` (`mayHaveSucceeded: false`), and HTTP 429/503/timeout maps to `unknown` (`mayHaveSucceeded: true`).
- [ ] Run `runFulfillmentReconciliationPage` across RQL-scoped `GET /orders?pgnum=...&pgsiz=...&rql=customerId==...` pages and verify empty-page termination and `page_exhausted` at zero I/O.
- [ ] Confirm that customer PII, OAuth2 client secrets, access tokens, and signed tracking URLs never appear in durable store records, logs, or diagnostics.

## 3. Promotion Evidence

Record the staging verification date, 3PL tenant `customerId` / `facilityId`, and sanitized test order IDs in the adopter's operational readiness ledger before switching `liveQualification.status` to `"dated-sandbox-receipt"`.
