import { constants, createVerify } from "node:crypto";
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
  NETSUITE_JWT_ASSERTION_TYPE,
  NETSUITE_PROVIDER_KIND,
  NETSUITE_RECORD_BASE_PATH,
  NETSUITE_SUITEQL_PATH,
  NETSUITE_TOKEN_PATH,
  NetSuiteClientError,
  assertSafeNetSuiteAccountId,
  createNetSuiteAdapter,
  createNetSuiteHttpClient,
  createNetSuiteJwtAssertion,
  escapeSuiteQlLiteral,
  minorUnitsToMajorDecimalString,
  netSuiteDefaultCapabilities,
  projectNetSuiteStaticCapabilities,
  resolvePinnedNetSuiteOrigin,
} from "../server/index.ts";
import {
  buildNetSuiteExportRecord,
  FIXTURE_ACCOUNT_ID,
  FIXTURE_PRIVATE_KEY_PEM,
  FIXTURE_PUBLIC_KEY_PEM,
  FIXTURE_SENSITIVE_CANARIES,
  FIXTURE_SUBSIDIARY_ID,
} from "./fixtures.ts";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const RECIPE_ROOT = resolve(THIS_DIR, "..");
const FIXTURE_ORIGIN = resolvePinnedNetSuiteOrigin(FIXTURE_ACCOUNT_ID);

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

function decodeBase64UrlJson(segment: string): Record<string, unknown> {
  const normalized = segment.replace(/-/gu, "+").replace(/_/gu, "/");
  const padLen = (4 - (normalized.length % 4)) % 4;
  return JSON.parse(Buffer.from(normalized + "=".repeat(padLen), "base64").toString("utf8"));
}

function verifyJwtSignature(
  jwt: string,
  alg: "RS256" | "PS256",
  publicKeyPem: string,
): { header: Record<string, unknown>; payload: Record<string, unknown>; valid: boolean } {
  const parts = jwt.split(".");
  expect(parts).toHaveLength(3);
  const [h, p, s] = parts as [string, string, string];
  const signingInput = `${h}.${p}`;
  const sigBuf = Buffer.from(
    s.replace(/-/gu, "+").replace(/_/gu, "/") + "=".repeat((4 - (s.length % 4)) % 4),
    "base64",
  );
  const verifier = createVerify("RSA-SHA256");
  verifier.update(signingInput);
  verifier.end();
  const valid =
    alg === "PS256"
      ? verifier.verify(
          {
            key: publicKeyPem,
            padding: constants.RSA_PKCS1_PSS_PADDING,
            saltLength: constants.RSA_PSS_SALTLEN_DIGEST,
          },
          sigBuf,
        )
      : verifier.verify(publicKeyPem, sigBuf);
  return {
    header: decodeBase64UrlJson(h),
    payload: decodeBase64UrlJson(p),
    valid,
  };
}

type NetSuiteFakeCalls = {
  exportEntry: { readonly id: string };
  readEntry: { readonly id: string } | null;
};

