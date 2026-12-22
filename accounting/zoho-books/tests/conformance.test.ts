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
  ZOHO_BOOKS_DATA_CENTERS,
  ZOHO_BOOKS_PROVIDER_KIND,
  ZohoBooksClientError,
  assertSafeZohoOrganizationId,
  createZohoBooksAdapter,
  createZohoBooksHttpClient,
  minorUnitsToMajorDecimalString,
  projectZohoBooksStaticCapabilities,
  resolveZohoTokenUrl,
  zohoBooksDefaultCapabilities,
} from "../server/index.js";
import {
  buildZohoBooksExportRecord,
  FIXTURE_ORG_ID,
  FIXTURE_SENSITIVE_CANARIES,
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

type ZohoFakeCalls = {
  exportEntry: { readonly id: string };
  readEntry: { readonly id: string } | null;
};

function makeZohoBooksHarness(
  outcome: ScriptedAccountingOutcome<{ readonly id: string }>,
  opts?: {
    readonly readback?: ScriptedAccountingOutcome<{ readonly id: string } | null>;
    readonly record?: AccountingExportRecord;
    readonly httpCounter?: { count: number };
  },
): AccountingScenarioHarness {
  const fake = createScriptedAccountingFake<ZohoFakeCalls>();
  if (opts?.readback) {
    fake.enqueue("readEntry", opts.readback);
  } else {
    fake.enqueue("exportEntry", outcome);
  }
  const record = opts?.record ?? buildZohoBooksExportRecord();

  const fetchImpl: typeof fetch = async (input, init) => {
    if (opts?.httpCounter) opts.httpCounter.count += 1;
    const url = new URL(String(input));
    expect(init?.redirect).toBe("error");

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
      expect(url.searchParams.get("organization_id")).toBe(FIXTURE_ORG_ID);
      try {
        const res = await fake.invoke("exportEntry");
        return new Response(
          JSON.stringify({
            code: 0,
            message: "The journal has been created.",
            journal: { journal_id: res.id, reference_number: record.exportKey },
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
            return new Response(JSON.stringify({ code: 429, message: "Rate limit exceeded" }), {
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
            return new Response(JSON.stringify({ code: 500, message: "Upstream error" }), {
              status: err.status ?? 500,
              headers: { "content-type": "application/json" },
            });
          }
        }
        throw err;
      }
    }

    if (
      url.origin === ZOHO_BOOKS_DATA_CENTERS.us.apiOrigin &&
      url.pathname === "/books/v3/journals" &&
      init?.method === "GET"
    ) {
      expect(url.searchParams.get("organization_id")).toBe(FIXTURE_ORG_ID);
      const found = await fake.invoke("readEntry");
      return new Response(
        JSON.stringify({
          code: 0,
          journals: found
            ? [{ journal_id: found.id, reference_number: record.exportKey }]
            : [],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }

    throw new Error(`Unexpected URL in Zoho Books conformance test: ${url.toString()}`);
  };

  const client = createZohoBooksHttpClient({
    organizationId: FIXTURE_ORG_ID,
    clientId: FIXTURE_SENSITIVE_CANARIES.clientId,
    clientSecret: FIXTURE_SENSITIVE_CANARIES.clientSecret,
    refreshToken: FIXTURE_SENSITIVE_CANARIES.refreshToken,
    fetchImpl,
  });

  const adapter = createZohoBooksAdapter({ client });
  return {
    adapter,
    record,
    readIoCount: () => fake.calls.length,
    readFaultLog: () => fake.calls,
  };
}

describe("recipes/accounting/zoho-books — Stage 1 manifest, cold-import & money math", () => {
  it("validates recipe.json against recipe.schema.json and matches staticCapabilities + disk allFiles", () => {
    const manifest = JSON.parse(readFileSync(resolve(RECIPE_ROOT, "recipe.json"), "utf8"));

    expect(validateRecipeManifest(manifest)).toEqual({ ok: true, errors: [] });
    expect(validateRecipeManifest({ ...manifest, extraKey: true }).ok).toBe(false);
    expect(manifest.status).toBe("verified");
    expect(manifest.providerKind).toBe(ZOHO_BOOKS_PROVIDER_KIND);
    expect(manifest.staticCapabilities).toEqual(projectZohoBooksStaticCapabilities());

    const diskFiles = collectRelativeFiles(RECIPE_ROOT, RECIPE_ROOT);
    const manifestFiles = [...(manifest.files.allFiles as string[])];
    expect(manifestFiles).toEqual([...manifestFiles].sort());
    expect(manifestFiles).toEqual(diskFiles);
  });

  it("keeps barrel import cold and inert with zero I/O", () => {
    expect(zohoBooksDefaultCapabilities.providerKind).toBe(ZOHO_BOOKS_PROVIDER_KIND);
    expect(zohoBooksDefaultCapabilities.supportedCurrencies).toEqual([]);
    expect(zohoBooksDefaultCapabilities.supportsReadback).toBe(true);
    expect(zohoBooksDefaultCapabilities.supportsIdempotencyKey).toBe(true);
    expect(zohoBooksDefaultCapabilities.requiresCredentials).toBe(true);
  });

  it("converts exact integer minor units to major decimal strings using Intl currency exponents and BigInt", () => {
    expect(minorUnitsToMajorDecimalString(2505, "USD")).toBe("25.05");
    expect(minorUnitsToMajorDecimalString(5, "EUR")).toBe("0.05");
    expect(minorUnitsToMajorDecimalString(1500, "JPY")).toBe("1500");
    expect(minorUnitsToMajorDecimalString(1500, "BHD")).toBe("1.500");
    expect(minorUnitsToMajorDecimalString(9007199254740991, "USD")).toBe("90071992547409.91");
  });
});

describe("recipes/accounting/zoho-books — Stage 2 conformance, OAuth2, data center pinning & negative controls", () => {
  it("passes runAccountingAdapterConformance([subject], { mode: 'full' }) with sensitive canary checks", async () => {
    const subject: AccountingAdapterTestSubject = {
      id: "zoho-books",
      sensitiveValues: Object.values(FIXTURE_SENSITIVE_CANARIES),
      happyExport: () => makeZohoBooksHarness({ kind: "success", value: { id: "zb_je_001" } }),
      certification: {
        http5xx: () => makeZohoBooksHarness({ kind: "http-failure", status: 503 }),
        httpAuthFailure: () => makeZohoBooksHarness({ kind: "http-failure", status: 401 }),
        httpConflict409: () => makeZohoBooksHarness({ kind: "http-failure", status: 409 }),
        rateLimited429: () =>
          makeZohoBooksHarness({ kind: "rate-limited-429", retryAfterSeconds: 60 }),
        timeout: () => makeZohoBooksHarness({ kind: "timeout" }),
        readbackFound: () =>
          makeZohoBooksHarness(
            { kind: "success", value: { id: "unused" } },
            { readback: { kind: "success", value: { id: "zb_je_001" } } },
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
    const harness = makeZohoBooksHarness(
      { kind: "success", value: { id: "unused" } },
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

  it("enforces organizationId validation, EU data center pinning, Zoho-oauthtoken auth, 401 invalidation, invoice/creditnote routing, and reference_number readback", async () => {
    expect(() => assertSafeZohoOrganizationId("../etc")).toThrow(ZohoBooksClientError);
    expect(() => assertSafeZohoOrganizationId("abc")).toThrow(ZohoBooksClientError);
    expect(() => assertSafeZohoOrganizationId("")).toThrow(ZohoBooksClientError);
    expect(assertSafeZohoOrganizationId(FIXTURE_ORG_ID)).toBe(FIXTURE_ORG_ID);

    let tokenRequests = 0;
    let apiPostRequests = 0;
    let apiGetRequests = 0;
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

      if (url.toString() === resolveZohoTokenUrl("eu")) {
        tokenRequests += 1;
        expect(headers["content-type"]).toBe("application/x-www-form-urlencoded");
        const params = new URLSearchParams(String(init?.body));
        expect(params.get("grant_type")).toBe("refresh_token");
        expect(params.get("client_id")).toBe(FIXTURE_SENSITIVE_CANARIES.clientId);
        expect(params.get("client_secret")).toBe(FIXTURE_SENSITIVE_CANARIES.clientSecret);
        expect(params.get("refresh_token")).toBe(FIXTURE_SENSITIVE_CANARIES.refreshToken);

        const accessToken =
          tokenRequests === 1
            ? FIXTURE_SENSITIVE_CANARIES.accessToken
            : FIXTURE_SENSITIVE_CANARIES.rotatedAccessToken;
        return new Response(
          JSON.stringify({ access_token: accessToken, token_type: "Bearer", expires_in: 3600 }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      expect(url.origin).toBe(ZOHO_BOOKS_DATA_CENTERS.eu.apiOrigin);
      expect(url.searchParams.get("organization_id")).toBe(FIXTURE_ORG_ID);

      if (init?.method === "POST") {
        apiPostRequests += 1;
        capturedPaths.push(url.pathname);
        if (apiPostRequests === 1) {
          expect(headers.authorization).toBe(
            `Zoho-oauthtoken ${FIXTURE_SENSITIVE_CANARIES.accessToken}`,
          );
          return new Response(
            JSON.stringify({
              code: 0,
              invoice: { invoice_id: "5001", reference_number: "inv-1001" },
            }),
            { status: 201, headers: { "content-type": "application/json" } },
          );
        }
        if (apiPostRequests === 2) {
          return new Response(JSON.stringify({ code: 57, message: "Unauthorized" }), {
            status: 401,
            headers: { "content-type": "application/json" },
          });
        }
        expect(headers.authorization).toBe(
          `Zoho-oauthtoken ${FIXTURE_SENSITIVE_CANARIES.rotatedAccessToken}`,
        );
        return new Response(
          JSON.stringify({
            code: 0,
            creditnote: { creditnote_id: "5002", reference_number: "cn-1001" },
          }),
          { status: 201, headers: { "content-type": "application/json" } },
        );
      }

      if (init?.method === "GET") {
        apiGetRequests += 1;
        expect(url.searchParams.get("reference_number")).toBe("inv-1001");
        if (url.pathname === "/books/v3/invoices") {
          return new Response(
            JSON.stringify({
              code: 0,
              invoices: [{ invoice_id: "5001", reference_number: "inv-1001" }],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ code: 0, journals: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }

      throw new Error(`Unexpected request: ${url.toString()}`);
    };

    const client = createZohoBooksHttpClient({
      organizationId: FIXTURE_ORG_ID,
      clientId: FIXTURE_SENSITIVE_CANARIES.clientId,
      clientSecret: FIXTURE_SENSITIVE_CANARIES.clientSecret,
      refreshToken: FIXTURE_SENSITIVE_CANARIES.refreshToken,
      dataCenter: "eu",
      fetchImpl,
      tokenCache,
    });
    const adapter = createZohoBooksAdapter({
      client,
      documentMode: "auto",
    });

    const invoiceRecord = buildZohoBooksExportRecord({
      exportKey: "inv-1001",
      lines: [
        { accountCode: "1100", side: "debit", amountMinor: 2505, entityRef: "9001" },
        { accountCode: "4000", side: "credit", amountMinor: 2505, memo: "Subscription" },
      ],
    });
    const first = await adapter.exportEntry(invoiceRecord);
    expect(first).toEqual({
      kind: "exported",
      providerKind: ZOHO_BOOKS_PROVIDER_KIND,
      externalRef: "5001",
      exportKey: "inv-1001",
    });
    expect(capturedPaths[0]).toBe("/books/v3/invoices");

    const creditNoteRecord = buildZohoBooksExportRecord({
      exportKey: "cn-1001",
      entryKind: "refund",
      lines: [
        { accountCode: "4000", side: "debit", amountMinor: 1000, memo: "Refund" },
        { accountCode: "1100", side: "credit", amountMinor: 1000, entityRef: "9001" },
      ],
    });
    const unauthorized = await adapter.exportEntry(creditNoteRecord);
    expect(unauthorized.kind).toBe("refused");
    if (unauthorized.kind === "refused") {
      expect(unauthorized.reason).toBe("authentication_failed");
    }
    expect(cachedToken).toBeNull();
    expect(tokenRequests).toBe(1);
    expect(capturedPaths[1]).toBe("/books/v3/creditnotes");

    const recovered = await adapter.exportEntry(creditNoteRecord);
    expect(recovered).toEqual({
      kind: "exported",
      providerKind: ZOHO_BOOKS_PROVIDER_KIND,
      externalRef: "5002",
      exportKey: "cn-1001",
    });
    expect(tokenRequests).toBe(2);

    const readback = await adapter.readEntryByKey!("inv-1001");
    expect(readback).toEqual({
      kind: "found",
      providerKind: ZOHO_BOOKS_PROVIDER_KIND,
      externalRef: "5001",
      exportKey: "inv-1001",
    });
    expect(apiGetRequests).toBe(2);
  });

  it("rejects planted defects (negative controls: secret_leak and zero_io_refusal_failed)", async () => {
    const canary = FIXTURE_SENSITIVE_CANARIES.marker;
    const leakyHarness = (): AccountingScenarioHarness => {
      const base = makeZohoBooksHarness({ kind: "success", value: { id: "zb_001" } });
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
          id: "zoho-books-leaky-defect",
          sensitiveValues: [canary],
          happyExport: leakyHarness,
        },
      ]),
    ).rejects.toThrow(/ACCOUNTING_CONFORMANCE:secret_leak/);

    const skippingPreflightHarness = (): AccountingScenarioHarness => {
      const fake = createScriptedAccountingFake<ZohoFakeCalls>();
      fake.enqueue("exportEntry", { kind: "success", value: { id: "zb_002" } });
      const brokenAdapter: AccountingLedgerExportPort = {
        capabilities: zohoBooksDefaultCapabilities,
        async exportEntry(record): Promise<AccountingExportResult> {
          const created = await fake.invoke("exportEntry");
          return {
            kind: "exported",
            providerKind: ZOHO_BOOKS_PROVIDER_KIND,
            externalRef: created.id,
            exportKey: record.exportKey,
          };
        },
        async readEntryByKey(exportKey): Promise<AccountingReadbackResult> {
          return { kind: "absent", providerKind: ZOHO_BOOKS_PROVIDER_KIND, exportKey };
        },
      };
      return {
        adapter: brokenAdapter,
        record: buildZohoBooksExportRecord(),
        readIoCount: () => fake.calls.length,
        readFaultLog: () => fake.calls,
      };
    };

    await expect(
      runAccountingAdapterConformance([
        {
          id: "zoho-books-preflight-skip-defect",
          happyExport: skippingPreflightHarness,
        },
      ]),
    ).rejects.toThrow(/ACCOUNTING_CONFORMANCE:zero_io_refusal_failed/);

    expect(
      validateAccountingExportRecord(buildZohoBooksExportRecord(), zohoBooksDefaultCapabilities),
    ).toBeNull();
  });
});
