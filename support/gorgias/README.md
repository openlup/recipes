# Gorgias Helpdesk REST API (v1) — OpenLup Provider Recipe

Zero-SDK `HelpdeskPort` exemplar for **Gorgias REST API v1** targeting `@openlup/platform` (`>=1.9.0 <2.0.0`).

## Capabilities

- **Provider kind:** `gorgias`
- **Operations:** `createTicket`, `getTicket`, `syncCustomerContext`, plus `verifyGorgiasWebhook`
- **Static capabilities:** `supportsTicketCreate: true`, `supportsTicketReply: false`, `supportsCustomerContextSync: true`, `supportsOrderTimelineLink: true`, `supportsWebhookVerification: true`
- **Pinned HTTPS egress:** `https://{subdomain}.gorgias.com` (`redirect: "error"`)

## Install & Wiring

Copy `support/gorgias/` into your store's `owned/adapters/support/gorgias/` directory (or vendor via `openlup recipe`) and wire it into `owned/helpdesk-port.ts` (`createOwnedHelpdeskPort`):

```ts
import { createGorgiasHelpdeskAdapter } from "./adapters/support/gorgias/server/index.js";

export function createOwnedHelpdeskPort(config: {
  readonly subdomain: string;
  readonly apiEmail: string;
  readonly apiKey: string;
  readonly fetchImpl: typeof fetch;
}) {
  return createGorgiasHelpdeskAdapter({
    subdomain: config.subdomain,
    apiEmail: config.apiEmail,
    apiKey: config.apiKey,
    fetchImpl: config.fetchImpl,
  });
}
```

Mount the webhook route at `POST /api/webhooks/gorgias` preserving the raw request body bytes, and verify every request before parsing with `verifyGorgiasWebhook`.

## Environment Variables

| Config Key | Suggested Env Variable | Secret | Required | Target |
| --- | --- | --- | --- | --- |
| `subdomain` | `GORGIAS_SUBDOMAIN` | No | Yes | `adapter` |
| `apiEmail` | `GORGIAS_API_EMAIL` | No | Yes | `adapter` |
| `apiKey` | `GORGIAS_API_KEY` | Yes | Yes | `adapter` |
| `webhookSecret` | `GORGIAS_WEBHOOK_SECRET` | Yes | No | `webhook` |

Read environment variables in your application's composition root and inject them explicitly. This recipe performs zero ambient environment reads and zero ambient `fetch` calls.

## Limits & Operational Notes

- **Subdomain pinning:** Validates `subdomain` as a single DNS label (`^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$`) and pins outbound traffic strictly to `https://${subdomain}.gorgias.com`.
- **Idempotency:** Forwards `Idempotency-Key` on `createTicket` and `syncCustomerContext`.
- **Rate limiting:** Respects HTTP `429` `Retry-After` headers via `createRetryAfterCooldown`, short-circuiting with zero I/O while cooling down.
- **Input safety:** Rejects blank/malformed emails, blank subjects/bodies, and unsafe `ticketReference` values (path traversal, slashes, query strings, CRLF) with zero outbound I/O.
- **Live qualification:** Currently `offline-protocol-only`. Complete [LIVE_QUALIFICATION.md](./LIVE_QUALIFICATION.md) against a real Gorgias tenant before enabling production traffic.
