import type { ConversionEventPayload } from "@openlup/platform/marketing/contracts";

export const FIXTURE_MEASUREMENT_ID = "G-OPENLUP1234" as const;
export const FIXTURE_API_SECRET = "ga4-secret-token+canary/887766" as const;
export const FIXTURE_NOW_ISO = "2026-11-15T14:30:00.000Z" as const;

export const FIXTURE_RAW_EMAIL = "Jordan.Lee+orders@Example.org" as const;
export const FIXTURE_RAW_PHONE = "+1 (212) 555-0144" as const;
export const FIXTURE_RAW_FIRST_NAME = "Jordan" as const;
export const FIXTURE_RAW_LAST_NAME = "Lee" as const;
export const FIXTURE_RAW_POSTAL = "10001-5678" as const;

export const FIXTURE_SAMPLE_EVENT: ConversionEventPayload = {
  eventId: "evt-ga4-purchase-001",
  eventName: "purchase",
  eventTimeIso: FIXTURE_NOW_ISO,
  actionSource: "website",
  currency: "USD",
  valueMinor: 5999,
  orderId: "ord-ga4-2026-0001",
  items: [
    {
      itemId: "sku-item-alpha-400",
      itemName: "Item Alpha",
      quantity: 2,
      unitPriceMinor: 2999,
    },
  ],
  user: {
    email: FIXTURE_RAW_EMAIL,
    phone: FIXTURE_RAW_PHONE,
    firstName: FIXTURE_RAW_FIRST_NAME,
    lastName: FIXTURE_RAW_LAST_NAME,
    postalCode: FIXTURE_RAW_POSTAL,
    countryCode: "US",
    externalId: "cust-ga4-99",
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
