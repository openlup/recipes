import type { ConversionEventPayload } from "@openlup/platform/marketing/contracts";

export const FIXTURE_PIXEL_CODE = "C9ABCD1234567890" as const;
export const FIXTURE_ACCESS_TOKEN = "tiktok-secret-token+canary/776655" as const;
export const FIXTURE_TEST_EVENT_CODE = "TEST98765" as const;
export const FIXTURE_NOW_ISO = "2026-11-15T14:30:00.000Z" as const;

export const FIXTURE_RAW_EMAIL = "Casey.Morgan+shop@Example.org" as const;
export const FIXTURE_RAW_PHONE = "+1 (310) 555-0188" as const;
export const FIXTURE_RAW_FIRST_NAME = "Casey" as const;
export const FIXTURE_RAW_LAST_NAME = "Morgan" as const;
export const FIXTURE_RAW_POSTAL = "90210-4321" as const;

export const FIXTURE_SAMPLE_EVENT: ConversionEventPayload = {
  eventId: "evt-tiktok-purchase-001",
  eventName: "purchase",
  eventTimeIso: FIXTURE_NOW_ISO,
  actionSource: "website",
  currency: "USD",
  valueMinor: 3999,
  orderId: "ord-tt-2026-0001",
  items: [
    {
      itemId: "sku-item-alpha-400",
      itemName: "Item Alpha",
      quantity: 2,
      unitPriceMinor: 1999,
    },
  ],
  user: {
    email: FIXTURE_RAW_EMAIL,
    phone: FIXTURE_RAW_PHONE,
    firstName: FIXTURE_RAW_FIRST_NAME,
    lastName: FIXTURE_RAW_LAST_NAME,
    postalCode: FIXTURE_RAW_POSTAL,
    countryCode: "US",
    externalId: "cust-tt-77",
    clientIpAddress: "203.0.113.20",
    clientUserAgent: "Mozilla/5.0 (OpenLupTest)",
  },
  consent: {
    marketingAnalytics: true,
    adUserData: true,
    adPersonalization: true,
  },
  customData: {
    channel: "web-storefront",
  },
};
