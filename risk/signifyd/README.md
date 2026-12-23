# Signifyd Fraud Protection (`risk/signifyd`)

Exemplar zero-SDK OpenLup Provider Recipe implementing `ExternalFraudPort` (`@openlup/platform/risk/contracts`) for the **Signifyd Decision & Events API (`v3`)**.

## Capabilities

- `providerKind`: `"signifyd"`
- `supportsPreAuth`: `true` (`POST /v3/orders/events/checkouts`)
- `supportsPostAuth`: `true` (`POST /v3/orders/events/sales`)
- `supportsGuarantee`: `true`
- `supportsAsyncWebhook`: `true`

## Installation & Wiring

Copy this recipe into your adopter store (for example `owned/adapters/risk/signifyd/`) and mount it in `owned/external-fraud.ts`:

```ts
import type { ExternalFraudPort } from "@openlup/platform/risk/contracts";
import { createSignifydExternalFraudAdapter } from "./adapters/risk/signifyd/server/index.js";

export function createOwnedExternalFraud(config: {
  readonly apiKey: string;
  readonly fetchImpl: typeof fetch;
}): ExternalFraudPort {
  return createSignifydExternalFraudAdapter({
    apiKey: config.apiKey,
    fetchImpl: config.fetchImpl,
  });
}
```

Mount a `POST /api/webhooks/signifyd` route preserving the raw request body and pass it to `normalizeSignifydWebhookEvent` (or `verifySignifydWebhook`) with your rotated `secrets: [currentSecret, previousSecret]`.

## Environment & Credentials

| Config Key | Suggested Env Var | Secret | Target | Required |
| --- | --- | --- | --- | --- |
| `apiKey` | `SIGNIFYD_API_KEY` | Yes | `adapter` | Yes |
| `webhookSecret` | `SIGNIFYD_WEBHOOK_SECRET` | Yes | `webhook` | No (required when webhooks are enabled) |

Credentials are never read from ambient environment variables; inject them explicitly from your host's secret manager.

## Security & Operational Limits

- **Egress pinning:** Strictly `https://api.signifyd.com` with `redirect: "error"` and HTTP Basic auth (`apiKey:`).
- **Zero-I/O pre-flight:** Invalid `idempotencyKey`, `orderId`, negative `amountMinor`, non-ISO-4217 `currencyCode`, invalid `phase`, or invalid `reportOutcome` fields are refused with `retryable: false` and zero network calls.
- **Outcome routing:** Routes `fulfilled` to `/v3/orders/events/fulfillments`, `cancelled` / `declined` to `/v3/orders/events/cancels`, `refunded` / `chargeback` to `/v3/orders/events/returns`, and `approved` to `/v3/orders/events/transactions`.
- **Rate limits:** Enforces `Retry-After` cooldown windows on HTTP `429` via `createRetryAfterCooldown`.
- **Redaction:** Raw and URL-encoded API keys, Basic auth headers, webhook secrets, and upstream error bodies are never echoed in returned messages or thrown errors.
- **Live readiness:** Offline protocol certified only. Complete [LIVE_QUALIFICATION.md](./LIVE_QUALIFICATION.md) before routing production traffic.
