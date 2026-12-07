import { describe, expect, it, vi } from "vitest";
import { createCompanyIdentityLookupPort } from "@openlup/platform/company-identity/server";
import {
  VIES_CHECK_VAT_URL,
  createViesHttpClient,
  createViesVatCompanyIdentityProvider,
  normalizeEuVatIdentifier,
} from "../server/index.js";
import {
  FIXED_CLOCK_MS,
  VIES_HAPPY_PL_RESPONSE,
  VIES_PL_REQUEST,
  VIES_TEST_CANARIES,
} from "./fixtures.js";

function createMountedCompanyIdentityPort(mounted: boolean, fetchImpl: typeof fetch) {
  const provider = mounted
    ? createViesVatCompanyIdentityProvider({
        client: createViesHttpClient({ fetchImpl, clock: () => FIXED_CLOCK_MS }),
        requesterMemberStateCode: "PL",
        requesterNumber: VIES_TEST_CANARIES.requesterVat,
        clock: () => FIXED_CLOCK_MS,
      })
    : null;

  return createCompanyIdentityLookupPort(
    provider ? { PL: [provider], DE: [provider] } : {},
    {
      normalizeIdentifier: (country, _kind, value) => {
        const norm = normalizeEuVatIdentifier(country, value);
        return norm ? `${norm.viesCountryCode}${norm.vatNumber}` : value.trim();
      },
      isValidIdentifier: (country, _kind, value) => normalizeEuVatIdentifier(country, value) !== null,
      isFullerLegalName: () => false,
      shouldSeekFullerLegalName: () => false,
    },
  );
}

describe("recipes/company-identity/vies-vat — Stage 3 real-flow mount proof (+ negative controls)", () => {
  it("mounts VIES VAT provider into createCompanyIdentityLookupPort and verifies EU VAT lookup", async () => {
    const fetchSpy = vi.fn(async (url: string | URL) => {
      expect(String(url)).toBe(VIES_CHECK_VAT_URL);
      return new Response(JSON.stringify(VIES_HAPPY_PL_RESPONSE), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    const port = createMountedCompanyIdentityPort(true, fetchSpy as unknown as typeof fetch);
    const result = await port.lookupCompanyIdentity(VIES_PL_REQUEST);

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({
      status: "found",
      verificationLevel: "registry_verified",
      company: {
        country: "PL",
        identifierValue: "PL5252344078",
        legalName: "OPENLUP DEMO SPOLKA Z O.O.",
        vatStatus: "active",
      },
    });
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain(VIES_TEST_CANARIES.requesterVat);
    expect(serialized).not.toContain(VIES_TEST_CANARIES.marker);
  });

  it("proves unmounting VIES fails lookup resolution cleanly (negative control)", async () => {
    const fetchSpy = vi.fn(async () => {
      throw new Error("must not call fetch when unmounted");
    });

    const unmountedPort = createMountedCompanyIdentityPort(false, fetchSpy as unknown as typeof fetch);
    const result = await unmountedPort.lookupCompanyIdentity(VIES_PL_REQUEST);

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      status: "unsupported_country",
      verificationLevel: "invalid",
      company: null,
    });
  });
});
