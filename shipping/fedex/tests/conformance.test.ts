import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import {
  CARRIER_RATE_QUOTE_CONTRACT_VERSION,
  projectCarrierRateStaticCapabilities,
} from "@openlup/platform/shipping";
import { runShippingRateAdapterConformance } from "@openlup/platform/shipping/testing";
import { validateRecipeManifest } from "@openlup/platform/recipe-guardrails";
import {
  FEDEX_OAUTH_TOKEN_URLS,
  FEDEX_RATE_QUOTES_URLS,
  createFedExCarrierRateAdapter,
  createFedExHttpClient,
  decimalAmountToMinor,
  minorToMajorNumber,
  projectFedExStaticCapabilities,
} from "../server/index.js";
import {
  FEDEX_BASE_REQUEST,
  FEDEX_HAPPY_PAYLOAD,
  FEDEX_TEST_CANARIES,
  buildFedExOAuthTokenPayload,
  createFedExFullSubject,
  createFedExScenarioHarness,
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
    FEDEX_TEST_CANARIES.marker,
    FEDEX_TEST_CANARIES.clientId,
    FEDEX_TEST_CANARIES.clientSecret,
    FEDEX_TEST_CANARIES.accessToken,
    FEDEX_TEST_CANARIES.refreshedToken,
  ]) {
    expect(serialized).not.toContain(canary);
    expect(serialized).not.toContain(encodeURIComponent(canary));
    expect(serialized).not.toContain(Buffer.from(canary, "utf8").toString("base64"));
  }
}

