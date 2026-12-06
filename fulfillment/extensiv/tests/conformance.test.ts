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
  EXTENSIV_MAPPER_VERSION,
  EXTENSIV_ORIGIN,
  EXTENSIV_PROVIDER_REF,
  EXTENSIV_TOKEN_URL,
  createExtensivFulfillmentAdapter,
  createExtensivHttpClient,
  extensivFulfillmentCapabilities,
  projectExtensivStaticCapabilities,
  type ExtensivFetchLike,
  type ExtensivOrderRecord,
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
  const referenceNum = (req.parcelRef ?? req.fulfillmentRef).trim();
  const state = req.recipient.subdivision?.trim() || undefined;
  const wire = {
    customerIdentifier: { id: FIXTURE_CUSTOMER_ID },
    facilityIdentifier: { id: FIXTURE_FACILITY_ID },
    referenceNum,
    poNum: (req.orderNumber?.trim() || req.orderRef.trim()).slice(0, 128),
    ...(req.selection.carrierRef || req.selection.serviceRef
      ? {
          routingInfo: {
            ...(req.selection.carrierRef ? { carrier: req.selection.carrierRef.trim() } : {}),
            ...(req.selection.serviceRef ? { mode: req.selection.serviceRef.trim() } : {}),
          },
        }
      : {}),
    shipTo: {
      name: req.recipient.name?.trim() || "Recipient",
      address1: req.recipient.line1.trim(),
      ...(req.recipient.line2 ? { address2: req.recipient.line2 } : {}),
      city: req.recipient.city.trim(),
      ...(state ? { state } : {}),
      zip: req.recipient.postalCode.trim(),
      country: req.recipient.country.trim().toUpperCase(),
      ...(req.recipient.email ? { emailAddress: req.recipient.email } : {}),
      ...(req.recipient.phone ? { phoneNumber: req.recipient.phone } : {}),
    },
    orderItems: req.lines.map((line) => ({
      itemIdentifier: { sku: line.skuRef.trim() },
      qty: line.quantity,
    })),
  };
  return {
    commandFingerprint: createHash("sha256").update(JSON.stringify(wire), "utf8").digest("hex"),
    contactRevision: { ...req.contactRevision },
    providerRef: EXTENSIV_PROVIDER_REF,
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
  readonly orderId: number;
  readonly referenceNum: string | null;
  readonly poNum: string | null;
  readonly primary: string;
  readonly subStatus: string | null;
  readonly canonicalStatus: FulfillmentObservation["fact"]["canonicalStatus"];
  readonly eventKind: FulfillmentObservation["eventKind"];
  readonly recovery: NonNullable<FulfillmentObservation["intake"]>["recovery"];
  readonly source: "provider_response" | "provider_reconciliation";
  readonly fulfillmentRef: string | null;
  readonly trackingRefs: FulfillmentObservation["trackingRefs"];
}): Extract<FulfillmentReadbackResult, { kind: "found" }> {
  const canonicalSnapshot = JSON.stringify({
    orderId: params.orderId,
    referenceNum: params.referenceNum,
    status: params.primary,
    shipmentStatus: params.subStatus,
    updatedAt: FIXTURE_NOW_ISO,
  });
  const digest = createHash("sha256").update(canonicalSnapshot, "utf8").digest("hex");
  const occurrenceKey = `ex_rb_${digest.slice(0, 24)}`;
  const eventKey = `extensiv:${params.externalRef}:${params.eventKind}:${params.canonicalStatus}:${FIXTURE_NOW_ISO}:${occurrenceKey}`;
  const factId = `ex_fact_${createHash("sha256").update(eventKey).digest("hex").slice(0, 24)}`;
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
        orderNumber: params.poNum,
        providerFulfillmentRef: params.externalRef,
        parcelRef: params.referenceNum ?? params.poNum,
      },
      providerStatus: { primary: params.primary, subStatus: params.subStatus },
      fact: {
        schemaVersion: 1,
        mapperVersion: EXTENSIV_MAPPER_VERSION,
        factId,
        providerKind: EXTENSIV_PROVIDER_REF,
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

describe("recipes/fulfillment/extensiv — manifest, schema & inventory parity", () => {
  it("validates recipe.json via validateRecipeManifest and rejects invalid manifests", () => {
    const manifest = JSON.parse(readFileSync(resolve(RECIPE_ROOT, "recipe.json"), "utf8"));
    expect(validateRecipeManifest(manifest)).toEqual({ ok: true, errors: [] });
    const bad = validateRecipeManifest({ ...manifest, egressOrigins: ["http://insecure.wms.example"], badKey: true });
    expect(bad.ok).toBe(false);
    expect(bad.errors.length).toBeGreaterThanOrEqual(2);
  });

  it("matches staticCapabilities and exact disk allFiles inventory", () => {
    const manifest = JSON.parse(readFileSync(resolve(RECIPE_ROOT, "recipe.json"), "utf8"));
    expect(manifest.staticCapabilities).toEqual(projectExtensivStaticCapabilities());
    expect(manifest.providerKind).toBe(extensivFulfillmentCapabilities.providerRef);
    expect(manifest.files.allFiles).toEqual(collectRelativeFiles(RECIPE_ROOT, RECIPE_ROOT));
  });
});

describe("recipes/fulfillment/extensiv — official full-mode conformance, OAuth2, customerId/facilityId & US subdivision", () => {
  it("passes runFulfillmentAdapterConformance(..., { mode: 'full' }) and forwards recipient.subdivision to shipTo.state", async () => {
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

    const orderShipped: ExtensivOrderRecord = {
      orderId: 200203,
      referenceNum: "EX-RB-SHIPPED",
      poNum: "ORD-RB-SHP",
      status: "Closed",
      shipmentStatus: "InTransit",
      trackingNumber: "1Z999AA10123456784",
      carrier: "UPS",
      trackingUrl: "https://track.carrier.example/1Z999AA10123456784",
      creationDate: FIXTURE_EARLIER_ISO,
      lastModifiedDate: FIXTURE_NOW_ISO,
    };
    const orderReturned: ExtensivOrderRecord = {
      orderId: 200201,
      referenceNum: "EX-RB-RETURNED",
      poNum: "ORD-RB-RET",
      status: "Returned",
      shipmentStatus: "Returned",
      creationDate: FIXTURE_EARLIER_ISO,
      lastModifiedDate: FIXTURE_NOW_ISO,
    };
    const orderLost: ExtensivOrderRecord = {
      orderId: 200202,
      referenceNum: "EX-RB-LOST",
      poNum: "ORD-RB-LOST",
      status: "Open",
      shipmentStatus: "DeliveryException",
      creationDate: FIXTURE_EARLIER_ISO,
      lastModifiedDate: FIXTURE_NOW_ISO,
    };
    const pageA: ExtensivOrderRecord = { orderId: 300101, referenceNum: "EX-PG-01", poNum: "ORD-PG-01", status: "Picking", creationDate: FIXTURE_EARLIER_ISO, lastModifiedDate: FIXTURE_NOW_ISO };
    const pageB: ExtensivOrderRecord = { orderId: 300102, referenceNum: "EX-PG-02", poNum: "ORD-PG-02", status: "Closed", creationDate: FIXTURE_EARLIER_ISO, lastModifiedDate: FIXTURE_NOW_ISO };
    const pageC: ExtensivOrderRecord = { orderId: 300103, referenceNum: "EX-PG-03", poNum: "ORD-PG-03", status: "Open", creationDate: FIXTURE_EARLIER_ISO, lastModifiedDate: FIXTURE_NOW_ISO };

    const fetchImpl: ExtensivFetchLike = async (input, init) => {
      ioCount += 1;
      const urlString = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const url = new URL(urlString);
      const method = (init?.method ?? "GET").toUpperCase();
      expect(url.origin).toBe(EXTENSIV_ORIGIN);
      expect(init?.redirect).toBe("error");
      expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${FIXTURE_SENSITIVE_CANARIES.accessToken}`);

      if (method === "POST" && url.pathname === "/orders") {
        const parsed = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        transmittedPayloads.push(parsed);
        createCallIndex += 1;
        if (createCallIndex === 1) {
          return new Response(
            JSON.stringify({ readOnly: { orderId: 900101, status: 0 }, referenceNum: parsed["referenceNum"] }),
            { status: 201, headers: { "content-type": "application/json" } },
          );
        }
        if (createCallIndex === 2) return new Response(JSON.stringify({ message: "Invalid zip" }), { status: 422 });
        if (createCallIndex === 3) {
          await afterFake.invoke("dispatch");
          throw new Error("unreachable");
        }
        if (createCallIndex === 4) {
          const outcome = await httpFake.invoke("dispatch");
          return new Response("unavailable", { status: outcome.status });
        }
      }

      if (method === "POST" && url.pathname === "/orders/900101/canceler") {
        return new Response(JSON.stringify({ readOnly: { orderId: 900101, status: 3 } }), { status: 200 });
      }

      if (method === "GET" && url.pathname.startsWith("/orders/")) {
        const id = decodeURIComponent(url.pathname.slice("/orders/".length));
        if (id === String(orderShipped.orderId)) return new Response(JSON.stringify(buildExtensivOrderPayload(orderShipped)), { status: 200 });
        if (id === String(orderReturned.orderId)) return new Response(JSON.stringify(buildExtensivOrderPayload(orderReturned)), { status: 200 });
        if (id === String(orderLost.orderId)) return new Response(JSON.stringify(buildExtensivOrderPayload(orderLost)), { status: 200 });
        if (id === "999404") return new Response(JSON.stringify({ message: "not found" }), { status: 404 });
        if (id === "999503") return new Response("unavailable", { status: 503 });
      }

      if (method === "GET" && url.pathname === "/orders") {
        expect(url.searchParams.get("rql")).toBe(`customerId==${FIXTURE_CUSTOMER_ID};facilityId==${FIXTURE_FACILITY_ID}`);
        listCallIndex += 1;
        if (listCallIndex === 1) {
          return new Response(JSON.stringify({ resourceList: [buildExtensivOrderPayload(pageA), buildExtensivOrderPayload(pageB)] }), { status: 200 });
        }
        if (listCallIndex === 2) {
          return new Response(JSON.stringify({ resourceList: [buildExtensivOrderPayload(pageC)] }), { status: 200 });
        }
        if (listCallIndex === 3) {
          return new Response(JSON.stringify({ resourceList: [] }), { status: 200 });
        }
        return new Response("unavailable", { status: 503 });
      }

      throw new Error(`unexpected request: ${method} ${urlString}`);
    };

    const client = createExtensivHttpClient({
      customerId: FIXTURE_CUSTOMER_ID,
      facilityId: FIXTURE_FACILITY_ID,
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

    const adapter = createExtensivFulfillmentAdapter({
      client,
      clock: () => FIXTURE_NOW_ISO,
      selected: true,
      ready: true,
      approveTrackingUrl: approveFixtureTrackingUrl,
    });

    const reqAccepted = buildDispatchRequest({ requestKey: "req_ex_acc", fulfillmentRef: "ful_ex_acc", parcelRef: "EX-ORD-ACC" });
    const reqAddrBefore = buildDispatchRequest({ requestKey: "req_ex_ab", fulfillmentRef: "ful_ex_ab", parcelRef: "EX-ORD-AB", recipientOverrides: { line1: " " } });
    const reqAddrAfter = buildDispatchRequest({ requestKey: "req_ex_aa", fulfillmentRef: "ful_ex_aa", parcelRef: "EX-ORD-AA" });
    const reqTb = buildDispatchRequest({ requestKey: "req_ex_tb", fulfillmentRef: "ful_ex_tb", parcelRef: "EX-ORD-TB" });
    const reqTa = buildDispatchRequest({ requestKey: "req_ex_ta", fulfillmentRef: "ful_ex_ta", parcelRef: "EX-ORD-TA" });
    const reqHttp = buildDispatchRequest({ requestKey: "req_ex_503", fulfillmentRef: "ful_ex_503", parcelRef: "EX-ORD-503" });
    const reqLocker = buildDispatchRequest({
      requestKey: "req_ex_lck",
      fulfillmentRef: "ful_ex_lck",
      parcelRef: "EX-ORD-LCK",
      selectionOverrides: {
        deliveryKind: "parcel-locker",
        pickupPoint: { id: "L1", provider: "l", name: "L", address: { line1: "1 St", postalCode: "60606", city: "Chicago", country: "US" } },
      },
    });

    const expAcc = expectedDispatchEvidenceFor(reqAccepted);
    const expAa = expectedDispatchEvidenceFor(reqAddrAfter);
    const expTb = expectedDispatchEvidenceFor(reqTb);
    const expTa = expectedDispatchEvidenceFor(reqTa);
    const expHttp = expectedDispatchEvidenceFor(reqHttp);

    const expectedRbShipped = expectedFoundReadback({
      externalRef: "200203",
      orderId: 200203,
      referenceNum: "EX-RB-SHIPPED",
      poNum: "ORD-RB-SHP",
      primary: "Closed",
      subStatus: "InTransit",
      canonicalStatus: "in_transit",
      eventKind: "order.shipped",
      recovery: null,
      source: "provider_response",
      fulfillmentRef: "ful_rb_shipped",
      trackingRefs: [{ trackingNumber: "1Z999AA10123456784", carrierRef: "ups", serviceRef: null, publicUrl: "https://track.carrier.example/1Z999AA10123456784" }],
    });
    const expectedRbReturned = expectedFoundReadback({
      externalRef: "200201",
      orderId: 200201,
      referenceNum: "EX-RB-RETURNED",
      poNum: "ORD-RB-RET",
      primary: "Returned",
      subStatus: "Returned",
      canonicalStatus: "exception",
      eventKind: "parcel.exception",
      recovery: "manual",
      source: "provider_response",
      fulfillmentRef: "ful_rb_returned",
      trackingRefs: [],
    });
    const expectedRbLost = expectedFoundReadback({
      externalRef: "200202",
      orderId: 200202,
      referenceNum: "EX-RB-LOST",
      poNum: "ORD-RB-LOST",
      primary: "Open",
      subStatus: "DeliveryException",
      canonicalStatus: "exception",
      eventKind: "parcel.exception",
      recovery: "delivery_only",
      source: "provider_response",
      fulfillmentRef: "ful_rb_lost",
      trackingRefs: [],
    });

    const pageFullRows: FulfillmentReconciliationObservation[] = [
      expectedFoundReadback({ externalRef: "300101", orderId: 300101, referenceNum: "EX-PG-01", poNum: "ORD-PG-01", primary: "Picking", subStatus: null, canonicalStatus: "picking", eventKind: "order.processing_started", recovery: null, source: "provider_reconciliation", fulfillmentRef: null, trackingRefs: [] }),
      expectedFoundReadback({ externalRef: "300102", orderId: 300102, referenceNum: "EX-PG-02", poNum: "ORD-PG-02", primary: "Closed", subStatus: null, canonicalStatus: "in_transit", eventKind: "order.shipped", recovery: null, source: "provider_reconciliation", fulfillmentRef: null, trackingRefs: [] }),
    ];
    const pageShortRows: FulfillmentReconciliationObservation[] = [
      expectedFoundReadback({ externalRef: "300103", orderId: 300103, referenceNum: "EX-PG-03", poNum: "ORD-PG-03", primary: "Open", subStatus: null, canonicalStatus: "provider_received", eventKind: "order.processing_started", recovery: null, source: "provider_reconciliation", fulfillmentRef: null, trackingRefs: [] }),
    ];

    const unsupportedSync = { kind: "refused" as const, refusal: { reason: "unsupported" as const, phase: "sync" as const, retryable: false as const } };

    const subject: FulfillmentAdapterTestSubject = {
      subjectId: "recipe:fulfillment/extensiv",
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
              externalRef: "900101",
              evidence: expAcc,
              providerAttemptKey: `extensiv:attempt:${expAcc.commandFingerprint.slice(0, 24)}`,
              labelKey: "extensiv:receipt:900101",
              receiptKey: "extensiv:receipt:900101",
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
              error: { code: "EXTENSIV_HTTP_422", status: 422, retryable: false, mayHaveSucceeded: false, submissionAttempted: true, responseBodyRead: false },
            },
          },
          {
            input: reqTb,
            expectedPrepare: { kind: "prepared", evidence: expTb },
            expectedDispatch: {
              kind: "not_dispatched",
              effectMayHaveSucceeded: false,
              refusal: { reason: "io_failure", phase: "dispatch", retryable: true },
              error: { code: "EXTENSIV_TRANSPORT_BEFORE_SUBMISSION", status: null, retryable: true, mayHaveSucceeded: false, submissionAttempted: false, responseBodyRead: false },
            },
          },
          {
            input: reqTa,
            expectedPrepare: { kind: "prepared", evidence: expTa },
            expectedDispatch: {
              kind: "unknown",
              effectMayHaveSucceeded: true,
              refusal: { reason: "io_failure", phase: "dispatch", retryable: true },
              error: { code: "EXTENSIV_TIMEOUT", status: null, retryable: true, mayHaveSucceeded: true, submissionAttempted: true, responseBodyRead: false },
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
              error: { code: "EXTENSIV_HTTP_503", status: 503, retryable: true, mayHaveSucceeded: true, submissionAttempted: true, responseBodyRead: false },
            },
            replay: true,
          },
          { input: reqLocker, expectedPrepare: { kind: "refused", refusal: { reason: "unsupported", phase: "prepare", retryable: false } } },
        ],
        label: {
          create: [{ input: [reqAccepted], expected: { kind: "refused", refusal: { reason: "unsupported", phase: "dispatch", retryable: false } } }],
          read: [{ input: [{ objectRef: "obj_001", mediaType: "application/pdf", externalRef: "900101" }], expected: { kind: "refused", refusal: { reason: "unsupported", phase: "dispatch", retryable: false } } }],
          void: [{ input: [{ parcelRef: "900101", document: null }], expected: { providerDeletion: "unconfirmed", labelDeleted: false, canProceed: false, refusal: { reason: "unsupported", phase: "dispatch", retryable: false } } }],
        },
        observation: [
          {
            input: [{ rawBody: new TextEncoder().encode("{}"), headers: {}, receivedAt: FIXTURE_NOW_ISO }],
            expected: { kind: "refused", refusal: { reason: "unsupported", phase: "verify", retryable: false } },
          },
        ],
        readback: [
          { input: [{ providerRef: EXTENSIV_PROVIDER_REF, requestKey: "req_rb_shipped", fulfillmentRef: "ful_rb_shipped", externalRef: "200203", mode: "parcel" }], expected: expectedRbShipped },
          { input: [{ providerRef: EXTENSIV_PROVIDER_REF, requestKey: "req_rb_returned", fulfillmentRef: "ful_rb_returned", externalRef: "200201", mode: "parcel" }], expected: expectedRbReturned },
          { input: [{ providerRef: EXTENSIV_PROVIDER_REF, requestKey: "req_rb_lost", fulfillmentRef: "ful_rb_lost", externalRef: "200202", mode: "parcel" }], expected: expectedRbLost },
          { input: [{ providerRef: EXTENSIV_PROVIDER_REF, requestKey: "req_rb_missing", fulfillmentRef: "ful_rb_missing", externalRef: "999404", mode: "parcel" }], expected: { kind: "unknown", refusal: { reason: "local_missing", phase: "readback", retryable: false } }, localMissing: true },
          { input: [{ providerRef: EXTENSIV_PROVIDER_REF, requestKey: "req_rb_503", fulfillmentRef: "ful_rb_503", externalRef: "999503", mode: "command" }], expected: { kind: "unknown", refusal: { reason: "io_failure", phase: "readback", retryable: true } } },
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
              error: { code: "EXTENSIV_HTTP_503", status: 503, retryable: true, mayHaveSucceeded: false, submissionAttempted: true, responseBodyRead: false },
            },
          },
        },
        snapshotOnly: true,
      },
    };

    const result = await runFulfillmentAdapterConformance([subject], { mode: "full" });
    expect(result.subjects).toHaveLength(1);
    expect((transmittedPayloads[0]!["shipTo"] as Record<string, unknown>)["state"]).toBe("IL");
    expect(transmittedPayloads[0]!["customerIdentifier"]).toEqual({ id: FIXTURE_CUSTOMER_ID });
    expect(transmittedPayloads[0]!["facilityIdentifier"]).toEqual({ id: FIXTURE_FACILITY_ID });
    expect(await client.cancelOrder("900101")).toEqual({ cancelled: true, orderId: "900101" });
  });

  it("exchanges OAuth2 token via https://secure-wms.com/AuthServer/api/Token with tpl and user_login_id", async () => {
    let tokenFetches = 0;
    const oauthClient = createExtensivHttpClient({
      customerId: FIXTURE_CUSTOMER_ID,
      facilityId: FIXTURE_FACILITY_ID,
      auth: {
        kind: "oauth2",
        clientId: "ex_client_id_01",
        clientSecret: FIXTURE_SENSITIVE_CANARIES.clientSecret,
        tplGuid: FIXTURE_TPL_GUID,
        userLoginId: FIXTURE_USER_LOGIN_ID,
        clock: () => Date.parse(FIXTURE_NOW_ISO),
      },
      fetchImpl: async (input, init) => {
        const urlString = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (urlString === EXTENSIV_TOKEN_URL) {
          tokenFetches += 1;
          const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
          expect(body["tpl"]).toBe(FIXTURE_TPL_GUID);
          expect(body["user_login_id"]).toBe(FIXTURE_USER_LOGIN_ID);
          expect(new Headers(init?.headers).get("authorization")).toMatch(/^Basic /u);
          return new Response(
            JSON.stringify({ access_token: FIXTURE_SENSITIVE_CANARIES.accessToken, expires_in: 3600, token_type: "Bearer" }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${FIXTURE_SENSITIVE_CANARIES.accessToken}`);
        return new Response(JSON.stringify({ readOnly: { orderId: 555, status: 0 } }), { status: 200 });
      },
    });

    expect((await oauthClient.getOrder("555"))?.orderId).toBe(555);
    expect((await oauthClient.getOrder("555"))?.orderId).toBe(555);
    expect(tokenFetches).toBe(1);
  });
});
