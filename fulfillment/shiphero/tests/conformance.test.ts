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
  SHIPHERO_GRAPHQL_URL,
  SHIPHERO_MAPPER_VERSION,
  SHIPHERO_PROVIDER_REF,
  createShipHeroFulfillmentAdapter,
  createShipHeroGraphQlClient,
  createShipHeroWebhookVerifier,
  projectShipHeroStaticCapabilities,
  shipheroFulfillmentCapabilities,
  type ShipHeroFetchLike,
  type ShipHeroOrderRecord,
} from "../server/index.js";
import {
  FIXTURE_EARLIER_ISO,
  FIXTURE_LATER_ISO,
  FIXTURE_NOW_ISO,
  FIXTURE_SENSITIVE_CANARIES,
  FIXTURE_WEBHOOK_SECRET_PRIMARY,
  FIXTURE_WEBHOOK_SECRET_ROTATED,
  approveFixtureTrackingUrl,
  buildDispatchRequest,
  buildShipHeroOrderNode,
  buildSignedShipHeroWebhookInput,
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
  const orderNumber = (req.parcelRef ?? req.orderNumber ?? req.fulfillmentRef).trim();
  const parts = (req.recipient.name ?? "").trim().split(/\s+/u);
  const firstName = parts[0] || "Recipient";
  const lastName = parts.length > 1 ? parts.slice(1).join(" ") : "-";
  const state = req.recipient.subdivision?.trim() || undefined;
  const wire = {
    order_number: orderNumber,
    shop_name: "openlup",
    fulfillment_status: "pending",
    order_date: FIXTURE_NOW_ISO,
    ...(req.selection.serviceRef
      ? {
          shipping_lines: {
            title: req.selection.serviceRef.trim(),
            price: "0.00",
            ...(req.selection.carrierRef ? { carrier: req.selection.carrierRef.trim() } : {}),
            method: req.selection.serviceRef.trim(),
          },
        }
      : {}),
    shipping_address: {
      first_name: firstName,
      last_name: lastName,
      address1: req.recipient.line1.trim(),
      ...(req.recipient.line2 ? { address2: req.recipient.line2 } : {}),
      city: req.recipient.city.trim(),
      ...(state ? { state } : {}),
      zip: req.recipient.postalCode.trim(),
      country: req.recipient.country.trim().toUpperCase(),
      ...(req.recipient.email ? { email: req.recipient.email } : {}),
      ...(req.recipient.phone ? { phone: req.recipient.phone } : {}),
    },
    line_items: req.lines.map((line, idx) => ({
      sku: line.skuRef.trim(),
      partner_line_item_id: `${orderNumber}-line-${idx + 1}`,
      quantity: line.quantity,
      price: "0.00",
    })),
  };

  return {
    commandFingerprint: createHash("sha256").update(JSON.stringify(wire), "utf8").digest("hex"),
    contactRevision: { ...req.contactRevision },
    providerRef: SHIPHERO_PROVIDER_REF,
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
  const eventKey = `shiphero:${params.externalRef}:${params.eventKind}:${params.canonicalStatus}:${params.occurredAt}:${params.occurrenceKey}`;
  const factId = `sh_fact_${createHash("sha256").update(eventKey).digest("hex").slice(0, 24)}`;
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
        parcelRef: params.orderNumber,
      },
      providerStatus: {
        primary: params.primary,
        subStatus: params.subStatus,
      },
      fact: {
        schemaVersion: 1,
        mapperVersion: SHIPHERO_MAPPER_VERSION,
        factId,
        providerKind: SHIPHERO_PROVIDER_REF,
        fulfillmentReference: params.externalRef,
        canonicalStatus: params.canonicalStatus,
        provenance: { source: "provider_webhook", authority: "provider_asserted" },
        occurredAt: params.occurredAt,
        receivedAt: FIXTURE_NOW_ISO,
        rawEvent: {
          reference: independentEvidenceRef(digest),
          digestAlgorithm: "sha256",
          digest,
        },
      },
      eventKind: params.eventKind,
      firstReceivedAt: FIXTURE_NOW_ISO,
      trackingRefs: params.trackingRefs,
      intake: {
        occurredAt: params.occurredAt,
        occurrenceKey: params.occurrenceKey,
        recovery: params.recovery,
      },
      ...(params.diagnostics ? { diagnostics: params.diagnostics } : {}),
    },
  };
}

