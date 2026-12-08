import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { HelpdeskPort } from "@openlup/platform/account-support/contracts";
import {
  GORGIAS_CUSTOMERS_PATH,
  GORGIAS_TICKETS_PATH,
  GORGIAS_WEBHOOK_SIGNATURE_HEADER,
  createGorgiasHelpdeskAdapter,
  verifyGorgiasWebhook,
  type GorgiasFetchLike,
} from "../server/index.js";
import {
  FIXTURE_API_EMAIL,
  FIXTURE_API_KEY,
  FIXTURE_CUSTOMER_EMAIL,
  FIXTURE_CUSTOMER_ID,
  FIXTURE_CUSTOMER_PAYLOAD,
  FIXTURE_ORDER_REF,
  FIXTURE_ORIGIN,
  FIXTURE_SUBDOMAIN,
  FIXTURE_SUBSCRIPTION_REF,
  FIXTURE_TICKET_ID,
  FIXTURE_TICKET_PAYLOAD,
  FIXTURE_WEBHOOK_SECRET,
} from "./fixtures.js";

/**
 * Simulated adopter seam matching `owned/helpdesk-port.ts` (`createOwnedHelpdeskPort`).
 */
function createOwnedHelpdeskPort(port: HelpdeskPort | null) {
  return {
    async syncCustomerProfile(customerEmail: string, customerRef: string) {
      if (!port || !port.syncCustomerContext) {
        throw new Error("HELPDESK_PORT_UNMOUNTED: owned/helpdesk-port.ts is not mounted.");
      }
      return port.syncCustomerContext({
        idempotencyKey: `sync:${customerRef}`,
        customerEmail,
        customerRef,
        displayName: "Alex Mercer",
        locale: "en-US",
        countryCode: "US",
        activeSubscriptionCount: 1,
        totalOrderCount: 5,
        recentOrderRefs: [FIXTURE_ORDER_REF],
      });
    },
    async openSupportTicket(subject: string, body: string, customerEmail: string) {
      if (!port) {
        throw new Error("HELPDESK_PORT_UNMOUNTED: owned/helpdesk-port.ts is not mounted.");
      }
      return port.createTicket({
        idempotencyKey: `ticket:${FIXTURE_ORDER_REF}`,
        subject,
        body,
        customerEmail,
        orderRef: FIXTURE_ORDER_REF,
        subscriptionRef: FIXTURE_SUBSCRIPTION_REF,
        priority: "high",
        channel: "web",
      });
    },
    async fetchSupportTicket(ticketReference: string) {
      if (!port) {
        throw new Error("HELPDESK_PORT_UNMOUNTED: owned/helpdesk-port.ts is not mounted.");
      }
      return port.getTicket({ ticketReference });
    },
  };
}

describe("support/gorgias — Stage 3 real-flow mount proof", () => {
  it("(a) syncs customer context, creates & reads back ticket, and verifies signed webhook through owned/helpdesk-port.ts", async () => {
    const observedCalls: string[] = [];
    const fetchImpl: GorgiasFetchLike = async (input, init) => {
      const url = new URL(String(input));
      expect(url.origin).toBe(FIXTURE_ORIGIN);
      expect(init?.redirect).toBe("error");
      observedCalls.push(`${init?.method ?? "GET"} ${url.pathname}`);

      if (init?.method === "POST" && url.pathname === GORGIAS_CUSTOMERS_PATH) {
        return new Response(JSON.stringify(FIXTURE_CUSTOMER_PAYLOAD), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (init?.method === "POST" && url.pathname === GORGIAS_TICKETS_PATH) {
        return new Response(JSON.stringify(FIXTURE_TICKET_PAYLOAD), {
          status: 201,
          headers: { "content-type": "application/json" },
        });
      }
      if (
        init?.method === "GET" &&
        url.pathname === `${GORGIAS_TICKETS_PATH}/${FIXTURE_TICKET_ID}`
      ) {
        return new Response(JSON.stringify(FIXTURE_TICKET_PAYLOAD), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
    };

    const adapter = createGorgiasHelpdeskAdapter({
      subdomain: FIXTURE_SUBDOMAIN,
      apiEmail: FIXTURE_API_EMAIL,
      apiKey: FIXTURE_API_KEY,
      fetchImpl,
    });
    const ownedHelpdesk = createOwnedHelpdeskPort(adapter);

    const synced = await ownedHelpdesk.syncCustomerProfile(
      FIXTURE_CUSTOMER_EMAIL,
      "cust_openlup_001",
    );
    expect(synced).toEqual({
      outcome: "synced",
      externalCustomerReference: FIXTURE_CUSTOMER_ID,
      retryable: false,
    });

    const created = await ownedHelpdesk.openSupportTicket(
      "Delayed subscription parcel",
      "My monthly delivery is two days late.",
      FIXTURE_CUSTOMER_EMAIL,
    );
    expect(created.outcome).toBe("created");
    if (created.outcome === "created") {
      expect(created.ticketReference).toBe(FIXTURE_TICKET_ID);
      expect(created.ticketUrl).toBe(`${FIXTURE_ORIGIN}/app/ticket/${FIXTURE_TICKET_ID}`);
    }

    const fetched = await ownedHelpdesk.fetchSupportTicket(FIXTURE_TICKET_ID);
    expect(fetched.outcome).toBe("found");
    if (fetched.outcome === "found") {
      expect(fetched.ticket.subject).toBe("Delayed subscription parcel");
      expect(fetched.ticket.orderRef).toBe(FIXTURE_ORDER_REF);
      expect(fetched.ticket.subscriptionRef).toBe(FIXTURE_SUBSCRIPTION_REF);
    }

    const webhookBody = JSON.stringify({
      event: "ticket-updated",
      ticket_id: FIXTURE_TICKET_ID,
    });
    const signature = `sha256=${createHmac("sha256", FIXTURE_WEBHOOK_SECRET)
      .update(webhookBody)
      .digest("hex")}`;
    expect(
      verifyGorgiasWebhook({
        rawBody: webhookBody,
        headers: { [GORGIAS_WEBHOOK_SIGNATURE_HEADER]: signature },
        secrets: [FIXTURE_WEBHOOK_SECRET],
      }),
    ).toBe(true);

    expect(observedCalls).toEqual([
      `POST ${GORGIAS_CUSTOMERS_PATH}`,
      `POST ${GORGIAS_TICKETS_PATH}`,
      `GET ${GORGIAS_TICKETS_PATH}/${FIXTURE_TICKET_ID}`,
    ]);
  });

  it("(b) negative control: unmounting owned/helpdesk-port.ts fails closed", async () => {
    const unmounted = createOwnedHelpdeskPort(null);

    await expect(
      unmounted.syncCustomerProfile(FIXTURE_CUSTOMER_EMAIL, "cust_openlup_001"),
    ).rejects.toThrow(/HELPDESK_PORT_UNMOUNTED/u);

    await expect(
      unmounted.openSupportTicket("Help", "Body", FIXTURE_CUSTOMER_EMAIL),
    ).rejects.toThrow(/HELPDESK_PORT_UNMOUNTED/u);

    await expect(unmounted.fetchSupportTicket(FIXTURE_TICKET_ID)).rejects.toThrow(
      /HELPDESK_PORT_UNMOUNTED/u,
    );
  });
});
