# ShipHero WMS / 3PL (GraphQL API) — Live Qualification Checklist

**Current status:** `offline-protocol-only`

This recipe has passed offline full-mode conformance (`runFulfillmentAdapterConformance(..., { mode: "full" })`) and real-flow mount proof against `@openlup/platform/fulfillment` without live ShipHero credentials. Before enabling `selected: true` and `ready: true` in a production adopter application, complete every item below against a real ShipHero account.

## 1. ShipHero GraphQL API Credentials & Egress

- [ ] Provision a ShipHero Public GraphQL API access token (or token supplier backed by ShipHero refresh token rotation) with order creation, cancellation, and query permissions.
- [ ] Store the token in the adopter's secret manager and inject it via the `token` option (string or lazy `() => string | Promise<string>`) passed to `createShipHeroGraphQlClient`.
- [ ] Allowlist egress in host network policy strictly to the pinned HTTPS origin declared in `recipe.json#egressOrigins`:
  - `https://public-api.shiphero.com`

## 2. Webhook Signing Secret & Ingress (`x-shiphero-hmac-sha256`)

ShipHero signs Shipment Update and Order Canceled webhooks with a Base64-encoded HMAC-SHA256 digest of the raw request body in the `x-shiphero-hmac-sha256` header.

- [ ] Register the OpenLup fulfillment webhook ingress endpoint in ShipHero for `Shipment Update` and `Order Canceled` webhooks.
- [ ] Store the ShipHero API secret in the host secret manager and configure two simultaneous secrets during zero-downtime key rotation (`webhookSigningSecrets: [currentSecret, previousSecret]`).
- [ ] Pass raw, untouched request bytes (`Uint8Array`) directly to `verifyAndNormalizeFulfillmentObservation` — never re-serialize JSON before HMAC verification.
- [ ] Configure `approveTrackingUrl` on both `createShipHeroFulfillmentAdapter` and `verifyAndNormalizeFulfillmentObservation` to allowlist only verified carrier tracking domains.

## 3. Sandbox & Controlled Production Smoke Tests

- [ ] Execute a GraphQL `order_create` dispatch with a US shipping address (`recipient.subdivision` forwarded to `shipping_address.state`) and verify `order` readback returns expected status and shipment transitions.
- [ ] Verify that `order_cancel` cancels an unshipped test order cleanly and reports non-retryable failure on already-shipped orders.
- [ ] Verify that an invalid payload returning GraphQL validation errors or HTTP 400/422 maps to `not_dispatched` (`mayHaveSucceeded: false`, `submissionAttempted: true`).
- [ ] Verify that a simulated timeout, HTTP 429, or HTTP 503 after `POST /graphql` returns `unknown` (`mayHaveSucceeded: true`) and does not blindly re-submit on retry without readback reconciliation.
- [ ] Deliver signed `x-shiphero-hmac-sha256` Shipment Update webhooks through `verifyAndNormalizeFulfillmentObservation` and verify handover, tracking reference persistence, and idempotent duplicate replay.
- [ ] Run `runFulfillmentReconciliationPage` across paginated ShipHero `orders` queries and verify empty-page termination and `page_exhausted` at zero I/O on subsequent pages.
- [ ] Confirm that customer PII (recipient name, address, phone, email), Bearer tokens, webhook secrets, and signed tracking URLs never appear in durable store records, logs, or operator diagnostics.

## 4. Promotion Evidence

Record the staging verification date, ShipHero account/warehouse ID, and sanitized test order IDs in the adopter's operational readiness ledger before switching `liveQualification.status` to `"dated-sandbox-receipt"`.
