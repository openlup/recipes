import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { ReturnsPort } from "@openlup/platform/fulfillment/contracts";
import {
  LOOP_RETURNS_API_ORIGIN,
  LOOP_RETURNS_BASE_PATH,
  LOOP_RETURNS_WEBHOOK_SIGNATURE_HEADER,
  createLoopReturnsAdapter,
  normalizeLoopReturnsWebhookEvent,
  type LoopReturnsFetchLike,
} from "../server/index.js";
import {
  FIXTURE_API_KEY,
  FIXTURE_CANCELLED_RETURN_PAYLOAD,
  FIXTURE_CREATED_RETURN_PAYLOAD,
  FIXTURE_INSPECTED_RETURN_PAYLOAD,
  FIXTURE_ORDER_REF,
  FIXTURE_PII_EMAIL,
  FIXTURE_RMA_REFERENCE,
  FIXTURE_WEBHOOK_SECRET,
} from "./fixtures.js";

/**
 * Simulated adopter seam matching `owned/returns-port.ts` (`createOwnedReturnsPort`).
 */
function createOwnedReturnsPort(port: ReturnsPort | null) {
  return {
    async initiateReturn(orderRef: string, sku: string, reason: string) {
      if (!port) {
        throw new Error("RETURNS_PORT_UNMOUNTED: owned/returns-port.ts is not mounted.");
      }
      return port.createReturn({
        idempotencyKey: `return:${orderRef}:${sku}`,
        orderRef,
        items: [{ sku, quantity: 1, reason }],
        countryCode: "US",
        customerEmail: FIXTURE_PII_EMAIL,
        resolution: "refund",
      });
    },
    async checkReturnStatus(rmaReference: string) {
      if (!port) {
        throw new Error("RETURNS_PORT_UNMOUNTED: owned/returns-port.ts is not mounted.");
      }
      return port.getReturnStatus({ rmaReference });
    },
    async cancelOpenReturn(rmaReference: string) {
      if (!port || !port.cancelReturn) {
        throw new Error("RETURNS_PORT_UNMOUNTED: owned/returns-port.ts is not mounted.");
      }
      return port.cancelReturn({
        rmaReference,
        idempotencyKey: `cancel:${rmaReference}`,
        reason: "customer_requested",
      });
    },
  };
}

describe("returns/loop-returns — Stage 3 real-flow mount proof", () => {
  it("(a) creates RMA, checks status, verifies signed inspection webhook, and cancels through owned/returns-port.ts", async () => {
    const observedCalls: string[] = [];
    const fetchImpl: LoopReturnsFetchLike = async (input, init) => {
      const url = new URL(String(input));
      expect(url.origin).toBe(LOOP_RETURNS_API_ORIGIN);
      expect(init?.redirect).toBe("error");
      observedCalls.push(`${init?.method ?? "GET"} ${url.pathname}`);

      if (init?.method === "POST" && url.pathname === LOOP_RETURNS_BASE_PATH) {
        return new Response(JSON.stringify({ return: FIXTURE_CREATED_RETURN_PAYLOAD }), {
          status: 201,
          headers: { "content-type": "application/json" },
        });
      }
      if (
        init?.method === "GET" &&
        url.pathname === `${LOOP_RETURNS_BASE_PATH}/${FIXTURE_RMA_REFERENCE}`
      ) {
        return new Response(JSON.stringify({ return: FIXTURE_INSPECTED_RETURN_PAYLOAD }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (
        init?.method === "POST" &&
        url.pathname === `${LOOP_RETURNS_BASE_PATH}/${FIXTURE_RMA_REFERENCE}/cancel`
      ) {
        return new Response(JSON.stringify({ return: FIXTURE_CANCELLED_RETURN_PAYLOAD }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
    };

    const adapter = createLoopReturnsAdapter({
      apiKey: FIXTURE_API_KEY,
      fetchImpl,
    });
    const ownedReturns = createOwnedReturnsPort(adapter);

    const created = await ownedReturns.initiateReturn(
      FIXTURE_ORDER_REF,
      "SKU-WIDGET-01",
      "damaged_in_transit",
    );
    expect(created.outcome).toBe("created");
    if (created.outcome === "created") {
      expect(created.rmaReference).toBe(FIXTURE_RMA_REFERENCE);
      expect(created.status).toBe("label_issued");
      expect(created.labelUrl).toBe("https://labels.loopreturns.com/l/rma_loop_2026_0001.pdf");
    }

    const status = await ownedReturns.checkReturnStatus(FIXTURE_RMA_REFERENCE);
    expect(status.outcome).toBe("found");
    if (status.outcome === "found") {
      expect(status.status).toBe("inspected");
    }

    const webhookBody = JSON.stringify({
      topic: "return/inspected",
      return: FIXTURE_INSPECTED_RETURN_PAYLOAD,
    });
    const signature = createHmac("sha256", FIXTURE_WEBHOOK_SECRET)
      .update(webhookBody)
      .digest("base64");
    const webhookResult = normalizeLoopReturnsWebhookEvent({
      rawBody: webhookBody,
      headers: { [LOOP_RETURNS_WEBHOOK_SIGNATURE_HEADER]: signature },
      secrets: [FIXTURE_WEBHOOK_SECRET],
    });
    expect(webhookResult.ok).toBe(true);
    if (webhookResult.ok) {
      expect(webhookResult.status).toBe("inspected");
    }

    const cancelled = await ownedReturns.cancelOpenReturn(FIXTURE_RMA_REFERENCE);
    expect(cancelled).toEqual({
      outcome: "cancelled",
      rmaReference: FIXTURE_RMA_REFERENCE,
      status: "cancelled",
      retryable: false,
    });

    expect(observedCalls).toEqual([
      `POST ${LOOP_RETURNS_BASE_PATH}`,
      `GET ${LOOP_RETURNS_BASE_PATH}/${FIXTURE_RMA_REFERENCE}`,
      `POST ${LOOP_RETURNS_BASE_PATH}/${FIXTURE_RMA_REFERENCE}/cancel`,
    ]);
  });

  it("(b) negative control: unmounting owned/returns-port.ts fails closed", async () => {
    const unmounted = createOwnedReturnsPort(null);

    await expect(
      unmounted.initiateReturn(FIXTURE_ORDER_REF, "SKU-WIDGET-01", "damaged"),
    ).rejects.toThrow(/RETURNS_PORT_UNMOUNTED/u);

    await expect(unmounted.checkReturnStatus(FIXTURE_RMA_REFERENCE)).rejects.toThrow(
      /RETURNS_PORT_UNMOUNTED/u,
    );

    await expect(unmounted.cancelOpenReturn(FIXTURE_RMA_REFERENCE)).rejects.toThrow(
      /RETURNS_PORT_UNMOUNTED/u,
    );
  });
});
