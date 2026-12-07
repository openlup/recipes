import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { runInvoiceAdapterConformance } from "@openlup/platform/invoicing";
import { validateRecipeManifest } from "@openlup/platform/recipe-guardrails";
import {
  createFakturowniaHttpClient,
  createFakturowniaInvoiceProvider,
  minorToDecimalString,
  projectFakturowniaStaticCapabilities,
  resolveFakturowniaOrigin,
} from "../server/index.js";
import {
  FAKTUROWNIA_TEST_CANARIES,
  FIXED_CLOCK_MS,
  ISSUE_IDENTITY_HAPPY,
  SAMPLE_INVOICE_FACTS,
  VOID_IDENTITY,
  createFakturowniaConformanceSubject,
  createFakturowniaHarness,
} from "./fixtures.js";

const RECIPE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function listRecipeFilesOnDisk(dir: string, prefix = ""): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      results.push(...listRecipeFilesOnDisk(path.join(dir, entry.name), rel));
    } else {
      results.push(rel);
    }
  }
  return results.sort();
}

function assertNoCanaryLeak(surface: unknown): void {
  const serialized = JSON.stringify(surface);
  for (const canary of [
    FAKTUROWNIA_TEST_CANARIES.marker,
    FAKTUROWNIA_TEST_CANARIES.apiToken,
    FAKTUROWNIA_TEST_CANARIES.buyerEmail,
    FAKTUROWNIA_TEST_CANARIES.buyerTaxId,
  ]) {
    expect(serialized).not.toContain(canary);
    expect(serialized).not.toContain(encodeURIComponent(canary));
  }
}

