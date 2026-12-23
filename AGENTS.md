# OpenLup Provider Recipes — Agent & Author Guide

Status: standalone orientation and author guide for `openlup/recipes` (**49 recipes across 16 domains**, `@openlup/platform@^1.17.0`).

Provider Recipes are small, zero-SDK (or structurally injected), source-owned adapters that implement OpenLup's neutral Tier 1 domain ports and run directly inside an adopter's store (`owned/adapters/<domain>/<provider>`).

## Domain Orientation Matrix (1-Read Lookup)

| Domain | Tier 1 Port & Subpath | Conformance Runner & Mode | Shared Primitives (`@openlup/platform/adapter-kit`) | Canonical Exemplar | Starter Seam (`examples/neutral-store`) |
| --- | --- | --- | --- | --- | --- |
| `payments` | `PaymentAdapter` (`@openlup/platform/payments`, `/contracts`; incl. `ach`, `refundCreate`, `authorizationCaptureSplit`, `event-delta`) | `runPaymentAdapterConformance` (`@openlup/platform/payments/testing`) | `createHardenedFetch`, `createOAuth2TokenManager`, `verifyHmacSha256` | `payments/adyen` | `owned/payment-rail.ts` (`createOwnedPaymentRail` / `ownedPaymentElement`) |
| `fulfillment` | `FulfillmentProviderAdapter` (`@openlup/platform/fulfillment`, `/contracts`) | `runFulfillmentAdapterConformance` (`@openlup/platform/fulfillment/testing`, `mode: "full"`) | `createHardenedFetch`, `createOAuth2TokenManager`, `verifyHardenedStandardWebhook` | `fulfillment/amazon-mcf` | `owned/fulfillment-adapter.ts` (`createOwnedFulfillmentRegistry`) |
| `shipping` | `CarrierRateAdapter` (`@openlup/platform/shipping`, `/contracts`) | `runShippingRateAdapterConformance` (`@openlup/platform/shipping/testing`) | `createHardenedFetch`, `createOAuth2TokenManager`, `createRetryAfterCooldown` | `shipping/easypost` | `owned/quote-shipping.ts` (`createQuoteShipping`) |
| `tracking` | `CarrierTrackingPort` (`@openlup/platform/shipping`, `/contracts`) | `runCarrierTrackingPortConformance` (`@openlup/platform/shipping/testing`) | `createHardenedFetch`, `verifyHmacSha256`, `createRetryAfterCooldown` | `tracking/aftership` | `owned/carrier-tracking.ts` (`createOwnedCarrierTracking`) |
| `address` | `AddressValidationPort` (`@openlup/platform/shipping`, `/contracts`) | `runAddressValidationPortConformance` (`@openlup/platform/shipping/testing`) | `createHardenedFetch`, `createRetryAfterCooldown` | `address/lob` | `owned/address-validation.ts` (`createOwnedAddressValidation`) |
| `tax` | `TaxCalculationPort` (`@openlup/platform/tax`, `/contracts`) | `runTaxAdapterConformance` (`@openlup/platform/tax`) | `createHardenedFetch` | `tax/avalara` | `owned/tax-adapter.ts` (`createOwnedTaxQuoteAdapter`) |
| `communications` | `EmailTransport`, `SmsTransport`, `EcommerceEventsPort`, `ConsentPushPort` (`@openlup/platform/communications`, `/contracts`) | `runCommunicationsAdapterConformance`, `runSmsTransportConformance`, `runEcommerceEventsPortConformance`, `runConsentPushPortConformance` (`@openlup/platform/communications/testing`) | `createHardenedFetch`, `verifyHmacSha256` | `communications/postmark`, `communications/twilio` | `owned/email-transport.ts`, `owned/sms-transport.ts`, `owned/marketing-sync.ts` |
| `analytics` | `ConversionEventPort` (`@openlup/platform/marketing`, `/contracts`, `/server`) | `runConversionEventPortConformance` (`@openlup/platform/marketing/testing`) | `createHardenedFetch`, `createRetryAfterCooldown` | `analytics/meta-capi` | `owned/conversion-events.ts` (`createOwnedConversionEventPort`) |
| `accounting` | `AccountingLedgerExportPort` (`@openlup/platform/accounting`, `/contracts`) | `runAccountingAdapterConformance` (`@openlup/platform/accounting/testing`, `mode: "full"`) | `createHardenedFetch`, `createOAuth2TokenManager` | `accounting/quickbooks-online` | `owned/accounting-exporter.ts` (`createOwnedAccountingExporter`) |
| `observability` | `TelemetryPort` (`@openlup/platform/observability`, `/contracts`) | `runTelemetryAdapterConformance` (`@openlup/platform/observability/testing`) | `createHardenedFetch`, `createRetryAfterCooldown` | `observability/axiom` | `owned/observability-sink.ts` (`createOwnedObservabilitySink`) |
| `channels` | `SalesChannelAdapter` (`@openlup/platform/channels`, `/contracts`) | `runChannelAdapterConformance` (`@openlup/platform/channels/testing`, `mode: "full"`) | `createHardenedFetch`, `verifyHmacSha256` | `channels/shopify` | `owned/sales-channels.ts` (`createOwnedSalesChannel`) |
| `invoicing` | `InvoiceProviderPort` (`@openlup/platform/invoicing`, `/contracts`) | `runInvoiceAdapterConformance` (`@openlup/platform/invoicing`) | `createHardenedFetch`, `createRetryAfterCooldown` | `invoicing/fakturownia` | `owned/invoice-provider.ts` (`createOwnedInvoiceProvider`) |
| `company-identity` | `CompanyIdentityLookupPort` (`@openlup/platform/company-identity/contracts`, `/server`) | `validateRecipeManifest` (`@openlup/platform/recipe-guardrails`) | `createHardenedFetch`, `createRetryAfterCooldown` | `company-identity/vies-vat` | `owned/company-identity.ts` (`createOwnedCompanyIdentityLookup`) |
| `risk` | `ExternalFraudPort`, `DisputeAutomationPort` (`@openlup/platform/risk`, `/contracts`) | `runExternalFraudPortConformance`, `runDisputeAutomationPortConformance` (`@openlup/platform/risk`) | `createHardenedFetch`, `verifyHmacSha256`, `createRetryAfterCooldown` | `risk/chargeflow`, `risk/signifyd` | `owned/dispute-automation.ts`, `owned/external-fraud.ts` |
| `returns` | `ReturnsPort` (`@openlup/platform/fulfillment`, `/contracts`) | `runReturnsPortConformance` (`@openlup/platform/fulfillment/testing`) | `createHardenedFetch`, `verifyHmacSha256`, `createRetryAfterCooldown` | `returns/loop-returns` | `owned/returns-port.ts` (`createOwnedReturnsPort`) |
| `support` | `HelpdeskPort` (`@openlup/platform/account-support`, `/contracts`) | `runHelpdeskPortConformance` (`@openlup/platform/account-support`) | `createHardenedFetch`, `verifyHmacSha256`, `createRetryAfterCooldown` | `support/gorgias` | `owned/helpdesk-port.ts` (`createOwnedHelpdeskPort`) |

