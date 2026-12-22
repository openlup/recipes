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
  SEGMENT_US_ORIGIN,
  createSegmentConversionAdapter,
  createSegmentHttpClient,
  type FetchLike,
  type SegmentBatchRequestBody,
} from "../server/index.js";
import {
  FIXTURE_NOW_ISO,
  FIXTURE_RAW_EMAIL,
  FIXTURE_RAW_PHONE,
  FIXTURE_WRITE_KEY,
} from "./fixtures.js";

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

describe("analytics/segment — Stage 3 real-flow mount proof", () => {
  const quoteRequest: CreateQuoteRequest = {
    mode: "subscription",
    cadenceDays: 30,
    promoCodes: [],
    lines: [{ sku: "opaque:item-alpha.v1", quantity: 2 }],
  };

  it("(a) dispatches hashed Segment track event from @openlup/platform/pricing quote without altering commerce truth", async () => {
    const quoteEngine = createTestQuoteEngine();
    const capturedBodies: SegmentBatchRequestBody[] = [];

    const fetchImpl: FetchLike = async (input, init) => {
      const url = new URL(String(input));
      expect(url.origin).toBe(SEGMENT_US_ORIGIN);
      expect(url.pathname).toBe("/v1/batch");
      const body = JSON.parse(String(init?.body)) as SegmentBatchRequestBody;
      capturedBodies.push(body);
      return new Response(JSON.stringify({ success: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const port = createSegmentConversionAdapter({
      client: createSegmentHttpClient({
        writeKey: FIXTURE_WRITE_KEY,
        fetchImpl,
        clock: () => 1_700_000_000_000,
      }),
    });

    const outcome = await executeQuotedCheckoutWithConversion({
      quoteEngine,
      request: quoteRequest,
      eventId: "evt-seg-mp-1",
      consent: { marketingAnalytics: true, adUserData: true, adPersonalization: true },
      conversionPort: port,
    });

    expect(outcome.totalMinor).toBe(2680);
    expect(outcome.conversionResult).toEqual({
      status: "sent",
      eventId: "evt-seg-mp-1",
      providerKind: "segment",
      providerEventId: "evt-seg-mp-1",
    });
    expect(capturedBodies).toHaveLength(1);
    const wireEvent = capturedBodies[0]!.batch[0]!;
    expect(wireEvent.type).toBe("track");
    expect(wireEvent.event).toBe("purchase");
    expect(wireEvent.messageId).toBe("evt-seg-mp-1");
    expect(wireEvent.properties.value).toBe(26.8);
    expect(wireEvent.context.traits?.email_sha256).toBe(normalizeAndHashEmail(FIXTURE_RAW_EMAIL));
    expect(JSON.stringify(wireEvent)).not.toContain(FIXTURE_RAW_EMAIL);
    expect(JSON.stringify(wireEvent)).not.toContain(FIXTURE_WRITE_KEY);
  });

  it("(b) provider 503 outage returns structured refusal without breaking checkout flow", async () => {
    const quoteEngine = createTestQuoteEngine();
    const outagePort = createSegmentConversionAdapter({
      client: createSegmentHttpClient({
        writeKey: FIXTURE_WRITE_KEY,
        fetchImpl: async () => new Response("unavailable", { status: 503 }),
        clock: () => 1_700_000_000_000,
      }),
    });

    const outcome = await executeQuotedCheckoutWithConversion({
      quoteEngine,
      request: quoteRequest,
      eventId: "evt-seg-outage-1",
      consent: { marketingAnalytics: true },
      conversionPort: outagePort,
    });

    expect(outcome.totalMinor).toBe(2680);
    expect(outcome.conversionResult).toMatchObject({
      status: "refused",
      eventId: "evt-seg-outage-1",
      providerKind: "segment",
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
      eventId: "evt-seg-unmounted-1",
      consent: { marketingAnalytics: true },
      conversionPort: undefined,
    });

    expect(unmountedOutcome.totalMinor).toBe(2680);
    expect(unmountedOutcome.conversionResult).toBeUndefined();
    expect(httpCalls).toBe(0);

    const mountedPort = createSegmentConversionAdapter({
      client: createSegmentHttpClient({
        writeKey: FIXTURE_WRITE_KEY,
        fetchImpl: async () => {
          httpCalls += 1;
          return new Response(JSON.stringify({ success: true }), { status: 200 });
        },
        clock: () => 1_700_000_000_000,
      }),
    });

    const deniedOutcome = await executeQuotedCheckoutWithConversion({
      quoteEngine,
      request: quoteRequest,
      eventId: "evt-seg-denied-1",
      consent: { marketingAnalytics: false },
      conversionPort: mountedPort,
    });
    expect(deniedOutcome.conversionResult).toEqual({
      status: "skipped_no_consent",
      eventId: "evt-seg-denied-1",
      providerKind: "segment",
      reason: "marketing_analytics_not_granted",
    });
    expect(httpCalls).toBe(0);
  });
});
