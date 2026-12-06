# Flexport Logistics 3PL (REST + OAuth2) — Live Qualification Checklist

**Current status:** `offline-protocol-only`

This recipe has passed offline full-mode conformance (`runFulfillmentAdapterConformance(..., { mode: "full" })`) and real-flow mount proof against `@openlup/platform/fulfillment` without live Flexport credentials. Before enabling `selected: true` and `ready: true` in a production adopter application, complete every item below against a real Flexport sandbox and production account.

## 1. Flexport OAuth2 Credentials & Egress

- [ ] Provision Flexport Logistics API OAuth2 `clientId` and `clientSecret` (or a pre-minted Bearer token supplier) for the target environment (`sandbox` or `live`).
- [ ] Store `clientSecret` in the adopter's secret manager and inject credentials into `createFlexportHttpClient`.
- [ ] Allowlist egress in host network policy strictly to the pinned HTTPS origins declared in `recipe.json#egressOrigins`:
  - `https://api.flexport.com` (`live`)
  - `https://sandbox.flexport.com` (`sandbox`)

## 2. Sandbox & Controlled Production Smoke Tests

- [ ] Verify OAuth2 `client_credentials` token acquisition against `POST /oauth/token` and automatic token caching/refresh via `createOAuth2TokenManager`.
- [ ] Execute a `POST /orders` dispatch with a US shipping address (`recipient.subdivision` forwarded to `shipping_address.state`) and verify `GET /orders/{id}` readback returns expected status and shipment transitions.
- [ ] Verify that `POST /orders/{id}/cancel` cancels an unshipped test order cleanly.
- [ ] Verify that HTTP 400/422 maps to `not_dispatched` (`mayHaveSucceeded: false`), and HTTP 429/503/timeout maps to `unknown` (`mayHaveSucceeded: true`).
- [ ] Run `runFulfillmentReconciliationPage` across paginated `GET /orders` pages and verify empty-page termination and `page_exhausted` at zero I/O.
- [ ] Confirm that customer PII, OAuth2 client secrets, access tokens, and signed tracking URLs never appear in durable store records, logs, or diagnostics.

## 3. Promotion Evidence

Record the sandbox verification date, Flexport merchant/client ID, and sanitized test order IDs in the adopter's operational readiness ledger before switching `liveQualification.status` to `"dated-sandbox-receipt"`.
