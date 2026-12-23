import { describe, expect, it } from "vitest";
import type { PricingResolverPort } from "@openlup/core/pricing";
import type {
  ConversionConsentState,
  ConversionEventPort,
  ConversionEventResult,
} from "@openlup/platform/marketing/contracts";
import { normalizeAndHashEmail } from "@openlup/platform/marketing/server";
import {
  createDbBackedCommerceQuotePort,
  type CommerceQuoteCatalogItem,
  type CreateQuoteRequest,
} from "@openlup/platform/pricing";
import {
  TIKTOK_EVENTS_API_VERSION,
  TIKTOK_EVENTS_ORIGIN,
  createTikTokEventsAdapter,
  createTikTokEventsHttpClient,
  type FetchLike,
  type TikTokEventsRequestBody,
} from "../server/index.ts";
import {
  FIXTURE_ACCESS_TOKEN,
  FIXTURE_NOW_ISO,
  FIXTURE_PIXEL_CODE,
  FIXTURE_RAW_EMAIL,
  FIXTURE_RAW_PHONE,
} from "./fixtures.ts";

function createTestQuoteEngine() {
  const catalogItem: CommerceQuoteCatalogItem = {
    skuId: "sku-item-alpha-400",
    skuCode: "opaque:item-alpha.v1",
    variantId: "variant-item-alpha-400",
    productSlug: "item-alpha",
    netWeightG: 400,
    isPrimarySku: true,
    isAddon: false,
    sellability: { oneTime: true, subscription: true },
    documentRevision: { id: "doc-rev-1", digest: "digest-1" },
  };

  const pricingResolverPort: PricingResolverPort = {
    async resolvePrice(query) {
      return {
        variantId: query.variantId,
        mode: query.mode,
        matchedMinQty: 1,
        unitPriceMinor: query.mode === "subscription" ? 1340 : 1490,
        amountKind: "gross",
        priceListId: "pl-test-1",
        priceEntryId: "pe-test-1",
        resolvedAt: FIXTURE_NOW_ISO,
      };
    },
  };

  const taxProfile = {
    included: true as const,
    country: "US",
    category: "example_category",
    vatRateBps: 0,
    legalBasis: "Example US rule",
  };

  return createDbBackedCommerceQuotePort({
    quoteCatalogReadPort: {
      listQuoteCatalogItems: async () => [catalogItem],
    },
    isStrictD1Quote: false,
    pricingResolverPort,
    taxProfile,
    supportedTaxProfiles: [taxProfile],
    regionCode: "US",
    currency: "USD",
    now: () => FIXTURE_NOW_ISO,
    hasPromotionCodePort: false,
    lineContext: () => ({}),
    quoteContext: (request) => () => ({
      mode: request.mode,
      cadenceDays: request.cadenceDays ?? null,
      promoCodes: request.promoCodes,
    }),
    resolveAutomaticQuotePromotions: async () => ({ discounts: [], codeRejections: [] }),
    applyPromotionCodesV2: async () => ({
      discounts: [],
      codeRejections: [],
      codeRejectionDetails: [],
    }),
  });
}

async function executeQuotedCheckoutWithConversion(params: {
  readonly quoteEngine: ReturnType<typeof createTestQuoteEngine>;
  readonly request: CreateQuoteRequest;
  readonly eventId: string;
  readonly consent: ConversionConsentState;
  readonly conversionPort?: ConversionEventPort | undefined;
}): Promise<{
  readonly totalMinor: number;
  readonly conversionResult?: ConversionEventResult;
}> {
  const quoteResponse = await params.quoteEngine.createQuote(params.request);
  const totalMinor = quoteResponse.quote.totalGross.amountMinor;
  if (!params.conversionPort) {
    return { totalMinor };
  }
  const conversionResult = await params.conversionPort.sendEvent({
    eventId: params.eventId,
    eventName: "purchase",
    eventTimeIso: FIXTURE_NOW_ISO,
    actionSource: "website",
    currency: quoteResponse.quote.currency,
    valueMinor: totalMinor,
    orderId: `ord-${params.eventId}`,
    items: quoteResponse.quote.lines.map((line) => ({
      itemId: line.sku,
      quantity: line.quantity,
      unitPriceMinor: line.unitPriceGross.amountMinor,
    })),
    user: {
      email: FIXTURE_RAW_EMAIL,
      phone: FIXTURE_RAW_PHONE,
      countryCode: "US",
    },
    consent: params.consent,
  });
  return { totalMinor, conversionResult };
}

