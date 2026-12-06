import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type {
  DispatchEvidence,
  FulfillmentDispatchRequest,
  FulfillmentObservation,
  FulfillmentReadbackResult,
  FulfillmentReconciliationObservation,
} from "@openlup/platform/fulfillment/contracts";
import {
  createScriptedFulfillmentFake,
  runFulfillmentAdapterConformance,
  type FulfillmentAdapterTestSubject,
} from "@openlup/platform/fulfillment/testing";
import { validateRecipeManifest } from "@openlup/platform/recipe-guardrails";
import {
  SHIPMONK_MAPPER_VERSION,
  SHIPMONK_ORIGINS,
  SHIPMONK_PROVIDER_REF,
  createShipMonkFulfillmentAdapter,
  createShipMonkHttpClient,
  createShipMonkWebhookVerifier,
  projectShipMonkStaticCapabilities,
  shipmonkFulfillmentCapabilities,
  type ShipMonkFetchLike,
  type ShipMonkOrderRecord,
} from "../server/index.js";
import {
  FIXTURE_EARLIER_ISO,
  FIXTURE_LATER_ISO,
  FIXTURE_NOW_ISO,
  FIXTURE_SENSITIVE_CANARIES,
  FIXTURE_STORE_ID,
  FIXTURE_WEBHOOK_SECRET_PRIMARY,
  FIXTURE_WEBHOOK_SECRET_ROTATED,
  approveFixtureTrackingUrl,
  buildDispatchRequest,
  buildShipMonkOrderPayload,
  buildSignedShipMonkWebhookInput,
} from "./fixtures.js";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const RECIPE_ROOT = resolve(THIS_DIR, "..");

function collectRelativeFiles(dir: string, root: string): string[] {
  const entries = readdirSync(dir, { withFileTypes: true });
  const collected: string[] = [];
  for (const entry of entries) {
    const full = resolve(dir, entry.name);
    if (entry.isDirectory()) collected.push(...collectRelativeFiles(full, root));
    else if (entry.isFile()) collected.push(relative(root, full).replace(/\\/gu, "/"));
  }
  return collected.sort();
}

