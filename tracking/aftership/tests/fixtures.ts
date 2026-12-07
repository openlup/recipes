import type { AfterShipTrackingPayload } from "../server/index.js";

export const FIXTURE_API_KEY = "asat_test_canary_key_9f8e7d6c5b4a/+=123";
export const FIXTURE_WEBHOOK_SECRET = "whsec_aftership_canary_secret_42/+=xyz";
export const FIXTURE_PII_EMAIL = "buyer.canary+aftership@example.invalid";
export const FIXTURE_TRACKING_NUMBER = "1Z999AA10123456784";
export const FIXTURE_CARRIER_CODE = "ups";
export const FIXTURE_PROVIDER_TRACKING_ID = "trk_aftership_01J9EXAMPLE";

/**
 * Intentionally includes out-of-order checkpoints to verify monotonic
 * oldest-to-newest sorting in the adapter.
 */
export const FIXTURE_DELIVERED_TRACKING_PAYLOAD: AfterShipTrackingPayload = {
  id: FIXTURE_PROVIDER_TRACKING_ID,
  tracking_number: FIXTURE_TRACKING_NUMBER,
  slug: FIXTURE_CARRIER_CODE,
  tag: "Delivered",
  subtag: "Delivered_001",
  subtag_message: "Delivered",
  shipment_delivery_date: "2026-11-12T16:45:00Z",
  expected_delivery: "2026-11-12T18:00:00Z",
  checkpoints: [
    {
      checkpoint_time: "2026-11-12T16:45:00Z",
      tag: "Delivered",
      subtag: "Delivered_001",
      message: "Delivered to front porch",
      city: "Austin",
      state: "TX",
      zip: "78701",
      country_iso2: "US",
    },
    {
      checkpoint_time: "2026-11-10T09:15:00Z",
      tag: "InfoReceived",
      subtag: "InfoReceived_001",
      message: "Shipping label created",
      city: "Dallas",
      state: "TX",
      zip: "75201",
      country_iso2: "US",
    },
    {
      checkpoint_time: "2026-11-11T04:30:00Z",
      tag: "InTransit",
      subtag: "InTransit_001",
      message: "Arrived at regional hub",
      city: "Waco",
      state: "TX",
      zip: "76701",
      country_iso2: "US",
    },
    {
      checkpoint_time: "2026-11-12T07:10:00Z",
      tag: "OutForDelivery",
      subtag: "OutForDelivery_001",
      message: "Out for delivery",
      city: "Austin",
      state: "TX",
      zip: "78701",
      country_iso2: "US",
    },
  ],
};

export const FIXTURE_IN_TRANSIT_TRACKING_PAYLOAD: AfterShipTrackingPayload = {
  id: FIXTURE_PROVIDER_TRACKING_ID,
  tracking_number: FIXTURE_TRACKING_NUMBER,
  slug: FIXTURE_CARRIER_CODE,
  tag: "InTransit",
  subtag: "InTransit_001",
  expected_delivery: "2026-11-12T18:00:00Z",
  checkpoints: [
    {
      checkpoint_time: "2026-11-10T09:15:00Z",
      tag: "Pending",
      message: "Label registered",
      city: "Dallas",
      state: "TX",
      zip: "75201",
      country_iso2: "US",
    },
    {
      checkpoint_time: "2026-11-11T04:30:00Z",
      tag: "InTransit",
      message: "Departed facility",
      city: "Waco",
      state: "TX",
      zip: "76701",
      country_iso2: "US",
    },
  ],
};
