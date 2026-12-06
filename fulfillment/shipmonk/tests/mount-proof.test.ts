import { describe, expect, it } from "vitest";
import {
  createFulfillmentProviderRegistry,
  createFulfillmentServices,
  fulfillmentIngressHttpResult,
  readFulfillmentCapabilities,
  runFulfillmentReconciliationPage,
  verifyAndNormalizeFulfillmentObservation,
} from "@openlup/platform/fulfillment";
import type {
  DispatchRecord,
  FulfillmentDispatchRequest,
  FulfillmentObservation,
  FulfillmentStorePort,
} from "@openlup/platform/fulfillment/contracts";
import {
  SHIPMONK_PROVIDER_REF,
  createShipMonkFulfillmentAdapter,
  createShipMonkHttpClient,
  shipmonkFulfillmentCapabilities,
  type ShipMonkFetchLike,
} from "../server/index.js";
import {
  FIXTURE_EARLIER_ISO,
  FIXTURE_NOW_ISO,
  FIXTURE_SENSITIVE_CANARIES,
  FIXTURE_WEBHOOK_SECRET_PRIMARY,
  FIXTURE_WEBHOOK_SECRET_ROTATED,
  approveFixtureTrackingUrl,
  buildDispatchRequest,
  buildShipMonkOrderPayload,
  buildSignedShipMonkWebhookInput,
} from "./fixtures.js";

function createInMemoryFulfillmentStore(candidate: FulfillmentDispatchRequest): {
  readonly store: FulfillmentStorePort;
  readonly records: Map<string, DispatchRecord>;
} {
  const records = new Map<string, DispatchRecord>();
  const byDispatchRef = new Map<string, DispatchRecord>();
  const seenAttemptKeys = new Set<string>();

  const store: FulfillmentStorePort = {
    async read(requestKey) { return records.get(requestKey) ?? null; },
    async readCandidate(fulfillmentRef) { return fulfillmentRef === candidate.fulfillmentRef ? candidate : null; },
    async prepare(fulfillmentRef) {
      if (fulfillmentRef !== candidate.fulfillmentRef) return { disposition: "withheld", contactRevision: null };
      return { disposition: "ready", contactRevision: candidate.contactRevision.revision };
    },
    async claim(input) {
      const existing = records.get(input.requestKey);
      if (existing) return { kind: "claimed", record: { ...existing, replayed: true } };
      const dispatchRef = `dsp_${input.requestKey}`;
      const record: DispatchRecord = {
        dispatchRef,
        requestKey: input.requestKey,
        fulfillmentRef: input.fulfillmentRef,
        orderRef: input.orderRef,
        parcelRef: input.parcelRef,
        externalRef: null,
        mode: input.mode,
        status: "draft",
        evidence: input.evidence,
        replayed: false,
      };
      records.set(input.requestKey, record);
      byDispatchRef.set(dispatchRef, record);
      return { kind: "claimed", record };
    },
    async recordProviderAttempt(attemptKey) {
      const replayed = seenAttemptKeys.has(attemptKey);
      seenAttemptKeys.add(attemptKey);
      return { replayed };
    },
    async begin(input) {
      const current = byDispatchRef.get(input.dispatchRef);
      if (!current) return { kind: "refused", refusal: { reason: "local_missing", phase: "begin", retryable: false } };
      if (current.status === "created") return { kind: "begun", record: current, begun: false, replayed: true };
      const updated: DispatchRecord = { ...current, status: "submitting", replayed: false };
      records.set(updated.requestKey, updated);
      byDispatchRef.set(updated.dispatchRef, updated);
      return { kind: "begun", record: updated, begun: true, replayed: false };
    },
    async finalize(input) {
      const current = byDispatchRef.get(input.dispatchRef)!;
      const updated: DispatchRecord =
        input.result.kind === "accepted"
          ? { ...current, status: "uncertain", externalRef: input.result.externalRef, evidence: input.result.evidence, acceptance: input.result, replayed: false }
          : input.result.kind === "not_dispatched"
            ? { ...current, status: "failed", replayed: false }
            : { ...current, status: "uncertain", replayed: false };
      records.set(updated.requestKey, updated);
      byDispatchRef.set(updated.dispatchRef, updated);
      return updated;
    },
    async acknowledge(input) {
      const current = byDispatchRef.get(input.dispatchRef)!;
      const replayed = current.status === "created";
      const updated: DispatchRecord = { ...current, status: "created", externalRef: input.acceptance.externalRef, acceptance: input.acceptance, replayed };
      records.set(updated.requestKey, updated);
      byDispatchRef.set(updated.dispatchRef, updated);
      return { acknowledged: true, replayed, record: updated };
    },
    async markStaleSubmissionsUncertain() { return 0; },
  };
  return { store, records };
}

