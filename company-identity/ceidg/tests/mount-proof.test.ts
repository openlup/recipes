import { describe, expect, it, vi } from "vitest";
import { createCompanyIdentityLookupPort } from "@openlup/platform/company-identity/server";
import {
  MF_WHITELIST_API_ORIGIN,
  createCeidgCompanyIdentityProvider,
  createCeidgHttpClient,
  normalizePolishIdentifier,
} from "../server/index.js";
import {
  CEIDG_NIP_REQUEST,
  CEIDG_TEST_CANARIES,
  FIXED_CLOCK_MS,
  MF_WHITELIST_FOUND_RESPONSE,
  VALID_PL_NIP,
} from "./fixtures.js";

function createMountedPolishCompanyIdentityPort(mounted: boolean, fetchImpl: typeof fetch) {
  const provider = mounted
    ? createCeidgCompanyIdentityProvider({
        client: createCeidgHttpClient({
          ceidgApiToken: CEIDG_TEST_CANARIES.apiToken,
          fetchImpl,
          clock: () => FIXED_CLOCK_MS,
        }),
        clock: () => FIXED_CLOCK_MS,
      })
    : null;

  return createCompanyIdentityLookupPort(
    provider ? { PL: [provider] } : {},
    {
      normalizeIdentifier: (_country, kind, value) =>
        normalizePolishIdentifier(kind, value)?.normalizedValue ?? value.trim(),
      isValidIdentifier: (country, kind, value) =>
        country.toUpperCase() === "PL" && normalizePolishIdentifier(kind, value) !== null,
      isFullerLegalName: () => false,
      shouldSeekFullerLegalName: () => false,
    },
  );
}

describe("recipes/company-identity/ceidg — Stage 3 real-flow mount proof (+ negative controls)", () => {
  it("mounts CEIDG/MF White List provider into createCompanyIdentityLookupPort and resolves Polish NIP", async () => {
    const fetchSpy = vi.fn(async (url: string | URL) => {
      expect(String(url)).toBe(
        `${MF_WHITELIST_API_ORIGIN}/api/search/nip/${VALID_PL_NIP}?date=2030-06-15`,
      );
      return new Response(JSON.stringify(MF_WHITELIST_FOUND_RESPONSE), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    const port = createMountedPolishCompanyIdentityPort(true, fetchSpy as unknown as typeof fetch);
    const result = await port.lookupCompanyIdentity(CEIDG_NIP_REQUEST);

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({
      status: "found",
      verificationLevel: "registry_verified",
      company: {
        country: "PL",
        identifierValue: VALID_PL_NIP,
        legalName: "OPENLUP POLSKA SPOLKA Z O.O.",
        vatStatus: "active",
      },
    });
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain(CEIDG_TEST_CANARIES.apiToken);
    expect(serialized).not.toContain(CEIDG_TEST_CANARIES.marker);
  });

  it("proves unmounting CEIDG/MF White List fails PL lookup resolution cleanly (negative control)", async () => {
    const fetchSpy = vi.fn(async () => {
      throw new Error("must not call fetch when unmounted");
    });

    const unmountedPort = createMountedPolishCompanyIdentityPort(
      false,
      fetchSpy as unknown as typeof fetch,
    );
    const result = await unmountedPort.lookupCompanyIdentity(CEIDG_NIP_REQUEST);

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      status: "unsupported_country",
      verificationLevel: "invalid",
      company: null,
    });
  });
});