## Starter Seams

Of the seams that recipes name, the starter calls only `createOwnedPaymentRail`, `createQuoteShipping` and `createOwnedTaxQuoteAdapter`. With a database it stops at startup when `createOwnedFulfillmentRegistry`, `createOwnedEmailTransport` or `createOwnedInvoiceProvider` is filled. Every other seam in the matrix is a suggested name: the adopter calls the adapter from `owned/host-mount.ts` or from their own host. For email the starter also calls `createOwnedTestEmailTransport`, for test mail only; no recipe names it. The [catalogue](README.md#all-49-recipes) marks each recipe `called`, `refused` or `host-composed`, and `scripts/tests/starter-seams.test.ts` checks the marks.

Set `wiring.webhookRoute.suggestedPath` to `/api/webhooks/<provider>`, with the name of the recipe's directory. The starter refuses any other shape.

## Non-Negotiable Isolation & Quality Rules

1. **Public Imports Only:** Import ONLY declared public exports of `@openlup/core`, `@openlup/platform` (including `@openlup/platform/adapter-kit` and `@openlup/platform/recipe-guardrails`), `@openlup/outbox`, Node built-ins (in `server/` and `tests/` only), and relative modules inside your own `<domain>/<provider>/` directory. Relative imports name the file on disk with its `.ts` extension: the starter host runs TypeScript without a bundler, and Node does not map `.js` to `.ts`.
2. **Zero Ambient I/O:** No ambient environment reads, no `node:process`, and no ambient `fetch(`. Always inject `fetchImpl` (or a structural client), credentials, and `clock`, and pass `redirect: "error"` on outbound HTTP requests.
3. **Browser Separation:** Never import `node:*` or `../server` inside `browser/`. Declare every browser origin in `browser/csp.json` (strict HTTPS origins only; `frame-ancestors`, `base-uri`, and `form-action` are immutable host policy) and set `secret: false` on every `credentials` entry with `target: "browser"`.
4. **Single-Source Schema & Manifest v1.1:** Validate `recipe.json` (and `browser/csp.json` when present) using `validateRecipeManifest` / `validateRecipeCspManifest` from `@openlup/platform/recipe-guardrails`. Populate `wiring`, `credentials`, `capabilityTags`, and `providerApiVersion`, and keep `staticCapabilities` strictly equal to the runtime static projection.
5. **4-Stage Proof Standard:**
   - **Stage 1:** Cold-import zero-I/O check + zero-I/O refusal checks.
   - **Stage 2:** Official domain conformance runner + secret/PII canaries (raw + URL-encoded) + planted-defect negative controls (including rejecting unknown non-`x-*` top-level manifest keys).
   - **Stage 3:** Real-flow Mount Proof (`<recipe>/tests/mount-proof.test.ts`) + negative control proving unmounting fails.
   - **Stage 4:** Explicit sandbox checklist in `LIVE_QUALIFICATION.md` (offline proofs never claim live readiness).

## 5-Command Author Loop

```bash
# 1. Scaffold a new recipe (or clone the domain's canonical exemplar above)
npx --no -- openlup recipe scaffold --domain <domain> --provider <provider>

# 2. Strict TypeScript check
npm run typecheck

# 3. Offline Stages 1–3 tests
npx vitest run <domain>/<provider>/tests/

# 4. Deterministic index & SHA-256 digest verification
npm run index:check

# 5. Static isolation guardrails
npm run ast-grep
npm run lint

# Or run the full verification suite in one command:
npm run verify
```

CI governance runs via 5 workflows in `.github/workflows/`: `pr-recipe-verify.yml`, `post-merge-index.yml`, `rc-exemplar-canary.yml`, `nightly-compat-matrix.yml`, and `upstream-drift-watch.yml` (see [README.md](README.md#ci-workflows-githubworkflows) and [CONTRIBUTING.md](CONTRIBUTING.md#indexjson-auto-sync--ci-workflows)).