describe("recipes/fulfillment/shipmonk — Stage 3 real-flow mount proof", () => {
  it("mounts into createFulfillmentProviderRegistry and completes dispatch, webhook ingress, and reconciliation", async () => {
    const sentBodies: Record<string, unknown>[] = [];
    const fetchImpl: ShipMonkFetchLike = async (input, init) => {
      const urlString = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const url = new URL(urlString);
      const method = (init?.method ?? "GET").toUpperCase();
      if (method === "POST" && url.pathname === "/v1/orders") {
        sentBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        return new Response(JSON.stringify({ id: "sm_900101", order_key: "SM-MOUNT-01", status: "unfulfilled" }), { status: 201 });
      }
      if (method === "GET" && url.pathname === "/v1/orders") {
        const page = Number(url.searchParams.get("page"));
        const orders =
          page === 1
            ? [
                buildShipMonkOrderPayload({
                  id: "sm_900101",
                  order_key: "SM-MOUNT-01",
                  order_number: "ORD-SM-MOUNT",
                  status: "fulfilled",
                  created_at: FIXTURE_EARLIER_ISO,
                  updated_at: FIXTURE_NOW_ISO,
                  shipments: [
                    {
                      id: "shp_mount_01",
                      status: "in_transit",
                      tracking_number: "794644790999",
                      carrier: "FedEx",
                      tracking_url: "https://track.carrier.example/794644790999",
                      updated_at: FIXTURE_NOW_ISO,
                    },
                  ],
                }),
              ]
            : [];
        return new Response(JSON.stringify({ orders }), { status: 200 });
      }
      throw new Error(`unexpected request: ${method} ${urlString}`);
    };

    const client = createShipMonkHttpClient({
      environment: "sandbox",
      apiKey: FIXTURE_SENSITIVE_CANARIES.apiKey,
      fetchImpl,
    });
    const adapter = createShipMonkFulfillmentAdapter({
      client,
      webhookSigningSecrets: [FIXTURE_WEBHOOK_SECRET_PRIMARY],
      clock: () => FIXTURE_NOW_ISO,
      selected: true,
      ready: true,
      approveTrackingUrl: approveFixtureTrackingUrl,
    });

    const registry = createFulfillmentProviderRegistry([adapter]);
    expect(registry.refs()).toEqual([SHIPMONK_PROVIDER_REF]);
    const mounted = registry.requireAdapter(SHIPMONK_PROVIDER_REF);

    expect(
      readFulfillmentCapabilities([shipmonkFulfillmentCapabilities], {
        providerRef: SHIPMONK_PROVIDER_REF,
        carrierRef: null,
        serviceRef: "FedEx_Ground",
        deliveryKind: "courier",
        pickupPoint: null,
      }),
    ).toEqual({ kind: "refused", refusal: { reason: "disabled", phase: "selection", retryable: false } });

    const candidate = buildDispatchRequest({
      requestKey: "req_sm_mount",
      fulfillmentRef: "ful_sm_mount",
      orderRef: "ord_sm_mount",
      orderNumber: "ORD-SM-MOUNT",
      parcelRef: "SM-MOUNT-01",
      recipientOverrides: { subdivision: "TX", city: "Austin", postalCode: "78701" },
    });
    const { store, records } = createInMemoryFulfillmentStore(candidate);
    const services = createFulfillmentServices({
      enabled: true,
      selection: candidate.selection,
      capability: mounted.capabilities,
      store,
      provider: mounted.dispatch,
      readiness: async () => ({ ready: true }),
      listCandidates: async () => [candidate],
      keys: {
        request: (req) => req.requestKey,
        mappedAttempt: (k, i) => `attempt:${k}:${i}`,
        acceptance: (f) => ({ providerAttemptKey: `acc:${f}`, labelKey: `lbl:${f}` }),
      },
      config: { mode: "live", batchLimit: 10 },
      now: () => new Date(FIXTURE_NOW_ISO),
    });

    const dispatchRes = await services.runDispatch();
    expect("ok" in dispatchRes && dispatchRes.ok).toBe(true);
    expect(records.get("req_sm_mount")?.externalRef).toBe("sm_900101");
    expect((sentBodies[0]!["shipping_address"] as Record<string, unknown>)["state"]).toBe("TX");

    const seen = new Map<string, FulfillmentObservation>();
    const webhook = buildSignedShipMonkWebhookInput({
      event: "shipment.delivered",
      orderId: "sm_900101",
      orderKey: "SM-MOUNT-01",
      orderNumber: "ORD-SM-MOUNT",
      orderStatus: "delivered",
      shipmentStatus: "delivered",
      shipmentId: "shp_mount_01",
      trackingNumber: "794644790999",
      carrier: "FedEx",
      trackingUrl: "https://track.carrier.example/794644790999",
    });
    const ingress = await verifyAndNormalizeFulfillmentObservation({
      enabled: true,
      approveTrackingUrl: approveFixtureTrackingUrl,
      provider: mounted.observation!,
      verification: webhook,
      localPersistence: {
        async recordObservation(obs) {
          const existing = seen.get(obs.eventKey);
          if (existing) return { replayed: true, receiptId: obs.eventKey, observation: existing };
          seen.set(obs.eventKey, obs);
          return { replayed: false, receiptId: obs.eventKey, observation: obs };
        },
        async markProcessed() {},
      },
      lifecycle: {
        async findDispatchRef(obs) {
          return obs.correlation.externalRef === "sm_900101"
            ? { orderRef: "ord_sm_mount", fulfillmentRef: "ful_sm_mount", dispatchRef: "req_sm_mount", externalRef: "sm_900101" }
            : null;
        },
        async acknowledgeDispatchAcceptance() {},
        async recordStatusEvidence() { return { replayed: false }; },
        effects: {
          async markProviderStockConsumed() { return { replayed: false }; },
          async markHandedOver() { return { replayed: false }; },
          async recordTrackingReference() { return { replayed: false, readBack: true }; },
        },
        keys: { stock: (r) => r, handoff: (r) => r, tracking: (e, n) => `${e}:${n}` },
        classifyFailure: () => "other",
      },
    });
    expect(ingress.kind).toBe("processed");
    expect(fulfillmentIngressHttpResult(ingress)).toEqual({ status: 200, messageClass: "accepted" });

    const recon = await runFulfillmentReconciliationPage({
      provider: mounted.reconciliation!,
      pageSize: 1,
      checkpoint: null,
      localPersistence: {
        readLocalFulfillmentStatus: async () => "provider_received",
        latestStatusOccurredAt: async () => FIXTURE_EARLIER_ISO,
        readHandedOverAt: async () => null,
      },
      lifecycle: {
        findDispatchRef: async (e) =>
          e.correlation.externalRef === "sm_900101"
            ? { orderRef: "ord_sm_mount", fulfillmentRef: "ful_sm_mount", dispatchRef: "req_sm_mount", externalRef: "sm_900101" }
            : null,
        acknowledgeDispatchAcceptance: async () => {},
        recordStatusEvidence: async () => ({ replayed: false }),
        recordQuarantine: async () => ({ replayed: false }),
        recordProviderException: async () => ({ replayed: false }),
        readDeliveryCarrier: async () => ({ carrierRef: "fedex", serviceRef: "FedEx_Ground" }),
        trackingCodecs: {
          approveTrackingUrl: approveFixtureTrackingUrl,
          normalizeCarrier: ({ carrierRef }) => carrierRef,
          publicUrl: (_c, num) => `https://track.carrier.example/${num}`,
        },
        effects: {
          markProviderStockConsumed: async () => ({ replayed: false }),
          markHandedOver: async () => ({ replayed: false }),
          recordTrackingReference: async () => ({ replayed: false, readBack: true }),
        },
        keys: { stock: (r) => r, handoff: (r) => r, tracking: (e, n) => `${e}:${n}` },
        invoiceFailure: () => ({ permanent: false, identifier: null, sqlstate: null, benign: false }),
        classifyStateConflict: () => null,
      },
    });
    expect(recon.status).toBe(200);
    expect(recon.result.updated).toBe(1);
  });

  it("enforces negative controls: detached registry and wrong HMAC secret", async () => {
    const emptyRegistry = createFulfillmentProviderRegistry([]);
    expect(() => emptyRegistry.requireAdapter(SHIPMONK_PROVIDER_REF)).toThrow(
      `unknown_fulfillment_provider_ref:${SHIPMONK_PROVIDER_REF}`,
    );

    const silentClient = createShipMonkHttpClient({
      environment: "sandbox",
      apiKey: FIXTURE_SENSITIVE_CANARIES.apiKey,
      fetchImpl: async () => { throw new Error("should_not_call_network"); },
    });
    const wrongKeyAdapter = createShipMonkFulfillmentAdapter({
      client: silentClient,
      webhookSigningSecrets: [FIXTURE_WEBHOOK_SECRET_ROTATED],
      clock: () => FIXTURE_NOW_ISO,
      selected: true,
      ready: true,
    });
    const signed = buildSignedShipMonkWebhookInput({
      event: "shipment.delivered",
      orderId: "sm_909091",
      orderStatus: "delivered",
      secret: FIXTURE_WEBHOOK_SECRET_PRIMARY,
    });
    expect(await wrongKeyAdapter.observation!.verifyAndNormalize(signed)).toEqual({
      kind: "refused",
      refusal: { reason: "untrusted", phase: "verify", retryable: false },
    });
  });
});
