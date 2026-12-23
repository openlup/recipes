import { readdirSync, readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  ACCOUNTING_EXPORT_CONTRACT_VERSION,
  validateAccountingExportRecord,
} from "@openlup/platform/accounting";
import type {
  AccountingExportRecord,
  AccountingExportResult,
  AccountingLedgerExportPort,
  AccountingReadbackResult,
} from "@openlup/platform/accounting/contracts";
import {
  createScriptedAccountingFake,
  runAccountingAdapterConformance,
  ScriptedAccountingTransportError,
  type AccountingAdapterTestSubject,
  type AccountingScenarioHarness,
  type ScriptedAccountingOutcome,
} from "@openlup/platform/accounting/testing";
import type { OAuth2CachedToken, OAuth2TokenCache } from "@openlup/platform/adapter-kit";
import { validateRecipeManifest } from "@openlup/platform/recipe-guardrails";
import {
  SAGE_INTACCT_AR_ADJUSTMENT_PATH,
  SAGE_INTACCT_AR_INVOICE_PATH,
  SAGE_INTACCT_ENTITY_HEADER,
  SAGE_INTACCT_GL_JOURNAL_PATH,
  SAGE_INTACCT_OAUTH_TOKEN_URL,
  SAGE_INTACCT_ORIGIN,
  SAGE_INTACCT_PROVIDER_KIND,
  SAGE_INTACCT_QUERY_PATH,
  SageIntacctClientError,
  assertSafeSageIntacctEntityId,
  createSageIntacctAdapter,
  createSageIntacctHttpClient,
  minorUnitsToMajorDecimalString,
  projectSageIntacctStaticCapabilities,
  sageIntacctDefaultCapabilities,
} from "../server/index.ts";
import {
  buildSageIntacctExportRecord,
  FIXTURE_ENTITY_ID,
  FIXTURE_JOURNAL_SYMBOL,
  FIXTURE_SENSITIVE_CANARIES,
} from "./fixtures.ts";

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

type SageIntacctFakeCalls = {
  exportEntry: { readonly key: string };
  readEntry: { readonly key: string } | null;
};

