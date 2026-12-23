# OpenLup Provider Recipes Catalog

Status: standalone official OpenLup Provider Recipes catalog — **49 recipes across 16 domains**, verified against `@openlup/platform@^1.17.0` on Node.js `>=24.0.0`.  
Contract: [Provider Recipe Contract](https://github.com/openlup/openlup/blob/main/docs/platform/ARCHITECTURE_AND_EXTENSIONS.md#provider-recipe-contract) · Reader guide: [Install or scaffold a provider recipe](https://github.com/openlup/openlup/blob/main/packages/core/docs/guide/how-to/extend/provider-recipes.md) · Author guide: [AGENTS.md](AGENTS.md) · Contributing: [CONTRIBUTING.md](CONTRIBUTING.md).

Provider Recipes are lightweight, source-owned, zero-SDK TypeScript adapters that implement OpenLup's neutral Tier 1 domain ports and live directly inside an adopter's store repository (`owned/adapters/<domain>/<provider>`) — with **0% app tax**, **zero third-party hosting**, **SHA-256 provenance verification**, and **full offline conformance + real-flow mount proofs**.

---

## How the 3-Tier Provider Model Works

OpenLup separates neutral commerce contracts, built-in platform adapters, and source-owned community/official recipes into three clean tiers:

| Tier | Package / Repository | What Lives Here | Ownership & Update Model |
| --- | --- | --- | --- |
| **Tier 1** | `@openlup/platform` | Neutral domain ports & contracts, conformance test runners (`@openlup/platform/*/testing`), shared HTTP/auth/webhook primitives (`@openlup/platform/adapter-kit`), manifest & CSP guardrails (`@openlup/platform/recipe-guardrails`), `openlup recipe` CLI, and `openlup recipe mcp`. | Maintained in `openlup/openlup` under SemVer 1.x stability. |
| **Tier 2** | `@openlup/platform/*` (built-in adapters) | First-party adapters shipped directly inside `@openlup/platform`: `payments/stripe`, `payments/tpay`, `tax/stripe`, `fulfillment/omnipack`, `communications/resend`, `communications/klaviyo`, and `blob`. Discoverable alongside Tier 3 recipes via `--include-platform`. | Upgraded via `npm` alongside `@openlup/platform`. |
| **Tier 3** | `openlup/recipes` *(this repo)* | Zero-SDK, source-owned TypeScript adapters copied into `owned/adapters/<domain>/<provider>` via `openlup recipe add`, verified with SHA-256 `fileDigests` from [index.json](index.json) and tracked across platform versions in [compatibility-matrix.json](compatibility-matrix.json). | Source-owned in the adopter's store; inspectable, auditable, and customizable with `openlup recipe doctor` provenance tracking. |

---

## Quick Start (CLI & AI Agents)

Run these commands from an OpenLup store repository (with `@openlup/platform@^1.17.0` installed):

### Discover & Inspect Providers

```bash
# List all 49 Tier 3 recipes plus Tier 2 built-in @openlup/platform adapters
npx --no -- openlup recipe list --registry official --include-platform

# Filter by domain, capability tag, or region (add --json for scripts and AI agents)
npx --no -- openlup recipe list --registry official --include-platform --domain payments --json
npx --no -- openlup recipe list --registry official --capability webhook --region EU --json

# Inspect a recipe's manifest, egress origins, credentials, capabilities, and starter seam
npx --no -- openlup recipe show payments/adyen --registry official
```

### Plan Multi-Provider Composition

```bash
# Produce a merged composition plan across multiple recipes:
# merged .env.example keys, egressOrigins, CSP directives, webhook routes, starter seams, and conflict detection
npx --no -- openlup recipe plan payments/adyen shipping/easypost tax/numeral --registry official --json
```

### Install, Pin & Verify

```bash
# Copy a source-owned recipe into owned/adapters/<domain>/<provider>, verify SHA-256 fileDigests,
# and run Stages 1–3 offline conformance + mount-proof tests immediately
npx --no -- openlup recipe add payments/adyen --registry official --verify

# Pin installation to a specific commit SHA or tag from openlup/recipes
npx --no -- openlup recipe add payments/adyen --registry official --ref <sha|tag> --verify
```

### Diagnose Installed Recipes (`doctor`)

```bash
# Audit installed wiring, CSP alignment, file provenance ("pristine" vs "locally-modified"),
# and Stage 4 live-qualification status
npx --no -- openlup recipe doctor --json
```

### Read-Only MCP Server for AI Agents

```bash
# Start the read-only MCP server over stdio
# Exposes: list_openlup_providers, inspect_openlup_recipe, plan_openlup_recipes
npx --no -- openlup recipe mcp
```

### Scaffold a New Recipe

```bash
# Generate a contract-compliant recipe skeleton and verify Stages 1–3 offline immediately
npx --no -- openlup recipe scaffold --domain <domain> --provider <slug> --verify
```

### Verify This Catalog Locally

Inside a checkout of `openlup/recipes`:

```bash
# Full verification suite (typecheck + ast-grep + lint + vitest + index:check)
npm run verify

# Or run individual gates:
npm run typecheck    # Strict TypeScript check (tsc --noEmit)
npm run ast-grep     # Zero ambient env/fetch & import isolation guardrails
npm run lint         # ESLint import boundary checks
npm test             # Offline Stages 1–3 tests across all 49 recipes + catalog scripts
npm run index:check  # Verify index.json matches manifests & SHA-256 fileDigests (`npm run index:sync` to regenerate)
```

---

## Complete Catalog Coverage (49 Recipes across 16 Domains)

Machine-readable index: [index.json](index.json) · Platform version matrix: [compatibility-matrix.json](compatibility-matrix.json).

### Summary by Domain

| Domain | Tier 3 Recipes | Canonical Exemplar | Tier 2 Built-In (`@openlup/platform/*`) |
| --- | ---: | --- | --- |
| `accounting` | 5 | `accounting/quickbooks-online` | — |
| `address` | 1 | `address/lob` | — |
| `analytics` | 5 | `analytics/meta-capi` | — |
| `channels` | 1 | `channels/shopify` | — |
| `communications` | 5 | `communications/twilio` | `communications/resend`, `communications/klaviyo` |
| `company-identity` | 2 | `company-identity/vies-vat` | — |
| `fulfillment` | 6 | `fulfillment/amazon-mcf` | `fulfillment/omnipack` |
| `invoicing` | 1 | `invoicing/fakturownia` | — |
| `observability` | 2 | `observability/axiom` | — |
| `payments` | 6 | `payments/adyen` | `payments/stripe`, `payments/tpay` |
| `returns` | 1 | `returns/loop-returns` | — |
| `risk` | 2 | `risk/chargeflow`, `risk/signifyd` | — |
| `shipping` | 8 | `shipping/easypost` | — |
| `support` | 1 | `support/gorgias` | — |
| `tax` | 2 | `tax/avalara` | `tax/stripe` |
| `tracking` | 1 | `tracking/aftership` | — |
| **Total** | **49** | | *(plus Tier 2 `blob` built-in)* |

### All 49 Recipes

**In the Starter** says what the OpenLup starter store (`examples/neutral-store`) does with the recipe's seam:

- `called`: the starter calls the seam. Connect a payment adapter through `ownedPaymentAdapters` in `owned/payment-rail.ts`, and a tax adapter through `taxQuoteAdapter` in `owned/tax-adapter.ts`. Use a shipping rate adapter inside `createQuoteShipping`, which still returns the store's own shipping quote.
- `refused`: the starter has the seam, but with a database it stops at startup when you fill it. To use the recipe, call its adapter from `storeOperations` or `storeJobs` in `owned/host-mount.ts`, or compose your own host. For email, the starter offers only `createOwnedTestEmailTransport`, which sends in test mode to one approved recipient and does not take the recipe's transport.
- `host-composed`: the starter has no such seam. The file and symbol are suggested names. Call the adapter from `storeOperations` or `storeJobs` in `owned/host-mount.ts`, or compose your own host.

The [webhook path](AGENTS.md#starter-seams) that a recipe suggests is one that the starter accepts. You still add the route and its handler to `providerWebhookRoutes` in `owned/host-mount.ts`, except for the mounted payment rail.

| Recipe ID | Status | Provider API | Regions | Webhook Auth | Starter Seam | In the Starter | Live Qualification |
| --- | --- | --- | --- | --- | --- | --- | --- |
| [`accounting/netsuite`](accounting/netsuite/recipe.json) | `verified` | REST Web Services v1 + SuiteQL | US, global | `none` | `owned/accounting-exporter.ts` | host-composed | [offline-protocol-only](accounting/netsuite/LIVE_QUALIFICATION.md) |
| [`accounting/quickbooks-online`](accounting/quickbooks-online/recipe.json) | `exemplar` | Accounting REST v3 | global, US, NA, EU, APAC | `none` | `owned/accounting-exporter.ts` | host-composed | [offline-protocol-only](accounting/quickbooks-online/LIVE_QUALIFICATION.md) |
| [`accounting/sage-intacct`](accounting/sage-intacct/recipe.json) | `verified` | REST API v1 | US, CA, GB, AU | `none` | `owned/accounting-exporter.ts` | host-composed | [offline-protocol-only](accounting/sage-intacct/LIVE_QUALIFICATION.md) |
| [`accounting/xero`](accounting/xero/recipe.json) | `verified` | Accounting API 2.0 | global, US, NA, EU, APAC | `none` | `owned/accounting-exporter.ts` | host-composed | [offline-protocol-only](accounting/xero/LIVE_QUALIFICATION.md) |
| [`accounting/zoho-books`](accounting/zoho-books/recipe.json) | `verified` | REST API v3 | US, EU, GB, IN, AU, global | `none` | `owned/accounting-exporter.ts` | host-composed | [offline-protocol-only](accounting/zoho-books/LIVE_QUALIFICATION.md) |
| [`address/lob`](address/lob/recipe.json) | `exemplar` | v1 | US | `none` | `owned/address-validation.ts` | host-composed | [offline-protocol-only](address/lob/LIVE_QUALIFICATION.md) |
| [`analytics/google-conversions`](analytics/google-conversions/recipe.json) | `verified` | GA4 Measurement Protocol v2 | US, global | `none` | `owned/conversion-events.ts` | host-composed | [offline-protocol-only](analytics/google-conversions/LIVE_QUALIFICATION.md) |
| [`analytics/meta-capi`](analytics/meta-capi/recipe.json) | `exemplar` | Graph API v21.0 | US, global | `none` | `owned/conversion-events.ts` | host-composed | [offline-protocol-only](analytics/meta-capi/LIVE_QUALIFICATION.md) |
| [`analytics/posthog`](analytics/posthog/recipe.json) | `verified` | Capture/Batch API v1 | US, EU, global | `none` | `owned/conversion-events.ts` | host-composed | [offline-protocol-only](analytics/posthog/LIVE_QUALIFICATION.md) |
| [`analytics/segment`](analytics/segment/recipe.json) | `verified` | HTTP Tracking API v1 | US, EU, global | `none` | `owned/conversion-events.ts` | host-composed | [offline-protocol-only](analytics/segment/LIVE_QUALIFICATION.md) |
| [`analytics/tiktok-events`](analytics/tiktok-events/recipe.json) | `verified` | Events API v1.3 | US, global | `none` | `owned/conversion-events.ts` | host-composed | [offline-protocol-only](analytics/tiktok-events/LIVE_QUALIFICATION.md) |
| [`channels/shopify`](channels/shopify/recipe.json) | `exemplar` | Admin REST 2025-01 | global, US, NA, EU, APAC | `hmac-sha256-raw` | `owned/sales-channels.ts` | host-composed | [offline-protocol-only](channels/shopify/LIVE_QUALIFICATION.md) |
| [`communications/customerio`](communications/customerio/recipe.json) | `verified` | Track v2 | US, EU, NA, global | `hmac-sha256-canonical` | `owned/marketing-sync.ts` | host-composed | [offline-protocol-only](communications/customerio/LIVE_QUALIFICATION.md) |
| [`communications/omnisend`](communications/omnisend/recipe.json) | `verified` | 2026-03-15 | US, NA, EU, global | `hmac-sha256-raw` | `owned/marketing-sync.ts` | host-composed | [offline-protocol-only](communications/omnisend/LIVE_QUALIFICATION.md) |
| [`communications/postmark`](communications/postmark/recipe.json) | `verified` | REST API | global, US, NA, EU, APAC | `basic-auth` | `owned/email-transport.ts` | refused | [offline-protocol-only](communications/postmark/LIVE_QUALIFICATION.md) |
| [`communications/postscript`](communications/postscript/recipe.json) | `verified` | v2 | US, NA | `hmac-sha256-raw` | `owned/sms-transport.ts` | host-composed | [offline-protocol-only](communications/postscript/LIVE_QUALIFICATION.md) |
| [`communications/twilio`](communications/twilio/recipe.json) | `exemplar` | 2010-04-01 | US, NA, global | `hmac-sha1` | `owned/sms-transport.ts` | host-composed | [offline-protocol-only](communications/twilio/LIVE_QUALIFICATION.md) |
| [`company-identity/ceidg`](company-identity/ceidg/recipe.json) | `verified` | CEIDG v2 / MF VAT White List v1 | PL | `none` | `owned/company-identity.ts` | host-composed | [offline-protocol-only](company-identity/ceidg/LIVE_QUALIFICATION.md) |
| [`company-identity/vies-vat`](company-identity/vies-vat/recipe.json) | `exemplar` | v1 | EU | `none` | `owned/company-identity.ts` | host-composed | [offline-protocol-only](company-identity/vies-vat/LIVE_QUALIFICATION.md) |
| [`fulfillment/amazon-mcf`](fulfillment/amazon-mcf/recipe.json) | `exemplar` | SP-API v2020-07-01 | global, NA, US, EU, APAC | `hmac-sha256-canonical` | `owned/fulfillment-adapter.ts` | refused | [offline-protocol-only](fulfillment/amazon-mcf/LIVE_QUALIFICATION.md) |
| [`fulfillment/extensiv`](fulfillment/extensiv/recipe.json) | `verified` | 3PL Central REST v1 | US, CA, global | `none` | `owned/fulfillment-adapter.ts` | refused | [offline-protocol-only](fulfillment/extensiv/LIVE_QUALIFICATION.md) |
| [`fulfillment/flexport`](fulfillment/flexport/recipe.json) | `verified` | Logistics REST v1 | US, CA, global | `none` | `owned/fulfillment-adapter.ts` | refused | [offline-protocol-only](fulfillment/flexport/LIVE_QUALIFICATION.md) |
| [`fulfillment/shipbob`](fulfillment/shipbob/recipe.json) | `verified` | REST v1.0 / v2025 | global, US, NA, EU, APAC | `standard-webhooks` | `owned/fulfillment-adapter.ts` | refused | [offline-protocol-only](fulfillment/shipbob/LIVE_QUALIFICATION.md) |
| [`fulfillment/shiphero`](fulfillment/shiphero/recipe.json) | `verified` | GraphQL v1 (public-api.shiphero.com/graphql) | US, CA, global | `hmac-sha256-raw` | `owned/fulfillment-adapter.ts` | refused | [offline-protocol-only](fulfillment/shiphero/LIVE_QUALIFICATION.md) |
| [`fulfillment/shipmonk`](fulfillment/shipmonk/recipe.json) | `verified` | REST v1 | US, CA, EU, GB | `hmac-sha256-raw` | `owned/fulfillment-adapter.ts` | refused | [offline-protocol-only](fulfillment/shipmonk/LIVE_QUALIFICATION.md) |
| [`invoicing/fakturownia`](invoicing/fakturownia/recipe.json) | `exemplar` | v1 | PL, EU | `none` | `owned/invoice-provider.ts` | refused | [offline-protocol-only](invoicing/fakturownia/LIVE_QUALIFICATION.md) |
| [`observability/axiom`](observability/axiom/recipe.json) | `exemplar` | Ingest v1 | global | `none` | `owned/observability-sink.ts` | host-composed | [offline-protocol-only](observability/axiom/LIVE_QUALIFICATION.md) |
| [`observability/otel-otlp`](observability/otel-otlp/recipe.json) | `verified` | OTLP/HTTP v1 | global | `none` | `owned/observability-sink.ts` | host-composed | [offline-protocol-only](observability/otel-otlp/LIVE_QUALIFICATION.md) |
| [`payments/adyen`](payments/adyen/recipe.json) | `exemplar` | Checkout v71 | global, US, EU, APAC | `hmac-sha256-canonical` | `owned/payment-rail.ts` | called | [offline-protocol-only](payments/adyen/LIVE_QUALIFICATION.md) |
| [`payments/braintree`](payments/braintree/recipe.json) | `verified` | 2024-08-01 | US, CA, EU, GB, AU, global | `none` | `owned/payment-rail.ts` | called | [offline-protocol-only](payments/braintree/LIVE_QUALIFICATION.md) |
| [`payments/klarna`](payments/klarna/recipe.json) | `verified` | v1 | EU, US, global | `none` | `owned/payment-rail.ts` | called | [offline-protocol-only](payments/klarna/LIVE_QUALIFICATION.md) |
| [`payments/mollie`](payments/mollie/recipe.json) | `verified` | REST v2 | EU, global | `none` | `owned/payment-rail.ts` | called | [offline-protocol-only](payments/mollie/LIVE_QUALIFICATION.md) |
| [`payments/paypal`](payments/paypal/recipe.json) | `verified` | Orders v2 | global, US, NA, EU, APAC | `provider-verify-api` | `owned/payment-rail.ts` | called | [offline-protocol-only](payments/paypal/LIVE_QUALIFICATION.md) |
| [`payments/square`](payments/square/recipe.json) | `verified` | 2025-01-23 | US, CA, GB, AU, JP, EU | `hmac-sha256-raw` | `owned/payment-rail.ts` | called | [offline-protocol-only](payments/square/LIVE_QUALIFICATION.md) |
| [`returns/loop-returns`](returns/loop-returns/recipe.json) | `exemplar` | v1 | global, US, NA, EU, APAC | `hmac-sha256-raw` | `owned/returns-port.ts` | host-composed | [offline-protocol-only](returns/loop-returns/LIVE_QUALIFICATION.md) |
| [`risk/chargeflow`](risk/chargeflow/recipe.json) | `exemplar` | v1 | global, US, NA, EU | `hmac-sha256-raw` | `owned/dispute-automation.ts` | host-composed | [offline-protocol-only](risk/chargeflow/LIVE_QUALIFICATION.md) |
| [`risk/signifyd`](risk/signifyd/recipe.json) | `exemplar` | v3 | global, US, NA, EU | `hmac-sha256-raw` | `owned/external-fraud.ts` | host-composed | [offline-protocol-only](risk/signifyd/LIVE_QUALIFICATION.md) |
| [`shipping/dhl`](shipping/dhl/recipe.json) | `verified` | MyDHL API v2 | EU, US, global | `none` | `owned/quote-shipping.ts` | called | [offline-protocol-only](shipping/dhl/LIVE_QUALIFICATION.md) |
| [`shipping/dpd`](shipping/dpd/recipe.json) | `verified` | v1 | EU | `none` | `owned/quote-shipping.ts` | called | [offline-protocol-only](shipping/dpd/LIVE_QUALIFICATION.md) |
| [`shipping/easypost`](shipping/easypost/recipe.json) | `exemplar` | REST v2 | global, US, NA, EU, APAC | `none` | `owned/quote-shipping.ts` | called | [offline-protocol-only](shipping/easypost/LIVE_QUALIFICATION.md) |
| [`shipping/fedex`](shipping/fedex/recipe.json) | `verified` | Rate v1 | US, CA, EU, global | `none` | `owned/quote-shipping.ts` | called | [offline-protocol-only](shipping/fedex/LIVE_QUALIFICATION.md) |
| [`shipping/inpost`](shipping/inpost/recipe.json) | `verified` | ShipX API v1 | PL, EU | `none` | `owned/quote-shipping.ts` | called | [offline-protocol-only](shipping/inpost/LIVE_QUALIFICATION.md) |
| [`shipping/shipengine`](shipping/shipengine/recipe.json) | `verified` | REST v1 | global, US, NA, EU, APAC | `none` | `owned/quote-shipping.ts` | called | [offline-protocol-only](shipping/shipengine/LIVE_QUALIFICATION.md) |
| [`shipping/ups`](shipping/ups/recipe.json) | `verified` | Rating v2409 | US, CA, EU, global | `none` | `owned/quote-shipping.ts` | called | [offline-protocol-only](shipping/ups/LIVE_QUALIFICATION.md) |
| [`shipping/usps`](shipping/usps/recipe.json) | `verified` | Domestic Prices v3 | US, NA | `none` | `owned/quote-shipping.ts` | called | [offline-protocol-only](shipping/usps/LIVE_QUALIFICATION.md) |
| [`support/gorgias`](support/gorgias/recipe.json) | `exemplar` | v1 | global, US, NA, EU, APAC | `hmac-sha256-raw` | `owned/helpdesk-port.ts` | host-composed | [offline-protocol-only](support/gorgias/LIVE_QUALIFICATION.md) |
| [`tax/avalara`](tax/avalara/recipe.json) | `experimental` | AvaTax REST v2 | global, US, NA, EU, APAC | `none` | `owned/tax-adapter.ts` | called | [offline-protocol-only](tax/avalara/LIVE_QUALIFICATION.md) |
| [`tax/numeral`](tax/numeral/recipe.json) | `verified` | REST v1 | US | `none` | `owned/tax-adapter.ts` | called | [offline-protocol-only](tax/numeral/LIVE_QUALIFICATION.md) |
| [`tracking/aftership`](tracking/aftership/recipe.json) | `exemplar` | 2024-10 | global, US, NA, EU, APAC | `hmac-sha256-raw` | `owned/carrier-tracking.ts` | host-composed | [offline-protocol-only](tracking/aftership/LIVE_QUALIFICATION.md) |

---

## Where Everything Lives & CI Governance

### Repository Map

| Path | Purpose |
| --- | --- |
| `<domain>/<provider>/` | Self-contained recipe directory: `recipe.json`, `server/` (and optional `browser/` with `browser/csp.json`), `tests/` (Stages 1–3 including `mount-proof.test.ts`), and `LIVE_QUALIFICATION.md` (Stage 4). |
| [`index.json`](index.json) | Deterministic machine-readable catalog index with per-file SHA-256 `fileDigests`, generated from manifests by `scripts/generate-index.ts`. |
| [`compatibility-matrix.json`](compatibility-matrix.json) | Verified compatibility matrix mapping every recipe to exact `@openlup/platform` versions, minor lines, and verified commit SHAs. |
| [`schema/`](schema/) | JSON Schemas for recipe manifests ([`recipe.schema.json`](schema/recipe.schema.json)) and browser CSP declarations ([`csp.schema.json`](schema/csp.schema.json)). |
| [`scripts/`](scripts/) | Catalog tooling: `generate-index.ts` (index builder & checker), `sync-ast-grep-rules.mjs` (static guardrail sync), `check-upstream-drift.ts` (upstream API drift & freshness audit), and script tests. |
| [`AGENTS.md`](AGENTS.md) | Domain orientation matrix (ports, conformance runners, shared primitives, canonical exemplars, starter seams) and non-negotiable isolation rules for humans and AI agents. |
| [`CONTRIBUTING.md`](CONTRIBUTING.md) | DCO sign-off policy, zero-SDK isolation rules, 5-command author loop, and CI workflow expectations. |

### 4-Stage Proof Standard

Every recipe enforces a strict separation between **offline deterministic verification (Stages 1–3)** and **live merchant sandbox qualification (Stage 4)**:

1. **Stage 1 (Offline — Zero-I/O & Refusal):** Cold-import zero-I/O check (importing the recipe performs no env reads, network calls, or side effects) plus zero-I/O refusal checks on invalid configuration/inputs.
2. **Stage 2 (Offline — Domain Conformance & Canaries):** Official Tier 1 domain conformance runner (`@openlup/platform/*/testing`), secret/PII leakage canaries (raw + URL-encoded), and planted-defect negative controls (including rejecting unknown non-`x-*` top-level manifest keys).
3. **Stage 3 (Offline — Real-Flow Mount Proof):** `<domain>/<provider>/tests/mount-proof.test.ts` wires the adapter into real `@openlup/platform` rails and includes a negative control proving that unmounting fails.
4. **Stage 4 (Live Sandbox — `LIVE_QUALIFICATION.md`):** Explicit sandbox test-account checklist in `<domain>/<provider>/LIVE_QUALIFICATION.md`. Offline proofs never claim live account readiness; every recipe records its honest `liveQualificationStatus` (currently `offline-protocol-only` until run against a real merchant sandbox).

### CI Workflows (`.github/workflows/`)

| Workflow | Trigger | What It Does |
| --- | --- | --- |
| [`pr-recipe-verify.yml`](.github/workflows/pr-recipe-verify.yml) | Pull requests to `main` | Runs `npm run typecheck`, `npm run ast-grep`, `npm run lint`, manifest validation via `buildRecipeIndex`, and affected Vitest suites (or full `npm test` when core tooling/config changes). |
| [`post-merge-index.yml`](.github/workflows/post-merge-index.yml) | Push to `main` | Runs `npm run index:sync` and commits any updated `index.json` with `--signoff` (`[skip ci]`) so parallel recipe PRs never conflict on `index.json`. |
| [`rc-exemplar-canary.yml`](.github/workflows/rc-exemplar-canary.yml) | `repository_dispatch` (`platform-rc`) or manual `workflow_dispatch` | Installs a candidate `@openlup/platform@<version\|next>` (`--no-save`) and runs the full `npm run verify` suite to catch regressions before a platform release. |
| [`nightly-compat-matrix.yml`](.github/workflows/nightly-compat-matrix.yml) | Nightly (`0 4 * * *` UTC) or manual `workflow_dispatch` | Installs `@openlup/platform@latest`, runs `npm run verify`, and updates/commits `compatibility-matrix.json` per recipe by exact version and minor line. |
| [`upstream-drift-watch.yml`](.github/workflows/upstream-drift-watch.yml) | Weekly Monday (`0 6 * * 1` UTC) or manual `workflow_dispatch` | Runs `scripts/check-upstream-drift.ts --markdown` to audit upstream provider API drift and catalog freshness, publishing the report to the GitHub Actions job summary. |
