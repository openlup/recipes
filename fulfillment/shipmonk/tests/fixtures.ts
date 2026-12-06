import type { FulfillmentDispatchRequest } from "@openlup/platform/fulfillment/contracts";
import {
  SHIPMONK_PROVIDER_REF,
  computeShipMonkWebhookSignature,
  type ShipMonkOrderRecord,
} from "../server/index.js";

export const FIXTURE_NOW_ISO = "2030-06-15T12:00:00.000Z";
export const FIXTURE_EARLIER_ISO = "2030-06-15T11:30:00.000Z";
export const FIXTURE_LATER_ISO = "2030-06-15T12:30:00.000Z";
export const FIXTURE_STORE_ID = "sm_store_42";

export const FIXTURE_WEBHOOK_SECRET_PRIMARY = "sm_test_primary_signing_secret_32b_canary";
export const FIXTURE_WEBHOOK_SECRET_ROTATED = "sm_test_rotated_signing_secret_32b_canary";

export const FIXTURE_SENSITIVE_CANARIES = {
  apiKey: "sm_api_key_canary_8877665544332211",
  webhookSecret: FIXTURE_WEBHOOK_SECRET_PRIMARY,
  recipientEmail: "taylor.brooks.canary@example.invalid",
  recipientPhone: "+1-305-555-0144",
  recipientStreet: "1200 Brickell Ave Apt 12",
  recipientName: "Taylor Brooks Canary",
  signedTrackingToken: "sm_sig_tok_canary_fedcba654321",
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
    requestKey: overrides?.requestKey ?? "req_sm_001",
    fulfillmentRef: overrides?.fulfillmentRef ?? "ful_sm_001",
    orderRef: overrides?.orderRef ?? "ord_sm_001",
    orderNumber: overrides?.orderNumber !== undefined ? overrides.orderNumber : "ORD-SM-1001",
    parcelRef: overrides?.parcelRef !== undefined ? overrides.parcelRef : "SM-ORD-1001",
    selection: {
      providerRef: SHIPMONK_PROVIDER_REF,
      carrierRef: "fedex",
      serviceRef: "FedEx_Ground",
      deliveryKind: "courier",
      pickupPoint: null,
      ...overrides?.selectionOverrides,
    },
    contactRevision: { schemaVersion: 1, source: "checkout", revision: 1 },
    recipient: {
      name: FIXTURE_SENSITIVE_CANARIES.recipientName,
      line1: FIXTURE_SENSITIVE_CANARIES.recipientStreet,
      line2: null,
      city: "Miami",
      subdivision: "FL",
      postalCode: "33131",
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

export function buildShipMonkOrderPayload(record: ShipMonkOrderRecord): Record<string, unknown> {
  return {
    id: record.id,
    order_key: record.order_key ?? "SM-ORD-1001",
    order_number: record.order_number ?? "ORD-SM-1001",
    status: record.status,
    created_at: record.created_at ?? FIXTURE_EARLIER_ISO,
    updated_at: record.updated_at ?? FIXTURE_NOW_ISO,
    shipments: record.shipments ?? [],
  };
}

export function buildSignedShipMonkWebhookInput(params: {
  readonly event: string;
  readonly orderId: string;
  readonly orderKey?: string;
  readonly orderNumber?: string;
  readonly orderStatus: string;
  readonly shipmentStatus?: string;
  readonly shipmentId?: string;
  readonly updatedAt?: string;
  readonly receivedAt?: string;
  readonly trackingNumber?: string;
  readonly carrier?: string;
  readonly trackingUrl?: string;
  readonly secret?: string;
  readonly tamperSignature?: boolean;
}): {
  readonly rawBody: Uint8Array;
  readonly headers: Readonly<Record<string, string>>;
  readonly receivedAt: string;
} {
  const payload = {
    event: params.event,
    data: {
      order_id: params.orderId,
      ...(params.orderKey ? { order_key: params.orderKey } : {}),
      ...(params.orderNumber ? { order_number: params.orderNumber } : {}),
      order_status: params.orderStatus,
      ...(params.shipmentStatus ? { shipment_status: params.shipmentStatus } : {}),
      ...(params.shipmentId ? { shipment_id: params.shipmentId } : {}),
      updated_at: params.updatedAt ?? FIXTURE_NOW_ISO,
      ...(params.trackingNumber ? { tracking_number: params.trackingNumber } : {}),
      ...(params.carrier ? { carrier: params.carrier } : {}),
      ...(params.trackingUrl ? { tracking_url: params.trackingUrl } : {}),
    },
  };
  const rawBody = new TextEncoder().encode(JSON.stringify(payload));
  const sig = computeShipMonkWebhookSignature(rawBody, params.secret ?? FIXTURE_WEBHOOK_SECRET_PRIMARY);
  const finalSig = params.tamperSignature ? `${sig.slice(0, -4)}0000` : sig;

  return {
    rawBody,
    headers: {
      "content-type": "application/json",
      "x-shipmonk-signature": finalSig,
    },
    receivedAt: params.receivedAt ?? FIXTURE_NOW_ISO,
  };
}
