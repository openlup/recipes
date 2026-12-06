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
  FLEXPORT_MAPPER_VERSION,
  FLEXPORT_ORIGINS,
  FLEXPORT_PROVIDER_REF,
  createFlexportFulfillmentAdapter,
  createFlexportHttpClient,
  flexportFulfillmentCapabilities,
  projectFlexportStaticCapabilities,
  type FlexportFetchLike,
  type FlexportOrderRecord,
} from "../server/index.js";
import {
  FIXTURE_EARLIER_ISO,
  FIXTURE_NOW_ISO,
  FIXTURE_SENSITIVE_CANARIES,
  approveFixtureTrackingUrl,
  buildDispatchRequest,
  buildFlexportOrderPayload,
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
  const externalOrderId = (req.parcelRef ?? req.fulfillmentRef).trim();
  const state = req.recipient.subdivision?.trim() || undefined;
  const wire = {
    external_order_id: externalOrderId,
    order_number: (req.orderNumber?.trim() || req.orderRef.trim()).slice(0, 128),
    ...(req.selection.serviceRef ? { shipping_method: req.selection.serviceRef.trim() } : {}),
    shipping_address: {
      name: req.recipient.name?.trim() || "Recipient",
      street1: req.recipient.line1.trim(),
      ...(req.recipient.line2 ? { street2: req.recipient.line2 } : {}),
      city: req.recipient.city.trim(),
      ...(state ? { state } : {}),
      postcode: req.recipient.postalCode.trim(),
      country_code: req.recipient.country.trim().toUpperCase(),
      ...(req.recipient.email ? { email: req.recipient.email } : {}),
      ...(req.recipient.phone ? { phone: req.recipient.phone } : {}),
    },
    line_items: req.lines.map((line) => ({ sku: line.skuRef.trim(), quantity: line.quantity })),
  };
  return {
    commandFingerprint: createHash("sha256").update(JSON.stringify(wire), "utf8").digest("hex"),
    contactRevision: { ...req.contactRevision },
    providerRef: FLEXPORT_PROVIDER_REF,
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

function expectedFoundReadback(params: {
  readonly externalRef: string;
  readonly id: string;
  readonly externalOrderId: string | null;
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
    external_order_id: params.externalOrderId,
    status: params.primary,
    shipmentStatus: params.subStatus,
    updatedAt: FIXTURE_NOW_ISO,
  });
  const digest = createHash("sha256").update(canonicalSnapshot, "utf8").digest("hex");
  const occurrenceKey = `fp_rb_${digest.slice(0, 24)}`;
  const eventKey = `flexport:${params.externalRef}:${params.eventKind}:${params.canonicalStatus}:${FIXTURE_NOW_ISO}:${occurrenceKey}`;
  const factId = `fp_fact_${createHash("sha256").update(eventKey).digest("hex").slice(0, 24)}`;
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
        parcelRef: params.externalOrderId ?? params.orderNumber,
      },
      providerStatus: { primary: params.primary, subStatus: params.subStatus },
      fact: {
        schemaVersion: 1,
        mapperVersion: FLEXPORT_MAPPER_VERSION,
        factId,
        providerKind: FLEXPORT_PROVIDER_REF,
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

describe("recipes/fulfillment/flexport — manifest, schema & inventory parity", () => {
  it("validates recipe.json via validateRecipeManifest and rejects invalid manifests", () => {
    const manifest = JSON.parse(readFileSync(resolve(RECIPE_ROOT, "recipe.json"), "utf8"));
    expect(validateRecipeManifest(manifest)).toEqual({ ok: true, errors: [] });
    const bad = validateRecipeManifest({ ...manifest, egressOrigins: ["http://bad.flexport.com"], extraField: 1 });
    expect(bad.ok).toBe(false);
    expect(bad.errors.length).toBeGreaterThanOrEqual(2);
  });

  it("matches staticCapabilities and exact disk allFiles inventory", () => {
    const manifest = JSON.parse(readFileSync(resolve(RECIPE_ROOT, "recipe.json"), "utf8"));
    expect(manifest.staticCapabilities).toEqual(projectFlexportStaticCapabilities());
    expect(manifest.providerKind).toBe(flexportFulfillmentCapabilities.providerRef);
    expect(manifest.files.allFiles).toEqual(collectRelativeFiles(RECIPE_ROOT, RECIPE_ROOT));
  });
});

describe("recipes/fulfillment/flexport — official full-mode conformance, OAuth2, US subdivision & cancellation", () => {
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
    let tokenCallIndex = 0;
    let listCallIndex = 0;

    const orderShipped: FlexportOrderRecord = {
      id: "fp_200203",
      external_order_id: "FP-RB-SHIPPED",
      order_number: "ORD-RB-SHP",
      status: "fulfilled",
      created_at: FIXTURE_EARLIER_ISO,
      updated_at: FIXTURE_NOW_ISO,
      shipments: [
        {
          id: "shp_700203",
          status: "in_transit",
          tracking_number: "9400111899223344556677",
          carrier: "USPS",
          tracking_url: "https://track.carrier.example/9400111899223344556677",
          updated_at: FIXTURE_NOW_ISO,
        },
      ],
    };
    const orderReturned: FlexportOrderRecord = {
      id: "fp_200201",
      external_order_id: "FP-RB-RETURNED",
      order_number: "ORD-RB-RET",
      status: "returned",
      created_at: FIXTURE_EARLIER_ISO,
      updated_at: FIXTURE_NOW_ISO,
      shipments: [{ id: "shp_700201", status: "returned", updated_at: FIXTURE_EARLIER_ISO }],
    };
    const orderLost: FlexportOrderRecord = {
      id: "fp_200202",
      external_order_id: "FP-RB-LOST",
      order_number: "ORD-RB-LOST",
      status: "processing",
      created_at: FIXTURE_EARLIER_ISO,
      updated_at: FIXTURE_NOW_ISO,
      shipments: [{ id: "shp_700202", status: "delivery_exception", updated_at: FIXTURE_EARLIER_ISO }],
    };
    const pageA: FlexportOrderRecord = { id: "fp_300101", external_order_id: "FP-PG-01", order_number: "ORD-PG-01", status: "picking", created_at: FIXTURE_EARLIER_ISO, updated_at: FIXTURE_NOW_ISO };
    const pageB: FlexportOrderRecord = { id: "fp_300102", external_order_id: "FP-PG-02", order_number: "ORD-PG-02", status: "fulfilled", created_at: FIXTURE_EARLIER_ISO, updated_at: FIXTURE_NOW_ISO };
    const pageC: FlexportOrderRecord = { id: "fp_300103", external_order_id: "FP-PG-03", order_number: "ORD-PG-03", status: "pending", created_at: FIXTURE_EARLIER_ISO, updated_at: FIXTURE_NOW_ISO };

    const fetchImpl: FlexportFetchLike = async (input, init) => {
      ioCount += 1;
      const urlString = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const url = new URL(urlString);
      const method = (init?.method ?? "GET").toUpperCase();
      expect(url.origin).toBe(FLEXPORT_ORIGINS.sandbox);
      expect(init?.redirect).toBe("error");
      expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${FIXTURE_SENSITIVE_CANARIES.accessToken}`);

      if (method === "POST" && url.pathname === "/orders") {
        const parsed = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        transmittedPayloads.push(parsed);
        createCallIndex += 1;
        if (createCallIndex === 1) {
          return new Response(
            JSON.stringify({ id: "fp_900101", external_order_id: parsed["external_order_id"], status: "pending" }),
            { status: 201, headers: { "content-type": "application/json" } },
          );
        }
        if (createCallIndex === 2) return new Response(JSON.stringify({ error: "Invalid postcode" }), { status: 422 });
        if (createCallIndex === 3) {
          await afterFake.invoke("dispatch");
          throw new Error("unreachable");
        }
        if (createCallIndex === 4) {
          const outcome = await httpFake.invoke("dispatch");
          return new Response("unavailable", { status: outcome.status });
        }
      }

      if (method === "POST" && url.pathname === "/orders/fp_900101/cancel") {
        return new Response(JSON.stringify({ id: "fp_900101", status: "cancelled" }), { status: 200 });
      }

      if (method === "GET" && url.pathname.startsWith("/orders/")) {
        const id = decodeURIComponent(url.pathname.slice("/orders/".length));
        if (id === orderShipped.id) return new Response(JSON.stringify(buildFlexportOrderPayload(orderShipped)), { status: 200 });
        if (id === orderReturned.id) return new Response(JSON.stringify(buildFlexportOrderPayload(orderReturned)), { status: 200 });
        if (id === orderLost.id) return new Response(JSON.stringify(buildFlexportOrderPayload(orderLost)), { status: 200 });
        if (id === "fp_999404") return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
        if (id === "fp_999503") return new Response("unavailable", { status: 503 });
      }

      if (method === "GET" && url.pathname === "/orders") {
        listCallIndex += 1;
        if (listCallIndex === 1) return new Response(JSON.stringify({ orders: [buildFlexportOrderPayload(pageA), buildFlexportOrderPayload(pageB)] }), { status: 200 });
        if (listCallIndex === 2) return new Response(JSON.stringify({ orders: [buildFlexportOrderPayload(pageC)] }), { status: 200 });
        if (listCallIndex === 3) return new Response(JSON.stringify({ orders: [] }), { status: 200 });
        return new Response("unavailable", { status: 503 });
      }

      throw new Error(`unexpected request: ${method} ${urlString}`);
    };

    const client = createFlexportHttpClient({
      environment: "sandbox",
      fetchImpl,
      auth: {
        kind: "bearer",
        token: async () => {
          tokenCallIndex += 1;
          if (tokenCallIndex === 3) await beforeFake.invoke("dispatch");
          return FIXTURE_SENSITIVE_CANARIES.accessToken;
        },
      },
    });

    const adapter = createFlexportFulfillmentAdapter({
      client,
      clock: () => FIXTURE_NOW_ISO,
      selected: true,
      ready: true,
      approveTrackingUrl: approveFixtureTrackingUrl,
    });

    const reqAccepted = buildDispatchRequest({ requestKey: "req_fp_acc", fulfillmentRef: "ful_fp_acc", parcelRef: "FP-ORD-ACC" });
    const reqAddrBefore = buildDispatchRequest({ requestKey: "req_fp_ab", fulfillmentRef: "ful_fp_ab", parcelRef: "FP-ORD-AB", recipientOverrides: { line1: " " } });
    const reqAddrAfter = buildDispatchRequest({ requestKey: "req_fp_aa", fulfillmentRef: "ful_fp_aa", parcelRef: "FP-ORD-AA" });
    const reqTb = buildDispatchRequest({ requestKey: "req_fp_tb", fulfillmentRef: "ful_fp_tb", parcelRef: "FP-ORD-TB" });
    const reqTa = buildDispatchRequest({ requestKey: "req_fp_ta", fulfillmentRef: "ful_fp_ta", parcelRef: "FP-ORD-TA" });
    const reqHttp = buildDispatchRequest({ requestKey: "req_fp_503", fulfillmentRef: "ful_fp_503", parcelRef: "FP-ORD-503" });
    const reqLocker = buildDispatchRequest({
      requestKey: "req_fp_lck",
      fulfillmentRef: "ful_fp_lck",
      parcelRef: "FP-ORD-LCK",
      selectionOverrides: {
        deliveryKind: "parcel-locker",
        pickupPoint: { id: "L1", provider: "l", name: "L", address: { line1: "1 St", postalCode: "98109", city: "Seattle", country: "US" } },
      },
    });

    const expAcc = expectedDispatchEvidenceFor(reqAccepted);
    const expAa = expectedDispatchEvidenceFor(reqAddrAfter);
    const expTb = expectedDispatchEvidenceFor(reqTb);
    const expTa = expectedDispatchEvidenceFor(reqTa);
    const expHttp = expectedDispatchEvidenceFor(reqHttp);

    const expectedRbShipped = expectedFoundReadback({
      externalRef: orderShipped.id,
      id: orderShipped.id,
      externalOrderId: "FP-RB-SHIPPED",
      orderNumber: "ORD-RB-SHP",
      primary: "fulfilled",
      subStatus: "in_transit",
      canonicalStatus: "in_transit",
      eventKind: "order.shipped",
      recovery: null,
      source: "provider_response",
      fulfillmentRef: "ful_rb_shipped",
      providerFulfillmentRef: "shp_700203",
      trackingRefs: [{ trackingNumber: "9400111899223344556677", carrierRef: "usps", serviceRef: null, publicUrl: "https://track.carrier.example/9400111899223344556677" }],
    });
    const expectedRbReturned = expectedFoundReadback({
      externalRef: orderReturned.id,
      id: orderReturned.id,
      externalOrderId: "FP-RB-RETURNED",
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
      externalOrderId: "FP-RB-LOST",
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
      expectedFoundReadback({ externalRef: pageA.id, id: pageA.id, externalOrderId: "FP-PG-01", orderNumber: "ORD-PG-01", primary: "picking", subStatus: null, canonicalStatus: "picking", eventKind: "order.processing_started", recovery: null, source: "provider_reconciliation", fulfillmentRef: null, providerFulfillmentRef: pageA.id, trackingRefs: [] }),
      expectedFoundReadback({ externalRef: pageB.id, id: pageB.id, externalOrderId: "FP-PG-02", orderNumber: "ORD-PG-02", primary: "fulfilled", subStatus: null, canonicalStatus: "in_transit", eventKind: "order.shipped", recovery: null, source: "provider_reconciliation", fulfillmentRef: null, providerFulfillmentRef: pageB.id, trackingRefs: [] }),
    ];
    const pageShortRows: FulfillmentReconciliationObservation[] = [
      expectedFoundReadback({ externalRef: pageC.id, id: pageC.id, externalOrderId: "FP-PG-03", orderNumber: "ORD-PG-03", primary: "pending", subStatus: null, canonicalStatus: "provider_received", eventKind: "order.processing_started", recovery: null, source: "provider_reconciliation", fulfillmentRef: null, providerFulfillmentRef: pageC.id, trackingRefs: [] }),
    ];

    const unsupportedSync = { kind: "refused" as const, refusal: { reason: "unsupported" as const, phase: "sync" as const, retryable: false as const } };

    const subject: FulfillmentAdapterTestSubject = {
      subjectId: "recipe:fulfillment/flexport",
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
              externalRef: "fp_900101",
              evidence: expAcc,
              providerAttemptKey: `flexport:attempt:${expAcc.commandFingerprint.slice(0, 24)}`,
              labelKey: "flexport:receipt:fp_900101",
              receiptKey: "flexport:receipt:fp_900101",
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
              error: { code: "FLEXPORT_HTTP_422", status: 422, retryable: false, mayHaveSucceeded: false, submissionAttempted: true, responseBodyRead: false },
            },
          },
          {
            input: reqTb,
            expectedPrepare: { kind: "prepared", evidence: expTb },
            expectedDispatch: {
              kind: "not_dispatched",
              effectMayHaveSucceeded: false,
              refusal: { reason: "io_failure", phase: "dispatch", retryable: true },
              error: { code: "FLEXPORT_TRANSPORT_BEFORE_SUBMISSION", status: null, retryable: true, mayHaveSucceeded: false, submissionAttempted: false, responseBodyRead: false },
            },
          },
          {
            input: reqTa,
            expectedPrepare: { kind: "prepared", evidence: expTa },
            expectedDispatch: {
              kind: "unknown",
              effectMayHaveSucceeded: true,
              refusal: { reason: "io_failure", phase: "dispatch", retryable: true },
              error: { code: "FLEXPORT_TIMEOUT", status: null, retryable: true, mayHaveSucceeded: true, submissionAttempted: true, responseBodyRead: false },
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
              error: { code: "FLEXPORT_HTTP_503", status: 503, retryable: true, mayHaveSucceeded: true, submissionAttempted: true, responseBodyRead: false },
            },
            replay: true,
          },
          { input: reqLocker, expectedPrepare: { kind: "refused", refusal: { reason: "unsupported", phase: "prepare", retryable: false } } },
        ],
        label: {
          create: [{ input: [reqAccepted], expected: { kind: "refused", refusal: { reason: "unsupported", phase: "dispatch", retryable: false } } }],
          read: [{ input: [{ objectRef: "obj_001", mediaType: "application/pdf", externalRef: "fp_900101" }], expected: { kind: "refused", refusal: { reason: "unsupported", phase: "dispatch", retryable: false } } }],
          void: [{ input: [{ parcelRef: "fp_900101", document: null }], expected: { providerDeletion: "unconfirmed", labelDeleted: false, canProceed: false, refusal: { reason: "unsupported", phase: "dispatch", retryable: false } } }],
        },
        observation: [
          {
            input: [{ rawBody: new TextEncoder().encode("{}"), headers: {}, receivedAt: FIXTURE_NOW_ISO }],
            expected: { kind: "refused", refusal: { reason: "unsupported", phase: "verify", retryable: false } },
          },
        ],
        readback: [
          { input: [{ providerRef: FLEXPORT_PROVIDER_REF, requestKey: "req_rb_shipped", fulfillmentRef: "ful_rb_shipped", externalRef: orderShipped.id, mode: "parcel" }], expected: expectedRbShipped },
          { input: [{ providerRef: FLEXPORT_PROVIDER_REF, requestKey: "req_rb_returned", fulfillmentRef: "ful_rb_returned", externalRef: orderReturned.id, mode: "parcel" }], expected: expectedRbReturned },
          { input: [{ providerRef: FLEXPORT_PROVIDER_REF, requestKey: "req_rb_lost", fulfillmentRef: "ful_rb_lost", externalRef: orderLost.id, mode: "parcel" }], expected: expectedRbLost },
          { input: [{ providerRef: FLEXPORT_PROVIDER_REF, requestKey: "req_rb_missing", fulfillmentRef: "ful_rb_missing", externalRef: "fp_999404", mode: "parcel" }], expected: { kind: "unknown", refusal: { reason: "local_missing", phase: "readback", retryable: false } }, localMissing: true },
          { input: [{ providerRef: FLEXPORT_PROVIDER_REF, requestKey: "req_rb_503", fulfillmentRef: "ful_rb_503", externalRef: "fp_999503", mode: "command" }], expected: { kind: "unknown", refusal: { reason: "io_failure", phase: "readback", retryable: true } } },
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
              error: { code: "FLEXPORT_HTTP_503", status: 503, retryable: true, mayHaveSucceeded: false, submissionAttempted: true, responseBodyRead: false },
            },
          },
        },
        snapshotOnly: true,
      },
    };

    const result = await runFulfillmentAdapterConformance([subject], { mode: "full" });
    expect(result.subjects).toHaveLength(1);
    expect((transmittedPayloads[0]!["shipping_address"] as Record<string, unknown>)["state"]).toBe("WA");
    expect(await client.cancelOrder("fp_900101")).toEqual({ cancelled: true, orderId: "fp_900101" });
  });

  it("exchanges OAuth2 client_credentials via /oauth/token and caches access token", async () => {
    let tokenFetches = 0;
    const oauthClient = createFlexportHttpClient({
      environment: "sandbox",
      auth: {
        kind: "oauth2",
        clientId: "fp_client_id_01",
        clientSecret: FIXTURE_SENSITIVE_CANARIES.clientSecret,
        clock: () => Date.parse(FIXTURE_NOW_ISO),
      },
      fetchImpl: async (input, init) => {
        const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
        if (url.pathname === "/oauth/token") {
          tokenFetches += 1;
          return new Response(
            JSON.stringify({ access_token: FIXTURE_SENSITIVE_CANARIES.accessToken, expires_in: 3600, token_type: "Bearer" }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${FIXTURE_SENSITIVE_CANARIES.accessToken}`);
        return new Response(JSON.stringify({ id: "fp_555", status: "pending" }), { status: 200 });
      },
    });

    expect((await oauthClient.getOrder("fp_555"))?.id).toBe("fp_555");
    expect((await oauthClient.getOrder("fp_555"))?.id).toBe("fp_555");
    expect(tokenFetches).toBe(1);
  });
});
