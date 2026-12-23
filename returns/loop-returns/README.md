# Loop Returns API (v1) — OpenLup Provider Recipe

Zero-SDK `ReturnsPort` exemplar for **Loop Returns API v1** targeting `@openlup/platform` (`>=1.9.0 <2.0.0`).

## Capabilities

- **Provider kind:** `loop_returns`
- **Operations:** `createReturn`, `getReturnStatus`, `cancelReturn`, plus `verifyLoopReturnsWebhook` / `normalizeLoopReturnsWebhookEvent`
- **Static capabilities:** `supportsRmaCreate: true`, `supportsReturnLabel: true`, `supportsExchange: true`, `supportsInspectionWebhook: true`
- **Pinned HTTPS egress:** `https://api.loopreturns.com` (`redirect: "error"`)

## Install & Wiring

Copy `returns/loop-returns/` into your store's `owned/adapters/returns/loop-returns/` directory (or vendor via `openlup recipe`) and wire it into `owned/returns-port.ts` (`createOwnedReturnsPort`):

```ts
import { createLoopReturnsAdapter } from "./adapters/returns/loop-returns/server/index.js";

export function createOwnedReturnsPort(config: {
  readonly apiKey: string;
  readonly fetchImpl: typeof fetch;
}) {
  return createLoopReturnsAdapter({
    apiKey: config.apiKey,
    fetchImpl: config.fetchImpl,
  });
}
```

Mount the webhook route at `POST /api/webhooks/loop-returns` preserving the raw request body bytes, and verify every event before parsing with `verifyLoopReturnsWebhook` / `normalizeLoopReturnsWebhookEvent`.

## Environment Variables

| Config Key | Suggested Env Variable | Secret | Required | Target |
| --- | --- | --- | --- | --- |
| `apiKey` | `LOOP_RETURNS_API_KEY` | Yes | Yes | `adapter` |
| `webhookSecret` | `LOOP_RETURNS_WEBHOOK_SECRET` | Yes | No | `webhook` |

Read environment variables in your application's composition root and inject them explicitly. This recipe performs zero ambient environment reads and zero ambient `fetch` calls.

## Limits & Operational Notes

- **Idempotency:** Forwards `Idempotency-Key` on `createReturn` and `cancelReturn`.
- **Rate limiting:** Respects HTTP `429` `Retry-After` headers via `createRetryAfterCooldown`, short-circuiting with zero I/O while cooling down.
- **Input safety:** Rejects blank/unsafe `rmaReference` values (path traversal, slashes, query strings, control characters) and invalid `createReturn` payloads with zero outbound I/O.
- **Live qualification:** Currently `offline-protocol-only`. Complete [LIVE_QUALIFICATION.md](./LIVE_QUALIFICATION.md) against a real Loop Returns sandbox before enabling production traffic.
