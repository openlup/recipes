# Braintree Payments (GraphQL API) — Stage 4 Live Qualification Checklist

**Current status:** `offline-protocol-only` (Stages 1–3 proven offline with zero live credentials).

Before promoting `payments/braintree` to production traffic in an adopter store, complete and record each sandbox verification step against `https://payments.sandbox.braintree-api.com/graphql` (`Braintree-Version: 2024-08-01`):

1. **Credentials & Endpoint Pinning**
   - Provision a dedicated Braintree Sandbox API key pair (`BRAINTREE_PUBLIC_KEY` / `BRAINTREE_PRIVATE_KEY`) and optional `BRAINTREE_MERCHANT_ACCOUNT_ID`.
   - Confirm `mode: "test"` targets `https://payments.sandbox.braintree-api.com/graphql` and `mode: "live"` targets `https://payments.braintree-api.com/graphql` with HTTP Basic Auth and `Braintree-Version: 2024-08-01`.

2. **Interactive Drop-in / PayPal / Venmo / Wallet Session**
   - Execute an `initial` attempt without a stored payment method and confirm `createClientToken` returns a valid client token for `handoff.kind: "client-confirmed"`.
   - Complete a sandbox Card, PayPal, Venmo, and Apple/Google Pay checkout and confirm vaulted `paymentMethod.id` is persisted on settlement.

3. **Unattended Recurring Vault Charge**
   - Execute a `renewal-unattended` attempt (`orderMode: "subscription_cycle"`) using a vaulted `paymentMethodId` and confirm `chargePaymentMethod` executes with `recurring: true`.
   - Verify processor decline (`PROCESSOR_DECLINED`) maps cleanly to a typed refusal without double-charging.

4. **Authoritative Readback & Reverse/Void**
   - Verify `node(id: $transactionId)` reconciles `SETTLED`, `SUBMITTED_FOR_SETTLEMENT`, `AUTHORIZED`, `PROCESSOR_DECLINED`, and `VOIDED` states.
   - Verify `reverseTransaction` voids an unsettled transaction cleanly.

5. **Readback-Authoritative Webhook Ingress**
   - Deliver a notification carrying `transaction_id=<id>` (or JSON `{"transactionId":"<id>"}`) and confirm the verifier queries GraphQL `node(id)` before settling, rejects unknown/missing IDs with HTTP `400`, and deduplicates replays idempotently.
   - Confirm partial refunds (`refunds` list) emit `cumulative-snapshot` and disputes (`disputes` list) emit `disputed`.
