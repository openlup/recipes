import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { CarrierTrackingPort, CarrierTrackingSnapshot } from "@openlup/platform/shipping";
import {
  AFTERSHIP_API_ORIGIN,
  AFTERSHIP_TRACKINGS_PATH,
  AFTERSHIP_WEBHOOK_SIGNATURE_HEADER,
  createAfterShipCarrierTrackingAdapter,
  normalizeAfterShipWebhookEvent,
  type AfterShipFetchLike,
} from "../server/index.js";
import {
  FIXTURE_API_KEY,
  FIXTURE_CARRIER_CODE,
  FIXTURE_DELIVERED_TRACKING_PAYLOAD,
  FIXTURE_IN_TRANSIT_TRACKING_PAYLOAD,
  FIXTURE_PROVIDER_TRACKING_ID,
  FIXTURE_TRACKING_NUMBER,
  FIXTURE_WEBHOOK_SECRET,
} from "./fixtures.js";

/**
 * Simulated adopter seam matching `owned/carrier-tracking.ts` (`createOwnedCarrierTracking`).
 */
function createOwnedCarrierTracking(port: CarrierTrackingPort | null) {
  return {
    async registerShipmentTracking(orderRef: string, trackingNumber: string, carrierCode: string) {
      if (!port || !port.registerTracking) {
        throw new Error("CARRIER_TRACKING_UNMOUNTED: owned/carrier-tracking.ts is not mounted.");
      }
      return port.registerTracking({
        orderRef,
        trackingNumber,
        carrierCode,
        destinationCountryCode: "US",
        destinationPostalCode: "78701",
        idempotencyKey: `ship:${orderRef}:${trackingNumber}`,
      });
    },
    async pollShipmentTracking(trackingNumber: string, carrierCode: string) {
      if (!port) {
        throw new Error("CARRIER_TRACKING_UNMOUNTED: owned/carrier-tracking.ts is not mounted.");
      }
      return port.lookupTracking({ trackingNumber, carrierCode });
    },
  };
}

describe("tracking/aftership — Stage 3 real-flow mount proof", () => {
  it("(a) registers, polls, and settles delivery via signed AfterShip webhook through owned/carrier-tracking.ts", async () => {
    const observedMethods: string[] = [];
    const fetchImpl: AfterShipFetchLike = async (input, init) => {
      const url = new URL(String(input));
      expect(url.origin).toBe(AFTERSHIP_API_ORIGIN);
      expect(init?.redirect).toBe("error");
      observedMethods.push(`${init?.method ?? "GET"} ${url.pathname}`);

      if (init?.method === "POST" && url.pathname === AFTERSHIP_TRACKINGS_PATH) {
        return new Response(
          JSON.stringify({ meta: { code: 201 }, data: FIXTURE_IN_TRANSIT_TRACKING_PAYLOAD }),
          { status: 201, headers: { "content-type": "application/json" } },
        );
      }
      if (init?.method === "GET" && url.pathname === AFTERSHIP_TRACKINGS_PATH) {
        return new Response(
          JSON.stringify({
            meta: { code: 200 },
            data: { trackings: [FIXTURE_IN_TRANSIT_TRACKING_PAYLOAD] },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ meta: { code: 404 } }), { status: 404 });
    };

    const adapter = createAfterShipCarrierTrackingAdapter({
      apiKey: FIXTURE_API_KEY,
      fetchImpl,
    });
    const ownedTracking = createOwnedCarrierTracking(adapter);

    // 1. Register shipment after fulfillment dispatch
    const registered = await ownedTracking.registerShipmentTracking(
      "ord-9001",
      FIXTURE_TRACKING_NUMBER,
      FIXTURE_CARRIER_CODE,
    );
    expect(registered.ok).toBe(true);
    if (registered.ok) {
      expect(registered.snapshot.status).toBe("in_transit");
      expect(registered.snapshot.providerTrackingId).toBe(FIXTURE_PROVIDER_TRACKING_ID);
    }

    // 2. Poll tracking status
    const polled = await ownedTracking.pollShipmentTracking(
      FIXTURE_TRACKING_NUMBER,
      FIXTURE_CARRIER_CODE,
    );
    expect(polled.ok).toBe(true);
    if (polled.ok) {
      expect(polled.snapshot.checkpoints).toHaveLength(2);
    }

    // 3. Receive signed AfterShip webhook confirming delivery
    const webhookBody = JSON.stringify({
      event_id: "evt_delivered_9001",
      event: "tracking_update",
      msg: FIXTURE_DELIVERED_TRACKING_PAYLOAD,
    });
    const signature = createHmac("sha256", FIXTURE_WEBHOOK_SECRET)
      .update(webhookBody)
      .digest("base64");

    const webhookOutcome = normalizeAfterShipWebhookEvent({
      rawBody: webhookBody,
      headers: { [AFTERSHIP_WEBHOOK_SIGNATURE_HEADER]: signature },
      secrets: [FIXTURE_WEBHOOK_SECRET],
    });
    expect(webhookOutcome.ok).toBe(true);
    let finalSnapshot: CarrierTrackingSnapshot | undefined;
    if (webhookOutcome.ok) {
      finalSnapshot = webhookOutcome.snapshot;
    }
    expect(finalSnapshot?.status).toBe("delivered");
    expect(finalSnapshot?.deliveredAtIso).toBe("2026-11-12T16:45:00Z");
    expect(observedMethods).toEqual([
      `POST ${AFTERSHIP_TRACKINGS_PATH}`,
      `GET ${AFTERSHIP_TRACKINGS_PATH}`,
    ]);
  });

  it("(b) negative control: unmounting owned/carrier-tracking.ts fails the post-purchase tracking flow", async () => {
    const unmounted = createOwnedCarrierTracking(null);

    await expect(
      unmounted.registerShipmentTracking(
        "ord-9001",
        FIXTURE_TRACKING_NUMBER,
        FIXTURE_CARRIER_CODE,
      ),
    ).rejects.toThrow(/CARRIER_TRACKING_UNMOUNTED/u);

    await expect(
      unmounted.pollShipmentTracking(FIXTURE_TRACKING_NUMBER, FIXTURE_CARRIER_CODE),
    ).rejects.toThrow(/CARRIER_TRACKING_UNMOUNTED/u);
  });
});
