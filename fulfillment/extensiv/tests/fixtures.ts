import type { FulfillmentDispatchRequest } from "@openlup/platform/fulfillment/contracts";
import { EXTENSIV_PROVIDER_REF, type ExtensivOrderRecord } from "../server/index.js";

export const FIXTURE_NOW_ISO = "2030-06-15T12:00:00.000Z";
export const FIXTURE_EARLIER_ISO = "2030-06-15T11:30:00.000Z";
export const FIXTURE_CUSTOMER_ID = 4201;
export const FIXTURE_FACILITY_ID = 17;
export const FIXTURE_TPL_GUID = "{11111111-2222-3333-4444-555555555555}";
export const FIXTURE_USER_LOGIN_ID = "8812";

export const FIXTURE_SENSITIVE_CANARIES = {
  clientSecret: "ex_client_secret_canary_7766554433",
  accessToken: "ex_oauth_access_token_canary_55667788",
  recipientEmail: "casey.jordan.canary@example.invalid",
  recipientPhone: "+1-312-555-0177",
  recipientStreet: "233 S Wacker Dr Floor 14",
  recipientName: "Casey Jordan Canary",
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
    requestKey: overrides?.requestKey ?? "req_ex_001",
    fulfillmentRef: overrides?.fulfillmentRef ?? "ful_ex_001",
    orderRef: overrides?.orderRef ?? "ord_ex_001",
    orderNumber: overrides?.orderNumber !== undefined ? overrides.orderNumber : "ORD-EX-1001",
    parcelRef: overrides?.parcelRef !== undefined ? overrides.parcelRef : "EX-ORD-1001",
    selection: {
      providerRef: EXTENSIV_PROVIDER_REF,
      carrierRef: "ups",
      serviceRef: "Ground",
      deliveryKind: "courier",
      pickupPoint: null,
      ...overrides?.selectionOverrides,
    },
    contactRevision: { schemaVersion: 1, source: "checkout", revision: 1 },
    recipient: {
      name: FIXTURE_SENSITIVE_CANARIES.recipientName,
      line1: FIXTURE_SENSITIVE_CANARIES.recipientStreet,
      line2: null,
      city: "Chicago",
      subdivision: "IL",
      postalCode: "60606",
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

export function buildExtensivOrderPayload(record: ExtensivOrderRecord): Record<string, unknown> {
  return {
    readOnly: {
      orderId: record.orderId,
      status: record.status,
      creationDate: record.creationDate ?? FIXTURE_EARLIER_ISO,
      lastModifiedDate: record.lastModifiedDate ?? FIXTURE_NOW_ISO,
      ...(record.shipmentStatus ? { shipmentStatus: record.shipmentStatus } : {}),
    },
    referenceNum: record.referenceNum ?? "EX-ORD-1001",
    poNum: record.poNum ?? "ORD-EX-1001",
    routingInfo: {
      ...(record.trackingNumber ? { trackingNumber: record.trackingNumber } : {}),
      ...(record.carrier ? { carrier: record.carrier } : {}),
      ...(record.mode ? { mode: record.mode } : {}),
      ...(record.trackingUrl ? { trackingUrl: record.trackingUrl } : {}),
    },
  };
}
