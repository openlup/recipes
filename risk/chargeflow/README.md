# Chargeflow Dispute Automation (`risk/chargeflow`)

Exemplar zero-SDK OpenLup Provider Recipe implementing `DisputeAutomationPort` (`@openlup/platform/risk/contracts`) for the **Chargeflow Disputes API (`v1`)**.

## Capabilities

- `providerKind`: `"chargeflow"`
- `supportsEvidenceSubmission`: `true`
- `supportsAutoRepresentment`: `true`
- `supportsStatusSync`: `true`

## Installation & Wiring

Copy this recipe into your adopter store (for example `owned/adapters/risk/chargeflow/`) and mount it in `owned/dispute-automation.ts`:

```ts
import type { DisputeAutomationPort } from "@openlup/platform/risk/contracts";
import { createChargeflowDisputeAutomationAdapter } from "./adapters/risk/chargeflow/server/index.js";

export function createOwnedDisputeAutomation(config: {
  readonly apiKey: string;
  readonly fetchImpl: typeof fetch;
}): DisputeAutomationPort {
  return createChargeflowDisputeAutomationAdapter({
    apiKey: config.apiKey,
    fetchImpl: config.fetchImpl,
  });
}
```

Mount a `POST /api/webhooks/chargeflow` route preserving the raw request body and pass it to `normalizeChargeflowWebhookEvent` (or `verifyChargeflowWebhook`) with your rotated `secrets: [currentSecret, previousSecret]`.

## Environment & Credentials

| Config Key | Suggested Env Var | Secret | Target | Required |
| --- | --- | --- | --- | --- |
| `apiKey` | `CHARGEFLOW_API_KEY` | Yes | `adapter` | Yes |
| `webhookSecret` | `CHARGEFLOW_WEBHOOK_SECRET` | Yes | `webhook` | No (required when webhooks are enabled) |

Credentials are never read from ambient environment variables; inject them explicitly from your host's secret manager.

## Security & Operational Limits

- **Egress pinning:** Strictly `https://api.chargeflow.io` with `redirect: "error"`.
- **Zero-I/O pre-flight:** Invalid `idempotencyKey`, `orderId`, `paymentDisputeId`, negative `amountMinor`, non-ISO-4217 `currencyCode`, malformed `dueByIso`, invalid evidence items, or blank/unsafe `disputeReference` are refused with `retryable: false` and zero network calls.
- **Idempotency:** Forwards `idempotency-key` on `POST /v1/disputes` and recovers idempotently via `GET /v1/disputes?payment_dispute_id=...` on `409 Conflict`.
- **Rate limits:** Enforces `Retry-After` cooldown windows on HTTP `429` via `createRetryAfterCooldown`.
- **Redaction:** Raw and URL-encoded API keys, webhook secrets, and upstream error bodies are never echoed in returned messages or thrown errors.
- **Live readiness:** Offline protocol certified only. Complete [LIVE_QUALIFICATION.md](./LIVE_QUALIFICATION.md) before routing production traffic.
