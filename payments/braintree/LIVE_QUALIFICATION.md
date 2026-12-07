# Braintree Payments (GraphQL API) — Stage 4 Live Qualification Checklist

**Current status:** `offline-protocol-only` (Stages 1–3 proven offline with zero live credentials).

Before promoting `payments/braintree` to production traffic in an adopter store, complete and record each sandbox verification step against `https://payments.sandbox.braintree-api.com/graphql` (`Braintree-Version: 2024-08-01`):

1. **Credentials & Endpoint Pinning**
   - Provision a dedicated Braintree Sandbox API key pair (`BRAINTREE_PUBLIC_KEY` / `BRAINTREE_PRIVATE_KEY`) and optional `BRAINTREE_MERCHANT_ACCOUNT_ID`.
   - Confirm `mode: "test"` targets `https://payments.sandbox.braintree-api.com/graphql` and `mode: "live"` targets `https://payments.braintree-api.com/graphql` with HTTP Basic Auth and `Braintree-Version: 2024-08-01`.

2. **Interactive Drop-in / PayPal / Venmo / Wallet / ACH Session**
   - Execute an `initial` attempt without a stored payment method (including `methodSelection: { family: "ach" }`) and confirm `createClientToken` returns a valid client token for `handoff.kind: "client-confirmed"`.
   - Complete a sandbox Card, US Bank Account (ACH), PayPal, Venmo, and Apple/Google Pay checkout and confirm vaulted `paymentMethod.id` is persisted on settlement (`UsBankAccountDetails` maps to `methodKind: "ach"`).

3. **Unattended Recurring Vault & ACH Charge**
   - Execute a `renewal-unattended` attempt (`orderMode: "subscription_cycle"`) using a vaulted `paymentMethodId` and confirm `chargePaymentMethod` executes with `recurring: true` (or `chargeUsBankAccount` when `methodSelection.family === "ach"`).
   - Verify processor decline (`PROCESSOR_DECLINED`) maps cleanly to a typed refusal without double-charging.

4. **Authoritative Readback, Capture Split, Refund Create & Reverse/Void**
   - Verify `node(id: $transactionId)` reconciles `SETTLED`, `SUBMITTED_FOR_SETTLEMENT`, `AUTHORIZED`, `PROCESSOR_DECLINED`, and `VOIDED` states.
   - Verify `captureAuthorization` invokes `captureTransaction` with `clientMutationId` on an `AUTHORIZED` transaction and refuses amounts exceeding `authorizedMoney`.
   - Verify `createRefund` invokes `refundTransaction` with `clientMutationId`, exact decimal amount, and refuses non-positive amounts or empty idempotency keys.
   - Verify `reverseTransaction` voids an unsettled transaction cleanly.

5. **Readback-Authoritative Webhook Ingress**
   - Deliver a notification carrying `transaction_id=<id>` (or JSON `{"transactionId":"<id>","refundId":"<refundId>"}`) and confirm the verifier queries GraphQL `node(id)` before settling, rejects unknown/missing IDs with HTTP `400`, and deduplicates replays idempotently.
   - Confirm single/targeted refunds emit `event-delta` `PaymentRefundObservation`, multi-refund snapshots emit `cumulative-snapshot`, and disputes (`disputes` list) emit `disputed`.
