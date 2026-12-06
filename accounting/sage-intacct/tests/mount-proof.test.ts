import { describe, expect, it } from "vitest";
import { validateAccountingExportRecord } from "@openlup/platform/accounting";
import type {
  AccountingExportRecord,
  AccountingLedgerExportPort,
} from "@openlup/platform/accounting/contracts";
import {
  SAGE_INTACCT_GL_JOURNAL_PATH,
  SAGE_INTACCT_OAUTH_TOKEN_URL,
  SAGE_INTACCT_ORIGIN,
  SAGE_INTACCT_PROVIDER_KIND,
  SAGE_INTACCT_QUERY_PATH,
  createSageIntacctAdapter,
  createSageIntacctHttpClient,
} from "../server/index.js";
import {
  buildSageIntacctExportRecord,
  FIXTURE_ENTITY_ID,
  FIXTURE_SENSITIVE_CANARIES,
} from "./fixtures.js";

interface OutboxRecord {
  readonly exportKey: string;
  readonly status: "exported" | "refused" | "unknown";
  readonly externalRef?: string;
  readonly reason?: string;
  readonly diagnosticCode?: string;
  readonly attempts: number;
}

class LedgerExportOrchestrator {
  private readonly outbox = new Map<string, OutboxRecord>();
  private readonly adapters = new Map<string, AccountingLedgerExportPort>();

  mount(adapter: AccountingLedgerExportPort): void {
    this.adapters.set(adapter.capabilities.providerKind, adapter);
  }

  unmount(providerKind: string): void {
    this.adapters.delete(providerKind);
  }

  serializeOutbox(): string {
    return JSON.stringify([...this.outbox.values()]);
  }

  async dispatch(providerKind: string, record: AccountingExportRecord): Promise<OutboxRecord> {
    const adapter = this.adapters.get(providerKind);
    if (!adapter || typeof adapter.exportEntry !== "function") {
      throw new Error(`accounting_adapter_not_mounted:${providerKind}`);
    }

    const existing = this.outbox.get(record.exportKey);
    if (existing?.status === "exported") {
      return existing;
    }

    const preflightRefusal = validateAccountingExportRecord(record, adapter.capabilities);
    if (preflightRefusal) {
      const refused: OutboxRecord = {
        exportKey: record.exportKey,
        status: "refused",
        reason: preflightRefusal.reason,
        diagnosticCode: preflightRefusal.diagnosticCode,
        attempts: existing?.attempts ?? 0,
      };
      this.outbox.set(record.exportKey, refused);
      return refused;
    }

    if (
      existing?.status === "unknown" &&
      adapter.capabilities.supportsReadback &&
      adapter.readEntryByKey
    ) {
      const readback = await adapter.readEntryByKey(record.exportKey);
      if (readback.kind === "found") {
        const settled: OutboxRecord = {
          exportKey: record.exportKey,
          status: "exported",
          externalRef: readback.externalRef,
          attempts: existing.attempts + 1,
        };
        this.outbox.set(record.exportKey, settled);
        return settled;
      }
      if (readback.kind === "unknown") {
        const stillUnknown: OutboxRecord = {
          exportKey: record.exportKey,
          status: "unknown",
          reason: readback.reason,
          diagnosticCode: readback.diagnosticCode,
          attempts: existing.attempts + 1,
        };
        this.outbox.set(record.exportKey, stillUnknown);
        return stillUnknown;
      }
    }

    const result = await adapter.exportEntry(record);
    const nextAttempts = (existing?.attempts ?? 0) + 1;

    if (result.kind === "exported") {
      const exported: OutboxRecord = {
        exportKey: record.exportKey,
        status: "exported",
        externalRef: result.externalRef,
        attempts: nextAttempts,
      };
      this.outbox.set(record.exportKey, exported);
      return exported;
    }

    if (result.kind === "refused") {
      const refused: OutboxRecord = {
        exportKey: record.exportKey,
        status: "refused",
        reason: result.reason,
        diagnosticCode: result.diagnosticCode,
        attempts: nextAttempts,
      };
      this.outbox.set(record.exportKey, refused);
      return refused;
    }

    if (result.kind === "unknown") {
      const unknown: OutboxRecord = {
        exportKey: record.exportKey,
        status: "unknown",
        reason: result.reason,
        diagnosticCode: result.diagnosticCode,
        attempts: nextAttempts,
      };
      this.outbox.set(record.exportKey, unknown);
      return unknown;
    }

    const unsupported: OutboxRecord = {
      exportKey: record.exportKey,
      status: "refused",
      diagnosticCode: result.diagnosticCode,
      attempts: nextAttempts,
    };
    this.outbox.set(record.exportKey, unsupported);
    return unsupported;
  }
}

