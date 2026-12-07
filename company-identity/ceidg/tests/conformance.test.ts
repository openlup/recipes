import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { COMPANY_IDENTITY_CONTRACT_VERSION } from "@openlup/core/company-identity";
import { validateRecipeManifest } from "@openlup/platform/recipe-guardrails";
import {
  CEIDG_API_ORIGIN,
  CEIDG_PROVIDER_KIND,
  MF_WHITELIST_API_ORIGIN,
  createCeidgCompanyIdentityAdapter,
  createCeidgHttpClient,
  isValidPolishNip,
  isValidPolishRegon,
  normalizePolishIdentifier,
  projectCeidgStaticCapabilities,
} from "../server/index.js";
import {
  CEIDG_NIP_REQUEST,
  CEIDG_REGON_REQUEST,
  CEIDG_TEST_CANARIES,
  CEIDG_V2_FOUND_RESPONSE,
  FIXED_CLOCK_ISO,
  FIXED_CLOCK_MS,
  MF_WHITELIST_EMPTY_RESPONSE,
  MF_WHITELIST_FOUND_RESPONSE,
  MF_WHITELIST_PARTIAL_RESPONSE,
  VALID_PL_NIP,
  VALID_PL_REGON,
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
  for (const canary of [CEIDG_TEST_CANARIES.marker, CEIDG_TEST_CANARIES.apiToken]) {
    expect(serialized).not.toContain(canary);
    expect(serialized).not.toContain(encodeURIComponent(canary));
  }
}

