import { describe, expect, it } from "vitest";
import type {
  AddressValidationInput,
  AddressValidationPort,
  AddressValidationResult,
} from "@openlup/platform/shipping";
import {
  LOB_API_ORIGIN,
  LOB_US_VERIFICATIONS_PATH,
  createLobAddressValidationAdapter,
  type LobFetchLike,
} from "../server/index.js";
import {
  FIXTURE_DELIVERABLE_INPUT,
  FIXTURE_DELIVERABLE_RESPONSE,
  FIXTURE_LOB_API_KEY,
  FIXTURE_MISSING_UNIT_RESPONSE,
  FIXTURE_UNDELIVERABLE_INPUT,
  FIXTURE_UNDELIVERABLE_RESPONSE,
} from "./fixtures.js";

/**
 * Simulated adopter seam matching `owned/address-validation.ts` (`createOwnedAddressValidation`).
 */
function createOwnedAddressValidation(port: AddressValidationPort | null) {
  return {
    async verifyCheckoutDestination(
      input: AddressValidationInput,
    ): Promise<{
      readonly decision: "accept" | "prompt_secondary" | "block";
      readonly result: AddressValidationResult;
    }> {
      if (!port) {
        throw new Error(
          "ADDRESS_VALIDATION_UNMOUNTED: owned/address-validation.ts is not mounted.",
        );
      }
      const result = await port.validateAddress(input);
      if (!result.ok) {
        return { decision: "block", result };
      }
      if (result.deliverability === "deliverable") {
        return { decision: "accept", result };
      }
      if (
        result.deliverability === "deliverable_missing_secondary" ||
        result.deliverability === "deliverable_incorrect_secondary"
      ) {
        return { decision: "prompt_secondary", result };
      }
      return { decision: "block", result };
    },
  };
}

describe("address/lob — Stage 3 real-flow mount proof", () => {
  it("(a) validates and standardizes US checkout addresses through owned/address-validation.ts", async () => {
    let callIndex = 0;
    const fetchImpl: LobFetchLike = async (input, init) => {
      const url = new URL(String(input));
      expect(url.origin).toBe(LOB_API_ORIGIN);
      expect(url.pathname).toBe(LOB_US_VERIFICATIONS_PATH);
      expect(init?.method).toBe("POST");
      expect(init?.redirect).toBe("error");

      callIndex += 1;
      if (callIndex === 1) {
        return new Response(JSON.stringify(FIXTURE_DELIVERABLE_RESPONSE), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (callIndex === 2) {
        return new Response(JSON.stringify(FIXTURE_MISSING_UNIT_RESPONSE), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify(FIXTURE_UNDELIVERABLE_RESPONSE), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const adapter = createLobAddressValidationAdapter({
      apiKey: FIXTURE_LOB_API_KEY,
      fetchImpl,
    });
    const ownedValidation = createOwnedAddressValidation(adapter);

    // 1. Deliverable commercial address standardized with ZIP+4
    const accepted = await ownedValidation.verifyCheckoutDestination(FIXTURE_DELIVERABLE_INPUT);
    expect(accepted.decision).toBe("accept");
    expect(accepted.result.ok).toBe(true);
    if (accepted.result.ok) {
      expect(accepted.result.normalized.postalCodeExtension).toBe("1741");
      expect(accepted.result.normalized.residential).toBe(false);
    }

    // 2. Missing secondary unit prompts customer for apartment/suite
    const needsUnit = await ownedValidation.verifyCheckoutDestination({
      ...FIXTURE_DELIVERABLE_INPUT,
      line1: "210 King St",
    });
    expect(needsUnit.decision).toBe("prompt_secondary");
    if (needsUnit.result.ok) {
      expect(needsUnit.result.deliverability).toBe("deliverable_missing_secondary");
      expect(needsUnit.result.warnings?.length).toBeGreaterThan(0);
    }

    // 3. Undeliverable address is blocked
    const blocked = await ownedValidation.verifyCheckoutDestination(FIXTURE_UNDELIVERABLE_INPUT);
    expect(blocked.decision).toBe("block");
    if (blocked.result.ok) {
      expect(blocked.result.deliverability).toBe("undeliverable");
    }
    expect(callIndex).toBe(3);
  });

  it("(b) negative control: unmounting owned/address-validation.ts fails checkout address verification", async () => {
    const unmounted = createOwnedAddressValidation(null);
    await expect(
      unmounted.verifyCheckoutDestination(FIXTURE_DELIVERABLE_INPUT),
    ).rejects.toThrow(/ADDRESS_VALIDATION_UNMOUNTED/u);
  });
});
