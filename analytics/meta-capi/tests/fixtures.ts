import type { ConversionEventPayload } from "@openlup/platform/marketing/contracts";

export const FIXTURE_PIXEL_ID = "123456789012345" as const;
export const FIXTURE_ACCESS_TOKEN = "meta-capi-secret-token+canary/998877" as const;
export const FIXTURE_TEST_EVENT_CODE = "TEST12345" as const;
export const FIXTURE_NOW_ISO = "2026-11-15T14:30:00.000Z" as const;

export const FIXTURE_RAW_EMAIL = "Alex.Rivera+vip@Example.org" as const;
export const FIXTURE_RAW_PHONE = "+1 (415) 555-0199" as const;
export const FIXTURE_RAW_FIRST_NAME = "Alex" as const;
export const FIXTURE_RAW_LAST_NAME = "Rivera" as const;
export const FIXTURE_RAW_POSTAL = "94107-1234" as const;

export const FIXTURE_SAMPLE_EVENT: ConversionEventPayload = {
  eventId: "evt-meta-purchase-001",
  eventName: "purchase",
  eventTimeIso: FIXTURE_NOW_ISO,
  actionSource: "website",
  currency: "USD",
  valueMinor: 4999,
  orderId: "ord-2026-0001",
  items: [
    {
      itemId: "sku-item-alpha-400",
      itemName: "Item Alpha",
      quantity: 2,
      unitPriceMinor: 2499,
    },
  ],
  user: {
    email: FIXTURE_RAW_EMAIL,
    phone: FIXTURE_RAW_PHONE,
    firstName: FIXTURE_RAW_FIRST_NAME,
    lastName: FIXTURE_RAW_LAST_NAME,
    postalCode: FIXTURE_RAW_POSTAL,
    countryCode: "US",
    externalId: "cust-opaque-42",
    clientIpAddress: "203.0.113.10",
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