describe("recipes/company-identity/ceidg — Stage 1 & Stage 2 contract + security invariants", () => {
  it("validates recipe.json against JSON Schema, exact disk inventory, and staticCapabilities parity", () => {
    const manifest = JSON.parse(readFileSync(path.join(RECIPE_DIR, "recipe.json"), "utf8")) as Record<string, unknown>;

    expect(validateRecipeManifest(manifest)).toEqual({ ok: true, errors: [] });
    expect((manifest.summary as string).length).toBeLessThanOrEqual(240);

    // Negative control: invalid egress origin + unknown non-x-* top-level key fails schema validation.
    const invalidResult = validateRecipeManifest({
      ...manifest,
      egressOrigins: ["http://wl-api.mf.gov.pl"],
      unknownTopLevelKey: true,
    });
    expect(invalidResult.ok).toBe(false);
    expect(invalidResult.errors.length).toBeGreaterThanOrEqual(2);

    expect(manifest.staticCapabilities).toEqual(projectCeidgStaticCapabilities());

    const files = manifest.files as { allFiles: string[] };
    expect(files.allFiles).toHaveLength(8);
    for (const relPath of files.allFiles) {
      expect(existsSync(path.join(RECIPE_DIR, relPath)), `missing declared recipe file: ${relPath}`).toBe(true);
    }
    expect(files.allFiles).toEqual(listRecipeFilesOnDisk(RECIPE_DIR));
  });

  it("validates Polish NIP/REGON checksums and enforces zero-I/O refusals", async () => {
    expect(isValidPolishNip(VALID_PL_NIP)).toBe(true);
    expect(isValidPolishNip("5252344079")).toBe(false);
    expect(isValidPolishRegon(VALID_PL_REGON)).toBe(true);
    expect(isValidPolishRegon("012100785")).toBe(false);

    expect(normalizePolishIdentifier("nip", "PL 525-234-40-78")).toEqual({
      queryKind: "nip",
      normalizedValue: VALID_PL_NIP,
    });
    expect(normalizePolishIdentifier("regon", "012-100-784")).toEqual({
      queryKind: "regon",
      normalizedValue: VALID_PL_REGON,
    });

    const fetchSpy = vi.fn(async () => {
      throw new Error("must not call fetch");
    });
    const adapter = createCeidgCompanyIdentityAdapter({
      client: createCeidgHttpClient({ fetchImpl: fetchSpy, clock: () => FIXED_CLOCK_MS }),
      clock: () => FIXED_CLOCK_MS,
    });

    const nonPl = await adapter.lookupCompanyIdentity({
      country: "DE",
      identifierKind: "nip",
      identifierValue: VALID_PL_NIP,
      purpose: "checkout_invoice",
    });
    expect(nonPl).toMatchObject({
      contractVersion: COMPANY_IDENTITY_CONTRACT_VERSION,
      status: "unsupported_country",
      verificationLevel: "invalid",
      company: null,
    });

    const badNip = await adapter.lookupCompanyIdentity({
      country: "PL",
      identifierKind: "nip",
      identifierValue: "5252344079",
      purpose: "checkout_invoice",
    });
    expect(badNip).toMatchObject({
      status: "invalid",
      verificationLevel: "invalid",
      company: null,
    });

    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("resolves public MF White List NIP/REGON, enriches via optional CEIDG v2 Bearer token, and enforces 429 cooldown without canary leaks", async () => {
    let nowMs = FIXED_CLOCK_MS;
    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];

    // 1. Public MF White List only (no CEIDG token needed).
    const publicAdapter = createCeidgCompanyIdentityAdapter({
      client: createCeidgHttpClient({
        clock: () => nowMs,
        fetchImpl: async (url, init) => {
          calls.push({ url: String(url), init });
          return new Response(JSON.stringify(MF_WHITELIST_FOUND_RESPONSE), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        },
      }),
      clock: () => nowMs,
    });

    const mfFound = await publicAdapter.lookupCompanyIdentity(CEIDG_NIP_REQUEST);
    expect(calls[0]!.url).toBe(
      `${MF_WHITELIST_API_ORIGIN}/api/search/nip/${VALID_PL_NIP}?date=2030-06-15`,
    );
    expect(calls[0]!.init?.redirect).toBe("error");
    expect(mfFound).toMatchObject({
      contractVersion: COMPANY_IDENTITY_CONTRACT_VERSION,
      status: "found",
      verificationLevel: "registry_verified",
      company: {
        country: "PL",
        identifierKind: "nip",
        identifierValue: VALID_PL_NIP,
        legalName: "OPENLUP POLSKA SPOLKA Z O.O.",
        registeredAddress: {
          line1: "UL. PROSTA 20",
          postalCode: "00-850",
          city: "WARSZAWA",
          country: "PL",
        },
        regon: VALID_PL_REGON,
        vatStatus: "active",
      },
    });
    expect(mfFound.sources[0]).toMatchObject({
      providerKind: CEIDG_PROVIDER_KIND,
      status: "found",
      observedAt: FIXED_CLOCK_ISO,
    });
    expect(mfFound.sources[0]!.evidenceHash).toMatch(/^[0-9a-f]{64}$/u);

    // 2. Partial MF White List enriched via CEIDG v2 Bearer token.
    const enrichedCalls: Array<{ url: string; init: RequestInit | undefined }> = [];
    const enrichedAdapter = createCeidgCompanyIdentityAdapter({
      client: createCeidgHttpClient({
        ceidgApiToken: CEIDG_TEST_CANARIES.apiToken,
        clock: () => nowMs,
        fetchImpl: async (url, init) => {
          enrichedCalls.push({ url: String(url), init });
          if (String(url).startsWith(MF_WHITELIST_API_ORIGIN)) {
            return new Response(JSON.stringify(MF_WHITELIST_PARTIAL_RESPONSE), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          }
          expect(String(url)).toBe(`${CEIDG_API_ORIGIN}/api/ceidg/v2/firmy?regon=${VALID_PL_REGON}`);
          expect(new Headers(init?.headers).get("authorization")).toBe(
            `Bearer ${CEIDG_TEST_CANARIES.apiToken}`,
          );
          return new Response(JSON.stringify(CEIDG_V2_FOUND_RESPONSE), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        },
      }),
      clock: () => nowMs,
    });

    const enriched = await enrichedAdapter.lookupCompanyIdentity(CEIDG_REGON_REQUEST);
    expect(enrichedCalls).toHaveLength(2);
    expect(enriched).toMatchObject({
      status: "found",
      verificationLevel: "registry_verified",
      company: {
        legalName: "JAN KOWALSKI USLUGI",
        registeredAddress: {
          line1: "ul. Marszalkowska 10/2",
          postalCode: "00-001",
          city: "Warszawa",
          country: "PL",
        },
        vatStatus: "exempt",
        regon: VALID_PL_REGON,
      },
    });
    assertNoCanaryLeak(enriched);

    // 3. Not found + 429 cooldown enforcement + zero canary leaks on error.
    let faultCalls = 0;
    const faultAdapter = createCeidgCompanyIdentityAdapter({
      client: createCeidgHttpClient({
        ceidgApiToken: CEIDG_TEST_CANARIES.apiToken,
        clock: () => nowMs,
        fetchImpl: async (url) => {
          faultCalls += 1;
          if (faultCalls === 1 && String(url).startsWith(MF_WHITELIST_API_ORIGIN)) {
            return new Response(JSON.stringify(MF_WHITELIST_EMPTY_RESPONSE), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          }
          if (faultCalls === 2) {
            return new Response(JSON.stringify({ firma: [] }), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          }
          return new Response(
            JSON.stringify({
              message: `rate limit ${CEIDG_TEST_CANARIES.apiToken} ${CEIDG_TEST_CANARIES.marker}`,
            }),
            { status: 429, headers: { "retry-after": "30" } },
          );
        },
      }),
      clock: () => nowMs,
    });

    const notFound = await faultAdapter.lookupCompanyIdentity(CEIDG_NIP_REQUEST);
    expect(notFound).toMatchObject({ status: "not_found", company: null });

    const limited = await faultAdapter.lookupCompanyIdentity(CEIDG_NIP_REQUEST);
    expect(limited).toMatchObject({ status: "provider_unavailable", company: null });
    assertNoCanaryLeak(limited);
    expect(faultCalls).toBe(3);

    // Next call during cooldown makes 0 HTTP calls.
    const cooled = await faultAdapter.lookupCompanyIdentity(CEIDG_NIP_REQUEST);
    expect(cooled.status).toBe("provider_unavailable");
    expect(faultCalls).toBe(3);
    nowMs += 31_000;
  });
});
