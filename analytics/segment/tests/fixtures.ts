import type { ConversionEventPayload } from "@openlup/platform/marketing/contracts";

export const FIXTURE_WRITE_KEY = "seg_write_key_secret+canary/778899" as const;
export const FIXTURE_NOW_ISO = "2026-11-15T14:30:00.000Z" as const;

export const FIXTURE_RAW_EMAIL = "Jordan.Reed+sub@Example.org" as const;
export const FIXTURE_RAW_PHONE = "+1 (650) 555-0199" as const;
export const FIXTURE_RAW_FIRST_NAME = "Jordan" as const;
export const FIXTURE_RAW_LAST_NAME = "Reed" as const;
export const FIXTURE_RAW_POSTAL = "94025-8888" as const;

export const FIXTURE_SAMPLE_EVENT: ConversionEventPayload = {
  eventId: "evt-segment-purchase-001",
  eventName: "purchase",
  eventTimeIso: FIXTURE_NOW_ISO,
  actionSource: "website",
  currency: "USD",
  valueMinor: 3499,
  orderId: "ord-seg-2026-0001",
  items: [
    {
      itemId: "sku-item-alpha-400",
      itemName: "Item Alpha",
      quantity: 2,
      unitPriceMinor: 1749,
    },
  ],
  user: {
    email: FIXTURE_RAW_EMAIL,
    phone: FIXTURE_RAW_PHONE,
    firstName: FIXTURE_RAW_FIRST_NAME,
    lastName: FIXTURE_RAW_LAST_NAME,
    postalCode: FIXTURE_RAW_POSTAL,
    countryCode: "US",
    externalId: "cust-seg-88",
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
