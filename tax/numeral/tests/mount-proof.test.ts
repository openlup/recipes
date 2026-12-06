import { describe, expect, it } from "vitest";
import {
  compareTaxRecalculationProbe,
  makeTaxQuoteRequest,
  verifyTaxQuoteResult,
} from "@openlup/platform/tax";
import { TAX_CALCULATION_CONTRACT_VERSION } from "@openlup/platform/tax/contracts";
import {
  createNumeralHttpClient,
  createNumeralTaxAdapter,
  type NumeralCalculationRequest,
  type NumeralCommitTransactionRequest,
  type NumeralFetchLike,
  type NumeralRefundRequest,
  type NumeralTransactionResponse,
} from "../server/index.js";
import {
  buildBaseNumeralQuoteInput,
  buildNumeralCalculationResponse,
  buildNumeralMarketPack,
  NUMERAL_FOREIGN_SCOPE,
  NUMERAL_LATER_ISO,
  NUMERAL_NOW_ISO,
  NUMERAL_SCOPE,
  NUMERAL_SENSITIVE_CANARIES,
} from "./fixtures.js";

/**
 * Stage 3 Real-Flow Mount Proof for tax/numeral.
 */
describe("recipes/tax/numeral — Stage 3 real-flow mount proof (+ negative controls)", () => {
  it("runs US sales tax quote, recalculation probe, local close, commit, partial line refund, and clean full void", async () => {
    const docsByRef = new Map<string, NumeralTransactionResponse>();
    let activeRate = 0.0825; // 8.25% CO sales tax

    const getTxRegex = /^\/v1\/tax\/transactions\/([^/]+)$/u;
    const voidTxRegex = /^\/v1\/tax\/transactions\/([^/]+)\/void$/u;
    const refundTxRegex = /^\/v1\/tax\/transactions\/([^/]+)\/refunds$/u;

    const fetchImpl: NumeralFetchLike = async (urlInput, init) => {
      const url = new URL(String(urlInput));
      const method = init?.method ?? "GET";

      const getMatch = method === "GET" ? getTxRegex.exec(url.pathname) : null;
      if (getMatch) {
        const ref = decodeURIComponent(getMatch[1]!);
        const doc = docsByRef.get(ref);
        if (!doc) {
          return new Response(JSON.stringify({ error: "not_found" }), { status: 404 });
        }
        return new Response(JSON.stringify(doc), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }

      const voidMatch = method === "POST" ? voidTxRegex.exec(url.pathname) : null;
      if (voidMatch) {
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
        const payload = JSON.parse(String(init?.body ?? "{}")) as NumeralRefundRequest;
        const subtotal = payload.line_items.reduce((s, l) => s + l.amount, 0);
        const doc: NumeralTransactionResponse = {
          id: "tx_refund_01",
          reference_id: payload.reference_id,
          status: "committed",
          currency: payload.currency,
          subtotal_amount: subtotal,
          total_tax_amount: payload.tax_amount_override ?? 0,
        };
        docsByRef.set(doc.reference_id, doc);
        return new Response(JSON.stringify(doc), {
          status: 201,
          headers: { "content-type": "application/json" },
        });
      }

      if (method === "POST" && url.pathname === "/v1/tax/transactions") {
        const payload = JSON.parse(String(init?.body ?? "{}")) as NumeralCommitTransactionRequest;
        const subtotal = payload.line_items.reduce((s, l) => s + l.amount, 0);
        const totalTax = payload.line_items.reduce((s, l) => s + Math.round(l.amount * activeRate), 0);
        const doc: NumeralTransactionResponse = {
          id: "tx_commit_01",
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

      expect(method).toBe("POST");
      expect(url.pathname).toBe("/v1/tax/calculations");
      const payload = JSON.parse(String(init?.body ?? "{}")) as NumeralCalculationRequest;
      return new Response(
        JSON.stringify(
          buildNumeralCalculationResponse({
            id: "calc_mount_01",
            lines: payload.line_items.map((line) => {
              const taxAmount = Math.round(line.amount * activeRate);
              return {
                reference_id: line.reference_id,
                amount: line.amount,
                taxable_amount: line.amount,
                tax_amount: taxAmount,
                jurisdictions: [
                  {
                    level: "state",
                    country: "US",
                    state: "CO",
                    tax_type: "sales_tax",
                    rate: activeRate,
                    taxable_amount: line.amount,
                    tax_amount: taxAmount,
                    rule_id: "301",
                  },
                ],
              };
            }),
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
    const port = createNumeralTaxAdapter({
      client,
      scope: NUMERAL_SCOPE,
      marketPack: buildNumeralMarketPack(),
      clock: () => NUMERAL_NOW_ISO,
    });

    expect(port.contractVersion).toBe(TAX_CALCULATION_CONTRACT_VERSION);

    // 1. Quote exclusive US sales tax ($100.00 -> $8.25 tax = $108.25 payable).
    const quoteInput = buildBaseNumeralQuoteInput({
      money: {
        amountBasis: "exclusive",
        sources: [{ lineKey: "line-1", sourceOrdinal: 1, quantity: 1, unitBasisMinor: 10000 }],
        delivery: [],
        adjustments: [],
        fees: [],
      },
    });
    const quoteReq = makeTaxQuoteRequest("mount-quote-1", quoteInput);
    const quoteRes = await port.quote(quoteReq);
    expect(quoteRes.kind).toBe("final");
    if (quoteRes.kind !== "final") throw new Error("expected final quote");
    expect(verifyTaxQuoteResult(quoteReq, quoteRes)).toBeUndefined();
    expect(quoteRes.money.taxTotal).toBe(825);
    expect(quoteRes.money.payableMinor).toBe(10825);

    // 2. Recalculation probe detects rate drift when activeRate changes.
    activeRate = 0.09;
    const probeReq = makeTaxQuoteRequest(quoteReq.key, { ...quoteInput, taxDate: NUMERAL_LATER_ISO });
    const probeRes = await port.quote(probeReq);
    expect(probeRes.kind).toBe("final");
    if (probeRes.kind !== "final") throw new Error("expected probe quote");
    const comparison = compareTaxRecalculationProbe(quoteReq, quoteRes, probeReq, probeRes);
    expect(comparison).toEqual({ kind: "different", field: "positions" });
    activeRate = 0.0825;

    // 3. Commit verified quote.
    const commitRes = await port.commit({
      calculationRef: {
        scope: NUMERAL_SCOPE,
        ref: quoteRes.evidence.calculationRef,
        evidenceDigest: quoteRes.evidenceDigest,
      },
      transactionRef: "ord-numeral-1",
      postedAt: NUMERAL_NOW_ISO,
      capturedAt: NUMERAL_NOW_ISO,
      captureEvidenceRef: "cap-1",
      intent: "apply",
    });
    expect(commitRes.kind).toBe("committed");
    if (commitRes.kind !== "committed") throw new Error("expected committed");

    // 4. Partial line reversal ($50.00 net + $4.13 tax = $54.13).
    const partialRev = await port.reverse({
      scope: NUMERAL_SCOPE,
      originalRef: commitRes.providerTransactionRef,
      reversalRef: "rev-partial-1",
      refundEvidenceRef: "ref-ev-1",
      currency: "USD",
      fromMinor: 0,
      toMinor: 5413,
      mode: "lines",
      intent: "apply",
      positions: [
        {
          originalPositionRef: commitRes.positions[0]!.originalPositionRef,
          netDeltaMinor: -5000,
          taxDeltaMinor: -413,
          feeDeltaMinor: 0,
        },
      ],
    });
    expect(partialRev.kind).toBe("reversed");

    // 5. Second quote + commit + clean full void.
    const quote2Req = makeTaxQuoteRequest("mount-quote-2", quoteInput);
    const quote2 = await port.quote(quote2Req);
    expect(quote2.kind).toBe("final");
    if (quote2.kind !== "final") throw new Error("expected final quote 2");
    const commit2 = await port.commit({
      calculationRef: {
        scope: NUMERAL_SCOPE,
        ref: quote2.evidence.calculationRef,
        evidenceDigest: quote2.evidenceDigest,
      },
      transactionRef: "ord-numeral-2",
      postedAt: NUMERAL_NOW_ISO,
      capturedAt: NUMERAL_NOW_ISO,
      captureEvidenceRef: "cap-2",
      intent: "apply",
    });
    expect(commit2.kind).toBe("committed");
    if (commit2.kind !== "committed") throw new Error("expected commit 2");

    const voidRes = await port.reverse({
      scope: NUMERAL_SCOPE,
      originalRef: commit2.providerTransactionRef,
      reversalRef: "rev-void-2",
      refundEvidenceRef: "ref-ev-2",
      currency: "USD",
      fromMinor: 0,
      toMinor: 10825,
      mode: "full",
      intent: "apply",
      positions: [
        {
          originalPositionRef: commit2.positions[0]!.originalPositionRef,
          netDeltaMinor: -10000,
          taxDeltaMinor: -825,
          feeDeltaMinor: 0,
        },
      ],
    });
    expect(voidRes.kind).toBe("reversed");
    if (voidRes.kind !== "reversed") throw new Error("expected reversed");
    expect(voidRes.providerReversalRef).toMatch(/^void:/u);

    // 6. Negative control: foreign scope refuses at 0 I/O.
    const foreignRes = await port.quote(
      makeTaxQuoteRequest(
        "mount-foreign",
        buildBaseNumeralQuoteInput({
          scope: NUMERAL_FOREIGN_SCOPE,
          coverage: {
            schemaVersion: 1,
            accountRef: NUMERAL_FOREIGN_SCOPE.accountRef,
            revision: "cov-rev-1",
            declarations: [
              {
                jurisdiction: "US-CO",
                taxKind: "sales_tax",
                effective: { from: "2029-01-01T00:00:00.000Z" },
                actorRef: "actor-1",
                recordedAt: "2029-01-01T00:00:00.000Z",
                status: "registered",
              },
            ],
          },
        }),
      ),
    );
    expect(foreignRes).toMatchObject({ kind: "refused", code: "tax_scope_mismatch" });
  });
});
