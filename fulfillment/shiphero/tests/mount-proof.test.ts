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
  SHIPHERO_PROVIDER_REF,
  createShipHeroFulfillmentAdapter,
  createShipHeroGraphQlClient,
  shipheroFulfillmentCapabilities,
  type ShipHeroFetchLike,
} from "../server/index.js";
import {
  FIXTURE_EARLIER_ISO,
  FIXTURE_NOW_ISO,
  FIXTURE_SENSITIVE_CANARIES,
  FIXTURE_WEBHOOK_SECRET_PRIMARY,
  FIXTURE_WEBHOOK_SECRET_ROTATED,
  approveFixtureTrackingUrl,
  buildDispatchRequest,
  buildShipHeroOrderNode,
  buildSignedShipHeroWebhookInput,
} from "./fixtures.js";

function createInMemoryFulfillmentStore(candidate: FulfillmentDispatchRequest): {
  readonly store: FulfillmentStorePort;
  readonly records: Map<string, DispatchRecord>;
} {
  const records = new Map<string, DispatchRecord>();
  const byDispatchRef = new Map<string, DispatchRecord>();
  const seenAttemptKeys = new Set<string>();

  const store: FulfillmentStorePort = {
    async read(requestKey) {
      return records.get(requestKey) ?? null;
    },
    async readCandidate(fulfillmentRef) {
      return fulfillmentRef === candidate.fulfillmentRef ? candidate : null;
    },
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
    async markStaleSubmissionsUncertain() {
      return 0;
    },
  };

  return { store, records };
}

