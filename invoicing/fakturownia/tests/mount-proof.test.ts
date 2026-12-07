import { describe, expect, it } from "vitest";
import {
  readInvoiceCapabilities,
  runInvoiceIssueJob,
} from "@openlup/platform/invoicing";
import type { InvoiceProviderPort } from "@openlup/platform/invoicing/contracts";
import { fakturowniaInvoiceCapabilities } from "../server/index.js";
import {
  FAKTUROWNIA_TEST_CANARIES,
  ISSUE_IDENTITY_HAPPY,
  SAMPLE_INVOICE_FACTS,
  createFakturowniaHarness,
} from "./fixtures.js";

function createMountedInvoiceIssueRunner(provider: InvoiceProviderPort | null) {
  const issuedReceipts: Array<{
    readonly orderRef: string;
    readonly providerDocumentRef: string;
    readonly providerDocumentNumber: string | null;
  }> = [];
  const failedClaims: Array<{ readonly orderRef: string; readonly error: string }> = [];

  async function runOnce(attemptCount = 1) {
    const selection = readInvoiceCapabilities({
      enabled: provider !== null,
      selection: provider !== null ? { providerRef: "fakturownia" } : null,
      capability: provider !== null ? fakturowniaInvoiceCapabilities : null,
    });

    if (selection.kind !== "ready" || !provider) {
      return {
        ok: false,
        checked: 0,
        updated: 0,
        skipped: true,
        reason: selection.kind === "ready" ? "unmounted" : selection.code,
        failures: 0,
      };
    }

    return await runInvoiceIssueJob({
      createEnabled: true,
      providerEnabled: true,
      claim: async () => [{ orderRef: ISSUE_IDENTITY_HAPPY.orderRef, attemptCount }],
      localPreflight: async () => true,
      project: () => ({
        identity: ISSUE_IDENTITY_HAPPY,
        facts: SAMPLE_INVOICE_FACTS,
      }),
      blockMapper: async () => undefined,
      readPayment: async () => ({ settled: true }),
      freshPreflight: async () => true,
      create: async (snapshot, options) => {
        const res = await provider.issue({
          identity: snapshot.identity,
          facts: snapshot.facts,
          recoveryLookupRequired: options.recoveryLookupRequired,
        });
        if (res.kind !== "issued") {
          throw new Error(`INVOICE_ISSUE_NOT_ISSUED:${res.kind}`);
        }
        return {
          providerDocumentRef: res.providerDocumentRef,
          providerDocumentNumber: res.providerDocumentNumber,
        };
      },
      finish: async (claim, result) => {
        issuedReceipts.push({
          orderRef: claim.orderRef,
          providerDocumentRef: result.providerDocumentRef,
          providerDocumentNumber: result.providerDocumentNumber,
        });
      },
      isClaimFenceError: () => false,
      fail: async (claim, error) => {
        failedClaims.push({
          orderRef: claim.orderRef,
          error: error instanceof Error ? error.message : String(error),
        });
      },
    });
  }

  return { runOnce, issuedReceipts, failedClaims };
}

describe("recipes/invoicing/fakturownia — Stage 3 real-flow mount proof (+ negative controls)", () => {
  it("wires Fakturownia InvoiceProviderPort into readInvoiceCapabilities + runInvoiceIssueJob with idempotent retry recovery", async () => {
    const harness = createFakturowniaHarness();
    const runner = createMountedInvoiceIssueRunner(harness.provider);

    // 1. Initial issuance (attempt 1 -> creates invoice via POST /invoices.json).
    const firstRun = await runner.runOnce(1);
    expect(firstRun).toMatchObject({ ok: true, checked: 1, updated: 1, skipped: false, failures: 0 });
    expect(harness.readWriteCount()).toBe(1);
    expect(runner.issuedReceipts).toEqual([
      {
        orderRef: "ORD-2030-1001",
        providerDocumentRef: "9001",
        providerDocumentNumber: "FV/9001/06/2030",
      },
    ]);

    // 2. Retry after simulated worker crash (attempt 2 -> recoveryLookupRequired: true -> recovers via GET with 0 additional POST writes).
    const retryRun = await runner.runOnce(2);
    expect(retryRun).toMatchObject({ ok: true, checked: 1, updated: 1, skipped: false, failures: 0 });
    expect(harness.readWriteCount()).toBe(1);
    expect(runner.issuedReceipts).toHaveLength(2);
    expect(runner.issuedReceipts[1]!.providerDocumentRef).toBe("9001");

    const serialized = JSON.stringify({ firstRun, retryRun, receipts: runner.issuedReceipts });
    expect(serialized).not.toContain(FAKTUROWNIA_TEST_CANARIES.apiToken);
    expect(serialized).not.toContain(FAKTUROWNIA_TEST_CANARIES.buyerEmail);
    expect(serialized).not.toContain(FAKTUROWNIA_TEST_CANARIES.marker);
  });

  it("fails closed on upstream fault and proves unmounting prevents invoice issuance (negative controls)", async () => {
    // Negative control #1: Upstream 503 during POST fails the job claim without fabricating a receipt.
    const failingHarness = createFakturowniaHarness({ failPostWithStatus: 503 });
    const failingRunner = createMountedInvoiceIssueRunner(failingHarness.provider);
    const failedRun = await failingRunner.runOnce(1);
    expect(failedRun.failures).toBe(1);
    expect(failingRunner.issuedReceipts).toHaveLength(0);
    expect(failingRunner.failedClaims).toHaveLength(1);
    expect(failingRunner.failedClaims[0]!.error).toBe("INVOICE_ISSUE_NOT_ISSUED:unknown");

    // Negative control #2: Unmounting/detaching Fakturownia from the invoicing runner skips issuance cleanly.
    const unmountedRunner = createMountedInvoiceIssueRunner(null);
    const unmountedRun = await unmountedRunner.runOnce(1);
    expect(unmountedRun).toMatchObject({
      ok: false,
      checked: 0,
      updated: 0,
      skipped: true,
      failures: 0,
    });
    expect(unmountedRunner.issuedReceipts).toHaveLength(0);
  });
});
