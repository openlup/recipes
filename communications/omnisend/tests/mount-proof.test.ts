import { describe, expect, it } from "vitest";
import type {
  ConsentPushPort,
  ConsentPushRequest,
  EcommerceEventExportRequest,
  EcommerceEventsPort,
} from "@openlup/platform/communications";
import {
  OMNISEND_CONTACTS_ENDPOINT,
  OMNISEND_EVENTS_ENDPOINT,
  createOmnisendConsentPushPort,
  createOmnisendEcommerceEventsPort,
} from "../server/index.js";
import {
  FIXTURE_AUDIENCE,
  FIXTURE_BINDING,
  FIXTURE_NOW_MS,
  FIXTURE_SENSITIVE_CANARIES,
  SAMPLE_CONSENT_GRANT_EMAIL,
  SAMPLE_ORDER_PAID_EXPORT,
} from "./fixtures.js";

function createMountedMarketingSyncSeam(ports: {
  readonly events: EcommerceEventsPort | null;
  readonly consent: ConsentPushPort | null;
}) {
  return {
    async exportEvent(req: EcommerceEventExportRequest) {
      if (!ports.events) throw new Error("OMNISEND_EVENTS_NOT_MOUNTED");
      return ports.events.exportEvent(req);
    },
    async pushConsent(req: ConsentPushRequest) {
      if (!ports.consent) throw new Error("OMNISEND_CONSENT_NOT_MOUNTED");
      return ports.consent.push(req);
    },
  };
}

describe("recipes/communications/omnisend — Stage 3 real-flow mount proof", () => {
  it("mounts Omnisend EcommerceEventsPort and ConsentPushPort through owned/marketing-sync seam", async () => {
    const requests: string[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      requests.push(`${init?.method ?? "GET"} ${String(input)}`);
      expect(init?.redirect).toBe("error");
      return new Response(null, { status: 204 });
    };

    const events = createOmnisendEcommerceEventsPort({
      apiKey: FIXTURE_SENSITIVE_CANARIES.apiKey,
      binding: FIXTURE_BINDING,
      fetchImpl,
      clock: () => FIXTURE_NOW_MS,
    });
    const consent = createOmnisendConsentPushPort({
      apiKey: FIXTURE_SENSITIVE_CANARIES.apiKey,
      binding: FIXTURE_BINDING,
      audience: FIXTURE_AUDIENCE,
      fetchImpl,
      clock: () => FIXTURE_NOW_MS,
    });

    const seam = createMountedMarketingSyncSeam({ events, consent });
    expect(await seam.exportEvent(SAMPLE_ORDER_PAID_EXPORT)).toEqual({ kind: "accepted" });
    expect((await seam.pushConsent(SAMPLE_CONSENT_GRANT_EMAIL)).kind).toBe("accepted");
    expect(requests).toEqual([
      `POST ${OMNISEND_EVENTS_ENDPOINT}`,
      `PATCH ${OMNISEND_CONTACTS_ENDPOINT}/${encodeURIComponent(SAMPLE_CONSENT_GRANT_EMAIL.subjectReference)}`,
    ]);
  });

  it("negative control: unmounting Omnisend ports fails marketing sync", async () => {
    const unmounted = createMountedMarketingSyncSeam({ events: null, consent: null });
    await expect(unmounted.exportEvent(SAMPLE_ORDER_PAID_EXPORT)).rejects.toThrow(
      "OMNISEND_EVENTS_NOT_MOUNTED",
    );
    await expect(unmounted.pushConsent(SAMPLE_CONSENT_GRANT_EMAIL)).rejects.toThrow(
      "OMNISEND_CONSENT_NOT_MOUNTED",
    );
  });
});
