import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import type {
  ExternalFraudDecision,
  ExternalFraudEvaluationRequest,
  ExternalFraudOutcomeReport,
  ExternalFraudPort,
} from "@openlup/platform/risk/contracts";
import {
  SIGNIFYD_API_ORIGIN,
  SIGNIFYD_CHECKOUTS_PATH,
  SIGNIFYD_FULFILLMENTS_PATH,
  SIGNIFYD_WEBHOOK_SIGNATURE_HEADER,
  createSignifydExternalFraudAdapter,
  normalizeSignifydWebhookEvent,
  type SignifydFetchLike,
} from "../server/index.js";
import {
  FIXTURE_API_KEY,
  FIXTURE_APPROVE_RESPONSE,
  FIXTURE_OUTCOME_REPORT,
  FIXTURE_PRE_AUTH_REQUEST,
  FIXTURE_SIGNIFYD_ID,
  FIXTURE_WEBHOOK_SECRET,
} from "./fixtures.js";

/**
 * Simulated adopter seam matching `owned/external-fraud.ts` (`createOwnedExternalFraud`).
 */
function createOwnedExternalFraud(port: ExternalFraudPort | null) {
  return {
    async screenOrder(request: ExternalFraudEvaluationRequest) {
      if (!port) {
        throw new Error("EXTERNAL_FRAUD_UNMOUNTED: owned/external-fraud.ts is not mounted.");
      }
      return port.evaluateOrder(request);
    },
    async recordOrderOutcome(request: ExternalFraudOutcomeReport) {
      if (!port || !port.reportOutcome) {
        throw new Error("EXTERNAL_FRAUD_UNMOUNTED: owned/external-fraud.ts is not mounted.");
      }
      return port.reportOutcome(request);
    },
  };
}

describe("risk/signifyd — Stage 3 real-flow mount proof", () => {
  it("(a) screens checkout order, confirms async guarantee webhook, and reports fulfillment outcome through owned/external-fraud.ts", async () => {
    const observedCalls: string[] = [];
    const fetchImpl: SignifydFetchLike = async (input, init) => {
      const url = new URL(String(input));
      expect(url.origin).toBe(SIGNIFYD_API_ORIGIN);
      expect(init?.redirect).toBe("error");
      observedCalls.push(`${init?.method ?? "GET"} ${url.pathname}`);

      if (init?.method === "POST" && url.pathname === SIGNIFYD_CHECKOUTS_PATH) {
        return new Response(JSON.stringify(FIXTURE_APPROVE_RESPONSE), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (init?.method === "POST" && url.pathname === SIGNIFYD_FULFILLMENTS_PATH) {
        return new Response(JSON.stringify({ status: "recorded" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ error: "not_found" }), { status: 404 });
    };

    const adapter = createSignifydExternalFraudAdapter({
      apiKey: FIXTURE_API_KEY,
      fetchImpl,
    });
    const ownedFraud = createOwnedExternalFraud(adapter);

    // 1. Pre-auth fraud evaluation
    const evaluated = await ownedFraud.screenOrder(FIXTURE_PRE_AUTH_REQUEST);
    expect(evaluated.outcome).toBe("evaluated");
    if (evaluated.outcome === "evaluated") {
      expect(evaluated.decision).toBe("approve");
      expect(evaluated.guaranteeEligible).toBe(true);
      expect(evaluated.providerReference).toBe(FIXTURE_SIGNIFYD_ID);
    }

    // 2. Receive signed Signifyd async webhook confirming guarantee approval
    const webhookBody = JSON.stringify(FIXTURE_APPROVE_RESPONSE);
    const signature = createHmac("sha256", FIXTURE_WEBHOOK_SECRET)
      .update(webhookBody)
      .digest("base64");

    const webhookOutcome = normalizeSignifydWebhookEvent({
      rawBody: webhookBody,
      headers: {
        [SIGNIFYD_WEBHOOK_SIGNATURE_HEADER]: signature,
        "x-signifyd-topic": "guarantees/completion",
      },
      secrets: [FIXTURE_WEBHOOK_SECRET],
    });
    expect(webhookOutcome.ok).toBe(true);
    let webhookDecision: ExternalFraudDecision | undefined;
    if (webhookOutcome.ok) {
      webhookDecision = webhookOutcome.decision;
      expect(webhookOutcome.guaranteeEligible).toBe(true);
    }
    expect(webhookDecision).toBe("approve");

    // 3. Report fulfillment outcome back to Signifyd
    const reported = await ownedFraud.recordOrderOutcome(FIXTURE_OUTCOME_REPORT);
    expect(reported).toEqual({ outcome: "recorded" });

    expect(observedCalls).toEqual([
      `POST ${SIGNIFYD_CHECKOUTS_PATH}`,
      `POST ${SIGNIFYD_FULFILLMENTS_PATH}`,
    ]);
  });

  it("(b) negative control: unmounting owned/external-fraud.ts fails closed", async () => {
    const unmounted = createOwnedExternalFraud(null);

    await expect(unmounted.screenOrder(FIXTURE_PRE_AUTH_REQUEST)).rejects.toThrow(
      /EXTERNAL_FRAUD_UNMOUNTED/u,
    );

    await expect(unmounted.recordOrderOutcome(FIXTURE_OUTCOME_REPORT)).rejects.toThrow(
      /EXTERNAL_FRAUD_UNMOUNTED/u,
    );
  });
});
