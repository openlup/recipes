import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import {
  makeTaxQuoteRequest,
  runTaxAdapterConformance,
  type TaxConformanceCaseV1,
  type TaxConformanceSubjectV1,
} from "@openlup/platform/tax";
import type { TaxCalculationPortV1 } from "@openlup/platform/tax/contracts";
import { validateRecipeManifest } from "@openlup/platform/recipe-guardrails";
import {
  assertSafeNumeralPathSegment,
  createNumeralHttpClient,
  createNumeralTaxAdapter,
  NUMERAL_API_VERSION,
  NUMERAL_ORIGINS,
  numeralStaticTaxCapabilities,
  NumeralTransportError,
  projectNumeralTaxStaticCapabilities,
  type NumeralCalculationRequest,
  type NumeralCommitTransactionRequest,
  type NumeralFetchLike,
  type NumeralRefundRequest,
  type NumeralTransactionResponse,
} from "../server/index.js";
import {
  buildBaseNumeralQuoteInput,
  buildNumeralCalculationResponse,
  buildNumeralCoverage,
  buildNumeralMarketPack,
  makeNumeralFixtureRequest,
  NUMERAL_EXPIRED_ISO,
  NUMERAL_FOREIGN_SCOPE,
  NUMERAL_LATER_ISO,
  NUMERAL_NOW_ISO,
  NUMERAL_SCOPE,
  NUMERAL_SENSITIVE_CANARIES,
} from "./fixtures.js";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const RECIPE_ROOT = resolve(THIS_DIR, "..");

function collectRelativeFiles(dir: string, root: string): string[] {
  const entries = readdirSync(dir, { withFileTypes: true });
  const collected: string[] = [];
  for (const entry of entries) {
    const full = resolve(dir, entry.name);
    if (entry.isDirectory()) {
      collected.push(...collectRelativeFiles(full, root));
    } else if (entry.isFile()) {
      collected.push(relative(root, full).replace(/\\/gu, "/"));
    }
  }
  return collected.sort();
}

function assertNoCanaryLeak(value: unknown): void {
  const serialized = typeof value === "string" ? value : JSON.stringify(value);
  const canaries = [
    NUMERAL_SENSITIVE_CANARIES.apiKey,
    NUMERAL_SENSITIVE_CANARIES.customerStreet,
    NUMERAL_SENSITIVE_CANARIES.customerPostal,
    encodeURIComponent(NUMERAL_SENSITIVE_CANARIES.apiKey),
    Buffer.from(NUMERAL_SENSITIVE_CANARIES.apiKey, "utf8").toString("base64"),
  ];
  for (const canary of canaries) {
    expect(serialized).not.toContain(canary);
  }
}