function independentEvidenceRef(digestHex: string): `evidence:${string}` {
  const hex = digestHex.slice(0, 32).padEnd(32, "0");
  const variant = ((parseInt(hex.slice(16, 17), 16) & 0x3) | 0x8).toString(16);
  return `evidence:${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function expectedDispatchEvidenceFor(req: FulfillmentDispatchRequest): DispatchEvidence {
  const orderKey = (req.parcelRef ?? req.fulfillmentRef).trim();
  const state = req.recipient.subdivision?.trim() || undefined;
  const wire = {
    order_key: orderKey,
    order_number: (req.orderNumber?.trim() || req.orderRef.trim()).slice(0, 128),
    ...(req.selection.serviceRef ? { shipping_service: req.selection.serviceRef.trim() } : {}),
    shipping_address: {
      name: req.recipient.name?.trim() || "Recipient",
      street1: req.recipient.line1.trim(),
      ...(req.recipient.line2 ? { street2: req.recipient.line2 } : {}),
      city: req.recipient.city.trim(),
      ...(state ? { state } : {}),
      zip: req.recipient.postalCode.trim(),
      country_code: req.recipient.country.trim().toUpperCase(),
      ...(req.recipient.email ? { email: req.recipient.email } : {}),
      ...(req.recipient.phone ? { phone: req.recipient.phone } : {}),
    },
    items: req.lines.map((line) => ({ sku: line.skuRef.trim(), quantity: line.quantity })),
  };
  return {
    commandFingerprint: createHash("sha256").update(JSON.stringify(wire), "utf8").digest("hex"),
    contactRevision: { ...req.contactRevision },
    providerRef: SHIPMONK_PROVIDER_REF,
    carrierRef: req.selection.carrierRef,
    serviceRef: req.selection.serviceRef,
    transcript: {
      itemCount: req.lines.length,
      items: req.lines.map((line) => ({
        skuRef: line.skuRef,
        quantity: line.quantity,
        lotRef: line.lotRef ?? null,
        expirationDate: line.expirationDate ?? null,
      })),
      deliveryKind: "courier",
      pickupPointRef: null,
    },
  };
}

function expectedWebhookObservation(params: {
  readonly rawBody: Uint8Array;
  readonly externalRef: string;
  readonly orderKey: string | null;
  readonly orderNumber: string | null;
  readonly providerFulfillmentRef: string;
  readonly primary: string;
  readonly subStatus: string | null;
  readonly canonicalStatus: FulfillmentObservation["fact"]["canonicalStatus"];
  readonly eventKind: FulfillmentObservation["eventKind"];
  readonly recovery: NonNullable<FulfillmentObservation["intake"]>["recovery"];
  readonly occurredAt: string;
  readonly occurrenceKey: string;
  readonly trackingRefs: FulfillmentObservation["trackingRefs"];
  readonly diagnostics?: FulfillmentObservation["diagnostics"];
}): { readonly kind: "verified"; readonly observation: FulfillmentObservation } {
  const digest = createHash("sha256").update(params.rawBody).digest("hex");
  const eventKey = `shipmonk:${params.externalRef}:${params.eventKind}:${params.canonicalStatus}:${params.occurredAt}:${params.occurrenceKey}`;
  const factId = `sm_fact_${createHash("sha256").update(eventKey).digest("hex").slice(0, 24)}`;
  return {
    kind: "verified",
    observation: {
      eventKey,
      correlation: {
        orderRef: null,
        fulfillmentRef: null,
        externalRef: params.externalRef,
        orderNumber: params.orderNumber,
        providerFulfillmentRef: params.providerFulfillmentRef,
        parcelRef: params.orderKey ?? params.orderNumber,
      },
      providerStatus: { primary: params.primary, subStatus: params.subStatus },
      fact: {
        schemaVersion: 1,
        mapperVersion: SHIPMONK_MAPPER_VERSION,
        factId,
        providerKind: SHIPMONK_PROVIDER_REF,
        fulfillmentReference: params.externalRef,
        canonicalStatus: params.canonicalStatus,
        provenance: { source: "provider_webhook", authority: "provider_asserted" },
        occurredAt: params.occurredAt,
        receivedAt: FIXTURE_NOW_ISO,
        rawEvent: { reference: independentEvidenceRef(digest), digestAlgorithm: "sha256", digest },
      },
      eventKind: params.eventKind,
      firstReceivedAt: FIXTURE_NOW_ISO,
      trackingRefs: params.trackingRefs,
      intake: { occurredAt: params.occurredAt, occurrenceKey: params.occurrenceKey, recovery: params.recovery },
      ...(params.diagnostics ? { diagnostics: params.diagnostics } : {}),
    },
  };
}

function expectedFoundReadback(params: {
  readonly externalRef: string;
  readonly id: string;
  readonly orderKey: string | null;
  readonly orderNumber: string | null;
  readonly primary: string;
  readonly subStatus: string | null;
  readonly canonicalStatus: FulfillmentObservation["fact"]["canonicalStatus"];
  readonly eventKind: FulfillmentObservation["eventKind"];
  readonly recovery: NonNullable<FulfillmentObservation["intake"]>["recovery"];
  readonly source: "provider_response" | "provider_reconciliation";
  readonly fulfillmentRef: string | null;
  readonly providerFulfillmentRef: string;
  readonly trackingRefs: FulfillmentObservation["trackingRefs"];
}): Extract<FulfillmentReadbackResult, { kind: "found" }> {
  const canonicalSnapshot = JSON.stringify({
    id: params.id,
    order_key: params.orderKey,
    status: params.primary,
    shipmentStatus: params.subStatus,
    updatedAt: FIXTURE_NOW_ISO,
  });
  const digest = createHash("sha256").update(canonicalSnapshot, "utf8").digest("hex");
  const occurrenceKey = `sm_rb_${digest.slice(0, 24)}`;
  const eventKey = `shipmonk:${params.externalRef}:${params.eventKind}:${params.canonicalStatus}:${FIXTURE_NOW_ISO}:${occurrenceKey}`;
  const factId = `sm_fact_${createHash("sha256").update(eventKey).digest("hex").slice(0, 24)}`;
  return {
    kind: "found",
    externalRef: params.externalRef,
    createdAt: FIXTURE_EARLIER_ISO,
    updatedAt: FIXTURE_NOW_ISO,
    observation: {
      eventKey,
      correlation: {
        orderRef: null,
        fulfillmentRef: params.fulfillmentRef,
        externalRef: params.externalRef,
        orderNumber: params.orderNumber,
        providerFulfillmentRef: params.providerFulfillmentRef,
        parcelRef: params.orderKey ?? params.orderNumber,
      },
      providerStatus: { primary: params.primary, subStatus: params.subStatus },
      fact: {
        schemaVersion: 1,
        mapperVersion: SHIPMONK_MAPPER_VERSION,
        factId,
        providerKind: SHIPMONK_PROVIDER_REF,
        fulfillmentReference: params.externalRef,
        canonicalStatus: params.canonicalStatus,
        provenance: { source: params.source, authority: "provider_asserted" },
        occurredAt: FIXTURE_NOW_ISO,
        receivedAt: FIXTURE_NOW_ISO,
        rawEvent: { reference: independentEvidenceRef(digest), digestAlgorithm: "sha256", digest },
      },
      eventKind: params.eventKind,
      firstReceivedAt: FIXTURE_NOW_ISO,
      trackingRefs: params.trackingRefs,
      intake: { occurredAt: FIXTURE_NOW_ISO, occurrenceKey, recovery: params.recovery },
    },
  };
}

describe("recipes/fulfillment/shipmonk — manifest, schema & inventory parity", () => {
  it("validates recipe.json via validateRecipeManifest and rejects invalid manifests", () => {
    const manifest = JSON.parse(readFileSync(resolve(RECIPE_ROOT, "recipe.json"), "utf8"));
    expect(validateRecipeManifest(manifest)).toEqual({ ok: true, errors: [] });
    const bad = validateRecipeManifest({ ...manifest, egressOrigins: ["http://bad.shipmonk.com"], unknownKey: 1 });
    expect(bad.ok).toBe(false);
    expect(bad.errors.length).toBeGreaterThanOrEqual(2);
  });

  it("matches staticCapabilities and exact disk allFiles inventory", () => {
    const manifest = JSON.parse(readFileSync(resolve(RECIPE_ROOT, "recipe.json"), "utf8"));
    expect(manifest.staticCapabilities).toEqual(projectShipMonkStaticCapabilities());
    expect(manifest.providerKind).toBe(shipmonkFulfillmentCapabilities.providerRef);
    expect(manifest.files.allFiles).toEqual(collectRelativeFiles(RECIPE_ROOT, RECIPE_ROOT));
  });
});

describe("recipes/fulfillment/shipmonk — official full-mode conformance, US subdivision & cancellation", () => {
  it("passes runFulfillmentAdapterConformance(..., { mode: 'full' }) and forwards recipient.subdivision to state", async () => {
    let ioCount = 0;
    const beforeFake = createScriptedFulfillmentFake<{ dispatch: undefined }>();
    beforeFake.enqueue("dispatch", { kind: "transport-before-submission" });
    const afterFake = createScriptedFulfillmentFake<{ dispatch: undefined }>();
    afterFake.enqueue("dispatch", { kind: "transport-after-submission" });
    const httpFake = createScriptedFulfillmentFake<{ dispatch: { status: number } }>();
    httpFake.enqueue("dispatch", { kind: "http-failure", status: 503, response: { status: 503 } });

    const transmittedPayloads: Record<string, unknown>[] = [];
    let createCallIndex = 0;
    let keyCallIndex = 0;
    let listCallIndex = 0;

    const orderShipped: ShipMonkOrderRecord = {
      id: "sm_200203",
      order_key: "SM-RB-SHIPPED",
      order_number: "ORD-RB-SHP",
      status: "fulfilled",
      created_at: FIXTURE_EARLIER_ISO,
      updated_at: FIXTURE_NOW_ISO,
      shipments: [
        {
          id: "shp_700203",
          status: "in_transit",
          tracking_number: "794644790138",
          carrier: "FedEx",
          tracking_url: "https://track.carrier.example/794644790138",
          updated_at: FIXTURE_NOW_ISO,
        },
      ],
    };
    const orderReturned: ShipMonkOrderRecord = {
      id: "sm_200201",
      order_key: "SM-RB-RETURNED",
      order_number: "ORD-RB-RET",
      status: "returned",
      created_at: FIXTURE_EARLIER_ISO,
      updated_at: FIXTURE_NOW_ISO,
      shipments: [{ id: "shp_700201", status: "returned", updated_at: FIXTURE_EARLIER_ISO }],
    };
    const orderLost: ShipMonkOrderRecord = {
      id: "sm_200202",
      order_key: "SM-RB-LOST",
      order_number: "ORD-RB-LOST",
      status: "processing",
      created_at: FIXTURE_EARLIER_ISO,
      updated_at: FIXTURE_NOW_ISO,
      shipments: [{ id: "shp_700202", status: "delivery_exception", updated_at: FIXTURE_EARLIER_ISO }],
    };
    const pageA: ShipMonkOrderRecord = { id: "sm_300101", order_key: "SM-PG-01", order_number: "ORD-PG-01", status: "picking", created_at: FIXTURE_EARLIER_ISO, updated_at: FIXTURE_NOW_ISO };
    const pageB: ShipMonkOrderRecord = { id: "sm_300102", order_key: "SM-PG-02", order_number: "ORD-PG-02", status: "fulfilled", created_at: FIXTURE_EARLIER_ISO, updated_at: FIXTURE_NOW_ISO };
    const pageC: ShipMonkOrderRecord = { id: "sm_300103", order_key: "SM-PG-03", order_number: "ORD-PG-03", status: "unfulfilled", created_at: FIXTURE_EARLIER_ISO, updated_at: FIXTURE_NOW_ISO };

    const fetchImpl: ShipMonkFetchLike = async (input, init) => {
      ioCount += 1;
      const urlString = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const url = new URL(urlString);
      const method = (init?.method ?? "GET").toUpperCase();
      expect(url.origin).toBe(SHIPMONK_ORIGINS.sandbox);
      expect(init?.redirect).toBe("error");
      expect(new Headers(init?.headers).get("api-key")).toBe(FIXTURE_SENSITIVE_CANARIES.apiKey);

      if (method === "POST" && url.pathname === "/v1/orders") {
        const parsed = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        transmittedPayloads.push(parsed);
        createCallIndex += 1;
        if (createCallIndex === 1) {
          return new Response(
            JSON.stringify({ id: "sm_900101", order_key: parsed["order_key"], status: "unfulfilled" }),
            { status: 201, headers: { "content-type": "application/json" } },
          );
        }
        if (createCallIndex === 2) {
          return new Response(JSON.stringify({ error: "Invalid zip" }), { status: 422 });
        }
        if (createCallIndex === 3) {
          await afterFake.invoke("dispatch");
          throw new Error("unreachable");
        }
        if (createCallIndex === 4) {
          const outcome = await httpFake.invoke("dispatch");
          return new Response("unavailable", { status: outcome.status });
        }
      }

      if (method === "POST" && url.pathname === "/v1/orders/sm_900101/cancel") {
        return new Response(JSON.stringify({ id: "sm_900101", status: "cancelled" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }

      if (method === "GET" && url.pathname.startsWith("/v1/orders/")) {
        const id = decodeURIComponent(url.pathname.slice("/v1/orders/".length));
        if (id === orderShipped.id) return new Response(JSON.stringify(buildShipMonkOrderPayload(orderShipped)), { status: 200 });
        if (id === orderReturned.id) return new Response(JSON.stringify(buildShipMonkOrderPayload(orderReturned)), { status: 200 });
        if (id === orderLost.id) return new Response(JSON.stringify(buildShipMonkOrderPayload(orderLost)), { status: 200 });
        if (id === "sm_999404") return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
        if (id === "sm_999503") return new Response("unavailable", { status: 503 });
      }

      if (method === "GET" && url.pathname === "/v1/orders") {
        listCallIndex += 1;
        if (listCallIndex === 1) return new Response(JSON.stringify({ orders: [buildShipMonkOrderPayload(pageA), buildShipMonkOrderPayload(pageB)] }), { status: 200 });
        if (listCallIndex === 2) return new Response(JSON.stringify({ orders: [buildShipMonkOrderPayload(pageC)] }), { status: 200 });
        if (listCallIndex === 3) return new Response(JSON.stringify({ orders: [] }), { status: 200 });
        return new Response("unavailable", { status: 503 });
      }

      throw new Error(`unexpected request: ${method} ${urlString}`);
    };

    const client = createShipMonkHttpClient({
      environment: "sandbox",
      storeId: FIXTURE_STORE_ID,
      fetchImpl,
      apiKey: async () => {
        keyCallIndex += 1;
        if (keyCallIndex === 3) await beforeFake.invoke("dispatch");
        return FIXTURE_SENSITIVE_CANARIES.apiKey;
      },
    });

    const adapter = createShipMonkFulfillmentAdapter({
      client,
      webhookSigningSecrets: [FIXTURE_WEBHOOK_SECRET_PRIMARY],
      clock: () => FIXTURE_NOW_ISO,
      selected: true,
      ready: true,
      approveTrackingUrl: approveFixtureTrackingUrl,
    });

    const reqAccepted = buildDispatchRequest({ requestKey: "req_sm_acc", fulfillmentRef: "ful_sm_acc", parcelRef: "SM-ORD-ACC" });
    const reqAddrBefore = buildDispatchRequest({ requestKey: "req_sm_ab", fulfillmentRef: "ful_sm_ab", parcelRef: "SM-ORD-AB", recipientOverrides: { line1: " " } });
    const reqAddrAfter = buildDispatchRequest({ requestKey: "req_sm_aa", fulfillmentRef: "ful_sm_aa", parcelRef: "SM-ORD-AA" });
    const reqTb = buildDispatchRequest({ requestKey: "req_sm_tb", fulfillmentRef: "ful_sm_tb", parcelRef: "SM-ORD-TB" });
    const reqTa = buildDispatchRequest({ requestKey: "req_sm_ta", fulfillmentRef: "ful_sm_ta", parcelRef: "SM-ORD-TA" });
    const reqHttp = buildDispatchRequest({ requestKey: "req_sm_503", fulfillmentRef: "ful_sm_503", parcelRef: "SM-ORD-503" });
    const reqLocker = buildDispatchRequest({
      requestKey: "req_sm_lck",
      fulfillmentRef: "ful_sm_lck",
      parcelRef: "SM-ORD-LCK",
      selectionOverrides: {
        deliveryKind: "parcel-locker",
        pickupPoint: { id: "L1", provider: "l", name: "L", address: { line1: "1 St", postalCode: "33131", city: "Miami", country: "US" } },
      },
    });

    const expAcc = expectedDispatchEvidenceFor(reqAccepted);
    const expAa = expectedDispatchEvidenceFor(reqAddrAfter);
    const expTb = expectedDispatchEvidenceFor(reqTb);
    const expTa = expectedDispatchEvidenceFor(reqTa);
    const expHttp = expectedDispatchEvidenceFor(reqHttp);

    const obsDup = buildSignedShipMonkWebhookInput({
      event: "shipment.shipped",
      orderId: "sm_800001",
      orderKey: "SM-OBS-DUP",
      orderNumber: "ORD-OBS-DUP",
      orderStatus: "fulfilled",
      shipmentStatus: "in_transit",
      shipmentId: "shp_dup_01",
      updatedAt: FIXTURE_NOW_ISO,
      trackingNumber: "794644790139",
      carrier: "FedEx",
      trackingUrl: `https://track.carrier.example/794644790139?sig=${FIXTURE_SENSITIVE_CANARIES.signedTrackingToken}`,
    });
    const expObsDup = expectedWebhookObservation({
      rawBody: obsDup.rawBody,
      externalRef: "sm_800001",
      orderKey: "SM-OBS-DUP",
      orderNumber: "ORD-OBS-DUP",
      providerFulfillmentRef: "shp_dup_01",
      primary: "fulfilled",
      subStatus: "in_transit",
      canonicalStatus: "in_transit",
      eventKind: "order.shipped",
      recovery: null,
      occurredAt: FIXTURE_NOW_ISO,
      occurrenceKey: "shp_dup_01",
      trackingRefs: [{ trackingNumber: "794644790139", carrierRef: "fedex", serviceRef: null, publicUrl: null }],
      diagnostics: { admission: { rejectedTrackingRefs: 0, rejectedTrackingUrls: 1 }, redactedFieldCount: 1 },
    });

    const obsNewer = buildSignedShipMonkWebhookInput({
      event: "shipment.delivered",
      orderId: "sm_800002",
      orderKey: "SM-OBS-OOO",
      orderNumber: "ORD-OBS-OOO",
      orderStatus: "delivered",
      shipmentStatus: "delivered",
      shipmentId: "shp_ooo_01",
      updatedAt: FIXTURE_LATER_ISO,
    });
    const expObsNewer = expectedWebhookObservation({
      rawBody: obsNewer.rawBody,
      externalRef: "sm_800002",
      orderKey: "SM-OBS-OOO",
      orderNumber: "ORD-OBS-OOO",
      providerFulfillmentRef: "shp_ooo_01",
      primary: "delivered",
      subStatus: "delivered",
      canonicalStatus: "delivered",
      eventKind: "order.delivered",
      recovery: null,
      occurredAt: FIXTURE_LATER_ISO,
      occurrenceKey: "shp_ooo_01",
      trackingRefs: [],
    });

    const obsOlder = buildSignedShipMonkWebhookInput({
      event: "shipment.shipped",
      orderId: "sm_800002",
      orderKey: "SM-OBS-OOO",
      orderNumber: "ORD-OBS-OOO",
      orderStatus: "fulfilled",
      shipmentStatus: "in_transit",
      shipmentId: "shp_ooo_01",
      updatedAt: FIXTURE_EARLIER_ISO,
    });
    const expObsOlder = expectedWebhookObservation({
      rawBody: obsOlder.rawBody,
      externalRef: "sm_800002",
      orderKey: "SM-OBS-OOO",
      orderNumber: "ORD-OBS-OOO",
      providerFulfillmentRef: "shp_ooo_01",
      primary: "fulfilled",
      subStatus: "in_transit",
      canonicalStatus: "in_transit",
      eventKind: "order.shipped",
      recovery: null,
      occurredAt: FIXTURE_EARLIER_ISO,
      occurrenceKey: "shp_ooo_01",
      trackingRefs: [],
    });

    const obsAuthFail = buildSignedShipMonkWebhookInput({
      event: "shipment.delivered",
      orderId: "sm_800003",
      orderStatus: "delivered",
      tamperSignature: true,
    });

    const expectedRbShipped = expectedFoundReadback({
      externalRef: orderShipped.id,
      id: orderShipped.id,
      orderKey: "SM-RB-SHIPPED",
      orderNumber: "ORD-RB-SHP",
      primary: "fulfilled",
      subStatus: "in_transit",
      canonicalStatus: "in_transit",
      eventKind: "order.shipped",
      recovery: null,
      source: "provider_response",
      fulfillmentRef: "ful_rb_shipped",
      providerFulfillmentRef: "shp_700203",
      trackingRefs: [{ trackingNumber: "794644790138", carrierRef: "fedex", serviceRef: null, publicUrl: "https://track.carrier.example/794644790138" }],
    });
    const expectedRbReturned = expectedFoundReadback({
      externalRef: orderReturned.id,
      id: orderReturned.id,
      orderKey: "SM-RB-RETURNED",
      orderNumber: "ORD-RB-RET",
      primary: "returned",
      subStatus: "returned",
      canonicalStatus: "exception",
      eventKind: "parcel.exception",
      recovery: "manual",
      source: "provider_response",
      fulfillmentRef: "ful_rb_returned",
      providerFulfillmentRef: "shp_700201",
      trackingRefs: [],
    });
    const expectedRbLost = expectedFoundReadback({
      externalRef: orderLost.id,
      id: orderLost.id,
      orderKey: "SM-RB-LOST",
      orderNumber: "ORD-RB-LOST",
      primary: "processing",
      subStatus: "delivery_exception",
      canonicalStatus: "exception",
      eventKind: "parcel.exception",
      recovery: "delivery_only",
      source: "provider_response",
      fulfillmentRef: "ful_rb_lost",
      providerFulfillmentRef: "shp_700202",
      trackingRefs: [],
    });

    const pageFullRows: FulfillmentReconciliationObservation[] = [
      expectedFoundReadback({ externalRef: pageA.id, id: pageA.id, orderKey: "SM-PG-01", orderNumber: "ORD-PG-01", primary: "picking", subStatus: null, canonicalStatus: "picking", eventKind: "order.processing_started", recovery: null, source: "provider_reconciliation", fulfillmentRef: null, providerFulfillmentRef: pageA.id, trackingRefs: [] }),
      expectedFoundReadback({ externalRef: pageB.id, id: pageB.id, orderKey: "SM-PG-02", orderNumber: "ORD-PG-02", primary: "fulfilled", subStatus: null, canonicalStatus: "in_transit", eventKind: "order.shipped", recovery: null, source: "provider_reconciliation", fulfillmentRef: null, providerFulfillmentRef: pageB.id, trackingRefs: [] }),
    ];
    const pageShortRows: FulfillmentReconciliationObservation[] = [
      expectedFoundReadback({ externalRef: pageC.id, id: pageC.id, orderKey: "SM-PG-03", orderNumber: "ORD-PG-03", primary: "unfulfilled", subStatus: null, canonicalStatus: "provider_received", eventKind: "order.processing_started", recovery: null, source: "provider_reconciliation", fulfillmentRef: null, providerFulfillmentRef: pageC.id, trackingRefs: [] }),
    ];

    const unsupportedSync = { kind: "refused" as const, refusal: { reason: "unsupported" as const, phase: "sync" as const, retryable: false as const } };

    const subject: FulfillmentAdapterTestSubject = {
      subjectId: "recipe:fulfillment/shipmonk",
      adapter,
      approveTrackingUrl: approveFixtureTrackingUrl,
      readIoCount: () => ioCount,
      sensitiveValues: Object.values(FIXTURE_SENSITIVE_CANARIES),
      fixtures: {
        dispatch: [
          {
            input: reqAccepted,
            expectedPrepare: { kind: "prepared", evidence: expAcc },
            expectedDispatch: {
              kind: "accepted",
              externalRef: "sm_900101",
              evidence: expAcc,
              providerAttemptKey: `shipmonk:attempt:${expAcc.commandFingerprint.slice(0, 24)}`,
              labelKey: "shipmonk:receipt:sm_900101",
              receiptKey: "shipmonk:receipt:sm_900101",
            },
            replay: true,
          },
          { input: reqAddrBefore, expectedPrepare: { kind: "refused", refusal: { reason: "not_dispatchable", phase: "prepare", retryable: false } } },
          {
            input: reqAddrAfter,
            expectedPrepare: { kind: "prepared", evidence: expAa },
            expectedDispatch: {
              kind: "not_dispatched",
              effectMayHaveSucceeded: false,
              refusal: { reason: "not_dispatchable", phase: "dispatch", retryable: false },
              error: { code: "SHIPMONK_HTTP_422", status: 422, retryable: false, mayHaveSucceeded: false, submissionAttempted: true, responseBodyRead: false },
            },
          },
          {
            input: reqTb,
            expectedPrepare: { kind: "prepared", evidence: expTb },
            expectedDispatch: {
              kind: "not_dispatched",
              effectMayHaveSucceeded: false,
              refusal: { reason: "io_failure", phase: "dispatch", retryable: true },
              error: { code: "SHIPMONK_TRANSPORT_BEFORE_SUBMISSION", status: null, retryable: true, mayHaveSucceeded: false, submissionAttempted: false, responseBodyRead: false },
            },
          },
          {
            input: reqTa,
            expectedPrepare: { kind: "prepared", evidence: expTa },
            expectedDispatch: {
              kind: "unknown",
              effectMayHaveSucceeded: true,
              refusal: { reason: "io_failure", phase: "dispatch", retryable: true },
              error: { code: "SHIPMONK_TIMEOUT", status: null, retryable: true, mayHaveSucceeded: true, submissionAttempted: true, responseBodyRead: false },
            },
            replay: true,
          },
          {
            input: reqHttp,
            expectedPrepare: { kind: "prepared", evidence: expHttp },
            expectedDispatch: {
              kind: "unknown",
              effectMayHaveSucceeded: true,
              refusal: { reason: "io_failure", phase: "dispatch", retryable: true },
              error: { code: "SHIPMONK_HTTP_503", status: 503, retryable: true, mayHaveSucceeded: true, submissionAttempted: true, responseBodyRead: false },
            },
            replay: true,
          },
          { input: reqLocker, expectedPrepare: { kind: "refused", refusal: { reason: "unsupported", phase: "prepare", retryable: false } } },
        ],
        label: {
          create: [{ input: [reqAccepted], expected: { kind: "refused", refusal: { reason: "unsupported", phase: "dispatch", retryable: false } } }],
          read: [{ input: [{ objectRef: "obj_001", mediaType: "application/pdf", externalRef: "sm_900101" }], expected: { kind: "refused", refusal: { reason: "unsupported", phase: "dispatch", retryable: false } } }],
          void: [{ input: [{ parcelRef: "sm_900101", document: null }], expected: { providerDeletion: "unconfirmed", labelDeleted: false, canProceed: false, refusal: { reason: "unsupported", phase: "dispatch", retryable: false } } }],
        },
        observation: [
          { input: [obsDup], expected: expObsDup },
          { input: [obsDup], expected: expObsDup },
          { input: [obsNewer], expected: expObsNewer },
          { input: [obsOlder], expected: expObsOlder },
          { input: [obsAuthFail], expected: { kind: "refused", refusal: { reason: "untrusted", phase: "verify", retryable: false } } },
        ],
        readback: [
          { input: [{ providerRef: SHIPMONK_PROVIDER_REF, requestKey: "req_rb_shipped", fulfillmentRef: "ful_rb_shipped", externalRef: orderShipped.id, mode: "parcel" }], expected: expectedRbShipped },
          { input: [{ providerRef: SHIPMONK_PROVIDER_REF, requestKey: "req_rb_returned", fulfillmentRef: "ful_rb_returned", externalRef: orderReturned.id, mode: "parcel" }], expected: expectedRbReturned },
          { input: [{ providerRef: SHIPMONK_PROVIDER_REF, requestKey: "req_rb_lost", fulfillmentRef: "ful_rb_lost", externalRef: orderLost.id, mode: "parcel" }], expected: expectedRbLost },
          { input: [{ providerRef: SHIPMONK_PROVIDER_REF, requestKey: "req_rb_missing", fulfillmentRef: "ful_rb_missing", externalRef: "sm_999404", mode: "parcel" }], expected: { kind: "unknown", refusal: { reason: "local_missing", phase: "readback", retryable: false } }, localMissing: true },
          { input: [{ providerRef: SHIPMONK_PROVIDER_REF, requestKey: "req_rb_503", fulfillmentRef: "ful_rb_503", externalRef: "sm_999503", mode: "command" }], expected: { kind: "unknown", refusal: { reason: "io_failure", phase: "readback", retryable: true } } },
        ],
        stockSync: [{ operation: "getStock", input: [], expected: unsupportedSync }],
        productSync: [{ operation: "listStockedSkus", input: [], expected: unsupportedSync }],
      },
      certification: {
        profile: "adapter",
        dispatch: {
          addressBeforeSubmission: 1,
          addressAfterSubmission: 2,
          transport: {
            "transport-before-submission": { fixture: 3, calls: beforeFake.calls },
            "transport-after-submission": { fixture: 4, calls: afterFake.calls },
            "http-failure": { fixture: 5, calls: httpFake.calls },
          },
        },
        observation: { duplicate: [0, 1], outOfOrder: [2, 3], authenticationFailure: 4 },
        exceptions: { returned: 1, lostCoarse: 2 },
        paging: {
          full: { input: { page: 0, size: 2 }, expected: { kind: "page", rows: pageFullRows } },
          short: { input: { page: 1, size: 2 }, expected: { kind: "page", rows: pageShortRows } },
          empty: { input: { page: 2, size: 2 }, expected: { kind: "page", rows: [] } },
          exhausted: { input: { page: 3, size: 2 }, expected: { kind: "page_exhausted" } },
          failure: {
            input: { page: 0, size: 2 },
            expected: {
              kind: "failed",
              refusal: { reason: "io_failure", phase: "readback", retryable: true },
              error: { code: "SHIPMONK_HTTP_503", status: 503, retryable: true, mayHaveSucceeded: false, submissionAttempted: true, responseBodyRead: false },
            },
          },
        },
        snapshotOnly: true,
      },
    };

    const result = await runFulfillmentAdapterConformance([subject], { mode: "full" });
    expect(result.subjects).toHaveLength(1);
    expect((transmittedPayloads[0]!["shipping_address"] as Record<string, unknown>)["state"]).toBe("FL");
    expect(transmittedPayloads[0]!["store_id"]).toBe(FIXTURE_STORE_ID);
    expect(await client.cancelOrder("sm_900101")).toEqual({ cancelled: true, orderId: "sm_900101" });
  });

  it("supports zero-downtime webhook secret rotation for x-shipmonk-signature", async () => {
    const verifier = createShipMonkWebhookVerifier({
      webhookSigningSecrets: [FIXTURE_WEBHOOK_SECRET_PRIMARY, FIXTURE_WEBHOOK_SECRET_ROTATED],
    });
    const signed = buildSignedShipMonkWebhookInput({
      event: "order.cancelled",
      orderId: "sm_909090",
      orderStatus: "cancelled",
      secret: FIXTURE_WEBHOOK_SECRET_ROTATED,
    });
    const res = await verifier.verifyAndNormalize(signed);
    expect(res.kind).toBe("verified");
    if (res.kind === "verified") expect(res.observation.fact.canonicalStatus).toBe("cancelled");
  });
});
