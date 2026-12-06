import type { FulfillmentDispatchRequest } from "@openlup/platform/fulfillment/contracts";
import {
  SHIPHERO_PROVIDER_REF,
  computeShipHeroWebhookSignature,
  type ShipHeroOrderRecord,
} from "../server/index.js";

export const FIXTURE_NOW_ISO = "2030-06-15T12:00:00.000Z";
export const FIXTURE_EARLIER_ISO = "2030-06-15T11:30:00.000Z";
export const FIXTURE_LATER_ISO = "2030-06-15T12:30:00.000Z";

export const FIXTURE_WEBHOOK_SECRET_PRIMARY = "sh_test_primary_signing_secret_32b_canary";
export const FIXTURE_WEBHOOK_SECRET_ROTATED = "sh_test_rotated_signing_secret_32b_canary";

export const FIXTURE_SENSITIVE_CANARIES = {
  apiToken: "sh_jwt_canary_99887766554433221100",
  webhookSecret: FIXTURE_WEBHOOK_SECRET_PRIMARY,
  recipientEmail: "alex.rivera.canary@example.invalid",
  recipientPhone: "+1-415-555-0192",
  recipientStreet: "742 Evergreen Terrace Suite 4B",
  recipientName: "Alex Rivera Canary",
  signedTrackingToken: "sh_sig_tok_canary_abcdef123456",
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
    requestKey: overrides?.requestKey ?? "req_sh_001",
    fulfillmentRef: overrides?.fulfillmentRef ?? "ful_sh_001",
    orderRef: overrides?.orderRef ?? "ord_sh_001",
    orderNumber: overrides?.orderNumber !== undefined ? overrides.orderNumber : "ORD-SH-1001",
    parcelRef: overrides?.parcelRef !== undefined ? overrides.parcelRef : "SH-ORD-1001",
    selection: {
      providerRef: SHIPHERO_PROVIDER_REF,
      carrierRef: "ups",
      serviceRef: "UPS_Ground",
      deliveryKind: "courier",
      pickupPoint: null,
      ...overrides?.selectionOverrides,
    },
    contactRevision: {
      schemaVersion: 1,
      source: "checkout",
      revision: 1,
    },
    recipient: {
      name: FIXTURE_SENSITIVE_CANARIES.recipientName,
      line1: FIXTURE_SENSITIVE_CANARIES.recipientStreet,
      line2: null,
      city: "San Francisco",
      subdivision: "CA",
      postalCode: "94107",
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

export function buildShipHeroOrderNode(record: ShipHeroOrderRecord): Record<string, unknown> {
  return {
    id: record.id,
    legacy_id: record.legacy_id ?? 1001,
    order_number: record.order_number ?? "ORD-SH-1001",
    fulfillment_status: record.fulfillment_status,
    order_date: record.order_date ?? FIXTURE_EARLIER_ISO,
    updated_at: record.updated_at ?? FIXTURE_NOW_ISO,
    shipments: record.shipments ?? [],
  };
}

export function buildSignedShipHeroWebhookInput(params: {
  readonly webhookType: string;
  readonly orderId: string;
  readonly orderNumber?: string;
  readonly fulfillmentStatus: string;
  readonly shipmentStatus?: string;
  readonly shipmentId?: string;
  readonly createdAt?: string;
  readonly receivedAt?: string;
  readonly trackingNumber?: string;
  readonly carrier?: string;
  readonly shippingMethod?: string;
  readonly trackingUrl?: string;
  readonly secret?: string;
  readonly tamperSignature?: boolean;
}): {
  readonly rawBody: Uint8Array;
  readonly headers: Readonly<Record<string, string>>;
  readonly receivedAt: string;
} {
  const payload = {
    webhook_type: params.webhookType,
    fulfillment: {
      order_id: params.orderId,
      ...(params.orderNumber ? { order_number: params.orderNumber } : {}),
      fulfillment_status: params.fulfillmentStatus,
      ...(params.shipmentStatus ? { shipment_status: params.shipmentStatus } : {}),
      ...(params.shipmentId ? { shipment_id: params.shipmentId } : {}),
      created_at: params.createdAt ?? FIXTURE_NOW_ISO,
      ...(params.trackingNumber ? { tracking_number: params.trackingNumber } : {}),
      ...(params.carrier ? { shipping_carrier: params.carrier } : {}),
      ...(params.shippingMethod ? { shipping_method: params.shippingMethod } : {}),
      ...(params.trackingUrl ? { tracking_url: params.trackingUrl } : {}),
    },
  };
  const rawBody = new TextEncoder().encode(JSON.stringify(payload));
  const sig = computeShipHeroWebhookSignature(rawBody, params.secret ?? FIXTURE_WEBHOOK_SECRET_PRIMARY);
  const finalSig = params.tamperSignature
    ? `${sig.slice(0, -4)}AAAA`
    : sig;

  return {
    rawBody,
    headers: {
      "content-type": "application/json",
      "x-shiphero-hmac-sha256": finalSig,
    },
    receivedAt: params.receivedAt ?? FIXTURE_NOW_ISO,
  };
}