function expectedFoundReadback(params: {
  readonly externalRef: string;
  readonly id: string;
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
    order_number: params.orderNumber,
    fulfillment_status: params.primary,
    shipmentStatus: params.subStatus,
    updatedAt: FIXTURE_NOW_ISO,
  });
  const digest = createHash("sha256").update(canonicalSnapshot, "utf8").digest("hex");
  const occurrenceKey = `sh_rb_${digest.slice(0, 24)}`;
  const eventKey = `shiphero:${params.externalRef}:${params.eventKind}:${params.canonicalStatus}:${FIXTURE_NOW_ISO}:${occurrenceKey}`;
  const factId = `sh_fact_${createHash("sha256").update(eventKey).digest("hex").slice(0, 24)}`;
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
        parcelRef: params.orderNumber,
      },
      providerStatus: { primary: params.primary, subStatus: params.subStatus },
      fact: {
        schemaVersion: 1,
        mapperVersion: SHIPHERO_MAPPER_VERSION,
        factId,
        providerKind: SHIPHERO_PROVIDER_REF,
        fulfillmentReference: params.externalRef,
        canonicalStatus: params.canonicalStatus,
        provenance: { source: params.source, authority: "provider_asserted" },
        occurredAt: FIXTURE_NOW_ISO,
        receivedAt: FIXTURE_NOW_ISO,
        rawEvent: {
          reference: independentEvidenceRef(digest),
          digestAlgorithm: "sha256",
          digest,
        },
      },
      eventKind: params.eventKind,
      firstReceivedAt: FIXTURE_NOW_ISO,
      trackingRefs: params.trackingRefs,
      intake: { occurredAt: FIXTURE_NOW_ISO, occurrenceKey, recovery: params.recovery },
    },
  };
}

describe("recipes/fulfillment/shiphero — manifest, schema & inventory parity", () => {
  it("validates recipe.json via validateRecipeManifest and rejects invalid manifests", () => {
    const manifest = JSON.parse(readFileSync(resolve(RECIPE_ROOT, "recipe.json"), "utf8"));
    expect(validateRecipeManifest(manifest)).toEqual({ ok: true, errors: [] });

    const bad = validateRecipeManifest({
      ...manifest,
      egressOrigins: ["http://insecure.shiphero.com"],
      unknownTopLevelKey: true,
    });
    expect(bad.ok).toBe(false);
    expect(bad.errors.length).toBeGreaterThanOrEqual(2);
  });

  it("matches staticCapabilities and exact disk allFiles inventory", () => {
    const manifest = JSON.parse(readFileSync(resolve(RECIPE_ROOT, "recipe.json"), "utf8"));
    expect(manifest.staticCapabilities).toEqual(projectShipHeroStaticCapabilities());
    expect(manifest.providerKind).toBe(shipheroFulfillmentCapabilities.providerRef);
    const diskFiles = collectRelativeFiles(RECIPE_ROOT, RECIPE_ROOT);
    expect(manifest.files.allFiles).toEqual(diskFiles);
  });
});

