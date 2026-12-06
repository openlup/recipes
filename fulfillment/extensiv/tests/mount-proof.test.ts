import { describe, expect, it } from "vitest";
import {
  createFulfillmentProviderRegistry,
  createFulfillmentServices,
  readFulfillmentCapabilities,
  runFulfillmentReconciliationPage,
} from "@openlup/platform/fulfillment";
import type {
  DispatchRecord,
  FulfillmentDispatchRequest,
  FulfillmentStorePort,
} from "@openlup/platform/fulfillment/contracts";
import {
  EXTENSIV_PROVIDER_REF,
  EXTENSIV_TOKEN_URL,
  createExtensivFulfillmentAdapter,
  createExtensivHttpClient,
  extensivFulfillmentCapabilities,
  type ExtensivFetchLike,
} from "../server/index.js";
import {
  FIXTURE_CUSTOMER_ID,
  FIXTURE_EARLIER_ISO,
  FIXTURE_FACILITY_ID,
  FIXTURE_NOW_ISO,
  FIXTURE_SENSITIVE_CANARIES,
  FIXTURE_TPL_GUID,
  FIXTURE_USER_LOGIN_ID,
  approveFixtureTrackingUrl,
  buildDispatchRequest,
  buildExtensivOrderPayload,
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

describe("recipes/fulfillment/extensiv — Stage 3 real-flow mount proof", () => {
  it("mounts into createFulfillmentProviderRegistry and completes OAuth2 dispatch and RQL-scoped reconciliation", async () => {
    const sentBodies: Record<string, unknown>[] = [];
    const fetchImpl: ExtensivFetchLike = async (input, init) => {
      const urlString = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const url = new URL(urlString);
      const method = (init?.method ?? "GET").toUpperCase();
      if (urlString === EXTENSIV_TOKEN_URL) {
        return new Response(
          JSON.stringify({ access_token: FIXTURE_SENSITIVE_CANARIES.accessToken, expires_in: 3600 }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (method === "POST" && url.pathname === "/orders") {
        sentBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        return new Response(JSON.stringify({ readOnly: { orderId: 900101, status: 0 }, referenceNum: "EX-MOUNT-01" }), { status: 201 });
      }
      if (method === "GET" && url.pathname === "/orders") {
        const pgnum = Number(url.searchParams.get("pgnum"));
        const resourceList =
          pgnum === 1
            ? [
                buildExtensivOrderPayload({
                  orderId: 900101,
                  referenceNum: "EX-MOUNT-01",
                  poNum: "ORD-EX-MOUNT",
                  status: "Closed",
                  shipmentStatus: "InTransit",
                  trackingNumber: "1Z999AA10987654321",
                  carrier: "UPS",
                  trackingUrl: "https://track.carrier.example/1Z999AA10987654321",
                  creationDate: FIXTURE_EARLIER_ISO,
                  lastModifiedDate: FIXTURE_NOW_ISO,
                }),
              ]
            : [];
        return new Response(JSON.stringify({ resourceList }), { status: 200 });
      }
      throw new Error(`unexpected request: ${method} ${urlString}`);
    };

    const client = createExtensivHttpClient({
      customerId: FIXTURE_CUSTOMER_ID,
      facilityId: FIXTURE_FACILITY_ID,
      auth: {
        kind: "oauth2",
        clientId: "ex_client_mount",
        clientSecret: FIXTURE_SENSITIVE_CANARIES.clientSecret,
        tplGuid: FIXTURE_TPL_GUID,
        userLoginId: FIXTURE_USER_LOGIN_ID,
        clock: () => Date.parse(FIXTURE_NOW_ISO),
      },
      fetchImpl,
    });
    const adapter = createExtensivFulfillmentAdapter({
      client,
      clock: () => FIXTURE_NOW_ISO,
      selected: true,
      ready: true,
      approveTrackingUrl: approveFixtureTrackingUrl,
    });

    const registry = createFulfillmentProviderRegistry([adapter]);
    expect(registry.refs()).toEqual([EXTENSIV_PROVIDER_REF]);
    const mounted = registry.requireAdapter(EXTENSIV_PROVIDER_REF);

    expect(
      readFulfillmentCapabilities([extensivFulfillmentCapabilities], {
        providerRef: EXTENSIV_PROVIDER_REF,
        carrierRef: null,
        serviceRef: "Ground",
        deliveryKind: "courier",
        pickupPoint: null,
      }),
    ).toEqual({ kind: "refused", refusal: { reason: "disabled", phase: "selection", retryable: false } });

    const candidate = buildDispatchRequest({
      requestKey: "req_ex_mount",
      fulfillmentRef: "ful_ex_mount",
      orderRef: "ord_ex_mount",
      orderNumber: "ORD-EX-MOUNT",
      parcelRef: "EX-MOUNT-01",
      recipientOverrides: { subdivision: "GA", city: "Atlanta", postalCode: "30301" },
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
    expect(records.get("req_ex_mount")?.externalRef).toBe("900101");
    expect((sentBodies[0]!["shipTo"] as Record<string, unknown>)["state"]).toBe("GA");
    expect(sentBodies[0]!["customerIdentifier"]).toEqual({ id: FIXTURE_CUSTOMER_ID });
    expect(sentBodies[0]!["facilityIdentifier"]).toEqual({ id: FIXTURE_FACILITY_ID });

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
          e.correlation.externalRef === "900101"
            ? { orderRef: "ord_ex_mount", fulfillmentRef: "ful_ex_mount", dispatchRef: "req_ex_mount", externalRef: "900101" }
            : null,
        acknowledgeDispatchAcceptance: async () => {},
        recordStatusEvidence: async () => ({ replayed: false }),
        recordQuarantine: async () => ({ replayed: false }),
        recordProviderException: async () => ({ replayed: false }),
        readDeliveryCarrier: async () => ({ carrierRef: "ups", serviceRef: "Ground" }),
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

  it("enforces negative controls: detached registry and unready adapter", async () => {
    const emptyRegistry = createFulfillmentProviderRegistry([]);
    expect(() => emptyRegistry.requireAdapter(EXTENSIV_PROVIDER_REF)).toThrow(
      `unknown_fulfillment_provider_ref:${EXTENSIV_PROVIDER_REF}`,
    );

    let networkCalls = 0;
    const silentClient = createExtensivHttpClient({
      customerId: FIXTURE_CUSTOMER_ID,
      facilityId: FIXTURE_FACILITY_ID,
      auth: { kind: "bearer", token: FIXTURE_SENSITIVE_CANARIES.accessToken },
      fetchImpl: async () => {
        networkCalls += 1;
        throw new Error("should_not_call_network");
      },
    });
    const unreadyAdapter = createExtensivFulfillmentAdapter({
      client: silentClient,
      clock: () => FIXTURE_NOW_ISO,
      selected: true,
      ready: false,
    });
    const req = buildDispatchRequest();
    const { store } = createInMemoryFulfillmentStore(req);
    const services = createFulfillmentServices({
      enabled: true,
      selection: req.selection,
      capability: unreadyAdapter.capabilities,
      store,
      provider: unreadyAdapter.dispatch,
      readiness: async () => ({ ready: true }),
      listCandidates: async () => [req],
      keys: {
        request: (r) => r.requestKey,
        mappedAttempt: (k, i) => `${k}:${i}`,
        acceptance: (f) => ({ providerAttemptKey: `acc:${f}`, labelKey: `lbl:${f}` }),
      },
      config: { mode: "live", batchLimit: 5 },
    });
    expect(await services.runDispatch()).toEqual({
      kind: "refused",
      refusal: { reason: "not_ready", phase: "selection", retryable: false },
    });
    expect(networkCalls).toBe(0);
  });
});
