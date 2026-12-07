import type { ConversionEventPayload } from "@openlup/platform/marketing/contracts";

export const FIXTURE_API_KEY = "phc_posthog_secret_key+canary/665544" as const;
export const FIXTURE_NOW_ISO = "2026-11-15T14:30:00.000Z" as const;

export const FIXTURE_RAW_EMAIL = "Taylor.Brooks+sub@Example.org" as const;
export const FIXTURE_RAW_PHONE = "+1 (650) 555-0177" as const;
export const FIXTURE_RAW_FIRST_NAME = "Taylor" as const;
export const FIXTURE_RAW_LAST_NAME = "Brooks" as const;
export const FIXTURE_RAW_POSTAL = "94025-9999" as const;

export const FIXTURE_SAMPLE_EVENT: ConversionEventPayload = {
  eventId: "evt-posthog-purchase-001",
  eventName: "purchase",
  eventTimeIso: FIXTURE_NOW_ISO,
  actionSource: "website",
  currency: "USD",
  valueMinor: 2999,
  orderId: "ord-ph-2026-0001",
  items: [
    {
      itemId: "sku-item-alpha-400",
      itemName: "Item Alpha",
      quantity: 2,
      unitPriceMinor: 1499,
    },
  ],
  user: {
    email: FIXTURE_RAW_EMAIL,
    phone: FIXTURE_RAW_PHONE,
    firstName: FIXTURE_RAW_FIRST_NAME,
    lastName: FIXTURE_RAW_LAST_NAME,
    postalCode: FIXTURE_RAW_POSTAL,
    countryCode: "US",
    externalId: "cust-ph-55",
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