describe("analytics/tiktok-events — Stage 3 real-flow mount proof", () => {
  const quoteRequest: CreateQuoteRequest = {
    mode: "subscription",
    cadenceDays: 30,
    promoCodes: [],
    lines: [{ sku: "opaque:item-alpha.v1", quantity: 2 }],
  };

  it("(a) dispatches hashed CompletePayment event from @openlup/platform/pricing quote without altering commerce truth", async () => {
    const quoteEngine = createTestQuoteEngine();
    const capturedBodies: TikTokEventsRequestBody[] = [];

    const fetchImpl: FetchLike = async (input, init) => {
      const url = new URL(String(input));
      expect(url.origin).toBe(TIKTOK_EVENTS_ORIGIN);
      expect(url.pathname).toBe(`/open_api/${TIKTOK_EVENTS_API_VERSION}/event/track/`);
      const body = JSON.parse(String(init?.body)) as TikTokEventsRequestBody;
      capturedBodies.push(body);
      return new Response(JSON.stringify({ code: 0, message: "OK", request_id: "tt-mp-1" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const port = createTikTokEventsAdapter({
      client: createTikTokEventsHttpClient({
        pixelCode: FIXTURE_PIXEL_CODE,
        accessToken: FIXTURE_ACCESS_TOKEN,
        fetchImpl,
      }),
    });

    const outcome = await executeQuotedCheckoutWithConversion({
      quoteEngine,
      request: quoteRequest,
      eventId: "evt-tt-mp-1",
      consent: { marketingAnalytics: true, adUserData: true, adPersonalization: true },
      conversionPort: port,
    });

    expect(outcome.totalMinor).toBe(2680);
    expect(outcome.conversionResult).toEqual({
      status: "sent",
      eventId: "evt-tt-mp-1",
      providerKind: "tiktok_events",
      providerEventId: "tt-mp-1",
    });
    expect(capturedBodies).toHaveLength(1);
    const wireEvent = capturedBodies[0]!.data[0]!;
    expect(wireEvent.event).toBe("CompletePayment");
    expect(wireEvent.properties?.value).toBe(26.8);
    expect(wireEvent.user.email).toBe(normalizeAndHashEmail(FIXTURE_RAW_EMAIL));
    expect(JSON.stringify(capturedBodies[0])).not.toContain(FIXTURE_RAW_EMAIL);
    expect(JSON.stringify(capturedBodies[0])).not.toContain(FIXTURE_ACCESS_TOKEN);
  });

  it("(b) provider 503 outage returns structured refusal without breaking checkout flow", async () => {
    const quoteEngine = createTestQuoteEngine();
    const outagePort = createTikTokEventsAdapter({
      client: createTikTokEventsHttpClient({
        pixelCode: FIXTURE_PIXEL_CODE,
        accessToken: FIXTURE_ACCESS_TOKEN,
        fetchImpl: async () => new Response("unavailable", { status: 503 }),
      }),
    });

    const outcome = await executeQuotedCheckoutWithConversion({
      quoteEngine,
      request: quoteRequest,
      eventId: "evt-tt-outage-1",
      consent: { marketingAnalytics: true },
      conversionPort: outagePort,
    });

    expect(outcome.totalMinor).toBe(2680);
    expect(outcome.conversionResult).toMatchObject({
      status: "refused",
      eventId: "evt-tt-outage-1",
      providerKind: "tiktok_events",
      reason: "provider_unavailable",
      retryable: true,
    });
  });

  it("(c) negative control: unmounting the conversion port drops outbound conversion deliveries to 0", async () => {
    const quoteEngine = createTestQuoteEngine();
    let httpCalls = 0;

    const unmountedOutcome = await executeQuotedCheckoutWithConversion({
      quoteEngine,
      request: quoteRequest,
      eventId: "evt-tt-unmounted-1",
      consent: { marketingAnalytics: true },
      conversionPort: undefined,
    });

    expect(unmountedOutcome.totalMinor).toBe(2680);
    expect(unmountedOutcome.conversionResult).toBeUndefined();
    expect(httpCalls).toBe(0);

    const mountedPort = createTikTokEventsAdapter({
      client: createTikTokEventsHttpClient({
        pixelCode: FIXTURE_PIXEL_CODE,
        accessToken: FIXTURE_ACCESS_TOKEN,
        fetchImpl: async () => {
          httpCalls += 1;
          return new Response(JSON.stringify({ code: 0, message: "OK" }), { status: 200 });
        },
      }),
    });

    const deniedOutcome = await executeQuotedCheckoutWithConversion({
      quoteEngine,
      request: quoteRequest,
      eventId: "evt-tt-denied-1",
      consent: { marketingAnalytics: false },
      conversionPort: mountedPort,
    });
    expect(deniedOutcome.conversionResult).toEqual({
      status: "skipped_no_consent",
      eventId: "evt-tt-denied-1",
      providerKind: "tiktok_events",
      reason: "marketing_analytics_not_granted",
    });
    expect(httpCalls).toBe(0);
  });
});