describe("recipes/fulfillment/shiphero — official full-mode conformance, US subdivision & cancellation", () => {
  it("passes runFulfillmentAdapterConformance(..., { mode: 'full' }) and forwards recipient.subdivision to state", async () => {
    let ioCount = 0;
    const beforeFake = createScriptedFulfillmentFake<{ dispatch: undefined }>();
    beforeFake.enqueue("dispatch", { kind: "transport-before-submission" });
    const afterFake = createScriptedFulfillmentFake<{ dispatch: undefined }>();
    afterFake.enqueue("dispatch", { kind: "transport-after-submission" });
    const httpFake = createScriptedFulfillmentFake<{ dispatch: { status: number } }>();
    httpFake.enqueue("dispatch", { kind: "http-failure", status: 503, response: { status: 503 } });

    const transmittedCreateInputs: Record<string, unknown>[] = [];
    let createCallIndex = 0;
    let tokenCallIndex = 0;
    let listCallIndex = 0;

    const orderShipped: ShipHeroOrderRecord = {
      id: "T3JkZXI6MjAwMjAz",
      order_number: "SH-RB-SHIPPED",
      fulfillment_status: "fulfilled",
      order_date: FIXTURE_EARLIER_ISO,
      updated_at: FIXTURE_NOW_ISO,
      shipments: [
        {
          id: "U2hpcG1lbnQ6NzAwMjAz",
          status: "shipped",
          created_date: FIXTURE_NOW_ISO,
          shipping_labels: [
            {
              tracking_number: "1Z999AA10123456784",
              carrier: "UPS",
              tracking_url: "https://track.carrier.example/1Z999AA10123456784",
            },
          ],
        },
      ],
    };
    const orderReturned: ShipHeroOrderRecord = {
      id: "T3JkZXI6MjAwMjAx",
      order_number: "SH-RB-RETURNED",
      fulfillment_status: "returned",
      order_date: FIXTURE_EARLIER_ISO,
      updated_at: FIXTURE_NOW_ISO,
      shipments: [{ id: "U2hpcG1lbnQ6NzAwMjAx", status: "returned", created_date: FIXTURE_EARLIER_ISO }],
    };
    const orderLost: ShipHeroOrderRecord = {
      id: "T3JkZXI6MjAwMjAy",
      order_number: "SH-RB-LOST",
      fulfillment_status: "pending",
      order_date: FIXTURE_EARLIER_ISO,
      updated_at: FIXTURE_NOW_ISO,
      shipments: [{ id: "U2hpcG1lbnQ6NzAwMjAy", status: "delivery_exception", created_date: FIXTURE_EARLIER_ISO }],
    };
    const pageA: ShipHeroOrderRecord = {
      id: "T3JkZXI6MzAwMTAx",
      order_number: "SH-PG-01",
      fulfillment_status: "picking",
      order_date: FIXTURE_EARLIER_ISO,
      updated_at: FIXTURE_NOW_ISO,
    };
    const pageB: ShipHeroOrderRecord = {
      id: "T3JkZXI6MzAwMTAy",
      order_number: "SH-PG-02",
      fulfillment_status: "fulfilled",
      order_date: FIXTURE_EARLIER_ISO,
      updated_at: FIXTURE_NOW_ISO,
    };
    const pageC: ShipHeroOrderRecord = {
      id: "T3JkZXI6MzAwMTAz",
      order_number: "SH-PG-03",
      fulfillment_status: "pending",
      order_date: FIXTURE_EARLIER_ISO,
      updated_at: FIXTURE_NOW_ISO,
    };

    const fetchImpl: ShipHeroFetchLike = async (input, init) => {
      ioCount += 1;
      const urlString = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      expect(urlString).toBe(SHIPHERO_GRAPHQL_URL);
      expect(init?.redirect).toBe("error");
      const headers = new Headers(init?.headers);
      expect(headers.get("authorization")).toBe(`Bearer ${FIXTURE_SENSITIVE_CANARIES.apiToken}`);

      const body = JSON.parse(String(init?.body ?? "{}")) as {
        query: string;
        variables: Record<string, unknown>;
      };

      if (body.query.includes("order_create")) {
        createCallIndex += 1;
        transmittedCreateInputs.push(body.variables["data"] as Record<string, unknown>);
        if (createCallIndex === 1) {
          return new Response(
            JSON.stringify({
              data: {
                order_create: {
                  request_id: "req_1",
                  order: {
                    id: "T3JkZXI6OTAwMTAx",
                    legacy_id: 900101,
                    order_number: (body.variables["data"] as Record<string, unknown>)["order_number"],
                    fulfillment_status: "pending",
                    order_date: FIXTURE_NOW_ISO,
                  },
                },
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (createCallIndex === 2) {
          return new Response(
            JSON.stringify({
              errors: [{ message: "Invalid zip", extensions: { code: "BAD_USER_INPUT" } }],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (createCallIndex === 3) {
          await afterFake.invoke("dispatch");
          throw new Error("unreachable");
        }
        if (createCallIndex === 4) {
          const outcome = await httpFake.invoke("dispatch");
          return new Response("upstream unavailable", { status: outcome.status });
        }
      }

      if (body.query.includes("order_cancel")) {
        return new Response(
          JSON.stringify({
            data: {
              order_cancel: {
                request_id: "req_cancel",
                order: { id: "T3JkZXI6OTAwMTAx", order_number: "SH-ORD-1001", fulfillment_status: "canceled" },
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      if (body.query.includes("query GetOrder(")) {
        const id = body.variables["id"];
        if (id === orderShipped.id) {
          return new Response(
            JSON.stringify({ data: { order: { request_id: "r1", data: buildShipHeroOrderNode(orderShipped) } } }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (id === orderReturned.id) {
          return new Response(
            JSON.stringify({ data: { order: { request_id: "r2", data: buildShipHeroOrderNode(orderReturned) } } }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (id === orderLost.id) {
          return new Response(
            JSON.stringify({ data: { order: { request_id: "r3", data: buildShipHeroOrderNode(orderLost) } } }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (id === "T3JkZXI6OTk5NDA0") {
          return new Response(JSON.stringify({ data: { order: { request_id: "r4", data: null } } }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (id === "T3JkZXI6OTk5NTAz") {
          return new Response("unavailable", { status: 503 });
        }
      }

      if (body.query.includes("query GetOrderByNumber")) {
        return new Response(JSON.stringify({ data: { orders: { request_id: "rn", data: { edges: [] } } } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }

      if (body.query.includes("query ListOrders")) {
        listCallIndex += 1;
        if (listCallIndex === 1) {
          return new Response(
            JSON.stringify({
              data: {
                orders: {
                  request_id: "p1",
                  data: { edges: [{ node: buildShipHeroOrderNode(pageA) }, { node: buildShipHeroOrderNode(pageB) }] },
                },
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (listCallIndex === 2) {
          return new Response(
            JSON.stringify({
              data: { orders: { request_id: "p2", data: { edges: [{ node: buildShipHeroOrderNode(pageC) }] } } },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (listCallIndex === 3) {
          return new Response(
            JSON.stringify({ data: { orders: { request_id: "p3", data: { edges: [] } } } }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response("unavailable", { status: 503 });
      }

      throw new Error(`unexpected graphql query: ${body.query}`);
    };

    const client = createShipHeroGraphQlClient({
      fetchImpl,
      token: async () => {
        tokenCallIndex += 1;
        if (tokenCallIndex === 3) await beforeFake.invoke("dispatch");
        return FIXTURE_SENSITIVE_CANARIES.apiToken;
      },
    });

    const adapter = createShipHeroFulfillmentAdapter({
      client,
      webhookSigningSecrets: [FIXTURE_WEBHOOK_SECRET_PRIMARY],
      clock: () => FIXTURE_NOW_ISO,
      selected: true,
      ready: true,
      approveTrackingUrl: approveFixtureTrackingUrl,
    });

    const reqAccepted = buildDispatchRequest({ requestKey: "req_sh_acc", fulfillmentRef: "ful_sh_acc", parcelRef: "SH-ORD-ACC" });
    const reqAddrBefore = buildDispatchRequest({ requestKey: "req_sh_ab", fulfillmentRef: "ful_sh_ab", parcelRef: "SH-ORD-AB", recipientOverrides: { line1: "  " } });
    const reqAddrAfter = buildDispatchRequest({ requestKey: "req_sh_aa", fulfillmentRef: "ful_sh_aa", parcelRef: "SH-ORD-AA" });
    const reqTb = buildDispatchRequest({ requestKey: "req_sh_tb", fulfillmentRef: "ful_sh_tb", parcelRef: "SH-ORD-TB" });
    const reqTa = buildDispatchRequest({ requestKey: "req_sh_ta", fulfillmentRef: "ful_sh_ta", parcelRef: "SH-ORD-TA" });
    const reqHttp = buildDispatchRequest({ requestKey: "req_sh_503", fulfillmentRef: "ful_sh_503", parcelRef: "SH-ORD-503" });
    const reqLocker = buildDispatchRequest({
      requestKey: "req_sh_lck",
      fulfillmentRef: "ful_sh_lck",
      parcelRef: "SH-ORD-LCK",
      selectionOverrides: {
        deliveryKind: "parcel-locker",
        pickupPoint: { id: "L1", provider: "l", name: "L", address: { line1: "1 St", postalCode: "94107", city: "SF", country: "US" } },
      },
    });

    const expAcc = expectedDispatchEvidenceFor(reqAccepted);
    const expAa = expectedDispatchEvidenceFor(reqAddrAfter);
    const expTb = expectedDispatchEvidenceFor(reqTb);
    const expTa = expectedDispatchEvidenceFor(reqTa);
    const expHttp = expectedDispatchEvidenceFor(reqHttp);

    const obsDup = buildSignedShipHeroWebhookInput({
      webhookType: "Shipment Update",
      orderId: "T3JkZXI6ODAwMDAx",
      orderNumber: "SH-OBS-DUP",
      fulfillmentStatus: "fulfilled",
      shipmentStatus: "shipped",
      shipmentId: "SHP-DUP-01",
      createdAt: FIXTURE_NOW_ISO,
      trackingNumber: "1Z999AA10123456785",
      carrier: "UPS",
      trackingUrl: `https://track.carrier.example/1Z999AA10123456785?sig=${FIXTURE_SENSITIVE_CANARIES.signedTrackingToken}`,
    });
    const expObsDup = expectedWebhookObservation({
      rawBody: obsDup.rawBody,
      externalRef: "T3JkZXI6ODAwMDAx",
      orderNumber: "SH-OBS-DUP",
      providerFulfillmentRef: "SHP-DUP-01",
      primary: "fulfilled",
      subStatus: "shipped",
      canonicalStatus: "in_transit",
      eventKind: "order.shipped",
      recovery: null,
      occurredAt: FIXTURE_NOW_ISO,
      occurrenceKey: "SHP-DUP-01",
      trackingRefs: [{ trackingNumber: "1Z999AA10123456785", carrierRef: "ups", serviceRef: null, publicUrl: null }],
      diagnostics: { admission: { rejectedTrackingRefs: 0, rejectedTrackingUrls: 1 }, redactedFieldCount: 1 },
    });

    const obsNewer = buildSignedShipHeroWebhookInput({
      webhookType: "Shipment Update",
      orderId: "T3JkZXI6ODAwMDAy",
      orderNumber: "SH-OBS-OOO",
      fulfillmentStatus: "delivered",
      shipmentStatus: "delivered",
      shipmentId: "SHP-OOO-01",
      createdAt: FIXTURE_LATER_ISO,
    });
    const expObsNewer = expectedWebhookObservation({
      rawBody: obsNewer.rawBody,
      externalRef: "T3JkZXI6ODAwMDAy",
      orderNumber: "SH-OBS-OOO",
      providerFulfillmentRef: "SHP-OOO-01",
      primary: "delivered",
      subStatus: "delivered",
      canonicalStatus: "delivered",
      eventKind: "order.delivered",
      recovery: null,
      occurredAt: FIXTURE_LATER_ISO,
      occurrenceKey: "SHP-OOO-01",
      trackingRefs: [],
    });

    const obsOlder = buildSignedShipHeroWebhookInput({
      webhookType: "Shipment Update",
      orderId: "T3JkZXI6ODAwMDAy",
      orderNumber: "SH-OBS-OOO",
      fulfillmentStatus: "fulfilled",
      shipmentStatus: "shipped",
      shipmentId: "SHP-OOO-01",
      createdAt: FIXTURE_EARLIER_ISO,
    });
    const expObsOlder = expectedWebhookObservation({
      rawBody: obsOlder.rawBody,
      externalRef: "T3JkZXI6ODAwMDAy",
      orderNumber: "SH-OBS-OOO",
      providerFulfillmentRef: "SHP-OOO-01",
      primary: "fulfilled",
      subStatus: "shipped",
      canonicalStatus: "in_transit",
      eventKind: "order.shipped",
      recovery: null,
      occurredAt: FIXTURE_EARLIER_ISO,
      occurrenceKey: "SHP-OOO-01",
      trackingRefs: [],
    });

    const obsAuthFail = buildSignedShipHeroWebhookInput({
      webhookType: "Shipment Update",
      orderId: "T3JkZXI6ODAwMDAz",
      fulfillmentStatus: "delivered",
      tamperSignature: true,
    });

    const expectedRbShipped = expectedFoundReadback({
      externalRef: orderShipped.id,
      id: orderShipped.id,
      orderNumber: "SH-RB-SHIPPED",
      primary: "fulfilled",
      subStatus: "shipped",
      canonicalStatus: "in_transit",
      eventKind: "order.shipped",
      recovery: null,
      source: "provider_response",
      fulfillmentRef: "ful_rb_shipped",
      providerFulfillmentRef: "U2hpcG1lbnQ6NzAwMjAz",
      trackingRefs: [{ trackingNumber: "1Z999AA10123456784", carrierRef: "ups", serviceRef: null, publicUrl: "https://track.carrier.example/1Z999AA10123456784" }],
    });
    const expectedRbReturned = expectedFoundReadback({
      externalRef: orderReturned.id,
      id: orderReturned.id,
      orderNumber: "SH-RB-RETURNED",
      primary: "returned",
      subStatus: "returned",
      canonicalStatus: "exception",
      eventKind: "parcel.exception",
      recovery: "manual",
      source: "provider_response",
      fulfillmentRef: "ful_rb_returned",
      providerFulfillmentRef: "U2hpcG1lbnQ6NzAwMjAx",
      trackingRefs: [],
    });
    const expectedRbLost = expectedFoundReadback({
      externalRef: orderLost.id,
      id: orderLost.id,
      orderNumber: "SH-RB-LOST",
      primary: "pending",
      subStatus: "delivery_exception",
      canonicalStatus: "exception",
      eventKind: "parcel.exception",
      recovery: "delivery_only",
      source: "provider_response",
      fulfillmentRef: "ful_rb_lost",
      providerFulfillmentRef: "U2hpcG1lbnQ6NzAwMjAy",
      trackingRefs: [],
    });

    const pageFullRows: FulfillmentReconciliationObservation[] = [
      expectedFoundReadback({
        externalRef: pageA.id,
        id: pageA.id,
        orderNumber: "SH-PG-01",
        primary: "picking",
        subStatus: null,
        canonicalStatus: "picking",
        eventKind: "order.processing_started",
        recovery: null,
        source: "provider_reconciliation",
        fulfillmentRef: null,
        providerFulfillmentRef: pageA.id,
        trackingRefs: [],
      }),
      expectedFoundReadback({
        externalRef: pageB.id,
        id: pageB.id,
        orderNumber: "SH-PG-02",
        primary: "fulfilled",
        subStatus: null,
        canonicalStatus: "in_transit",
        eventKind: "order.shipped",
        recovery: null,
        source: "provider_reconciliation",
        fulfillmentRef: null,
        providerFulfillmentRef: pageB.id,
        trackingRefs: [],
      }),
    ];
    const pageShortRows: FulfillmentReconciliationObservation[] = [
      expectedFoundReadback({
        externalRef: pageC.id,
        id: pageC.id,
        orderNumber: "SH-PG-03",
        primary: "pending",
        subStatus: null,
        canonicalStatus: "provider_received",
        eventKind: "order.processing_started",
        recovery: null,
        source: "provider_reconciliation",
        fulfillmentRef: null,
        providerFulfillmentRef: pageC.id,
        trackingRefs: [],
      }),
    ];

    const unsupportedSync = { kind: "refused" as const, refusal: { reason: "unsupported" as const, phase: "sync" as const, retryable: false as const } };

    const subject: FulfillmentAdapterTestSubject = {
      subjectId: "recipe:fulfillment/shiphero",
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
              externalRef: "T3JkZXI6OTAwMTAx",
              evidence: expAcc,
              providerAttemptKey: `shiphero:attempt:${expAcc.commandFingerprint.slice(0, 24)}`,
              labelKey: "shiphero:receipt:T3JkZXI6OTAwMTAx",
              receiptKey: "shiphero:receipt:T3JkZXI6OTAwMTAx",
            },
            replay: true,
          },
          {
            input: reqAddrBefore,
            expectedPrepare: { kind: "refused", refusal: { reason: "not_dispatchable", phase: "prepare", retryable: false } },
          },
          {
            input: reqAddrAfter,
            expectedPrepare: { kind: "prepared", evidence: expAa },
            expectedDispatch: {
              kind: "not_dispatched",
              effectMayHaveSucceeded: false,
              refusal: { reason: "not_dispatchable", phase: "dispatch", retryable: false },
              error: {
                code: "SHIPHERO_GRAPHQL_BAD_USER_INPUT",
                status: 200,
                retryable: false,
                mayHaveSucceeded: false,
                submissionAttempted: true,
                responseBodyRead: true,
              },
            },
          },
          {
            input: reqTb,
            expectedPrepare: { kind: "prepared", evidence: expTb },
            expectedDispatch: {
              kind: "not_dispatched",
              effectMayHaveSucceeded: false,
              refusal: { reason: "io_failure", phase: "dispatch", retryable: true },
              error: {
                code: "SHIPHERO_TRANSPORT_BEFORE_SUBMISSION",
                status: null,
                retryable: true,
                mayHaveSucceeded: false,
                submissionAttempted: false,
                responseBodyRead: false,
              },
            },
          },
          {
            input: reqTa,
            expectedPrepare: { kind: "prepared", evidence: expTa },
            expectedDispatch: {
              kind: "unknown",
              effectMayHaveSucceeded: true,
              refusal: { reason: "io_failure", phase: "dispatch", retryable: true },
              error: {
                code: "SHIPHERO_TIMEOUT",
                status: null,
                retryable: true,
                mayHaveSucceeded: true,
                submissionAttempted: true,
                responseBodyRead: false,
              },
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
              error: {
                code: "SHIPHERO_HTTP_503",
                status: 503,
                retryable: true,
                mayHaveSucceeded: true,
                submissionAttempted: true,
                responseBodyRead: false,
              },
            },
            replay: true,
          },
          {
            input: reqLocker,
            expectedPrepare: { kind: "refused", refusal: { reason: "unsupported", phase: "prepare", retryable: false } },
          },
        ],
        label: {
          create: [{ input: [reqAccepted], expected: { kind: "refused", refusal: { reason: "unsupported", phase: "dispatch", retryable: false } } }],
          read: [{ input: [{ objectRef: "obj_001", mediaType: "application/pdf", externalRef: "T3JkZXI6OTAwMTAx" }], expected: { kind: "refused", refusal: { reason: "unsupported", phase: "dispatch", retryable: false } } }],
          void: [{ input: [{ parcelRef: "T3JkZXI6OTAwMTAx", document: null }], expected: { providerDeletion: "unconfirmed", labelDeleted: false, canProceed: false, refusal: { reason: "unsupported", phase: "dispatch", retryable: false } } }],
        },
        observation: [
          { input: [obsDup], expected: expObsDup },
          { input: [obsDup], expected: expObsDup },
          { input: [obsNewer], expected: expObsNewer },
          { input: [obsOlder], expected: expObsOlder },
          { input: [obsAuthFail], expected: { kind: "refused", refusal: { reason: "untrusted", phase: "verify", retryable: false } } },
        ],
        readback: [
          { input: [{ providerRef: SHIPHERO_PROVIDER_REF, requestKey: "req_rb_shipped", fulfillmentRef: "ful_rb_shipped", externalRef: orderShipped.id, mode: "parcel" }], expected: expectedRbShipped },
          { input: [{ providerRef: SHIPHERO_PROVIDER_REF, requestKey: "req_rb_returned", fulfillmentRef: "ful_rb_returned", externalRef: orderReturned.id, mode: "parcel" }], expected: expectedRbReturned },
          { input: [{ providerRef: SHIPHERO_PROVIDER_REF, requestKey: "req_rb_lost", fulfillmentRef: "ful_rb_lost", externalRef: orderLost.id, mode: "parcel" }], expected: expectedRbLost },
          { input: [{ providerRef: SHIPHERO_PROVIDER_REF, requestKey: "req_rb_missing", fulfillmentRef: "ful_rb_missing", externalRef: "T3JkZXI6OTk5NDA0", mode: "parcel" }], expected: { kind: "unknown", refusal: { reason: "local_missing", phase: "readback", retryable: false } }, localMissing: true },
          { input: [{ providerRef: SHIPHERO_PROVIDER_REF, requestKey: "req_rb_503", fulfillmentRef: "ful_rb_503", externalRef: "T3JkZXI6OTk5NTAz", mode: "command" }], expected: { kind: "unknown", refusal: { reason: "io_failure", phase: "readback", retryable: true } } },
        ],
        stockSync: [
          { operation: "getStock", input: [], expected: unsupportedSync },
        ],
        productSync: [
          { operation: "listStockedSkus", input: [], expected: unsupportedSync },
        ],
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
        observation: {
          duplicate: [0, 1],
          outOfOrder: [2, 3],
          authenticationFailure: 4,
        },
        exceptions: {
          returned: 1,
          lostCoarse: 2,
        },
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
              error: { code: "SHIPHERO_HTTP_503", status: 503, retryable: true, mayHaveSucceeded: false, submissionAttempted: true, responseBodyRead: false },
            },
          },
        },
        snapshotOnly: true,
      },
    };

    const result = await runFulfillmentAdapterConformance([subject], { mode: "full" });
    expect(result.subjects).toHaveLength(1);

    // Verify US recipient.subdivision -> shipping_address.state forwarding on wire payload
    expect(transmittedCreateInputs.length).toBeGreaterThanOrEqual(1);
    const firstAddress = transmittedCreateInputs[0]!["shipping_address"] as Record<string, unknown>;
    expect(firstAddress["state"]).toBe("CA");

    // Verify order_cancel mutation
    const cancelled = await client.cancelOrder("T3JkZXI6OTAwMTAx");
    expect(cancelled).toEqual({ cancelled: true, orderId: "T3JkZXI6OTAwMTAx" });
  });

  it("supports zero-downtime webhook secret rotation for x-shiphero-hmac-sha256", async () => {
    const verifier = createShipHeroWebhookVerifier({
      webhookSigningSecrets: [FIXTURE_WEBHOOK_SECRET_PRIMARY, FIXTURE_WEBHOOK_SECRET_ROTATED],
    });
    const signedWithRotated = buildSignedShipHeroWebhookInput({
      webhookType: "Order Canceled",
      orderId: "T3JkZXI6OTA5MDkw",
      fulfillmentStatus: "canceled",
      secret: FIXTURE_WEBHOOK_SECRET_ROTATED,
    });
    const res = await verifier.verifyAndNormalize(signedWithRotated);
    expect(res.kind).toBe("verified");
    if (res.kind === "verified") {
      expect(res.observation.fact.canonicalStatus).toBe("cancelled");
    }
  });
});