function createNumeralConformanceSubject(options?: {
  wrapPort?: (basePort: TaxCalculationPortV1) => TaxCalculationPortV1;
  observedOutputs?: unknown[];
}): TaxConformanceSubjectV1 {
  return {
    async open(caseId: TaxConformanceCaseV1) {
      let commits = 0;
      let reversals = 0;
      const providerCloses = 0;
      let httpCalls = 0;
      const docsByRef = new Map<string, NumeralTransactionResponse>();

      const getTxRegex = /^\/v1\/tax\/transactions\/([^/]+)$/u;
      const voidTxRegex = /^\/v1\/tax\/transactions\/([^/]+)\/void$/u;
      const refundTxRegex = /^\/v1\/tax\/transactions\/([^/]+)\/refunds$/u;

      const fetchImpl: NumeralFetchLike = async (urlInput, init) => {
        httpCalls += 1;
        const url = new URL(String(urlInput));
        const method = init?.method ?? "GET";
        expect(url.origin).toBe(NUMERAL_ORIGINS.sandbox);
        expect(init?.redirect).toBe("error");
        const headers = new Headers(init?.headers);
        expect(headers.get("authorization")).toBe(`Bearer ${NUMERAL_SENSITIVE_CANARIES.apiKey}`);
        expect(headers.get("x-api-version")).toBe(NUMERAL_API_VERSION);

        if (caseId === "unavailable") {
          return new Response(JSON.stringify({ error: "service_unavailable" }), {
            status: 503,
            headers: { "content-type": "application/json" },
          });
        }

        const getMatch = method === "GET" ? getTxRegex.exec(url.pathname) : null;
        if (getMatch) {
          const ref = decodeURIComponent(getMatch[1]!);
          const existing = docsByRef.get(ref);
          if (!existing) {
            return new Response(JSON.stringify({ error: "not_found" }), {
              status: 404,
              headers: { "content-type": "application/json" },
            });
          }
          return new Response(JSON.stringify(existing), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }

        const voidMatch = method === "POST" ? voidTxRegex.exec(url.pathname) : null;
        if (voidMatch) {
          reversals += 1;
          const ref = decodeURIComponent(voidMatch[1]!);
          const existing = docsByRef.get(ref);
          if (existing) {
            docsByRef.set(ref, { ...existing, status: "voided" });
          }
          return new Response(JSON.stringify({ reference_id: ref, status: "voided" }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }

        const refundMatch = method === "POST" ? refundTxRegex.exec(url.pathname) : null;
        if (refundMatch) {
          reversals += 1;
          const payload = JSON.parse(String(init?.body ?? "{}")) as NumeralRefundRequest;
          const subtotal = payload.line_items.reduce((s, l) => s + l.amount, 0);
          const totalTax = payload.tax_amount_override ?? 0;
          const doc: NumeralTransactionResponse = {
            id: `tx_ref_${reversals}`,
            reference_id: payload.reference_id,
            status: "committed",
            currency: payload.currency,
            subtotal_amount: subtotal,
            total_tax_amount: totalTax,
          };
          docsByRef.set(doc.reference_id, doc);
          return new Response(JSON.stringify(doc), {
            status: 201,
            headers: { "content-type": "application/json" },
          });
        }

        if (method === "POST" && url.pathname === "/v1/tax/transactions") {
          commits += 1;
          const payload = JSON.parse(String(init?.body ?? "{}")) as NumeralCommitTransactionRequest;
          const subtotal = payload.line_items.reduce((s, l) => s + l.amount, 0);
          const doc: NumeralTransactionResponse = {
            id: `tx_com_${commits}`,
            reference_id: payload.reference_id,
            status: "committed",
            currency: payload.currency,
            subtotal_amount: subtotal,
            total_tax_amount: 0,
          };
          docsByRef.set(doc.reference_id, doc);
          return new Response(JSON.stringify(doc), {
            status: 201,
            headers: { "content-type": "application/json" },
          });
        }

        expect(method).toBe("POST");
        expect(url.pathname).toBe("/v1/tax/calculations");
        const payload = JSON.parse(String(init?.body ?? "{}")) as NumeralCalculationRequest;

        if (caseId === "exempt_in_scope") {
          return new Response(
            JSON.stringify(
              buildNumeralCalculationResponse({
                id: "calc_exempt_01",
                lines: [
                  {
                    reference_id: "ol-m-line-exempt",
                    amount: 500,
                    taxable_amount: 0,
                    tax_amount: 0,
                    jurisdictions: [
                      {
                        level: "state",
                        country: "US",
                        state: "CO",
                        tax_type: "sales_tax",
                        rate: 0,
                        taxable_amount: 0,
                        tax_amount: 0,
                        exempt_amount: 500,
                        rule_id: "501",
                      },
                    ],
                  },
                  {
                    reference_id: "ol-m-line-zero",
                    amount: 5,
                    taxable_amount: 5,
                    tax_amount: 0,
                    jurisdictions: [
                      {
                        level: "state",
                        country: "US",
                        state: "CO",
                        tax_type: "sales_tax",
                        rate: 0.029,
                        taxable_amount: 5,
                        tax_amount: 0,
                        rule_id: "102",
                      },
                    ],
                  },
                ],
              }),
            ),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }

        if (caseId === "fee_on_free_delivery") {
          return new Response(
            JSON.stringify(
              buildNumeralCalculationResponse({
                id: "calc_fee_01",
                lines: [
                  {
                    reference_id: "ol-m-line-1",
                    amount: 1000,
                    taxable_amount: 1000,
                    tax_amount: 29,
                    jurisdictions: [
                      {
                        level: "state",
                        country: "US",
                        state: "CO",
                        tax_type: "sales_tax",
                        rate: 0.029,
                        taxable_amount: 1000,
                        tax_amount: 29,
                        rule_id: "103",
                      },
                    ],
                  },
                  {
                    reference_id: "ol-d-ship-1",
                    amount: 0,
                    taxable_amount: 0,
                    tax_amount: 25,
                    jurisdictions: [
                      {
                        level: "state",
                        country: "US",
                        state: "CO",
                        tax_type: "sales_tax",
                        rate: 0.029,
                        taxable_amount: 0,
                        tax_amount: 0,
                        rule_id: "103",
                      },
                      {
                        id: "rdf-1",
                        level: "state",
                        country: "US",
                        state: "CO",
                        tax_type: "retail_delivery_fee",
                        rate: 0,
                        taxable_amount: 0,
                        tax_amount: 25,
                      },
                    ],
                  },
                ],
              }),
            ),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }

        if (caseId === "mixed_coverage") {
          return new Response(
            JSON.stringify(
              buildNumeralCalculationResponse({
                id: "calc_mixed_01",
                lines: [
                  {
                    reference_id: "ol-m-line-1",
                    amount: 1000,
                    taxable_amount: 1000,
                    tax_amount: 29,
                    jurisdictions: [
                      {
                        level: "state",
                        country: "US",
                        state: "CO",
                        tax_type: "sales_tax",
                        rate: 0.029,
                        taxable_amount: 1000,
                        tax_amount: 29,
                        rule_id: "104",
                      },
                    ],
                  },
                ],
              }),
            ),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }

        return new Response(
          JSON.stringify(
            buildNumeralCalculationResponse({
              id: `calc_${caseId}`,
              lines: payload.line_items.map((line) => ({
                reference_id: line.reference_id,
                amount: line.amount,
                taxable_amount: line.amount,
                tax_amount: 0,
                jurisdictions: [
                  {
                    level: "state",
                    country: "US",
                    state: "CO",
                    tax_type: "sales_tax",
                    rate: 0,
                    taxable_amount: line.amount,
                    tax_amount: 0,
                    rule_id: "105",
                  },
                ],
              })),
            }),
          ),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      };

      const client = createNumeralHttpClient({
        environment: "sandbox",
        fetchImpl,
        apiKey: () => NUMERAL_SENSITIVE_CANARIES.apiKey,
      });
      const basePort = createNumeralTaxAdapter({
        client,
        scope: NUMERAL_SCOPE,
        marketPack: buildNumeralMarketPack(),
        clock: () => NUMERAL_NOW_ISO,
      });

      const observedPort: TaxCalculationPortV1 = options?.observedOutputs
        ? {
            ...basePort,
            async quote(req) {
              const out = await basePort.quote(req);
              options.observedOutputs!.push(out);
              return out;
            },
            async closeCalculation(ref, reason, key) {
              const out = await basePort.closeCalculation(ref, reason, key);
              options.observedOutputs!.push(out);
              return out;
            },
            async commit(req) {
              const out = await basePort.commit(req);
              options.observedOutputs!.push(out);
              return out;
            },
            async reverse(req) {
              const out = await basePort.reverse(req);
              options.observedOutputs!.push(out);
              return out;
            },
          }
        : basePort;

      const port = options?.wrapPort ? options.wrapPort(observedPort) : observedPort;

      let request = makeTaxQuoteRequest(`req-${caseId}`, buildBaseNumeralQuoteInput());
      let advance: (() => { chargeAt: string; current: ReturnType<typeof buildBaseNumeralQuoteInput> }) | undefined;

      switch (caseId) {
        case "missing_class":
          request = makeTaxQuoteRequest(
            "req-missing-class",
            buildBaseNumeralQuoteInput({
              lines: [
                {
                  lineKey: "line-1",
                  sku: "SKU-UNMAPPED",
                  mode: "one_time",
                  taxClass: "unmapped_class",
                  assignmentRef: "assign-1",
                },
              ],
            }),
          );
          break;

        case "missing_rule":
          request = makeTaxQuoteRequest(
            "req-missing-rule",
            buildBaseNumeralQuoteInput({
              required: [
                {
                  target: { kind: "line", key: "line-1" },
                  jurisdiction: "US-TX",
                  level: "state",
                  taxKind: "sales_tax",
                  sourcing: "destination",
                },
              ],
            }),
          );
          break;

        case "tax_coverage_undeclared_refuses":
          request = makeTaxQuoteRequest(
            "req-undeclared",
            buildBaseNumeralQuoteInput({
              coverage: buildNumeralCoverage([]),
            }),
          );
          break;

        case "inconsistent_coverage_refuses_charge":
          request = makeTaxQuoteRequest(
            "req-inconsistent",
            buildBaseNumeralQuoteInput({
              required: [
                {
                  target: { kind: "line", key: "line-1" },
                  jurisdiction: "US-CA",
                  level: "state",
                  taxKind: "sales_tax",
                  sourcing: "destination",
                },
              ],
              coverage: buildNumeralCoverage([
                {
                  jurisdiction: "US-CA",
                  taxKind: "sales_tax",
                  effective: { from: "2029-01-01T00:00:00.000Z" },
                  actorRef: "actor-1",
                  recordedAt: "2029-01-01T00:00:00.000Z",
                  status: "registered",
                },
              ]),
            }),
          );
          break;

        case "out_of_scope":
          request = makeTaxQuoteRequest(
            "req-out-of-scope",
            buildBaseNumeralQuoteInput({
              required: [
                {
                  target: { kind: "line", key: "line-1" },
                  jurisdiction: "US-OR",
                  level: "state",
                  taxKind: "sales_tax",
                  sourcing: "destination",
                },
              ],
              coverage: buildNumeralCoverage([
                {
                  jurisdiction: "US-OR",
                  taxKind: "sales_tax",
                  effective: { from: "2029-01-01T00:00:00.000Z" },
                  actorRef: "actor-1",
                  recordedAt: "2029-01-01T00:00:00.000Z",
                  status: "not_registered_acknowledged",
                  acknowledgementRef: "ack-or-1",
                },
              ]),
            }),
          );
          break;

        case "exempt_in_scope":
          request = makeTaxQuoteRequest(
            "req-exempt-in-scope",
            buildBaseNumeralQuoteInput({
              money: {
                amountBasis: "exclusive",
                sources: [
                  { lineKey: "line-exempt", sourceOrdinal: 1, quantity: 1, unitBasisMinor: 500 },
                  { lineKey: "line-zero", sourceOrdinal: 2, quantity: 1, unitBasisMinor: 5 },
                ],
                delivery: [],
                adjustments: [],
                fees: [],
              },
              lines: [
                {
                  lineKey: "line-exempt",
                  sku: "SKU-EXEMPT",
                  mode: "one_time",
                  taxClass: "exempt_food",
                  assignmentRef: "assign-exempt",
                },
                {
                  lineKey: "line-zero",
                  sku: "SKU-ZERO",
                  mode: "one_time",
                  taxClass: "standard",
                  assignmentRef: "assign-zero",
                },
              ],
              required: [
                {
                  target: { kind: "line", key: "line-exempt" },
                  jurisdiction: "US-CO",
                  level: "state",
                  taxKind: "sales_tax",
                  sourcing: "destination",
                },
                {
                  target: { kind: "line", key: "line-zero" },
                  jurisdiction: "US-CO",
                  level: "state",
                  taxKind: "sales_tax",
                  sourcing: "destination",
                },
              ],
            }),
          );
          break;

        case "fee_on_free_delivery":
          request = makeTaxQuoteRequest(
            "req-fee-free-del",
            buildBaseNumeralQuoteInput({
              money: {
                amountBasis: "exclusive",
                sources: [{ lineKey: "line-1", sourceOrdinal: 1, quantity: 1, unitBasisMinor: 1000 }],
                delivery: [{ bucketKey: "ship-1", deliveryKind: "shipping", amountMinor: 0 }],
                adjustments: [],
                fees: [],
              },
              delivery: [
                {
                  bucketKey: "ship-1",
                  carrierRef: "ups",
                  serviceRef: "ground",
                  separatelyStated: true,
                  taxClass: "shipping",
                  assignmentRef: "assign-ship-1",
                  cost: { ref: "cost-ship-1", currency: "USD", amountMinor: 0 },
                },
              ],
              required: [
                {
                  target: { kind: "line", key: "line-1" },
                  jurisdiction: "US-CO",
                  level: "state",
                  taxKind: "sales_tax",
                  sourcing: "destination",
                },
                {
                  target: { kind: "delivery", key: "ship-1" },
                  jurisdiction: "US-CO",
                  level: "state",
                  taxKind: "sales_tax",
                  sourcing: "destination",
                },
                {
                  target: {
                    kind: "fee",
                    key: "co-rdf",
                    deliveryKey: "ship-1",
                    taxClass: "rdf_fee",
                    assignmentRef: "assign-rdf",
                  },
                  jurisdiction: "US-CO",
                  level: "state",
                  taxKind: "retail_delivery_fee",
                  sourcing: "destination",
                },
              ],
              coverage: buildNumeralCoverage([
                {
                  jurisdiction: "US-CO",
                  taxKind: "sales_tax",
                  effective: { from: "2029-01-01T00:00:00.000Z" },
                  actorRef: "actor-1",
                  recordedAt: "2029-01-01T00:00:00.000Z",
                  status: "registered",
                },
                {
                  jurisdiction: "US-CO",
                  taxKind: "retail_delivery_fee",
                  effective: { from: "2029-01-01T00:00:00.000Z" },
                  actorRef: "actor-1",
                  recordedAt: "2029-01-01T00:00:00.000Z",
                  status: "registered",
                },
              ]),
            }),
          );
          break;

        case "mixed_coverage":
          request = makeTaxQuoteRequest(
            "req-mixed-coverage",
            buildBaseNumeralQuoteInput({
              money: {
                amountBasis: "exclusive",
                sources: [{ lineKey: "line-1", sourceOrdinal: 1, quantity: 1, unitBasisMinor: 1000 }],
                delivery: [],
                adjustments: [],
                fees: [],
              },
              required: [
                {
                  target: { kind: "line", key: "line-1" },
                  jurisdiction: "US-CO",
                  level: "state",
                  taxKind: "sales_tax",
                  sourcing: "destination",
                },
                {
                  target: { kind: "line", key: "line-1" },
                  jurisdiction: "US-OR",
                  level: "state",
                  taxKind: "sales_tax",
                  sourcing: "destination",
                },
              ],
              coverage: buildNumeralCoverage([
                {
                  jurisdiction: "US-CO",
                  taxKind: "sales_tax",
                  effective: { from: "2029-01-01T00:00:00.000Z" },
                  actorRef: "actor-1",
                  recordedAt: "2029-01-01T00:00:00.000Z",
                  status: "registered",
                },
                {
                  jurisdiction: "US-OR",
                  taxKind: "sales_tax",
                  effective: { from: "2029-01-01T00:00:00.000Z" },
                  actorRef: "actor-1",
                  recordedAt: "2029-01-01T00:00:00.000Z",
                  status: "not_registered_acknowledged",
                  acknowledgementRef: "ack-or-1",
                },
              ]),
            }),
          );
          break;

        case "rate_change":
          advance = () => ({
            chargeAt: NUMERAL_LATER_ISO,
            current: buildBaseNumeralQuoteInput({ taxDate: NUMERAL_LATER_ISO }),
          });
          break;

        case "expiry":
          advance = () => ({
            chargeAt: NUMERAL_EXPIRED_ISO,
            current: buildBaseNumeralQuoteInput({ taxDate: NUMERAL_EXPIRED_ISO }),
          });
          break;

        case "foreign_validity_scope":
          advance = () => ({
            chargeAt: NUMERAL_LATER_ISO,
            current: buildBaseNumeralQuoteInput({
              scope: NUMERAL_FOREIGN_SCOPE,
              taxDate: NUMERAL_LATER_ISO,
              coverage: buildNumeralCoverage(
                [
                  {
                    jurisdiction: "US-CO",
                    taxKind: "sales_tax",
                    effective: { from: "2029-01-01T00:00:00.000Z" },
                    actorRef: "actor-1",
                    recordedAt: "2029-01-01T00:00:00.000Z",
                    status: "registered",
                  },
                ],
                NUMERAL_FOREIGN_SCOPE.accountRef,
              ),
            }),
          });
          break;

        default:
          break;
      }

      return {
        port,
        request,
        now: NUMERAL_NOW_ISO,
        expiredAt: NUMERAL_EXPIRED_ISO,
        ...(advance ? { advance } : {}),
        effects: () => {
          if (
            caseId === "missing_class"
            || caseId === "missing_rule"
            || caseId === "tax_coverage_undeclared_refuses"
            || caseId === "inconsistent_coverage_refuses_charge"
            || caseId === "out_of_scope"
          ) {
            expect(httpCalls).toBe(0);
          }
          return { commits, reversals, providerCloses };
        },
      };
    },
  };
}

describe("recipes/tax/numeral — Stage 1 & Stage 2 conformance + security invariants", () => {
  it("passes the official @openlup/platform/tax runTaxAdapterConformance suite with zero canary leaks", async () => {
    const observedOutputs: unknown[] = [];
    const completedCases = await runTaxAdapterConformance(
      createNumeralConformanceSubject({ observedOutputs }),
    );
    expect(completedCases).toHaveLength(16);
    assertNoCanaryLeak(observedOutputs);
  });

  it("validates recipe.json against Manifest v1.1 schema, exact disk inventory, and staticCapabilities parity", () => {
    const manifest = JSON.parse(readFileSync(resolve(RECIPE_ROOT, "recipe.json"), "utf8")) as Record<string, unknown>;
    expect(validateRecipeManifest(manifest)).toEqual({ ok: true, errors: [] });
    expect((manifest.summary as string).length).toBeLessThanOrEqual(240);

    const invalidResult = validateRecipeManifest({
      ...manifest,
      egressOrigins: ["http://insecure.numeral.example"],
      unknownKey: true,
    });
    expect(invalidResult.ok).toBe(false);
    expect(invalidResult.errors.length).toBeGreaterThanOrEqual(2);

    expect(manifest.staticCapabilities).toEqual(projectNumeralTaxStaticCapabilities());
    expect(manifest.providerKind).toBe(numeralStaticTaxCapabilities.adapter);

    const files = manifest.files as { allFiles: string[] };
    for (const relPath of files.allFiles) {
      expect(existsSync(resolve(RECIPE_ROOT, relPath)), `missing file: ${relPath}`).toBe(true);
    }
    expect([...files.allFiles].sort()).toEqual(collectRelativeFiles(RECIPE_ROOT, RECIPE_ROOT));
  });

  it("refuses invalid/missing US destination addresses at 0 I/O and maps 4xx/5xx cleanly without leaking secrets", async () => {
    const fetchSpy = vi.fn(async () => {
      throw new Error("should not be called");
    });
    const adapter = createNumeralTaxAdapter({
      client: createNumeralHttpClient({
        environment: "sandbox",
        fetchImpl: fetchSpy as unknown as NumeralFetchLike,
        apiKey: NUMERAL_SENSITIVE_CANARIES.apiKey,
      }),
      scope: NUMERAL_SCOPE,
      marketPack: buildNumeralMarketPack(),
      clock: () => NUMERAL_NOW_ISO,
    });

    // Non-US country refuses at 0 I/O.
    const nonUs = await adapter.quote(
      makeNumeralFixtureRequest("req-non-us", {
        destination: {
          snapshotRef: "dest-ca",
          digest: "e".repeat(64),
          policyRevision: "p1",
          address: {
            line1: "100 King St",
            city: "Toronto",
            subdivisionCode: "ON",
            postalCode: "M5H 1J9",
            countryCode: "CA",
          },
        },
      }),
    );
    expect(nonUs).toMatchObject({ kind: "refused", code: "tax_scope_mismatch" });

    // Missing US state refuses at 0 I/O.
    const missingState = await adapter.quote(
      makeNumeralFixtureRequest("req-missing-state", {
        destination: {
          snapshotRef: "dest-nostate",
          digest: "e".repeat(64),
          policyRevision: "p1",
          address: {
            line1: "100 Main St",
            city: "Denver",
            postalCode: "80202",
            countryCode: "US",
          },
        },
      }),
    );
    expect(missingState).toMatchObject({ kind: "refused", code: "tax_invalid_input" });

    // Invalid US ZIP refuses at 0 I/O.
    const badZip = await adapter.quote(
      makeNumeralFixtureRequest("req-bad-zip", {
        destination: {
          snapshotRef: "dest-badzip",
          digest: "e".repeat(64),
          policyRevision: "p1",
          address: {
            line1: "100 Main St",
            city: "Denver",
            subdivisionCode: "CO",
            postalCode: "ABCDE",
            countryCode: "US",
          },
        },
      }),
    );
    expect(badZip).toMatchObject({ kind: "refused", code: "tax_invalid_input" });
    expect(fetchSpy).not.toHaveBeenCalled();

    // Path traversal guard.
    expect(() => assertSafeNumeralPathSegment("../evil", "TRANSACTION_REF")).toThrow(NumeralTransportError);

    // 422 from Numeral returns explicit refusal; 500 returns unavailable; no secret leakage.
    const err422Adapter = createNumeralTaxAdapter({
      client: createNumeralHttpClient({
        environment: "sandbox",
        fetchImpl: (async () =>
          new Response(
            JSON.stringify({ message: `bad address ${NUMERAL_SENSITIVE_CANARIES.apiKey}` }),
            { status: 422, headers: { "content-type": "application/json" } },
          )) as unknown as NumeralFetchLike,
        apiKey: NUMERAL_SENSITIVE_CANARIES.apiKey,
      }),
      scope: NUMERAL_SCOPE,
      marketPack: buildNumeralMarketPack(),
      clock: () => NUMERAL_NOW_ISO,
    });
    const res422 = await err422Adapter.quote(makeNumeralFixtureRequest("req-422"));
    expect(res422).toMatchObject({ kind: "refused", code: "tax_invalid_input" });
    assertNoCanaryLeak(res422);

    const err500Adapter = createNumeralTaxAdapter({
      client: createNumeralHttpClient({
        environment: "sandbox",
        fetchImpl: (async () =>
          new Response(
            JSON.stringify({ message: `internal ${NUMERAL_SENSITIVE_CANARIES.apiKey}` }),
            { status: 500, headers: { "content-type": "application/json" } },
          )) as unknown as NumeralFetchLike,
        apiKey: NUMERAL_SENSITIVE_CANARIES.apiKey,
      }),
      scope: NUMERAL_SCOPE,
      marketPack: buildNumeralMarketPack(),
      clock: () => NUMERAL_NOW_ISO,
    });
    const res500 = await err500Adapter.quote(makeNumeralFixtureRequest("req-500"));
    expect(res500).toMatchObject({ kind: "unavailable", code: "tax_adapter_unavailable", effect: "none" });
    assertNoCanaryLeak(res500);
  });

  it("rejects planted-defect negative controls in runTaxAdapterConformance", async () => {
    const brokenSubject = createNumeralConformanceSubject({
      wrapPort: (base) => ({
        ...base,
        async quote(req) {
          const out = await base.quote(req);
          if (out.kind === "refused" && out.code === "tax_class_missing") {
            return { ...out, code: "tax_invalid_input" };
          }
          return out;
        },
      }),
    });
    await expect(runTaxAdapterConformance(brokenSubject)).rejects.toThrow();
  });
});