function makeSageIntacctHarness(
  outcome: ScriptedAccountingOutcome<{ readonly key: string }>,
  opts?: {
    readonly readback?: ScriptedAccountingOutcome<{ readonly key: string } | null>;
    readonly record?: AccountingExportRecord;
    readonly httpCounter?: { count: number };
  },
): AccountingScenarioHarness {
  const fake = createScriptedAccountingFake<SageIntacctFakeCalls>();
  if (opts?.readback) {
    fake.enqueue("readEntry", opts.readback);
  } else {
    fake.enqueue("exportEntry", outcome);
  }
  const record = opts?.record ?? buildSageIntacctExportRecord();

  const fetchImpl: typeof fetch = async (input, init) => {
    if (opts?.httpCounter) opts.httpCounter.count += 1;
    const url = new URL(String(input));
    expect(init?.redirect).toBe("error");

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
      try {
        const res = await fake.invoke("exportEntry");
        return new Response(
          JSON.stringify({
            "ia::result": { key: res.key, id: res.key, referenceNumber: record.exportKey },
          }),
          { status: 201, headers: { "content-type": "application/json" } },
        );
      } catch (err) {
        if (err instanceof ScriptedAccountingTransportError) {
          if (err.kind === "timeout") {
            const abortErr = new Error("aborted");
            abortErr.name = "AbortError";
            throw abortErr;
          }
          if (err.kind === "transport-error") {
            throw new TypeError("network_failure");
          }
          if (err.kind === "rate-limited-429") {
            return new Response(JSON.stringify({ "ia::result": { "ia::error": { code: "429" } } }), {
              status: 429,
              headers: {
                "content-type": "application/json",
                ...(err.retryAfterSeconds !== undefined
                  ? { "retry-after": String(err.retryAfterSeconds) }
                  : {}),
              },
            });
          }
          if (err.kind === "http-failure") {
            return new Response(JSON.stringify({ "ia::result": { "ia::error": { code: "ERR" } } }), {
              status: err.status ?? 500,
              headers: { "content-type": "application/json" },
            });
          }
        }
        throw err;
      }
    }

    if (url.origin === SAGE_INTACCT_ORIGIN && url.pathname === SAGE_INTACCT_QUERY_PATH) {
      const found = await fake.invoke("readEntry");
      return new Response(
        JSON.stringify({
          "ia::result": found
            ? [{ key: found.key, id: found.key, referenceNumber: record.exportKey }]
            : [],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }

    throw new Error(`Unexpected URL in Sage Intacct conformance test: ${url.toString()}`);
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
    journalSymbol: FIXTURE_JOURNAL_SYMBOL,
  });

  return {
    adapter,
    record,
    readIoCount: () => fake.calls.length,
    readFaultLog: () => fake.calls,
  };
}

describe("recipes/accounting/sage-intacct — Stage 1 manifest, cold-import & money math", () => {
  it("validates recipe.json against recipe.schema.json and matches staticCapabilities + disk allFiles", () => {
    const manifest = JSON.parse(readFileSync(resolve(RECIPE_ROOT, "recipe.json"), "utf8"));

    expect(validateRecipeManifest(manifest)).toEqual({ ok: true, errors: [] });
    expect(validateRecipeManifest({ ...manifest, extraKey: true }).ok).toBe(false);
    expect(manifest.status).toBe("verified");
    expect(manifest.providerKind).toBe(SAGE_INTACCT_PROVIDER_KIND);
    expect(manifest.staticCapabilities).toEqual(projectSageIntacctStaticCapabilities());

    const diskFiles = collectRelativeFiles(RECIPE_ROOT, RECIPE_ROOT);
    const manifestFiles = [...(manifest.files.allFiles as string[])];
    expect(manifestFiles).toEqual([...manifestFiles].sort());
    expect(manifestFiles).toEqual(diskFiles);
  });

  it("keeps barrel import cold and inert with zero I/O", () => {
    expect(sageIntacctDefaultCapabilities.providerKind).toBe(SAGE_INTACCT_PROVIDER_KIND);
    expect(sageIntacctDefaultCapabilities.supportedCurrencies).toEqual([]);
    expect(sageIntacctDefaultCapabilities.supportsReadback).toBe(true);
    expect(sageIntacctDefaultCapabilities.supportsIdempotencyKey).toBe(true);
    expect(sageIntacctDefaultCapabilities.requiresCredentials).toBe(true);
  });

  it("converts exact integer minor units to major decimal strings using Intl currency exponents and BigInt", () => {
    expect(minorUnitsToMajorDecimalString(2505, "USD")).toBe("25.05");
    expect(minorUnitsToMajorDecimalString(-505, "USD")).toBe("-5.05");
    expect(minorUnitsToMajorDecimalString(1500, "JPY")).toBe("1500");
    expect(minorUnitsToMajorDecimalString(1500, "BHD")).toBe("1.500");
    expect(minorUnitsToMajorDecimalString(9007199254740991, "USD")).toBe("90071992547409.91");
  });
});

describe("recipes/accounting/sage-intacct — Stage 2 conformance, OAuth2, multi-entity & negative controls", () => {
  it("passes runAccountingAdapterConformance([subject], { mode: 'full' }) with sensitive canary checks", async () => {
    const subject: AccountingAdapterTestSubject = {
      id: "sage-intacct",
      sensitiveValues: Object.values(FIXTURE_SENSITIVE_CANARIES),
      happyExport: () => makeSageIntacctHarness({ kind: "success", value: { key: "si_je_001" } }),
      certification: {
        http5xx: () => makeSageIntacctHarness({ kind: "http-failure", status: 503 }),
        httpAuthFailure: () => makeSageIntacctHarness({ kind: "http-failure", status: 401 }),
        httpConflict409: () => makeSageIntacctHarness({ kind: "http-failure", status: 409 }),
        rateLimited429: () =>
          makeSageIntacctHarness({ kind: "rate-limited-429", retryAfterSeconds: 45 }),
        timeout: () => makeSageIntacctHarness({ kind: "timeout" }),
        readbackFound: () =>
          makeSageIntacctHarness(
            { kind: "success", value: { key: "unused" } },
            { readback: { kind: "success", value: { key: "si_je_001" } } },
          ),
      },
    };

    const evidence = await runAccountingAdapterConformance([subject], { mode: "full" });
    expect(evidence.contractVersion).toBe(ACCOUNTING_EXPORT_CONTRACT_VERSION);
    expect(evidence.mode).toBe("full");
    expect(evidence.qualifications).toHaveLength(1);
    expect(
      evidence.qualifications[0]!.ledger.filter((l) => l.role === "transport-fault"),
    ).toHaveLength(5);
    expect(evidence.qualifications[0]!.ledger.some((l) => l.role === "readback")).toBe(true);
  });

  it("performs zero HTTP requests (including OAuth2 token fetches) on preflight refusals", async () => {
    const httpCounter = { count: 0 };
    const harness = makeSageIntacctHarness(
      { kind: "success", value: { key: "unused" } },
      { httpCounter },
    );
    const unbalanced: AccountingExportRecord = {
      ...harness.record,
      lines: [
        { accountCode: "1100", side: "debit", amountMinor: 500 },
        { accountCode: "4000", side: "credit", amountMinor: 400 },
      ],
    };
    const res = await harness.adapter.exportEntry(unbalanced);
    expect(res.kind).toBe("refused");
    if (res.kind === "refused") {
      expect(res.reason).toBe("unbalanced_entry");
    }
    expect(httpCounter.count).toBe(0);
    expect(harness.readIoCount()).toBe(0);
  });

  it("enforces entityId header scoping, OAuth2 refresh, 401 invalidation, AR invoice/adjustment routing, and Core Query readback", async () => {
    expect(() => assertSafeSageIntacctEntityId("bad/entity")).toThrow(SageIntacctClientError);
    expect(() => assertSafeSageIntacctEntityId("")).toThrow(SageIntacctClientError);
    expect(() => assertSafeSageIntacctEntityId("x".repeat(65))).toThrow(SageIntacctClientError);
    expect(assertSafeSageIntacctEntityId(FIXTURE_ENTITY_ID)).toBe(FIXTURE_ENTITY_ID);

    let tokenRequests = 0;
    let apiPostRequests = 0;
    let queryRequests = 0;
    let cachedToken: OAuth2CachedToken | null = null;
    const tokenCache: OAuth2TokenCache = {
      get: () => cachedToken,
      set: (t) => {
        cachedToken = t;
      },
      clear: () => {
        cachedToken = null;
      },
    };
    const capturedPaths: string[] = [];

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      const headers = Object.fromEntries(new Headers(init?.headers).entries());

      if (url.toString() === SAGE_INTACCT_OAUTH_TOKEN_URL) {
        tokenRequests += 1;
        expect(headers["content-type"]).toBe("application/json");
        const body = JSON.parse(String(init?.body)) as Record<string, string>;
        expect(body.grant_type).toBe("refresh_token");
        expect(body.client_id).toBe(FIXTURE_SENSITIVE_CANARIES.clientId);
        expect(body.client_secret).toBe(FIXTURE_SENSITIVE_CANARIES.clientSecret);
        expect(body.refresh_token).toBe(FIXTURE_SENSITIVE_CANARIES.refreshToken);

        const accessToken =
          tokenRequests === 1
            ? FIXTURE_SENSITIVE_CANARIES.accessToken
            : FIXTURE_SENSITIVE_CANARIES.rotatedAccessToken;
        return new Response(
          JSON.stringify({ access_token: accessToken, token_type: "Bearer", expires_in: 3600 }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      expect(headers[SAGE_INTACCT_ENTITY_HEADER.toLowerCase()]).toBe(FIXTURE_ENTITY_ID);

      if (
        url.origin === SAGE_INTACCT_ORIGIN &&
        (url.pathname === SAGE_INTACCT_AR_INVOICE_PATH ||
          url.pathname === SAGE_INTACCT_AR_ADJUSTMENT_PATH)
      ) {
        apiPostRequests += 1;
        capturedPaths.push(url.pathname);
        if (apiPostRequests === 1) {
          expect(headers.authorization).toBe(`Bearer ${FIXTURE_SENSITIVE_CANARIES.accessToken}`);
          return new Response(
            JSON.stringify({
              "ia::result": { key: "701", id: "INV-701", referenceNumber: "inv-1001" },
            }),
            { status: 201, headers: { "content-type": "application/json" } },
          );
        }
        if (apiPostRequests === 2) {
          return new Response(JSON.stringify({ error: "unauthorized" }), {
            status: 401,
            headers: { "content-type": "application/json" },
          });
        }
        expect(headers.authorization).toBe(
          `Bearer ${FIXTURE_SENSITIVE_CANARIES.rotatedAccessToken}`,
        );
        return new Response(
          JSON.stringify({
            "ia::result": { key: "702", id: "ADJ-702", referenceNumber: "cm-1001" },
          }),
          { status: 201, headers: { "content-type": "application/json" } },
        );
      }

      if (url.origin === SAGE_INTACCT_ORIGIN && url.pathname === SAGE_INTACCT_QUERY_PATH) {
        queryRequests += 1;
        const body = JSON.parse(String(init?.body)) as { object: string };
        if (body.object === "accounts-receivable/invoice") {
          return new Response(
            JSON.stringify({
              "ia::result": [{ key: "701", id: "INV-701", referenceNumber: "inv-1001" }],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ "ia::result": [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }

      throw new Error(`Unexpected request: ${url.toString()}`);
    };

    const client = createSageIntacctHttpClient({
      clientId: FIXTURE_SENSITIVE_CANARIES.clientId,
      clientSecret: FIXTURE_SENSITIVE_CANARIES.clientSecret,
      refreshToken: FIXTURE_SENSITIVE_CANARIES.refreshToken,
      entityId: FIXTURE_ENTITY_ID,
      fetchImpl,
      tokenCache,
    });
    const adapter = createSageIntacctAdapter({
      client,
      journalSymbol: FIXTURE_JOURNAL_SYMBOL,
      documentMode: "auto",
    });

    const invoiceRecord = buildSageIntacctExportRecord({
      exportKey: "inv-1001",
      lines: [
        { accountCode: "1100", side: "debit", amountMinor: 2505, entityRef: "CUST-10" },
        { accountCode: "4000", side: "credit", amountMinor: 2505, memo: "Plan renewal" },
      ],
    });
    const first = await adapter.exportEntry(invoiceRecord);
    expect(first).toEqual({
      kind: "exported",
      providerKind: SAGE_INTACCT_PROVIDER_KIND,
      externalRef: "701",
      exportKey: "inv-1001",
    });
    expect(capturedPaths[0]).toBe(SAGE_INTACCT_AR_INVOICE_PATH);

    const creditRecord = buildSageIntacctExportRecord({
      exportKey: "cm-1001",
      entryKind: "refund",
      lines: [
        { accountCode: "4000", side: "debit", amountMinor: 1000, memo: "Refund" },
        { accountCode: "1100", side: "credit", amountMinor: 1000, entityRef: "CUST-10" },
      ],
    });
    const unauthorized = await adapter.exportEntry(creditRecord);
    expect(unauthorized.kind).toBe("refused");
    if (unauthorized.kind === "refused") {
      expect(unauthorized.reason).toBe("authentication_failed");
    }
    expect(cachedToken).toBeNull();
    expect(tokenRequests).toBe(1);
    expect(capturedPaths[1]).toBe(SAGE_INTACCT_AR_ADJUSTMENT_PATH);

    const recovered = await adapter.exportEntry(creditRecord);
    expect(recovered).toEqual({
      kind: "exported",
      providerKind: SAGE_INTACCT_PROVIDER_KIND,
      externalRef: "702",
      exportKey: "cm-1001",
    });
    expect(tokenRequests).toBe(2);

    const readback = await adapter.readEntryByKey!("inv-1001");
    expect(readback).toEqual({
      kind: "found",
      providerKind: SAGE_INTACCT_PROVIDER_KIND,
      externalRef: "701",
      exportKey: "inv-1001",
    });
    expect(queryRequests).toBe(2);
  });

  it("rejects planted defects (negative controls: secret_leak and zero_io_refusal_failed)", async () => {
    const canary = FIXTURE_SENSITIVE_CANARIES.marker;
    const leakyHarness = (): AccountingScenarioHarness => {
      const base = makeSageIntacctHarness({ kind: "success", value: { key: "si_001" } });
      const leakyAdapter: AccountingLedgerExportPort = {
        capabilities: base.adapter.capabilities,
        async exportEntry(record, signal): Promise<AccountingExportResult> {
          const res = await base.adapter.exportEntry(record, signal);
          if (res.kind === "exported") {
            return { ...res, externalRef: `${res.externalRef}:${canary}` };
          }
          return res;
        },
        ...(base.adapter.readEntryByKey ? { readEntryByKey: base.adapter.readEntryByKey } : {}),
      };
      return {
        adapter: leakyAdapter,
        record: base.record,
        readIoCount: base.readIoCount,
        ...(base.readFaultLog ? { readFaultLog: base.readFaultLog } : {}),
      };
    };

    await expect(
      runAccountingAdapterConformance([
        {
          id: "sage-intacct-leaky-defect",
          sensitiveValues: [canary],
          happyExport: leakyHarness,
        },
      ]),
    ).rejects.toThrow(/ACCOUNTING_CONFORMANCE:secret_leak/);

    const skippingPreflightHarness = (): AccountingScenarioHarness => {
      const fake = createScriptedAccountingFake<SageIntacctFakeCalls>();
      fake.enqueue("exportEntry", { kind: "success", value: { key: "si_002" } });
      const brokenAdapter: AccountingLedgerExportPort = {
        capabilities: sageIntacctDefaultCapabilities,
        async exportEntry(record): Promise<AccountingExportResult> {
          const created = await fake.invoke("exportEntry");
          return {
            kind: "exported",
            providerKind: SAGE_INTACCT_PROVIDER_KIND,
            externalRef: created.key,
            exportKey: record.exportKey,
          };
        },
        async readEntryByKey(exportKey): Promise<AccountingReadbackResult> {
          return { kind: "absent", providerKind: SAGE_INTACCT_PROVIDER_KIND, exportKey };
        },
      };
      return {
        adapter: brokenAdapter,
        record: buildSageIntacctExportRecord(),
        readIoCount: () => fake.calls.length,
        readFaultLog: () => fake.calls,
      };
    };

    await expect(
      runAccountingAdapterConformance([
        {
          id: "sage-intacct-preflight-skip-defect",
          happyExport: skippingPreflightHarness,
        },
      ]),
    ).rejects.toThrow(/ACCOUNTING_CONFORMANCE:zero_io_refusal_failed/);

    expect(
      validateAccountingExportRecord(buildSageIntacctExportRecord(), sageIntacctDefaultCapabilities),
    ).toBeNull();
  });
});
