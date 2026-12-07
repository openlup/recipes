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
  DHL_RATES_URLS,
  createDhlCarrierRateAdapter,
  createDhlHttpClient,
  decimalAmountToMinor,
  minorToMajorNumber,
  projectDhlStaticCapabilities,
} from "../server/index.js";
import {
  DHL_BASE_REQUEST,
  DHL_HAPPY_PAYLOAD,
  DHL_TEST_CANARIES,
  FIXED_CLOCK_MS,
  createDhlFullSubject,
  createDhlScenarioHarness,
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
  const basicPair = `${DHL_TEST_CANARIES.apiKey}:${DHL_TEST_CANARIES.apiSecret}`;
  for (const canary of [
    DHL_TEST_CANARIES.marker,
    DHL_TEST_CANARIES.apiKey,
    DHL_TEST_CANARIES.apiSecret,
    basicPair,
  ]) {
    expect(serialized).not.toContain(canary);
    expect(serialized).not.toContain(encodeURIComponent(canary));
    expect(serialized).not.toContain(Buffer.from(canary, "utf8").toString("base64"));
  }
}

describe("recipes/shipping/dhl — Stage 1 & Stage 2 conformance + security invariants", () => {
  it("passes the official @openlup/platform/shipping/testing full-mode conformance suite", async () => {
    const evidence = await runShippingRateAdapterConformance([createDhlFullSubject()], {
      mode: "full",
    });

    expect(evidence.contractVersion).toBe(CARRIER_RATE_QUOTE_CONTRACT_VERSION);
    expect(evidence.mode).toBe("full");
    expect(evidence.qualifications).toHaveLength(1);
    const qual = evidence.qualifications[0]!;
    expect(qual.providerKind).toBe("dhl");
    expect(qual.capabilityDigest).toMatch(/^[0-9a-f]{64}$/u);
    expect(qual.ledger.filter((e) => e.role === "zero-io-refusal").every((e) => e.ioDelta === 0)).toBe(true);
    expect(qual.ledger.filter((e) => e.role === "transport-fault")).toHaveLength(5);
    assertNoCanaryLeak(evidence);
  });

  it("validates recipe.json against JSON Schema, exact disk inventory, and staticCapabilities parity", () => {
    const manifest = JSON.parse(readFileSync(path.join(RECIPE_DIR, "recipe.json"), "utf8")) as Record<string, unknown>;

    expect(validateRecipeManifest(manifest)).toEqual({ ok: true, errors: [] });
    expect((manifest.summary as string).length).toBeLessThanOrEqual(240);

    // Negative control: invalid egress origin + unknown non-x-* top-level key fails schema validation.
    const invalidResult = validateRecipeManifest({
      ...manifest,
      egressOrigins: ["http://insecure.dhl.example.com"],
      unknownTopLevelKey: true,
    });
    expect(invalidResult.ok).toBe(false);
    expect(invalidResult.errors.length).toBeGreaterThanOrEqual(2);

    const projected = projectDhlStaticCapabilities();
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

  it("converts DHL decimal amounts via BigInt + Intl without IEEE-754 float drift", () => {
    expect(decimalAmountToMinor("16.45", "EUR")).toBe(1645);
    expect(decimalAmountToMinor(42.5, "EUR")).toBe(4250);
    expect(decimalAmountToMinor("0.05", "PLN")).toBe(5);
    expect(decimalAmountToMinor("1000", "JPY")).toBe(1000);
    expect(minorToMajorNumber(5000, "EUR")).toBe(50);

    expect(decimalAmountToMinor("12.999", "EUR")).toBeNull();
    expect(decimalAmountToMinor(-5, "EUR")).toBeNull();
    expect(decimalAmountToMinor("12.99", "XXX")).toBeNull();
  });

  it("enforces Basic Auth, pinned HTTPS egress, Retry-After cooldown, serviceFilter, and zero-I/O refusals", async () => {
    const fetchSpy = vi.fn(async () => {
      throw new Error("should not be called");
    });

    // Zero-I/O refusal on invalid PL postal code.
    const zeroIoAdapter = createDhlCarrierRateAdapter({
      client: createDhlHttpClient({
        apiKey: DHL_TEST_CANARIES.apiKey,
        apiSecret: DHL_TEST_CANARIES.apiSecret,
        environment: "production",
        fetchImpl: fetchSpy,
        clock: () => FIXED_CLOCK_MS,
      }),
      supportedCurrencies: ["EUR"],
      clock: () => FIXED_CLOCK_MS,
    });
    const invalidAddressRes = await zeroIoAdapter.quoteRates({
      ...DHL_BASE_REQUEST,
      origin: { countryCode: "PL", postalCode: "BAD-ZIP" },
    });
    expect(invalidAddressRes).toMatchObject({
      kind: "refused",
      reason: "invalid_address",
      retryable: false,
      diagnosticCode: "DHL_INVALID_ORIGIN_POSTAL_CODE",
    });
    expect(fetchSpy).not.toHaveBeenCalled();

    // Missing credentials refuse without network calls.
    const missingCredsAdapter = createDhlCarrierRateAdapter({
      client: createDhlHttpClient({
        apiKey: "",
        apiSecret: "",
        environment: "production",
        fetchImpl: fetchSpy,
        clock: () => FIXED_CLOCK_MS,
      }),
      supportedCurrencies: ["EUR"],
      clock: () => FIXED_CLOCK_MS,
    });
    const missingCredsRes = await missingCredsAdapter.quoteRates(DHL_BASE_REQUEST);
    expect(missingCredsRes).toMatchObject({
      kind: "refused",
      reason: "authentication_failed",
      retryable: false,
      diagnosticCode: "DHL_CREDENTIALS_MISSING",
    });
    expect(fetchSpy).not.toHaveBeenCalled();

    // Live Basic Auth flow + Retry-After cooldown enforcement.
    let nowMs = FIXED_CLOCK_MS;
    let callCount = 0;
    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
    const liveAdapter = createDhlCarrierRateAdapter({
      client: createDhlHttpClient({
        apiKey: DHL_TEST_CANARIES.apiKey,
        apiSecret: DHL_TEST_CANARIES.apiSecret,
        environment: "production",
        clock: () => nowMs,
        fetchImpl: async (url, init) => {
          callCount += 1;
          calls.push({ url: String(url), init });
          if (callCount === 2) {
            return new Response(JSON.stringify({ detail: "Too Many Requests" }), {
              status: 429,
              headers: { "retry-after": "20" },
            });
          }
          return new Response(JSON.stringify(DHL_HAPPY_PAYLOAD), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        },
      }),
      accountNumber: DHL_TEST_CANARIES.accountNumber,
      supportedCurrencies: ["EUR"],
      clock: () => nowMs,
    });

    const quoted = await liveAdapter.quoteRates(DHL_BASE_REQUEST);
    expect(callCount).toBe(1);
    expect(calls[0]!.url).toBe(DHL_RATES_URLS.production);
    expect(calls[0]!.init?.redirect).toBe("error");
    expect(new Headers(calls[0]!.init?.headers).get("authorization")).toBe(
      `Basic ${Buffer.from(`${DHL_TEST_CANARIES.apiKey}:${DHL_TEST_CANARIES.apiSecret}`, "utf8").toString("base64")}`,
    );
    expect(quoted.kind).toBe("quoted");
    if (quoted.kind !== "quoted") throw new Error("expected quoted");
    expect(quoted.rates.map((r) => [r.serviceCode, r.amountMinor])).toEqual([
      ["U", 1645],
      ["T", 2690],
      ["K", 4250],
    ]);
    assertNoCanaryLeak(quoted);

    // Second call triggers 429 and sets 20s cooldown.
    const limited = await liveAdapter.quoteRates(DHL_BASE_REQUEST);
    expect(limited).toMatchObject({
      kind: "refused",
      reason: "rate_limited",
      retryable: true,
      retryAfterSeconds: 20,
      diagnosticCode: "DHL_RATE_LIMITED",
    });

    // Third call within cooldown window refuses at zero additional HTTP calls.
    const duringCooldown = await liveAdapter.quoteRates(DHL_BASE_REQUEST);
    expect(callCount).toBe(2);
    expect(duringCooldown).toMatchObject({
      kind: "refused",
      reason: "rate_limited",
      retryable: true,
      diagnosticCode: "DHL_RATE_LIMIT_COOLDOWN",
    });

    // Advance clock past cooldown and filter by service code "T".
    nowMs += 21_000;
    const filtered = await liveAdapter.quoteRates({
      ...DHL_BASE_REQUEST,
      serviceFilter: ["T"],
    });
    expect(callCount).toBe(3);
    expect(filtered.kind).toBe("quoted");
    if (filtered.kind !== "quoted") throw new Error("expected quoted");
    expect(filtered.rates.map((r) => r.serviceCode)).toEqual(["T"]);
    assertNoCanaryLeak(filtered);
  });

  it("rejects planted-defect negative controls in runShippingRateAdapterConformance", async () => {
    const base = createDhlFullSubject();

    // Negative control #1: Dropping retryAfterSeconds on HTTP 429 fails certification.
    const droppedRetryAfter = {
      ...base,
      certification: {
        ...base.certification!,
        rateLimited429: () =>
          createDhlScenarioHarness({
            kind: "rate-limited-429",
            retryAfterSeconds: 30,
            response: new Response(JSON.stringify({ detail: "rate limit" }), {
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
