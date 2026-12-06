# Numeral US Sales Tax (REST v1) — Stage 4 Live Qualification Checklist

**Current status:** `offline-protocol-only` (Stages 1–3 proven offline with zero live credentials).

Before promoting `tax/numeral` to production traffic in an adopter store, complete and record each sandbox verification step against `https://sandbox.api.numeralhq.com`:

1. **Credentials & Environment Binding**
   - Provision a dedicated Numeral Sandbox API key (`NUMERAL_API_KEY`).
   - Confirm `scope.mode: "test"` enforces `environment: "sandbox"` (`https://sandbox.api.numeralhq.com`) and `scope.mode: "live"` enforces `environment: "production"` (`https://api.numeralhq.com`).

2. **US State + ZIP Nexus Mapping & Calculation**
   - Execute `POST /v1/tax/calculations` for a US state with active nexus (e.g. CO or CA) and confirm exclusive sales tax breakdown matches `marketPack.jurisdictions` and `total_tax_amount`.
   - Confirm non-US destinations, missing 2-letter US state codes, and invalid US ZIP codes refuse at 0 I/O before calling Numeral.

3. **Transaction Commit & Recovery**
   - Execute `commit()` for a verified final quote and confirm `POST /v1/tax/transactions` returns `status: "committed"` with matching `subtotal_amount` and `total_tax_amount`.
   - Simulate a timeout and execute `commit({ intent: "recover" })` to verify `GET /v1/tax/transactions/{reference_id}` recovers cleanly without duplicate posting.

4. **Partial Line Refunds & Full Voids**
   - Execute `reverse({ mode: "lines" })` and confirm `POST /v1/tax/transactions/{reference_id}/refunds` records the partial tax delta.
   - Execute `reverse({ mode: "full", fromMinor: 0 })` and confirm `POST /v1/tax/transactions/{reference_id}/void` transitions the transaction to `status: "voided"`.
