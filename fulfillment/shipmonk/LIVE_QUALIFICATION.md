# ShipMonk 3PL (REST API v1) — Live Qualification Checklist

**Current status:** `offline-protocol-only`

This recipe has passed offline full-mode conformance (`runFulfillmentAdapterConformance(..., { mode: "full" })`) and real-flow mount proof against `@openlup/platform/fulfillment` without live ShipMonk credentials. Before enabling `selected: true` and `ready: true` in a production adopter application, complete every item below against a real ShipMonk sandbox and production account.

## 1. ShipMonk Account, API Key & Store Setup

- [ ] Provision a ShipMonk REST API v1 key in the target environment (`sandbox` or `live`) and store it in the adopter's secret manager.
- [ ] Inject the key via `apiKey` (string or lazy `() => string | Promise<string>`) passed to `createShipMonkHttpClient`, and optionally configure `storeId` for multi-store accounts.
- [ ] Allowlist egress in host network policy strictly to the pinned HTTPS origins declared in `recipe.json#egressOrigins`:
  - `https://api.shipmonk.com` (`live`)
  - `https://sandbox-api.shipmonk.com` (`sandbox`)

## 2. Webhook Signing Secret & Ingress (`x-shipmonk-signature`)

- [ ] Register the OpenLup fulfillment webhook ingress endpoint in ShipMonk for shipment creation, transit, delivery, exception, and cancellation events.
- [ ] Store the ShipMonk webhook signing secret in the host secret manager and configure two simultaneous secrets during zero-downtime key rotation (`webhookSigningSecrets: [currentSecret, previousSecret]`).
- [ ] Pass raw, untouched request bytes (`Uint8Array`) directly to `verifyAndNormalizeFulfillmentObservation`.
- [ ] Configure `approveTrackingUrl` on both `createShipMonkFulfillmentAdapter` and `verifyAndNormalizeFulfillmentObservation` to allowlist only verified carrier tracking domains.

## 3. Sandbox & Controlled Production Smoke Tests

- [ ] Execute a `POST /v1/orders` dispatch with a US shipping address (`recipient.subdivision` forwarded to `shipping_address.state`) and verify `GET /v1/orders/{id}` readback returns expected transitions.
- [ ] Verify that `POST /v1/orders/{id}/cancel` cancels an unshipped test order cleanly.
- [ ] Verify that HTTP 400/422 maps to `not_dispatched` (`mayHaveSucceeded: false`), and HTTP 429/503/timeout maps to `unknown` (`mayHaveSucceeded: true`).
- [ ] Deliver signed `x-shipmonk-signature` webhooks through `verifyAndNormalizeFulfillmentObservation` and verify handover, tracking reference persistence, and idempotent duplicate replay.
- [ ] Run `runFulfillmentReconciliationPage` across 1-based ShipMonk `GET /v1/orders` pages and verify empty-page termination and `page_exhausted` at zero I/O.
- [ ] Confirm that customer PII, API keys, webhook secrets, and signed tracking URLs never appear in durable store records, logs, or diagnostics.

## 4. Promotion Evidence

Record the sandbox verification date, ShipMonk store ID, and sanitized test order IDs in the adopter's operational readiness ledger before switching `liveQualification.status` to `"dated-sandbox-receipt"`.
