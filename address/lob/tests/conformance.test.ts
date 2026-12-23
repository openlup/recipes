import { readdirSync, readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { AddressValidationInput, AddressValidationPort } from "@openlup/platform/shipping";
import {
  runAddressValidationPortConformance,
  type AddressValidationPortTestSubject,
  type AddressValidationScenarioHarness,
} from "@openlup/platform/shipping/testing";
import { validateRecipeManifest } from "@openlup/platform/recipe-guardrails";
import {
  LOB_API_ORIGIN,
  LOB_PROVIDER_KIND,
  LOB_STATIC_CAPABILITIES,
  LOB_US_VERIFICATIONS_PATH,
  LobClientError,
  assertValidLobApiKey,
  createLobAddressValidationAdapter,
  createLobHttpClient,
  mapLobDeliverability,
  normalizeLobUsVerification,
  projectLobStaticCapabilities,
  type LobFetchLike,
} from "../server/index.ts";
import {
  FIXTURE_DELIVERABLE_INPUT,
  FIXTURE_DELIVERABLE_RESPONSE,
  FIXTURE_LOB_API_KEY,
  FIXTURE_MISSING_UNIT_RESPONSE,
  FIXTURE_PII_RECIPIENT,
  FIXTURE_UNDELIVERABLE_INPUT,
  FIXTURE_UNDELIVERABLE_RESPONSE,
} from "./fixtures.ts";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const RECIPE_ROOT = resolve(THIS_DIR, "..");

function collectRelativeFiles(dir: string, root: string): string[] {
  const entries = readdirSync(dir, { withFileTypes: true });
  const out: string[] = [];
  for (const entry of entries) {
    const full = resolve(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectRelativeFiles(full, root));
    } else if (entry.isFile()) {
      out.push(relative(root, full).replace(/\\/gu, "/"));
    }
  }
  return out.sort();
}

function makeLobHarness(
  input: AddressValidationInput,
  responseFactory: () => Response,
): AddressValidationScenarioHarness {
  let ioCount = 0;
  const expectedAuth = `Basic ${Buffer.from(`${FIXTURE_LOB_API_KEY}:`, "utf8").toString("base64")}`;

  const fetchImpl: LobFetchLike = async (urlInput, init) => {
    ioCount += 1;
    const url = new URL(String(urlInput));
    expect(url.origin).toBe(LOB_API_ORIGIN);
    expect(url.pathname).toBe(LOB_US_VERIFICATIONS_PATH);
    expect(init?.method).toBe("POST");
    expect(init?.redirect).toBe("error");
    const headers = new Headers(init?.headers);
    expect(headers.get("authorization")).toBe(expectedAuth);
    expect(headers.get("content-type")).toBe("application/json");
    return responseFactory();
  };

  const adapter = createLobAddressValidationAdapter({
    apiKey: FIXTURE_LOB_API_KEY,
    fetchImpl,
  });

  return {
    adapter,
    input,
    readIoCount: () => ioCount,
  };
}