function makeNetSuiteHarness(
  outcome: ScriptedAccountingOutcome<{ readonly id: string }>,
  opts?: {
    readonly readback?: ScriptedAccountingOutcome<{ readonly id: string } | null>;
    readonly record?: AccountingExportRecord;
    readonly httpCounter?: { count: number };
  },
): AccountingScenarioHarness {
  const fake = createScriptedAccountingFake<NetSuiteFakeCalls>();
  if (opts?.readback) {
    fake.enqueue("readEntry", opts.readback);
  } else {
    fake.enqueue("exportEntry", outcome);
  }
  const record = opts?.record ?? buildNetSuiteExportRecord();

  const fetchImpl: typeof fetch = async (input, init) => {
    if (opts?.httpCounter) opts.httpCounter.count += 1;
    const url = new URL(String(input));
    expect(init?.redirect).toBe("error");

    if (url.origin === FIXTURE_ORIGIN && url.pathname === NETSUITE_TOKEN_PATH) {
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
      url.origin === FIXTURE_ORIGIN &&
      url.pathname.startsWith(`${NETSUITE_RECORD_BASE_PATH}/`)
    ) {
      try {
        const res = await fake.invoke("exportEntry");
        return new Response(JSON.stringify({ id: res.id }), {
          status: 200,
          headers: {
            "content-type": "application/json",
            location: `${FIXTURE_ORIGIN}${NETSUITE_RECORD_BASE_PATH}/journalEntry/${res.id}`,
          },
        });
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
            return new Response(JSON.stringify({ title: "Concurrency limit exceeded" }), {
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
            return new Response(JSON.stringify({ title: "Upstream error" }), {
              status: err.status ?? 500,
              headers: { "content-type": "application/json" },
            });
          }
        }
        throw err;
      }
    }

    if (url.origin === FIXTURE_ORIGIN && url.pathname === NETSUITE_SUITEQL_PATH) {
      const found = await fake.invoke("readEntry");
      return new Response(
        JSON.stringify({
          items: found
            ? [{ id: found.id, externalid: record.exportKey, type: "Journal" }]
            : [],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }

    throw new Error(`Unexpected URL in NetSuite conformance test: ${url.toString()}`);
  };

  const client = createNetSuiteHttpClient({
    accountId: FIXTURE_ACCOUNT_ID,
    consumerKey: FIXTURE_SENSITIVE_CANARIES.consumerKey,
    certificateId: FIXTURE_SENSITIVE_CANARIES.certificateId,
    privateKeyPem: FIXTURE_PRIVATE_KEY_PEM,
    fetchImpl,
  });

  const adapter = createNetSuiteAdapter({
    client,
    subsidiaryId: FIXTURE_SUBSIDIARY_ID,
  });

  return {
    adapter,
    record,
    readIoCount: () => fake.calls.length,
    readFaultLog: () => fake.calls,
  };
}

describe("recipes/accounting/netsuite — Stage 1 manifest, cold-import & money math", () => {
  it("validates recipe.json against recipe.schema.json and matches staticCapabilities + disk allFiles", () => {
    const manifest = JSON.parse(readFileSync(resolve(RECIPE_ROOT, "recipe.json"), "utf8"));

    expect(validateRecipeManifest(manifest)).toEqual({ ok: true, errors: [] });
    expect(validateRecipeManifest({ ...manifest, extraKey: true }).ok).toBe(false);
    expect(manifest.status).toBe("verified");
    expect(manifest.providerKind).toBe(NETSUITE_PROVIDER_KIND);
    expect(manifest.staticCapabilities).toEqual(projectNetSuiteStaticCapabilities());

    const diskFiles = collectRelativeFiles(RECIPE_ROOT, RECIPE_ROOT);
    const manifestFiles = [...(manifest.files.allFiles as string[])];
    expect(manifestFiles).toEqual([...manifestFiles].sort());
    expect(manifestFiles).toEqual(diskFiles);
  });

  it("keeps barrel import cold and inert with zero I/O", () => {
    expect(netSuiteDefaultCapabilities.providerKind).toBe(NETSUITE_PROVIDER_KIND);
    expect(netSuiteDefaultCapabilities.supportedCurrencies).toEqual([]);
    expect(netSuiteDefaultCapabilities.supportsReadback).toBe(true);
    expect(netSuiteDefaultCapabilities.supportsIdempotencyKey).toBe(true);
    expect(netSuiteDefaultCapabilities.requiresCredentials).toBe(true);
  });

  it("converts exact integer minor units to major decimal strings using Intl currency exponents and BigInt", () => {
    expect(minorUnitsToMajorDecimalString(2505, "USD")).toBe("25.05");
    expect(minorUnitsToMajorDecimalString(5, "EUR")).toBe("0.05");
    expect(minorUnitsToMajorDecimalString(1500, "JPY")).toBe("1500");
    expect(minorUnitsToMajorDecimalString(1500, "BHD")).toBe("1.500");
    expect(minorUnitsToMajorDecimalString(9007199254740991, "USD")).toBe("90071992547409.91");
  });

  it("signs valid PS256 and RS256 OAuth2 M2M JWT assertions with node:crypto", () => {
    const tokenUrl = `${FIXTURE_ORIGIN}${NETSUITE_TOKEN_PATH}`;
    for (const alg of ["PS256", "RS256"] as const) {
      const jwt = createNetSuiteJwtAssertion({
        consumerKey: FIXTURE_SENSITIVE_CANARIES.consumerKey,
        certificateId: FIXTURE_SENSITIVE_CANARIES.certificateId,
        privateKeyPem: FIXTURE_PRIVATE_KEY_PEM,
        tokenUrl,
        scope: "rest_webservices",
        signingAlgorithm: alg,
        nowMs: 1_700_000_000_000,
      });
      const verified = verifyJwtSignature(jwt, alg, FIXTURE_PUBLIC_KEY_PEM);
      expect(verified.valid).toBe(true);
      expect(verified.header).toEqual({
        alg,
        typ: "JWT",
        kid: FIXTURE_SENSITIVE_CANARIES.certificateId,
      });
      expect(verified.payload).toEqual({
        iss: FIXTURE_SENSITIVE_CANARIES.consumerKey,
        scope: ["rest_webservices"],
        aud: tokenUrl,
        iat: 1_700_000_000,
        exp: 1_700_003_600,
      });
    }
  });
});

describe("recipes/accounting/netsuite — Stage 2 conformance, M2M JWT, SuiteQL & negative controls", () => {
  it("passes runAccountingAdapterConformance([subject], { mode: 'full' }) with sensitive canary checks", async () => {
    const subject: AccountingAdapterTestSubject = {
      id: "netsuite",
      sensitiveValues: Object.values(FIXTURE_SENSITIVE_CANARIES),
      happyExport: () => makeNetSuiteHarness({ kind: "success", value: { id: "ns_je_001" } }),
      certification: {
        http5xx: () => makeNetSuiteHarness({ kind: "http-failure", status: 503 }),
        httpAuthFailure: () => makeNetSuiteHarness({ kind: "http-failure", status: 401 }),
        httpConflict409: () => makeNetSuiteHarness({ kind: "http-failure", status: 409 }),
        rateLimited429: () =>
          makeNetSuiteHarness({ kind: "rate-limited-429", retryAfterSeconds: 30 }),
        timeout: () => makeNetSuiteHarness({ kind: "timeout" }),
        readbackFound: () =>
          makeNetSuiteHarness(
            { kind: "success", value: { id: "unused" } },
            { readback: { kind: "success", value: { id: "ns_je_001" } } },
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

  it("performs zero HTTP requests (including OAuth2 M2M token fetches) on preflight refusals", async () => {
    const httpCounter = { count: 0 };
    const harness = makeNetSuiteHarness(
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

  it("enforces accountId pinning, M2M JWT exchange, 401 cache invalidation, 204 Location parsing, document modes, and SuiteQL escaping", async () => {
    expect(() => assertSafeNetSuiteAccountId("../etc")).toThrow(NetSuiteClientError);
    expect(() => assertSafeNetSuiteAccountId("1234567_SB1")).toThrow(NetSuiteClientError);
    expect(() => assertSafeNetSuiteAccountId("a.b.c")).toThrow(NetSuiteClientError);
    expect(() => assertSafeNetSuiteAccountId("")).toThrow(NetSuiteClientError);
    expect(assertSafeNetSuiteAccountId(FIXTURE_ACCOUNT_ID)).toBe(FIXTURE_ACCOUNT_ID);
    expect(escapeSuiteQlLiteral("ord'1001")).toBe("ord''1001");

    let tokenRequests = 0;
    let putRequests = 0;
    let suiteQlRequests = 0;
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
    const capturedBodies: unknown[] = [];

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      const headers = Object.fromEntries(new Headers(init?.headers).entries());

      if (url.origin === FIXTURE_ORIGIN && url.pathname === NETSUITE_TOKEN_PATH) {
        tokenRequests += 1;
        const params = new URLSearchParams(String(init?.body));
        expect(params.get("grant_type")).toBe("client_credentials");
        expect(params.get("client_assertion_type")).toBe(NETSUITE_JWT_ASSERTION_TYPE);
        const assertion = params.get("client_assertion") ?? "";
        const verified = verifyJwtSignature(assertion, "PS256", FIXTURE_PUBLIC_KEY_PEM);
        expect(verified.valid).toBe(true);

        const accessToken =
          tokenRequests === 1
            ? FIXTURE_SENSITIVE_CANARIES.accessToken
            : FIXTURE_SENSITIVE_CANARIES.rotatedAccessToken;
        return new Response(
          JSON.stringify({ access_token: accessToken, token_type: "Bearer", expires_in: 3600 }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      if (
        url.origin === FIXTURE_ORIGIN &&
        url.pathname.startsWith(`${NETSUITE_RECORD_BASE_PATH}/`)
      ) {
        putRequests += 1;
        expect(init?.method).toBe("PUT");
        capturedPaths.push(url.pathname);
        capturedBodies.push(JSON.parse(String(init?.body)));

        if (putRequests === 1) {
          expect(headers.authorization).toBe(`Bearer ${FIXTURE_SENSITIVE_CANARIES.accessToken}`);
          // Simulate NetSuite 204 No Content with Location header carrying internal ID
          return new Response(null, {
            status: 204,
            headers: {
              location: `${FIXTURE_ORIGIN}${NETSUITE_RECORD_BASE_PATH}/invoice/8801`,
            },
          });
        }
        if (putRequests === 2) {
          return new Response(JSON.stringify({ title: "Invalid login attempt" }), {
            status: 401,
            headers: { "content-type": "application/json" },
          });
        }
        expect(headers.authorization).toBe(
          `Bearer ${FIXTURE_SENSITIVE_CANARIES.rotatedAccessToken}`,
        );
        return new Response(JSON.stringify({ id: "8802" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }

      if (url.origin === FIXTURE_ORIGIN && url.pathname === NETSUITE_SUITEQL_PATH) {
        suiteQlRequests += 1;
        expect(headers.prefer).toBe("transient");
        const body = JSON.parse(String(init?.body)) as { q: string };
        expect(body.q).toBe(
          "SELECT id, externalId, type FROM transaction WHERE externalId = 'ord''1001'",
        );
        return new Response(
          JSON.stringify({
            items: [{ id: "8803", externalid: "ord'1001", type: "CustInvc" }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      throw new Error(`Unexpected request: ${url.toString()}`);
    };

    const client = createNetSuiteHttpClient({
      accountId: FIXTURE_ACCOUNT_ID,
      consumerKey: FIXTURE_SENSITIVE_CANARIES.consumerKey,
      certificateId: FIXTURE_SENSITIVE_CANARIES.certificateId,
      privateKeyPem: FIXTURE_PRIVATE_KEY_PEM,
      fetchImpl,
      tokenCache,
      clock: () => 1_700_000_000_000,
    });
    const adapter = createNetSuiteAdapter({
      client,
      subsidiaryId: FIXTURE_SUBSIDIARY_ID,
      documentMode: "auto",
    });

    // 1. Sale with entityRef -> invoice upsert via PUT .../invoice/eid:... returning 204 + Location
    const invoiceRecord = buildNetSuiteExportRecord({
      exportKey: "inv-1001",
      lines: [
        { accountCode: "1100", side: "debit", amountMinor: 2505, entityRef: "cust-42" },
        { accountCode: "4000", side: "credit", amountMinor: 2505, memo: "Subscription" },
      ],
    });
    const first = await adapter.exportEntry(invoiceRecord);
    expect(first).toEqual({
      kind: "exported",
      providerKind: NETSUITE_PROVIDER_KIND,
      externalRef: "8801",
      exportKey: "inv-1001",
    });
    expect(capturedPaths[0]).toBe(`${NETSUITE_RECORD_BASE_PATH}/invoice/eid:inv-1001`);

    // 2. Refund with entityRef -> creditMemo; receives 401 -> invalidates cache
    const creditMemoRecord = buildNetSuiteExportRecord({
      exportKey: "cm-1001",
      entryKind: "refund",
      lines: [
        { accountCode: "4000", side: "debit", amountMinor: 1000, memo: "Refund" },
        { accountCode: "1100", side: "credit", amountMinor: 1000, entityRef: "cust-42" },
      ],
    });
    const unauthorized = await adapter.exportEntry(creditMemoRecord);
    expect(unauthorized.kind).toBe("refused");
    if (unauthorized.kind === "refused") {
      expect(unauthorized.reason).toBe("authentication_failed");
    }
    expect(cachedToken).toBeNull();
    expect(tokenRequests).toBe(1);
    expect(capturedPaths[1]).toBe(`${NETSUITE_RECORD_BASE_PATH}/creditMemo/eid:cm-1001`);

    // 3. Retry re-mints M2M JWT and succeeds
    const recovered = await adapter.exportEntry(creditMemoRecord);
    expect(recovered).toEqual({
      kind: "exported",
      providerKind: NETSUITE_PROVIDER_KIND,
      externalRef: "8802",
      exportKey: "cm-1001",
    });
    expect(tokenRequests).toBe(2);

    // 4. SuiteQL readback escapes single quotes safely
    const readback = await adapter.readEntryByKey!("ord'1001");
    expect(readback).toEqual({
      kind: "found",
      providerKind: NETSUITE_PROVIDER_KIND,
      externalRef: "8803",
      exportKey: "ord'1001",
    });
    expect(suiteQlRequests).toBe(1);
  });

  it("rejects planted defects (negative controls: secret_leak and zero_io_refusal_failed)", async () => {
    const canary = FIXTURE_SENSITIVE_CANARIES.marker;
    const leakyHarness = (): AccountingScenarioHarness => {
      const base = makeNetSuiteHarness({ kind: "success", value: { id: "ns_001" } });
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
          id: "netsuite-leaky-defect",
          sensitiveValues: [canary],
          happyExport: leakyHarness,
        },
      ]),
    ).rejects.toThrow(/ACCOUNTING_CONFORMANCE:secret_leak/);

    const skippingPreflightHarness = (): AccountingScenarioHarness => {
      const fake = createScriptedAccountingFake<NetSuiteFakeCalls>();
      fake.enqueue("exportEntry", { kind: "success", value: { id: "ns_002" } });
      const brokenAdapter: AccountingLedgerExportPort = {
        capabilities: netSuiteDefaultCapabilities,
        async exportEntry(record): Promise<AccountingExportResult> {
          const created = await fake.invoke("exportEntry");
          return {
            kind: "exported",
            providerKind: NETSUITE_PROVIDER_KIND,
            externalRef: created.id,
            exportKey: record.exportKey,
          };
        },
        async readEntryByKey(exportKey): Promise<AccountingReadbackResult> {
          return { kind: "absent", providerKind: NETSUITE_PROVIDER_KIND, exportKey };
        },
      };
      return {
        adapter: brokenAdapter,
        record: buildNetSuiteExportRecord(),
        readIoCount: () => fake.calls.length,
        readFaultLog: () => fake.calls,
      };
    };

    await expect(
      runAccountingAdapterConformance([
        {
          id: "netsuite-preflight-skip-defect",
          happyExport: skippingPreflightHarness,
        },
      ]),
    ).rejects.toThrow(/ACCOUNTING_CONFORMANCE:zero_io_refusal_failed/);

    expect(
      validateAccountingExportRecord(buildNetSuiteExportRecord(), netSuiteDefaultCapabilities),
    ).toBeNull();
  });
});
