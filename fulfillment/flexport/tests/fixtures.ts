import type { FulfillmentDispatchRequest } from "@openlup/platform/fulfillment/contracts";
import { FLEXPORT_PROVIDER_REF, type FlexportOrderRecord } from "../server/index.js";

export const FIXTURE_NOW_ISO = "2030-06-15T12:00:00.000Z";
export const FIXTURE_EARLIER_ISO = "2030-06-15T11:30:00.000Z";

export const FIXTURE_SENSITIVE_CANARIES = {
  clientSecret: "fp_client_secret_canary_9988776655",
  accessToken: "fp_oauth_access_token_canary_11223344",
  recipientEmail: "morgan.lee.canary@example.invalid",
  recipientPhone: "+1-206-555-0188",
  recipientStreet: "400 Broad St Suite 200",
  recipientName: "Morgan Lee Canary",
} as const;

export function approveFixtureTrackingUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" && parsed.hostname === "track.carrier.example";
  } catch {
    return false;
  }
}

export function buildDispatchRequest(overrides?: {
  readonly requestKey?: string;
  readonly fulfillmentRef?: string;
  readonly orderRef?: string;
  readonly orderNumber?: string | null;
  readonly parcelRef?: string | null;
  readonly recipientOverrides?: Partial<FulfillmentDispatchRequest["recipient"]>;
  readonly selectionOverrides?: Partial<FulfillmentDispatchRequest["selection"]>;
}): FulfillmentDispatchRequest {
  return {
    requestKey: overrides?.requestKey ?? "req_fp_001",
    fulfillmentRef: overrides?.fulfillmentRef ?? "ful_fp_001",
    orderRef: overrides?.orderRef ?? "ord_fp_001",
    orderNumber: overrides?.orderNumber !== undefined ? overrides.orderNumber : "ORD-FP-1001",
    parcelRef: overrides?.parcelRef !== undefined ? overrides.parcelRef : "FP-ORD-1001",
    selection: {
      providerRef: FLEXPORT_PROVIDER_REF,
      carrierRef: "usps",
      serviceRef: "Priority_Mail",
      deliveryKind: "courier",
      pickupPoint: null,
      ...overrides?.selectionOverrides,
    },
    contactRevision: { schemaVersion: 1, source: "checkout", revision: 1 },
    recipient: {
      name: FIXTURE_SENSITIVE_CANARIES.recipientName,
      line1: FIXTURE_SENSITIVE_CANARIES.recipientStreet,
      line2: null,
      city: "Seattle",
      subdivision: "WA",
      postalCode: "98109",
      country: "US",
      email: FIXTURE_SENSITIVE_CANARIES.recipientEmail,
      phone: FIXTURE_SENSITIVE_CANARIES.recipientPhone,
      deliveryInstructions: null,
      courierInstructions: null,
      ...overrides?.recipientOverrides,
    },
    lines: [
      {
        skuRef: "SKU-WIDGET-01",
        title: "Widget Pack",
        quantity: 2,
        productRef: "prod_001",
        packRef: null,
        lotRef: null,
        expirationDate: null,
      },
    ],
  };
}

export function buildFlexportOrderPayload(record: FlexportOrderRecord): Record<string, unknown> {
  return {
    id: record.id,
    external_order_id: record.external_order_id ?? "FP-ORD-1001",
    order_number: record.order_number ?? "ORD-FP-1001",
    status: record.status,
    created_at: record.created_at ?? FIXTURE_EARLIER_ISO,
    updated_at: record.updated_at ?? FIXTURE_NOW_ISO,
    shipments: record.shipments ?? [],
  };
}