describe("address/lob — Stages 1 & 2 conformance", () => {
  it("Stage 1: cold-import and construction perform zero I/O and reject invalid API keys", () => {
    let fetchCalls = 0;
    const spyFetch: LobFetchLike = async () => {
      fetchCalls += 1;
      throw new Error("Unexpected network call");
    };

    const client = createLobHttpClient({
      apiKey: FIXTURE_LOB_API_KEY,
      fetchImpl: spyFetch,
    });
    const adapter = createLobAddressValidationAdapter({ client });

    expect(fetchCalls).toBe(0);
    expect(adapter.providerKind).toBe(LOB_PROVIDER_KIND);
    expect(adapter.capabilities).toEqual(LOB_STATIC_CAPABILITIES);

    expect(() => assertValidLobApiKey("")).toThrow(LobClientError);
    expect(() => assertValidLobApiKey("   ")).toThrow(LobClientError);
    expect(() => assertValidLobApiKey("bad\nkey")).toThrow(LobClientError);
    expect(fetchCalls).toBe(0);
  });

  it("Stage 2: passes official runAddressValidationPortConformance with raw + URL-encoded canaries", async () => {
    const basicAuthToken = Buffer.from(`${FIXTURE_LOB_API_KEY}:`, "utf8").toString("base64");
    const subject: AddressValidationPortTestSubject = {
      id: "address-lob-v1",
      sensitiveValues: [
        FIXTURE_LOB_API_KEY,
        encodeURIComponent(FIXTURE_LOB_API_KEY),
        basicAuthToken,
        FIXTURE_PII_RECIPIENT,
        encodeURIComponent(FIXTURE_PII_RECIPIENT),
      ],
      deliverable: () =>
        makeLobHarness(
          FIXTURE_DELIVERABLE_INPUT,
          () =>
            new Response(JSON.stringify(FIXTURE_DELIVERABLE_RESPONSE), {
              status: 200,
              headers: { "content-type": "application/json" },
            }),
        ),
      undeliverable: () =>
        makeLobHarness(
          FIXTURE_UNDELIVERABLE_INPUT,
          () =>
            new Response(JSON.stringify(FIXTURE_UNDELIVERABLE_RESPONSE), {
              status: 200,
              headers: { "content-type": "application/json" },
            }),
        ),
      unsupportedCountryInput: () => ({
        ...FIXTURE_DELIVERABLE_INPUT,
        countryCode: "CA",
      }),
    };

    const evidence = await runAddressValidationPortConformance(subject);
    expect(evidence.subjectId).toBe("address-lob-v1");
    expect(evidence.providerKind).toBe("lob");
    expect(evidence.capabilities).toEqual(LOB_STATIC_CAPABILITIES);
    expect(evidence.ledger.some((e) => e.role === "happy" && e.ioDelta === 1)).toBe(true);
    expect(evidence.ledger.some((e) => e.role === "undeliverable" && e.ioDelta === 1)).toBe(true);
    expect(
      evidence.ledger.filter((e) => e.role === "zero-io-refusal").every((e) => e.ioDelta === 0),
    ).toBe(true);
  });

  it("maps every Lob deliverability verdict, ZIP+4, residential flag, DPV codes, and warnings", () => {
    expect(mapLobDeliverability("deliverable")).toEqual({ deliverability: "deliverable" });
    expect(mapLobDeliverability("deliverable_unnecessary_unit")).toMatchObject({
      deliverability: "deliverable",
    });
    expect(mapLobDeliverability("deliverable_unnecessary_unit").suggestion).toBeTruthy();
    expect(mapLobDeliverability("deliverable_missing_unit")).toMatchObject({
      deliverability: "deliverable_missing_secondary",
    });
    expect(mapLobDeliverability("deliverable_incorrect_unit")).toMatchObject({
      deliverability: "deliverable_incorrect_secondary",
    });
    expect(mapLobDeliverability("undeliverable")).toMatchObject({
      deliverability: "undeliverable",
    });
    expect(mapLobDeliverability("unexpected_value")).toMatchObject({
      deliverability: "unverified",
    });

    const commercial = normalizeLobUsVerification(
      FIXTURE_DELIVERABLE_RESPONSE,
      FIXTURE_DELIVERABLE_INPUT,
    );
    expect(commercial.deliverability).toBe("deliverable");
    expect(commercial.normalized).toEqual({
      line1: "185 BERRY ST STE 6100",
      city: "SAN FRANCISCO",
      subdivision: "CA",
      postalCode: "94107",
      postalCodeExtension: "1741",
      countryCode: "US",
      residential: false,
    });
    expect(commercial.dpvCodes).toEqual(["AA", "BB", "DPV:Y"]);

    const missingUnit = normalizeLobUsVerification(
      FIXTURE_MISSING_UNIT_RESPONSE,
      FIXTURE_DELIVERABLE_INPUT,
    );
    expect(missingUnit.deliverability).toBe("deliverable_missing_secondary");
    expect(missingUnit.normalized.residential).toBe(true);
    expect(missingUnit.warnings?.length).toBeGreaterThan(0);

    const vacant = normalizeLobUsVerification(
      FIXTURE_UNDELIVERABLE_RESPONSE,
      FIXTURE_UNDELIVERABLE_INPUT,
    );
    expect(vacant.deliverability).toBe("undeliverable");
    expect(vacant.normalized.residential).toBeNull();
    expect(vacant.warnings?.some((w) => w.includes("vacant"))).toBe(true);
  });

  it("enforces Retry-After cooldown on 429 and never leaks secrets on 401/500", async () => {
    let nowMs = 1_700_000_000_000;
    let fetchCount = 0;

    const rateLimitedAdapter = createLobAddressValidationAdapter({
      apiKey: FIXTURE_LOB_API_KEY,
      clock: () => nowMs,
      fetchImpl: async () => {
        fetchCount += 1;
        if (fetchCount === 1) {
          return new Response(
            JSON.stringify({ error: { message: `rate limit ${FIXTURE_LOB_API_KEY}` } }),
            {
              status: 429,
              headers: { "retry-after": "20", "content-type": "application/json" },
            },
          );
        }
        return new Response(JSON.stringify(FIXTURE_DELIVERABLE_RESPONSE), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });

    const first = await rateLimitedAdapter.validateAddress(FIXTURE_DELIVERABLE_INPUT);
    expect(first).toMatchObject({ ok: false, reason: "rate_limited", retryable: true });
    expect(JSON.stringify(first)).not.toContain(FIXTURE_LOB_API_KEY);
    expect(fetchCount).toBe(1);

    // During cooldown window: zero I/O
    nowMs += 5_000;
    const cooling = await rateLimitedAdapter.validateAddress(FIXTURE_DELIVERABLE_INPUT);
    expect(cooling).toMatchObject({ ok: false, reason: "rate_limited", retryable: true });
    expect(fetchCount).toBe(1);

    // After cooldown expires: proceeds
    nowMs += 20_000;
    const recovered = await rateLimitedAdapter.validateAddress(FIXTURE_DELIVERABLE_INPUT);
    expect(recovered.ok).toBe(true);
    expect(fetchCount).toBe(2);

    // Auth failure (401) maps to configuration_error without leaking API key
    const authFailAdapter = createLobAddressValidationAdapter({
      apiKey: FIXTURE_LOB_API_KEY,
      fetchImpl: async () =>
        new Response(`unauthorized ${FIXTURE_LOB_API_KEY} ${encodeURIComponent(FIXTURE_LOB_API_KEY)}`, {
          status: 401,
        }),
    });
    const authOut = await authFailAdapter.validateAddress(FIXTURE_DELIVERABLE_INPUT);
    expect(authOut).toMatchObject({
      ok: false,
      reason: "configuration_error",
      retryable: false,
    });
    const serialized = JSON.stringify(authOut);
    expect(serialized).not.toContain(FIXTURE_LOB_API_KEY);
    expect(serialized).not.toContain(encodeURIComponent(FIXTURE_LOB_API_KEY));
  });

  it("recipe.json matches Manifest v1.1 schema, staticCapabilities, and rejects unknown non-x-* keys", () => {
    const manifest = JSON.parse(readFileSync(resolve(RECIPE_ROOT, "recipe.json"), "utf8")) as {
      schemaVersion: number;
      id: string;
      domain: string;
      providerKind: string;
      status: string;
      openlupPlatformRange: string;
      testedAgainstPlatformVersion: string;
      sdkPolicy: string;
      egressOrigins: string[];
      webhookAuth: string;
      staticCapabilities: unknown;
      liveQualification: { status: string; checklist: string };
      files: { allFiles: string[] };
    };

    expect(validateRecipeManifest(manifest)).toEqual({ ok: true, errors: [] });
    // Negative control: unknown non-x-* top-level manifest key must be rejected
    expect(validateRecipeManifest({ ...manifest, unknownTopLevelKey: true }).ok).toBe(false);
    // Extension x-* key is allowed
    expect(validateRecipeManifest({ ...manifest, "x-custom-meta": "ok" }).ok).toBe(true);

    expect(manifest.id).toBe("address/lob");
    expect(manifest.domain).toBe("address");
    expect(manifest.providerKind).toBe("lob");
    expect(manifest.status).toBe("exemplar");
    expect(manifest.openlupPlatformRange).toBe("^1.17.0");
    expect(manifest.testedAgainstPlatformVersion).toBe("1.17.0");
    expect(manifest.sdkPolicy).toBe("zero-dep-fetch");
    expect(manifest.egressOrigins).toEqual([LOB_API_ORIGIN]);
    expect(manifest.webhookAuth).toBe("none");
    expect(manifest.staticCapabilities).toEqual(projectLobStaticCapabilities());

    const diskFiles = collectRelativeFiles(RECIPE_ROOT, RECIPE_ROOT);
    expect(manifest.files.allFiles).toEqual(diskFiles);
    expect([...manifest.files.allFiles].sort()).toEqual(manifest.files.allFiles);
  });

  it("Negative control 1: dropping subdivision fails conformance", async () => {
    const defectiveAdapter: AddressValidationPort = {
      providerKind: LOB_PROVIDER_KIND,
      capabilities: LOB_STATIC_CAPABILITIES,
      async validateAddress(input) {
        return {
          ok: true,
          deliverability: "deliverable",
          normalized: {
            line1: input.line1,
            city: input.city ?? "SAN FRANCISCO",
            // Planted defect: omits subdivision even when input supplied "CA"
            postalCode: input.postalCode ?? "94107",
            countryCode: "US",
          },
        };
      },
    };

    await expect(
      runAddressValidationPortConformance({
        id: "planted-dropped-subdivision",
        deliverable: () => ({
          adapter: defectiveAdapter,
          input: FIXTURE_DELIVERABLE_INPUT,
          readIoCount: () => 1,
        }),
        undeliverable: () => ({
          adapter: defectiveAdapter,
          input: FIXTURE_UNDELIVERABLE_INPUT,
          readIoCount: () => 1,
        }),
      }),
    ).rejects.toThrow(/ADDRESS_VALIDATION_CONFORMANCE:subdivision_not_preserved/u);
  });

  it("Negative control 2: unsupported country performing I/O fails conformance", async () => {
    let io = 0;
    const leakyIoAdapter: AddressValidationPort = {
      providerKind: LOB_PROVIDER_KIND,
      capabilities: LOB_STATIC_CAPABILITIES,
      async validateAddress(input) {
        if (input.line1.trim().length === 0 || !/^[A-Z]{2}$/u.test(input.countryCode.trim().toUpperCase())) {
          return {
            ok: false,
            reason: "invalid_input",
            retryable: false,
            message: "Invalid input.",
          };
        }
        io += 1; // Planted defect: performs I/O before checking supportedCountries
        if (input.countryCode.trim().toUpperCase() !== "US") {
          return {
            ok: false,
            reason: "unsupported_country",
            retryable: false,
            message: "Unsupported country.",
          };
        }
        if (input.line1.includes("NONEXISTENT")) {
          return {
            ok: true,
            deliverability: "undeliverable",
            normalized: {
              line1: input.line1,
              city: "AUSTIN",
              subdivision: "TX",
              postalCode: "78701",
              countryCode: "US",
            },
          };
        }
        return {
          ok: true,
          deliverability: "deliverable",
          normalized: {
            line1: "185 BERRY ST STE 6100",
            city: "SAN FRANCISCO",
            subdivision: "CA",
            postalCode: "94107",
            countryCode: "US",
          },
        };
      },
    };

    await expect(
      runAddressValidationPortConformance({
        id: "planted-unsupported-country-io",
        deliverable: () => ({
          adapter: leakyIoAdapter,
          input: FIXTURE_DELIVERABLE_INPUT,
          readIoCount: () => io,
        }),
        undeliverable: () => ({
          adapter: leakyIoAdapter,
          input: FIXTURE_UNDELIVERABLE_INPUT,
          readIoCount: () => io,
        }),
      }),
    ).rejects.toThrow(/ADDRESS_VALIDATION_CONFORMANCE:refusal_performed_io/u);
  });

  it("Negative control 3: secret canary leak in error message fails conformance", async () => {
    const leakyAdapter: AddressValidationPort = {
      providerKind: LOB_PROVIDER_KIND,
      capabilities: LOB_STATIC_CAPABILITIES,
      async validateAddress(input) {
        if (input.line1.trim().length === 0) {
          return {
            ok: false,
            reason: "invalid_input",
            retryable: false,
            message: `Rejected using key ${FIXTURE_LOB_API_KEY}`,
          };
        }
        return {
          ok: true,
          deliverability: "deliverable",
          normalized: {
            line1: "185 BERRY ST STE 6100",
            city: "SAN FRANCISCO",
            subdivision: "CA",
            postalCode: "94107",
            countryCode: "US",
          },
        };
      },
    };

    await expect(
      runAddressValidationPortConformance({
        id: "planted-secret-leak",
        sensitiveValues: [FIXTURE_LOB_API_KEY],
        deliverable: () => ({
          adapter: leakyAdapter,
          input: FIXTURE_DELIVERABLE_INPUT,
          readIoCount: () => 0,
        }),
        undeliverable: () => ({
          adapter: leakyAdapter,
          input: FIXTURE_UNDELIVERABLE_INPUT,
          readIoCount: () => 0,
        }),
      }),
    ).rejects.toThrow(/ADDRESS_VALIDATION_CONFORMANCE:secret_leak/u);
  });
});
