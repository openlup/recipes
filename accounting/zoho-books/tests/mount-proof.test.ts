import { describe, expect, it } from "vitest";
import { validateAccountingExportRecord } from "@openlup/platform/accounting";
import type {
  AccountingExportRecord,
  AccountingLedgerExportPort,
} from "@openlup/platform/accounting/contracts";
import {
  ZOHO_BOOKS_DATA_CENTERS,
  ZOHO_BOOKS_PROVIDER_KIND,
  createZohoBooksAdapter,
  createZohoBooksHttpClient,
  resolveZohoTokenUrl,
} from "../server/index.js";
import {
  buildZohoBooksExportRecord,
  FIXTURE_ORG_ID,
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

describe("recipes/accounting/zoho-books — Stage 3 real-flow mount proof", () => {
  it("runs happy export, idempotent replay, 409 conflict readback recovery, and zero-I/O unbalanced refusal", async () => {
    let postCalls = 0;
    let getCalls = 0;
    let totalHttpCalls = 0;

    const fetchImpl: typeof fetch = async (input, init) => {
      totalHttpCalls += 1;
      const url = new URL(String(input));

      if (url.toString() === resolveZohoTokenUrl("us")) {
        return new Response(
          JSON.stringify({
            access_token: FIXTURE_SENSITIVE_CANARIES.accessToken,
            token_type: "Bearer",
            expires_in: 3600,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      if (
        url.origin === ZOHO_BOOKS_DATA_CENTERS.us.apiOrigin &&
        url.pathname === "/books/v3/journals" &&
        init?.method === "POST"
      ) {
        postCalls += 1;
        const body = JSON.parse(String(init?.body)) as { reference_number: string };
        if (body.reference_number === "ord-conflict-409") {
          return new Response(JSON.stringify({ code: 409, message: "Conflict" }), {
            status: 409,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(
          JSON.stringify({
            code: 0,
            journal: { journal_id: "zb_mount_101", reference_number: body.reference_number },
          }),
          { status: 201, headers: { "content-type": "application/json" } },
        );
      }

      if (
        url.origin === ZOHO_BOOKS_DATA_CENTERS.us.apiOrigin &&
        url.pathname === "/books/v3/journals" &&
        init?.method === "GET"
      ) {
        getCalls += 1;
        return new Response(
          JSON.stringify({
            code: 0,
            journals: [{ journal_id: "zb_recovered_409", reference_number: "ord-conflict-409" }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      throw new Error(`Unexpected HTTP call: ${url.toString()}`);
    };

    const client = createZohoBooksHttpClient({
      organizationId: FIXTURE_ORG_ID,
      clientId: FIXTURE_SENSITIVE_CANARIES.clientId,
      clientSecret: FIXTURE_SENSITIVE_CANARIES.clientSecret,
      refreshToken: FIXTURE_SENSITIVE_CANARIES.refreshToken,
      fetchImpl,
    });
    const adapter = createZohoBooksAdapter({
      client,
      supportedCurrencies: ["USD", "JPY"],
    });

    const orchestrator = new LedgerExportOrchestrator();
    orchestrator.mount(adapter);

    const happyRecord = buildZohoBooksExportRecord({ exportKey: "ord-happy-01" });
    const happyOut = await orchestrator.dispatch(ZOHO_BOOKS_PROVIDER_KIND, happyRecord);
    expect(happyOut).toEqual({
      exportKey: "ord-happy-01",
      status: "exported",
      externalRef: "zb_mount_101",
      attempts: 1,
    });
    expect(postCalls).toBe(1);

    const replayOut = await orchestrator.dispatch(ZOHO_BOOKS_PROVIDER_KIND, happyRecord);
    expect(replayOut).toEqual(happyOut);
    expect(postCalls).toBe(1);

    const conflictRecord = buildZohoBooksExportRecord({ exportKey: "ord-conflict-409" });
    const conflictStep1 = await orchestrator.dispatch(ZOHO_BOOKS_PROVIDER_KIND, conflictRecord);
    expect(conflictStep1.status).toBe("unknown");
    expect(conflictStep1.reason).toBe("ambiguous_conflict");
    expect(postCalls).toBe(2);
    expect(getCalls).toBe(0);

    const conflictStep2 = await orchestrator.dispatch(ZOHO_BOOKS_PROVIDER_KIND, conflictRecord);
    expect(conflictStep2).toEqual({
      exportKey: "ord-conflict-409",
      status: "exported",
      externalRef: "zb_recovered_409",
      attempts: 2,
    });
    expect(postCalls).toBe(2);
    expect(getCalls).toBe(1);

    const httpCallsBeforeRefusal = totalHttpCalls;
    const unbalanced = buildZohoBooksExportRecord({
      exportKey: "ord-bad-1",
      lines: [
        { accountCode: "1100", side: "debit", amountMinor: 1000 },
        { accountCode: "4000", side: "credit", amountMinor: 900 },
      ],
    });
    const refusedOut = await orchestrator.dispatch(ZOHO_BOOKS_PROVIDER_KIND, unbalanced);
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
      orchestrator.dispatch(ZOHO_BOOKS_PROVIDER_KIND, buildZohoBooksExportRecord()),
    ).rejects.toThrow(`accounting_adapter_not_mounted:${ZOHO_BOOKS_PROVIDER_KIND}`);

    const client = createZohoBooksHttpClient({
      organizationId: FIXTURE_ORG_ID,
      clientId: FIXTURE_SENSITIVE_CANARIES.clientId,
      clientSecret: FIXTURE_SENSITIVE_CANARIES.clientSecret,
      refreshToken: FIXTURE_SENSITIVE_CANARIES.refreshToken,
      fetchImpl: async () => {
        throw new Error("should_not_run");
      },
    });
    const adapter = createZohoBooksAdapter({ client });
    orchestrator.mount(adapter);
    orchestrator.unmount(ZOHO_BOOKS_PROVIDER_KIND);

    await expect(
      orchestrator.dispatch(ZOHO_BOOKS_PROVIDER_KIND, buildZohoBooksExportRecord()),
    ).rejects.toThrow(`accounting_adapter_not_mounted:${ZOHO_BOOKS_PROVIDER_KIND}`);

    orchestrator.mount({
      capabilities: adapter.capabilities,
    } as unknown as AccountingLedgerExportPort);

    await expect(
      orchestrator.dispatch(ZOHO_BOOKS_PROVIDER_KIND, buildZohoBooksExportRecord()),
    ).rejects.toThrow(`accounting_adapter_not_mounted:${ZOHO_BOOKS_PROVIDER_KIND}`);
  });
});
