import { describe, expect, it } from "vitest";
import type {
  ConsentPushPort,
  ConsentPushRequest,
  EcommerceEventExportRequest,
  EcommerceEventsPort,
} from "@openlup/platform/communications";
import {
  CUSTOMERIO_TRACK_US_ORIGIN,
  createCustomerIoConsentPushPort,
  createCustomerIoEcommerceEventsPort,
} from "../server/index.js";
import {
  FIXTURE_AUDIENCE,
  FIXTURE_BINDING,
  FIXTURE_NOW_MS,
  FIXTURE_SENSITIVE_CANARIES,
  FIXTURE_SITE_ID,
  SAMPLE_CONSENT_GRANT_EMAIL,
  SAMPLE_ORDER_PAID_EXPORT,
} from "./fixtures.js";

function createMountedCustomerIoSeam(ports: {
  readonly events: EcommerceEventsPort | null;
  readonly consent: ConsentPushPort | null;
}) {
  return {
    async exportEvent(req: EcommerceEventExportRequest) {
      if (!ports.events) throw new Error("CUSTOMERIO_EVENTS_NOT_MOUNTED");
      return ports.events.exportEvent(req);
    },
    async pushConsent(req: ConsentPushRequest) {
      if (!ports.consent) throw new Error("CUSTOMERIO_CONSENT_NOT_MOUNTED");
      return ports.consent.push(req);
    },
  };
}

describe("recipes/communications/customerio — Stage 3 real-flow mount proof", () => {
  it("mounts Customer.io EcommerceEventsPort and ConsentPushPort through owned/marketing-sync seam", async () => {
    const actions: string[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      expect(String(input)).toBe(`${CUSTOMERIO_TRACK_US_ORIGIN}/api/v2/entity`);
      expect(init?.redirect).toBe("error");
      const parsed = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      actions.push(String(parsed["action"]));
      return new Response(null, { status: 204 });
    };

    const events = createCustomerIoEcommerceEventsPort({
      siteId: FIXTURE_SITE_ID,
      apiKey: FIXTURE_SENSITIVE_CANARIES.apiKey,
      region: "us",
      binding: FIXTURE_BINDING,
      fetchImpl,
      clock: () => FIXTURE_NOW_MS,
    });
    const consent = createCustomerIoConsentPushPort({
      siteId: FIXTURE_SITE_ID,
      apiKey: FIXTURE_SENSITIVE_CANARIES.apiKey,
      region: "us",
      binding: FIXTURE_BINDING,
      audience: FIXTURE_AUDIENCE,
      fetchImpl,
      clock: () => FIXTURE_NOW_MS,
    });

    const seam = createMountedCustomerIoSeam({ events, consent });
    expect(await seam.exportEvent(SAMPLE_ORDER_PAID_EXPORT)).toEqual({ kind: "accepted" });
    expect((await seam.pushConsent(SAMPLE_CONSENT_GRANT_EMAIL)).kind).toBe("accepted");
    expect(actions).toEqual(["event", "identify"]);
  });

  it("negative control: unmounting Customer.io ports fails marketing sync", async () => {
    const unmounted = createMountedCustomerIoSeam({ events: null, consent: null });
    await expect(unmounted.exportEvent(SAMPLE_ORDER_PAID_EXPORT)).rejects.toThrow(
      "CUSTOMERIO_EVENTS_NOT_MOUNTED",
    );
    await expect(unmounted.pushConsent(SAMPLE_CONSENT_GRANT_EMAIL)).rejects.toThrow(
      "CUSTOMERIO_CONSENT_NOT_MOUNTED",
    );
  });
});