describe("recipes/shipping/fedex — Stage 1 & Stage 2 conformance + security invariants", () => {
  it("passes the official @openlup/platform/shipping/testing full-mode conformance suite", async () => {
    const evidence = await runShippingRateAdapterConformance([createFedExFullSubject()], {
      mode: "full",
    });

    expect(evidence.contractVersion).toBe(CARRIER_RATE_QUOTE_CONTRACT_VERSION);
    expect(evidence.mode).toBe("full");
    expect(evidence.qualifications).toHaveLength(1);
    const qual = evidence.qualifications[0]!;
    expect(qual.providerKind).toBe("fedex");
    expect(qual.capabilityDigest).toMatch(/^[0-9a-f]{64}$/u);
    expect(qual.ledger.filter((e) => e.role === "zero-io-refusal").every((e) => e.ioDelta === 0)).toBe(true);
    expect(qual.ledger.filter((e) => e.role === "transport-fault")).toHaveLength(5);
    assertNoCanaryLeak(evidence);
  });

  it("validates recipe.json against JSON Schema, exact disk inventory, and staticCapabilities parity", () => {
    const manifest = JSON.parse(readFileSync(path.join(RECIPE_DIR, "recipe.json"), "utf8")) as Record<string, unknown>;

    expect(validateRecipeManifest(manifest)).toEqual({ ok: true, errors: [] });
    expect((manifest.summary as string).length).toBeLessThanOrEqual(240);

    // Negative control: invalid egress origin + unknown non-x-* key fails schema validation.
    const invalidResult = validateRecipeManifest({
      ...manifest,
      egressOrigins: ["http://insecure.fedex.example.com"],
      unknownTopLevelKey: true,
    });
    expect(invalidResult.ok).toBe(false);
    expect(invalidResult.errors.length).toBeGreaterThanOrEqual(2);

    const projected = projectFedExStaticCapabilities();
    expect(manifest.staticCapabilities).toEqual(projected);
    expect(manifest.staticCapabilities).toEqual(
      projectCarrierRateStaticCapabilities(projected, { redactSupportedCurrencies: true }),
    );

    const files = manifest.files as { allFiles: string[] };
    expect(files.allFiles).toHaveLength(8);
    for (const relPath of files.allFiles) {
      expect(existsSync(path.join(RECIPE_DIR, relPath)), `missing declared recipe file: ${relPath}`).toBe(true);
    }
    expect(files.allFiles).toEqual(listRecipeFilesOnDisk(RECIPE_DIR));
  });

  it("converts FedEx decimal amounts via BigInt + Intl without IEEE-754 float drift", () => {
    expect(decimalAmountToMinor(11.25, "USD")).toBe(1125);
    expect(decimalAmountToMinor("21.45", "USD")).toBe(2145);
    expect(decimalAmountToMinor(0.05, "EUR")).toBe(5);
    expect(decimalAmountToMinor(1000, "JPY")).toBe(1000);
    expect(minorToMajorNumber(2145, "USD")).toBe(21.45);
    expect(minorToMajorNumber(1000, "JPY")).toBe(1000);

    expect(decimalAmountToMinor("12.999", "USD")).toBeNull();
    expect(decimalAmountToMinor(-5, "USD")).toBeNull();
    expect(decimalAmountToMinor("12.99", "XXX")).toBeNull();
  });

  it("enforces OAuth2 client_credentials flow, 401 invalidation, pinned HTTPS egress, service filtering, and zero-I/O address refusal", async () => {
    const fetchSpy = vi.fn(async () => {
      throw new Error("should not be called");
    });

    // Zero-I/O refusal on invalid US postal code.
    const zeroIoAdapter = createFedExCarrierRateAdapter({
      client: createFedExHttpClient({
        clientId: FEDEX_TEST_CANARIES.clientId,
        clientSecret: FEDEX_TEST_CANARIES.clientSecret,
        environment: "production",
        fetchImpl: fetchSpy,
      }),
      accountNumber: FEDEX_TEST_CANARIES.accountNumber,
      supportedCurrencies: ["USD"],
    });
    const invalidAddressRes = await zeroIoAdapter.quoteRates({
      ...FEDEX_BASE_REQUEST,
      destination: { countryCode: "US", postalCode: "NOT-A-ZIP" },
    });
    expect(invalidAddressRes).toMatchObject({
      kind: "refused",
      reason: "invalid_address",
      retryable: false,
      diagnosticCode: "FEDEX_INVALID_DESTINATION_POSTAL_CODE",
    });
    expect(fetchSpy).not.toHaveBeenCalled();

    // Missing credentials refuse without network calls.
    const missingCredsAdapter = createFedExCarrierRateAdapter({
      client: createFedExHttpClient({
        clientId: "",
        clientSecret: "",
        environment: "production",
        fetchImpl: fetchSpy,
      }),
      accountNumber: FEDEX_TEST_CANARIES.accountNumber,
      supportedCurrencies: ["USD"],
    });
    const missingCredsRes = await missingCredsAdapter.quoteRates(FEDEX_BASE_REQUEST);
    expect(missingCredsRes).toMatchObject({
      kind: "refused",
      reason: "authentication_failed",
      retryable: false,
      diagnosticCode: "FEDEX_CREDENTIALS_MISSING",
    });
    expect(fetchSpy).not.toHaveBeenCalled();

    // Full OAuth2 token acquisition -> Rate Quotes -> 401 invalidation -> token refresh.
    let tokenCalls = 0;
    let rateCalls = 0;
    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
    const liveAdapter = createFedExCarrierRateAdapter({
      client: createFedExHttpClient({
        clientId: FEDEX_TEST_CANARIES.clientId,
        clientSecret: FEDEX_TEST_CANARIES.clientSecret,
        environment: "production",
        fetchImpl: async (url, init) => {
          calls.push({ url: String(url), init });
          if (String(url) === FEDEX_OAUTH_TOKEN_URLS.production) {
            tokenCalls += 1;
            const tok =
              tokenCalls === 1
                ? FEDEX_TEST_CANARIES.accessToken
                : FEDEX_TEST_CANARIES.refreshedToken;
            return new Response(JSON.stringify(buildFedExOAuthTokenPayload(tok)), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          }
          rateCalls += 1;
          if (rateCalls === 2) {
            return new Response(JSON.stringify({ message: "expired" }), { status: 401 });
          }
          return new Response(JSON.stringify(FEDEX_HAPPY_PAYLOAD), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        },
      }),
      accountNumber: FEDEX_TEST_CANARIES.accountNumber,
      supportedCurrencies: ["USD"],
    });

    const quoted = await liveAdapter.quoteRates(FEDEX_BASE_REQUEST);
    expect(tokenCalls).toBe(1);
    expect(rateCalls).toBe(1);
    expect(calls[0]!.url).toBe(FEDEX_OAUTH_TOKEN_URLS.production);
    expect(calls[0]!.init?.redirect).toBe("error");
    expect(calls[1]!.url).toBe(FEDEX_RATE_QUOTES_URLS.production);
    expect(calls[1]!.init?.redirect).toBe("error");
    expect(new Headers(calls[1]!.init?.headers).get("authorization")).toBe(
      `Bearer ${FEDEX_TEST_CANARIES.accessToken}`,
    );
    expect(quoted.kind).toBe("quoted");
    if (quoted.kind !== "quoted") throw new Error("expected quoted");
    expect(quoted.rates.map((r) => [r.serviceCode, r.serviceName, r.amountMinor])).toEqual([
      ["FEDEX_GROUND", "FedEx Ground", 1125],
      ["FEDEX_2_DAY", "FedEx 2Day", 2145],
      ["PRIORITY_OVERNIGHT", "FedEx Priority Overnight", 3680],
    ]);
    assertNoCanaryLeak(quoted);

    // Second call hits 401 and invalidates cached token.
    const expiredRes = await liveAdapter.quoteRates(FEDEX_BASE_REQUEST);
    expect(expiredRes).toMatchObject({
      kind: "refused",
      reason: "authentication_failed",
      retryable: false,
      diagnosticCode: "FEDEX_AUTH_FAILED",
    });
    expect(tokenCalls).toBe(1);

    // Third call fetches fresh token and respects serviceFilter.
    const filteredRes = await liveAdapter.quoteRates({
      ...FEDEX_BASE_REQUEST,
      serviceFilter: ["FEDEX_2_DAY"],
    });
    expect(tokenCalls).toBe(2);
    expect(filteredRes.kind).toBe("quoted");
    if (filteredRes.kind !== "quoted") throw new Error("expected filtered quoted");
    expect(filteredRes.rates.map((r) => r.serviceCode)).toEqual(["FEDEX_2_DAY"]);
    assertNoCanaryLeak(filteredRes);
  });

  it("rejects planted-defect negative controls in runShippingRateAdapterConformance", async () => {
    const base = createFedExFullSubject();

    // Negative control #1: Dropping retryAfterSeconds on HTTP 429 fails certification.
    const droppedRetryAfter = {
      ...base,
      certification: {
        ...base.certification!,
        rateLimited429: () =>
          createFedExScenarioHarness({
            kind: "rate-limited-429",
            retryAfterSeconds: 45,
            response: new Response(JSON.stringify({ message: "rate limit" }), {
              status: 429,
            }),
          }),
      },
    };
    await expect(runShippingRateAdapterConformance([droppedRetryAfter], { mode: "full" })).rejects.toThrow(
      /SHIPPING_RATE_CONFORMANCE:retry_after_mismatch/,
    );

    // Negative control #2: Proxy adapter is rejected by conformance runner.
    const proxied = {
      ...base,
      happyQuote: () => {
        const harness = base.happyQuote();
        return { ...harness, adapter: new Proxy(harness.adapter, {}) };
      },
    };
    await expect(runShippingRateAdapterConformance([proxied], { mode: "full" })).rejects.toThrow(
      /SHIPPING_RATE_CONFORMANCE:proxy_rejected/,
    );
  });
});
