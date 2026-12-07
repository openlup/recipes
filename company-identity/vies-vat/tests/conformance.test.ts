import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { COMPANY_IDENTITY_CONTRACT_VERSION } from "@openlup/core/company-identity";
import { validateRecipeManifest } from "@openlup/platform/recipe-guardrails";
import {
  VIES_CHECK_VAT_URL,
  VIES_PROVIDER_KIND,
  createViesHttpClient,
  createViesVatCompanyIdentityAdapter,
  normalizeEuVatIdentifier,
  projectViesVatStaticCapabilities,
} from "../server/index.js";
import {
  FIXED_CLOCK_ISO,
  FIXED_CLOCK_MS,
  VIES_DE_REQUEST,
  VIES_GR_REQUEST,
  VIES_HAPPY_PL_RESPONSE,
  VIES_NOT_FOUND_RESPONSE,
  VIES_PARTIAL_DE_RESPONSE,
  VIES_PL_REQUEST,
  VIES_TEST_CANARIES,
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
  for (const canary of [VIES_TEST_CANARIES.marker, VIES_TEST_CANARIES.requesterVat]) {
    expect(serialized).not.toContain(canary);
    expect(serialized).not.toContain(encodeURIComponent(canary));
  }
}

describe("recipes/company-identity/vies-vat — Stage 1 & Stage 2 contract + security invariants", () => {
  it("validates recipe.json against JSON Schema, exact disk inventory, and staticCapabilities parity", () => {
    const manifest = JSON.parse(readFileSync(path.join(RECIPE_DIR, "recipe.json"), "utf8")) as Record<string, unknown>;

    expect(validateRecipeManifest(manifest)).toEqual({ ok: true, errors: [] });
    expect((manifest.summary as string).length).toBeLessThanOrEqual(240);

    // Negative control: invalid egress origin + unknown non-x-* top-level key fails schema validation.
    const invalidResult = validateRecipeManifest({
      ...manifest,
      egressOrigins: ["http://ec.europa.eu"],
      unknownTopLevelKey: true,
    });
    expect(invalidResult.ok).toBe(false);
    expect(invalidResult.errors.length).toBeGreaterThanOrEqual(2);

    expect(manifest.staticCapabilities).toEqual(projectViesVatStaticCapabilities());

    const files = manifest.files as { allFiles: string[] };
    expect(files.allFiles).toHaveLength(8);
    for (const relPath of files.allFiles) {
      expect(existsSync(path.join(RECIPE_DIR, relPath)), `missing declared recipe file: ${relPath}`).toBe(true);
    }
    expect(files.allFiles).toEqual(listRecipeFilesOnDisk(RECIPE_DIR));
  });

  it("normalizes EU VAT identifiers (including GR -> EL) and enforces zero-I/O refusals", async () => {
    expect(normalizeEuVatIdentifier("PL", "PL 525-234-40-78")).toEqual({
      isoCountryCode: "PL",
      viesCountryCode: "PL",
      vatNumber: "5252344078",
    });
    expect(normalizeEuVatIdentifier("GR", "EL 094014201")).toEqual({
      isoCountryCode: "GR",
      viesCountryCode: "EL",
      vatNumber: "094014201",
    });
    expect(normalizeEuVatIdentifier("US", "123456789")).toBeNull();
    expect(normalizeEuVatIdentifier("PL", "   ")).toBeNull();

    const fetchSpy = vi.fn(async () => {
      throw new Error("must not call fetch");
    });
    const adapter = createViesVatCompanyIdentityAdapter({
      client: createViesHttpClient({ fetchImpl: fetchSpy, clock: () => FIXED_CLOCK_MS }),
      clock: () => FIXED_CLOCK_MS,
    });

    const nonEu = await adapter.lookupCompanyIdentity({
      country: "US",
      identifierKind: "vat",
      identifierValue: "US123456789",
      purpose: "checkout_invoice",
    });
    expect(nonEu).toMatchObject({
      contractVersion: COMPANY_IDENTITY_CONTRACT_VERSION,
      status: "unsupported_country",
      verificationLevel: "invalid",
      company: null,
    });

    const badKind = await adapter.lookupCompanyIdentity({
      country: "PL",
      identifierKind: "regon",
      identifierValue: "012100784",
      purpose: "checkout_invoice",
    });
    expect(badKind).toMatchObject({
      status: "invalid",
      verificationLevel: "invalid",
      company: null,
    });

    const emptyVat = await adapter.lookupCompanyIdentity({
      country: "PL",
      identifierKind: "vat",
      identifierValue: "---",
      purpose: "checkout_invoice",
    });
    expect(emptyVat).toMatchObject({
      status: "invalid",
      verificationLevel: "invalid",
      company: null,
    });

    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("handles found, partial, not_found, GR->EL translation, MS_UNAVAILABLE, and 429 cooldown without canary leaks", async () => {
    let nowMs = FIXED_CLOCK_MS;
    const calls: Array<{ url: string; init: RequestInit | undefined; body: unknown }> = [];
    const responses: Response[] = [
      new Response(JSON.stringify(VIES_HAPPY_PL_RESPONSE), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
      new Response(JSON.stringify(VIES_PARTIAL_DE_RESPONSE), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
      new Response(
        JSON.stringify({
          isValid: true,
          userError: "VALID",
          name: "ATHENS DEMO SA",
          address: "SYNTAGMA SQ 1\n10563 ATHENS",
          countryCode: "EL",
          vatNumber: "094014201",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
      new Response(JSON.stringify(VIES_NOT_FOUND_RESPONSE), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
      new Response(
        JSON.stringify({
          isValid: false,
          userError: "MS_UNAVAILABLE",
          name: VIES_TEST_CANARIES.marker,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
      new Response(
        JSON.stringify({
          error: `rate limited ${VIES_TEST_CANARIES.marker} ${VIES_TEST_CANARIES.requesterVat}`,
        }),
        { status: 429, headers: { "retry-after": "25" } },
      ),
    ];

    const adapter = createViesVatCompanyIdentityAdapter({
      client: createViesHttpClient({
        clock: () => nowMs,
        fetchImpl: async (url, init) => {
          calls.push({
            url: String(url),
            init,
            body: init?.body ? JSON.parse(String(init.body)) : undefined,
          });
          return responses.shift()!;
        },
      }),
      requesterMemberStateCode: "PL",
      requesterNumber: VIES_TEST_CANARIES.requesterVat,
      clock: () => nowMs,
    });

    // 1. Found (PL)
    const found = await adapter.lookupCompanyIdentity(VIES_PL_REQUEST);
    expect(calls[0]!.url).toBe(VIES_CHECK_VAT_URL);
    expect(calls[0]!.init?.redirect).toBe("error");
    expect(calls[0]!.body).toMatchObject({ countryCode: "PL", vatNumber: "5252344078" });
    expect(found).toMatchObject({
      contractVersion: COMPANY_IDENTITY_CONTRACT_VERSION,
      status: "found",
      verificationLevel: "registry_verified",
      company: {
        country: "PL",
        identifierKind: "vat",
        identifierValue: "PL5252344078",
        legalName: "OPENLUP DEMO SPOLKA Z O.O.",
        registeredAddress: {
          line1: "UL. MARSZALKOWSKA 1",
          postalCode: "00-001",
          city: "WARSZAWA",
          country: "PL",
        },
        vatStatus: "active",
      },
      warnings: [],
    });
    expect(found.sources[0]).toMatchObject({
      providerKind: VIES_PROVIDER_KIND,
      status: "found",
      observedAt: FIXED_CLOCK_ISO,
    });
    expect(found.sources[0]!.evidenceHash).toMatch(/^[0-9a-f]{64}$/u);
    assertNoCanaryLeak(found);

    // 2. Partial (DE with "---" name/address)
    const partial = await adapter.lookupCompanyIdentity(VIES_DE_REQUEST);
    expect(partial).toMatchObject({
      status: "partial",
      verificationLevel: "provider_verified",
      company: {
        country: "DE",
        identifierValue: "DE123456789",
        legalName: null,
        registeredAddress: null,
        vatStatus: "active",
      },
      warnings: ["partial_company_identity"],
    });
    assertNoCanaryLeak(partial);

    // 3. Greece GR -> EL wire translation
    const gr = await adapter.lookupCompanyIdentity(VIES_GR_REQUEST);
    expect(calls[2]!.body).toMatchObject({ countryCode: "EL", vatNumber: "094014201" });
    expect(gr.status).toBe("found");
    expect(gr.company?.country).toBe("GR");
    assertNoCanaryLeak(gr);

    // 4. Not found
    const notFound = await adapter.lookupCompanyIdentity(VIES_PL_REQUEST);
    expect(notFound).toMatchObject({
      status: "not_found",
      verificationLevel: "invalid",
      company: null,
      warnings: ["not_found"],
    });

    // 5. Member state unavailable
    const msDown = await adapter.lookupCompanyIdentity(VIES_PL_REQUEST);
    expect(msDown).toMatchObject({
      status: "provider_unavailable",
      verificationLevel: "invalid",
      company: null,
    });
    assertNoCanaryLeak(msDown);

    // 6. 429 rate limit activates cooldown; subsequent call refuses at 0 additional HTTP calls.
    const limited = await adapter.lookupCompanyIdentity(VIES_PL_REQUEST);
    expect(limited.status).toBe("provider_unavailable");
    assertNoCanaryLeak(limited);
    expect(calls).toHaveLength(6);

    const cooled = await adapter.lookupCompanyIdentity(VIES_PL_REQUEST);
    expect(cooled.status).toBe("provider_unavailable");
    expect(calls).toHaveLength(6);
    nowMs += 26_000;
  });
});