describe("recipes/fulfillment/shiphero — Stage 3 real-flow mount proof", () => {
  it("mounts into createFulfillmentProviderRegistry and completes dispatch, webhook ingress, and reconciliation", async () => {
    const sentPayloads: Record<string, unknown>[] = [];
    let listCalls = 0;

    const fetchImpl: ShipHeroFetchLike = async (_input, init) => {
      const parsed = JSON.parse(String(init?.body ?? "{}")) as {
        query: string;
        variables: Record<string, unknown>;
      };
      if (parsed.query.includes("order_create")) {
        sentPayloads.push(parsed.variables["data"] as Record<string, unknown>);
        return new Response(
          JSON.stringify({
            data: {
              order_create: {
                request_id: "req_mount",
                order: {
                  id: "T3JkZXI6OTAwMTAx",
                  legacy_id: 900101,
                  order_number: "SH-MOUNT-01",
                  fulfillment_status: "pending",
                  order_date: FIXTURE_NOW_ISO,
                },
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (parsed.query.includes("query ListOrders")) {
        listCalls += 1;
        const edges =
          listCalls === 1
            ? [
                {
                  node: buildShipHeroOrderNode({
                    id: "T3JkZXI6OTAwMTAx",
                    order_number: "SH-MOUNT-01",
                    fulfillment_status: "fulfilled",
                    order_date: FIXTURE_EARLIER_ISO,
                    updated_at: FIXTURE_NOW_ISO,
                    shipments: [
                      {
                        id: "SHP-MOUNT-01",
                        status: "shipped",
                        created_date: FIXTURE_NOW_ISO,
                        shipping_labels: [
                          {
                            tracking_number: "1Z999AA10987654321",
                            carrier: "UPS",
                            tracking_url: "https://track.carrier.example/1Z999AA10987654321",
                          },
                        ],
                      },
                    ],
                  }),
                },
              ]
            : [];
        return new Response(
          JSON.stringify({ data: { orders: { request_id: `p_${listCalls}`, data: { edges } } } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      throw new Error(`unexpected query: ${parsed.query}`);
    };

    const client = createShipHeroGraphQlClient({
      token: FIXTURE_SENSITIVE_CANARIES.apiToken,
      fetchImpl,
    });
    const adapter = createShipHeroFulfillmentAdapter({
      client,
      webhookSigningSecrets: [FIXTURE_WEBHOOK_SECRET_PRIMARY],
      clock: () => FIXTURE_NOW_ISO,
      selected: true,
      ready: true,
      approveTrackingUrl: approveFixtureTrackingUrl,
    });

    const registry = createFulfillmentProviderRegistry([adapter]);
    expect(registry.refs()).toEqual([SHIPHERO_PROVIDER_REF]);
    const mounted = registry.requireAdapter(SHIPHERO_PROVIDER_REF);

    expect(
      readFulfillmentCapabilities([shipheroFulfillmentCapabilities], {
        providerRef: SHIPHERO_PROVIDER_REF,
        carrierRef: null,
        serviceRef: "UPS Ground",
        deliveryKind: "courier",
        pickupPoint: null,
      }),
    ).toEqual({ kind: "refused", refusal: { reason: "disabled", phase: "selection", retryable: false } });

    const candidate = buildDispatchRequest({
      requestKey: "req_sh_mount",
      fulfillmentRef: "ful_sh_mount",
      orderRef: "ord_sh_mount",
      orderNumber: "ORD-SH-MOUNT",
      parcelRef: "SH-MOUNT-01",
      recipientOverrides: { subdivision: "NY", city: "New York", postalCode: "10001" },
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
    expect(records.get("req_sh_mount")?.externalRef).toBe("T3JkZXI6OTAwMTAx");
    expect((sentPayloads[0]!["shipping_address"] as Record<string, unknown>)["state"]).toBe("NY");

    const seen = new Map<string, FulfillmentObservation>();
    const webhook = buildSignedShipHeroWebhookInput({
      webhookType: "Shipment Update",
      orderId: "T3JkZXI6OTAwMTAx",
      orderNumber: "SH-MOUNT-01",
      fulfillmentStatus: "delivered",
      shipmentStatus: "delivered",
      shipmentId: "SHP-MOUNT-01",
      trackingNumber: "1Z999AA10987654321",
      carrier: "UPS",
      trackingUrl: "https://track.carrier.example/1Z999AA10987654321",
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
          return obs.correlation.externalRef === "T3JkZXI6OTAwMTAx"
            ? { orderRef: "ord_sh_mount", fulfillmentRef: "ful_sh_mount", dispatchRef: "req_sh_mount", externalRef: "T3JkZXI6OTAwMTAx" }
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
          e.correlation.externalRef === "T3JkZXI6OTAwMTAx"
            ? { orderRef: "ord_sh_mount", fulfillmentRef: "ful_sh_mount", dispatchRef: "req_sh_mount", externalRef: "T3JkZXI6OTAwMTAx" }
            : null,
        acknowledgeDispatchAcceptance: async () => {},
        recordStatusEvidence: async () => ({ replayed: false }),
        recordQuarantine: async () => ({ replayed: false }),
        recordProviderException: async () => ({ replayed: false }),
        readDeliveryCarrier: async () => ({ carrierRef: "ups", serviceRef: "UPS Ground" }),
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
    expect(() => emptyRegistry.requireAdapter(SHIPHERO_PROVIDER_REF)).toThrow(
      `unknown_fulfillment_provider_ref:${SHIPHERO_PROVIDER_REF}`,
    );

    const silentClient = createShipHeroGraphQlClient({
      token: FIXTURE_SENSITIVE_CANARIES.apiToken,
      fetchImpl: async () => {
        throw new Error("should_not_call_network");
      },
    });
    const wrongKeyAdapter = createShipHeroFulfillmentAdapter({
      client: silentClient,
      webhookSigningSecrets: [FIXTURE_WEBHOOK_SECRET_ROTATED],
      clock: () => FIXTURE_NOW_ISO,
      selected: true,
      ready: true,
    });
    const signed = buildSignedShipHeroWebhookInput({
      webhookType: "Shipment Update",
      orderId: "T3JkZXI6OTA5MDkx",
      fulfillmentStatus: "delivered",
      secret: FIXTURE_WEBHOOK_SECRET_PRIMARY,
    });
    const refused = await wrongKeyAdapter.observation!.verifyAndNormalize(signed);
    expect(refused).toEqual({
      kind: "refused",
      refusal: { reason: "untrusted", phase: "verify", retryable: false },
    });
  });
});
