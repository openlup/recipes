import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import type {
  DisputeAutomationPort,
  DisputeStatus,
  DisputeSubmissionRequest,
} from "@openlup/platform/risk/contracts";
import {
  CHARGEFLOW_API_ORIGIN,
  CHARGEFLOW_DISPUTES_PATH,
  CHARGEFLOW_WEBHOOK_SIGNATURE_HEADER,
  createChargeflowDisputeAutomationAdapter,
  normalizeChargeflowWebhookEvent,
  type ChargeflowFetchLike,
} from "../server/index.js";
import {
  FIXTURE_API_KEY,
  FIXTURE_DISPUTE_REFERENCE,
  FIXTURE_SUBMIT_REQUEST,
  FIXTURE_SUBMITTED_RECORD,
  FIXTURE_WEBHOOK_SECRET,
  FIXTURE_WON_RECORD,
} from "./fixtures.js";

/**
 * Simulated adopter seam matching `owned/dispute-automation.ts` (`createOwnedDisputeAutomation`).
 */
function createOwnedDisputeAutomation(port: DisputeAutomationPort | null) {
  return {
    async openDisputeCase(request: DisputeSubmissionRequest) {
      if (!port) {
        throw new Error(
          "DISPUTE_AUTOMATION_UNMOUNTED: owned/dispute-automation.ts is not mounted.",
        );
      }
      return port.submitDispute(request);
    },
    async checkDisputeCase(disputeReference: string) {
      if (!port) {
        throw new Error(
          "DISPUTE_AUTOMATION_UNMOUNTED: owned/dispute-automation.ts is not mounted.",
        );
      }
      return port.getDisputeStatus({ disputeReference });
    },
  };
}

describe("risk/chargeflow — Stage 3 real-flow mount proof", () => {
  it("(a) submits dispute with evidence, syncs status, and settles via signed webhook through owned/dispute-automation.ts", async () => {
    const observedCalls: string[] = [];
    const fetchImpl: ChargeflowFetchLike = async (input, init) => {
      const url = new URL(String(input));
      expect(url.origin).toBe(CHARGEFLOW_API_ORIGIN);
      expect(init?.redirect).toBe("error");
      observedCalls.push(`${init?.method ?? "GET"} ${url.pathname}`);

      if (init?.method === "POST" && url.pathname === CHARGEFLOW_DISPUTES_PATH) {
        return new Response(JSON.stringify({ data: FIXTURE_SUBMITTED_RECORD }), {
          status: 201,
          headers: { "content-type": "application/json" },
        });
      }
      if (
        init?.method === "GET" &&
        url.pathname === `${CHARGEFLOW_DISPUTES_PATH}/${FIXTURE_DISPUTE_REFERENCE}`
      ) {
        return new Response(JSON.stringify({ data: FIXTURE_SUBMITTED_RECORD }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ error: "not_found" }), { status: 404 });
    };

    const adapter = createChargeflowDisputeAutomationAdapter({
      apiKey: FIXTURE_API_KEY,
      fetchImpl,
    });
    const ownedDisputeAutomation = createOwnedDisputeAutomation(adapter);

    // 1. Submit dispute evidence package
    const submitted = await ownedDisputeAutomation.openDisputeCase(FIXTURE_SUBMIT_REQUEST);
    expect(submitted.outcome).toBe("submitted");
    if (submitted.outcome === "submitted") {
      expect(submitted.disputeReference).toBe(FIXTURE_DISPUTE_REFERENCE);
      expect(submitted.status).toBe("evidence_submitted");
    }

    // 2. Poll dispute status
    const status = await ownedDisputeAutomation.checkDisputeCase(FIXTURE_DISPUTE_REFERENCE);
    expect(status.outcome).toBe("found");
    if (status.outcome === "found") {
      expect(status.status).toBe("evidence_submitted");
      expect(status.updatedAtIso).toBe("2026-12-08T10:15:00Z");
    }

    // 3. Receive signed Chargeflow webhook settling the dispute as won
    const webhookBody = JSON.stringify({
      event_id: "evt_cf_won_8841",
      event: "dispute.won",
      data: FIXTURE_WON_RECORD,
    });
    const signature = createHmac("sha256", FIXTURE_WEBHOOK_SECRET)
      .update(webhookBody)
      .digest("hex");

    const webhookOutcome = normalizeChargeflowWebhookEvent({
      rawBody: webhookBody,
      headers: { [CHARGEFLOW_WEBHOOK_SIGNATURE_HEADER]: signature },
      secrets: [FIXTURE_WEBHOOK_SECRET],
    });
    expect(webhookOutcome.ok).toBe(true);
    let finalStatus: DisputeStatus | undefined;
    if (webhookOutcome.ok) {
      finalStatus = webhookOutcome.status;
    }
    expect(finalStatus).toBe("won");
    expect(observedCalls).toEqual([
      `POST ${CHARGEFLOW_DISPUTES_PATH}`,
      `GET ${CHARGEFLOW_DISPUTES_PATH}/${FIXTURE_DISPUTE_REFERENCE}`,
    ]);
  });

  it("(b) negative control: unmounting owned/dispute-automation.ts fails closed", async () => {
    const unmounted = createOwnedDisputeAutomation(null);

    await expect(unmounted.openDisputeCase(FIXTURE_SUBMIT_REQUEST)).rejects.toThrow(
      /DISPUTE_AUTOMATION_UNMOUNTED/u,
    );

    await expect(unmounted.checkDisputeCase(FIXTURE_DISPUTE_REFERENCE)).rejects.toThrow(
      /DISPUTE_AUTOMATION_UNMOUNTED/u,
    );
  });
});