describe("recipes/invoicing/fakturownia — Stage 1 & Stage 2 conformance + security invariants", () => {
  it("passes the official @openlup/platform/invoicing conformance runner", async () => {
    const result = await runInvoiceAdapterConformance([createFakturowniaConformanceSubject()]);
    expect(result.subjects).toHaveLength(1);
    const subject = result.subjects[0]!;
    expect(subject.providerRef).toBe("fakturownia");
    expect(subject.cases).toContain("issue:issued:recovery");
    expect(subject.cases).toContain("correction:issued:recovery");
    expect(subject.cases).toContain("read:found");
    expect(subject.cases).toContain("read:absent");
    expect(subject.cases).toContain("read:unknown");
    expect(subject.cases).toContain("void:unsupported");
    assertNoCanaryLeak(result);
  });

  it("validates recipe.json against JSON Schema, exact disk inventory, and staticCapabilities parity", () => {
    const manifest = JSON.parse(readFileSync(path.join(RECIPE_DIR, "recipe.json"), "utf8")) as Record<string, unknown>;

    expect(validateRecipeManifest(manifest)).toEqual({ ok: true, errors: [] });
    expect((manifest.summary as string).length).toBeLessThanOrEqual(240);

    // Negative control: invalid egress origin + unknown non-x-* top-level key fails schema validation.
    const invalidResult = validateRecipeManifest({
      ...manifest,
      egressOrigins: ["http://insecure.fakturownia.pl"],
      unknownTopLevelKey: true,
    });
    expect(invalidResult.ok).toBe(false);
    expect(invalidResult.errors.length).toBeGreaterThanOrEqual(2);

    expect(manifest.staticCapabilities).toEqual(projectFakturowniaStaticCapabilities());

    const files = manifest.files as { allFiles: string[] };
    expect(files.allFiles).toHaveLength(8);
    for (const relPath of files.allFiles) {
      expect(existsSync(path.join(RECIPE_DIR, relPath)), `missing declared recipe file: ${relPath}`).toBe(true);
    }
    expect(files.allFiles).toEqual(listRecipeFilesOnDisk(RECIPE_DIR));
  });

  it("enforces zero-I/O void refusal, subdomain pinning, Retry-After cooldown, and decimal formatting", async () => {
    expect(resolveFakturowniaOrigin("My-Shop")).toBe("https://my-shop.fakturownia.pl");
    expect(() => resolveFakturowniaOrigin("evil.com#")).toThrow(/FAKTUROWNIA_INVALID_SUBDOMAIN/);
    expect(minorToDecimalString(12300, "PLN")).toBe("123.00");
    expect(minorToDecimalString(-2300, "PLN")).toBe("-23.00");
    expect(minorToDecimalString(1000, "JPY")).toBe("1000");

    const fetchSpy = vi.fn(async () => {
      throw new Error("must not call fetch");
    });
    const zeroIoProvider = createFakturowniaInvoiceProvider({
      client: createFakturowniaHttpClient({
        accountSubdomain: FAKTUROWNIA_TEST_CANARIES.accountSubdomain,
        apiToken: "",
        fetchImpl: fetchSpy,
        clock: () => FIXED_CLOCK_MS,
      }),
      clock: () => FIXED_CLOCK_MS,
    });

    // Remote void always refuses before any I/O.
    const voidRes = await zeroIoProvider.void(VOID_IDENTITY);
    expect(voidRes).toEqual({
      kind: "unsupported",
      code: "unsupported",
      retryable: false,
      effectMayHaveSucceeded: false,
    });
    expect(fetchSpy).not.toHaveBeenCalled();

    // Missing token refuses before HTTP dispatch.
    const missingTokenRes = await zeroIoProvider.issue({
      identity: ISSUE_IDENTITY_HAPPY,
      facts: SAMPLE_INVOICE_FACTS,
      recoveryLookupRequired: false,
    });
    expect(missingTokenRes).toEqual({
      kind: "refused",
      identity: ISSUE_IDENTITY_HAPPY,
      code: "blocked",
      retryable: false,
      effectMayHaveSucceeded: false,
    });
    expect(fetchSpy).not.toHaveBeenCalled();

    // 429 activates Retry-After cooldown; subsequent write refuses at 0 additional HTTP calls.
    let nowMs = FIXED_CLOCK_MS;
    let calls = 0;
    const cooldownProvider = createFakturowniaInvoiceProvider({
      client: createFakturowniaHttpClient({
        accountSubdomain: FAKTUROWNIA_TEST_CANARIES.accountSubdomain,
        apiToken: FAKTUROWNIA_TEST_CANARIES.apiToken,
        clock: () => nowMs,
        fetchImpl: async (_url, init) => {
          expect(init?.redirect).toBe("error");
          calls += 1;
          return new Response(JSON.stringify({ message: "rate limited" }), {
            status: 429,
            headers: { "retry-after": "15" },
          });
        },
      }),
      clock: () => nowMs,
    });
    const first = await cooldownProvider.issue({
      identity: ISSUE_IDENTITY_HAPPY,
      facts: SAMPLE_INVOICE_FACTS,
      recoveryLookupRequired: false,
    });
    expect(first).toMatchObject({ kind: "unknown", code: "unknown", effectMayHaveSucceeded: true });
    expect(calls).toBe(1);

    const second = await cooldownProvider.issue({
      identity: ISSUE_IDENTITY_HAPPY,
      facts: SAMPLE_INVOICE_FACTS,
      recoveryLookupRequired: false,
    });
    expect(second).toMatchObject({
      kind: "refused",
      code: "retryable",
      retryable: true,
      effectMayHaveSucceeded: false,
    });
    expect(calls).toBe(1);
    nowMs += 16_000;
  });

  it("rejects planted-defect negative controls in runInvoiceAdapterConformance", async () => {
    const base = createFakturowniaConformanceSubject();

    // Negative control #1: A void() that returns anything other than unsupported fails conformance.
    const brokenVoid = {
      ...base,
      provider: {
        ...base.provider,
        async void() {
          return {
            kind: "refused",
            identity: VOID_IDENTITY,
            code: "blocked",
            retryable: false,
            effectMayHaveSucceeded: false,
          } as unknown as Awaited<ReturnType<typeof base.provider.void>>;
        },
      },
    };
    await expect(runInvoiceAdapterConformance([brokenVoid])).rejects.toThrow(
      /INVOICE_CONFORMANCE:document_result_kind/,
    );

    // Negative control #2: Leaking a sensitive canary inside proof fails conformance.
    const leakyHarness = createFakturowniaHarness();
    const leakySubject = {
      ...base,
      provider: {
        ...leakyHarness.provider,
        async issue(input: Parameters<typeof base.provider.issue>[0]) {
          const res = await leakyHarness.provider.issue(input);
          if (res.kind === "issued") {
            return {
              ...res,
              proof: {
                ...res.proof,
                evidenceRef: `leak:${FAKTUROWNIA_TEST_CANARIES.apiToken}`,
              },
            };
          }
          return res;
        },
      },
      readWriteCount: leakyHarness.readWriteCount,
    };
    await expect(runInvoiceAdapterConformance([leakySubject])).rejects.toThrow(
      /INVOICE_CONFORMANCE:sensitive_result/,
    );
  });
});