describe("recipes/accounting/sage-intacct — Stage 3 real-flow mount proof", () => {
  it("runs happy export, idempotent replay, 409 conflict readback recovery, and zero-I/O unbalanced refusal", async () => {
    let postCalls = 0;
    let queryCalls = 0;
    let totalHttpCalls = 0;

    const fetchImpl: typeof fetch = async (input, init) => {
      totalHttpCalls += 1;
      const url = new URL(String(input));

      if (url.toString() === SAGE_INTACCT_OAUTH_TOKEN_URL) {
        return new Response(
          JSON.stringify({
            access_token: FIXTURE_SENSITIVE_CANARIES.accessToken,
            token_type: "Bearer",
            expires_in: 3600,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      if (url.origin === SAGE_INTACCT_ORIGIN && url.pathname === SAGE_INTACCT_GL_JOURNAL_PATH) {
        postCalls += 1;
        const body = JSON.parse(String(init?.body)) as { referenceNumber: string };
        if (body.referenceNumber === "ord-conflict-409") {
          return new Response(JSON.stringify({ error: "conflict" }), {
            status: 409,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(
          JSON.stringify({
            "ia::result": {
              key: "si_mount_101",
              id: "si_mount_101",
              referenceNumber: body.referenceNumber,
            },
          }),
          { status: 201, headers: { "content-type": "application/json" } },
        );
      }

      if (url.origin === SAGE_INTACCT_ORIGIN && url.pathname === SAGE_INTACCT_QUERY_PATH) {
        queryCalls += 1;
        return new Response(
          JSON.stringify({
            "ia::result": [
              {
                key: "si_recovered_409",
                id: "si_recovered_409",
                referenceNumber: "ord-conflict-409",
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      throw new Error(`Unexpected HTTP call: ${url.toString()}`);
    };

    const client = createSageIntacctHttpClient({
      clientId: FIXTURE_SENSITIVE_CANARIES.clientId,
      clientSecret: FIXTURE_SENSITIVE_CANARIES.clientSecret,
      refreshToken: FIXTURE_SENSITIVE_CANARIES.refreshToken,
      entityId: FIXTURE_ENTITY_ID,
      fetchImpl,
    });
    const adapter = createSageIntacctAdapter({
      client,
      supportedCurrencies: ["USD", "JPY"],
    });

    const orchestrator = new LedgerExportOrchestrator();
    orchestrator.mount(adapter);

    const happyRecord = buildSageIntacctExportRecord({ exportKey: "ord-happy-01" });
    const happyOut = await orchestrator.dispatch(SAGE_INTACCT_PROVIDER_KIND, happyRecord);
    expect(happyOut).toEqual({
      exportKey: "ord-happy-01",
      status: "exported",
      externalRef: "si_mount_101",
      attempts: 1,
    });
    expect(postCalls).toBe(1);

    const replayOut = await orchestrator.dispatch(SAGE_INTACCT_PROVIDER_KIND, happyRecord);
    expect(replayOut).toEqual(happyOut);
    expect(postCalls).toBe(1);

    const conflictRecord = buildSageIntacctExportRecord({ exportKey: "ord-conflict-409" });
    const conflictStep1 = await orchestrator.dispatch(SAGE_INTACCT_PROVIDER_KIND, conflictRecord);
    expect(conflictStep1.status).toBe("unknown");
    expect(conflictStep1.reason).toBe("ambiguous_conflict");
    expect(postCalls).toBe(2);
    expect(queryCalls).toBe(0);

    const conflictStep2 = await orchestrator.dispatch(SAGE_INTACCT_PROVIDER_KIND, conflictRecord);
    expect(conflictStep2).toEqual({
      exportKey: "ord-conflict-409",
      status: "exported",
      externalRef: "si_recovered_409",
      attempts: 2,
    });
    expect(postCalls).toBe(2);
    expect(queryCalls).toBe(1);

    const httpCallsBeforeRefusal = totalHttpCalls;
    const unbalanced = buildSageIntacctExportRecord({
      exportKey: "ord-bad-1",
      lines: [
        { accountCode: "1100", side: "debit", amountMinor: 1000 },
        { accountCode: "4000", side: "credit", amountMinor: 900 },
      ],
    });
    const refusedOut = await orchestrator.dispatch(SAGE_INTACCT_PROVIDER_KIND, unbalanced);
    expect(refusedOut.status).toBe("refused");
    expect(refusedOut.reason).toBe("unbalanced_entry");
    expect(totalHttpCalls).toBe(httpCallsBeforeRefusal);

    const serialized = orchestrator.serializeOutbox();
    for (const canary of Object.values(FIXTURE_SENSITIVE_CANARIES)) {
      expect(serialized).not.toContain(canary);
    }
  });

  it("fails the export proof when the adapter is unmounted or broken (negative control)", async () => {
    const orchestrator = new LedgerExportOrchestrator();
    await expect(
      orchestrator.dispatch(SAGE_INTACCT_PROVIDER_KIND, buildSageIntacctExportRecord()),
    ).rejects.toThrow(`accounting_adapter_not_mounted:${SAGE_INTACCT_PROVIDER_KIND}`);

    const client = createSageIntacctHttpClient({
      clientId: FIXTURE_SENSITIVE_CANARIES.clientId,
      clientSecret: FIXTURE_SENSITIVE_CANARIES.clientSecret,
      refreshToken: FIXTURE_SENSITIVE_CANARIES.refreshToken,
      fetchImpl: async () => {
        throw new Error("should_not_run");
      },
    });
    const adapter = createSageIntacctAdapter({ client });
    orchestrator.mount(adapter);
    orchestrator.unmount(SAGE_INTACCT_PROVIDER_KIND);

    await expect(
      orchestrator.dispatch(SAGE_INTACCT_PROVIDER_KIND, buildSageIntacctExportRecord()),
    ).rejects.toThrow(`accounting_adapter_not_mounted:${SAGE_INTACCT_PROVIDER_KIND}`);

    orchestrator.mount({
      capabilities: adapter.capabilities,
    } as unknown as AccountingLedgerExportPort);

    await expect(
      orchestrator.dispatch(SAGE_INTACCT_PROVIDER_KIND, buildSageIntacctExportRecord()),
    ).rejects.toThrow(`accounting_adapter_not_mounted:${SAGE_INTACCT_PROVIDER_KIND}`);
  });
});
