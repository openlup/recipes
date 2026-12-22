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
  META_CAPI_API_VERSION,
  META_CAPI_ORIGIN,
  createMetaCapiConversionAdapter,
  createMetaCapiHttpClient,
  type FetchLike,
  type MetaCapiRequestBody,
} from "../server/index.ts";
import {
  FIXTURE_ACCESS_TOKEN,
  FIXTURE_NOW_ISO,
  FIXTURE_PIXEL_ID,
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

describe("analytics/meta-capi — Stage 3 real-flow mount proof", () => {
  const quoteRequest: CreateQuoteRequest = {
    mode: "subscription",
    cadenceDays: 30,
    promoCodes: [],
    lines: [{ sku: "opaque:item-alpha.v1", quantity: 2 }],
  };

  it("(a) dispatches hashed Purchase conversion event from @openlup/platform/pricing quote without altering commerce truth", async () => {
    const quoteEngine = createTestQuoteEngine();
    const capturedBodies: MetaCapiRequestBody[] = [];

    const fetchImpl: FetchLike = async (input, init) => {
      const url = new URL(String(input));
      expect(url.origin).toBe(META_CAPI_ORIGIN);
      expect(url.pathname).toBe(`/${META_CAPI_API_VERSION}/${FIXTURE_PIXEL_ID}/events`);
      const body = JSON.parse(String(init?.body)) as MetaCapiRequestBody;
      capturedBodies.push(body);
      return new Response(JSON.stringify({ events_received: body.data.length, fbtrace_id: "trace-mp-1" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const port = createMetaCapiConversionAdapter({
      client: createMetaCapiHttpClient({
        pixelId: FIXTURE_PIXEL_ID,
        accessToken: FIXTURE_ACCESS_TOKEN,
        fetchImpl,
      }),
    });

    const outcome = await executeQuotedCheckoutWithConversion({
      quoteEngine,
      request: quoteRequest,
      eventId: "evt-mp-purchase-1",
      consent: { marketingAnalytics: true, adUserData: true, adPersonalization: true },
      conversionPort: port,
    });

    expect(outcome.totalMinor).toBe(2680);
    expect(outcome.conversionResult).toEqual({
      status: "sent",
      eventId: "evt-mp-purchase-1",
      providerKind: "meta_capi",
      providerEventId: "trace-mp-1",
    });
    expect(capturedBodies).toHaveLength(1);
    const wireEvent = capturedBodies[0]!.data[0]!;
    expect(wireEvent.event_name).toBe("Purchase");
    expect(wireEvent.event_id).toBe("evt-mp-purchase-1");
    expect(wireEvent.custom_data?.value).toBe(26.8);
    expect(wireEvent.user_data.em).toEqual([normalizeAndHashEmail(FIXTURE_RAW_EMAIL)]);
    expect(JSON.stringify(capturedBodies[0])).not.toContain(FIXTURE_RAW_EMAIL);
    expect(JSON.stringify(capturedBodies[0])).not.toContain(FIXTURE_RAW_PHONE);
    expect(JSON.stringify(capturedBodies[0])).not.toContain(FIXTURE_ACCESS_TOKEN);
  });

  it("(b) provider 503 outage returns structured refusal without breaking checkout flow", async () => {
    const quoteEngine = createTestQuoteEngine();
    const outagePort = createMetaCapiConversionAdapter({
      client: createMetaCapiHttpClient({
        pixelId: FIXTURE_PIXEL_ID,
        accessToken: FIXTURE_ACCESS_TOKEN,
        fetchImpl: async () => new Response("unavailable", { status: 503 }),
      }),
    });

    const outcome = await executeQuotedCheckoutWithConversion({
      quoteEngine,
      request: quoteRequest,
      eventId: "evt-mp-outage-1",
      consent: { marketingAnalytics: true },
      conversionPort: outagePort,
    });

    expect(outcome.totalMinor).toBe(2680);
    expect(outcome.conversionResult).toMatchObject({
      status: "refused",
      eventId: "evt-mp-outage-1",
      providerKind: "meta_capi",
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
      eventId: "evt-mp-unmounted-1",
      consent: { marketingAnalytics: true },
      conversionPort: undefined,
    });

    expect(unmountedOutcome.totalMinor).toBe(2680);
    expect(unmountedOutcome.conversionResult).toBeUndefined();
    expect(httpCalls).toBe(0);

    // Also verify consent-denied mounted port emits 0 I/O
    const mountedPort = createMetaCapiConversionAdapter({
      client: createMetaCapiHttpClient({
        pixelId: FIXTURE_PIXEL_ID,
        accessToken: FIXTURE_ACCESS_TOKEN,
        fetchImpl: async () => {
          httpCalls += 1;
          return new Response(JSON.stringify({ events_received: 1 }), { status: 200 });
        },
      }),
    });
    const deniedOutcome = await executeQuotedCheckoutWithConversion({
      quoteEngine,
      request: quoteRequest,
      eventId: "evt-mp-denied-1",
      consent: { marketingAnalytics: false },
      conversionPort: mountedPort,
    });
    expect(deniedOutcome.conversionResult).toEqual({
      status: "skipped_no_consent",
      eventId: "evt-mp-denied-1",
      providerKind: "meta_capi",
      reason: "marketing_analytics_not_granted",
    });
    expect(httpCalls).toBe(0);
  });
});
