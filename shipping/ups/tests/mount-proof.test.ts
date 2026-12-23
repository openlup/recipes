import { describe, expect, it, vi } from "vitest";
import {
  createDbBackedCommerceQuotePort,
  type CommerceQuoteCatalogItem,
} from "@openlup/platform/pricing";
import {
  createQuotePromotionCodeAdjustments,
  createQuoteShippingPromotions,
  type PromotionCodeQuotePort,
} from "@openlup/platform/promotions";
import {
  CARRIER_RATE_QUOTE_CONTRACT_VERSION,
  selectCheapestCarrierRate,
  type ShippingSettings,
} from "@openlup/platform/shipping";
import {
  UPS_OAUTH_TOKEN_URLS,
  UPS_RATING_SHOP_URLS,
  createUpsCarrierRateAdapter,
  createUpsHttpClient,
} from "../server/index.ts";
import {
  UPS_HAPPY_PAYLOAD,
  UPS_TEST_CANARIES,
  buildUpsOAuthTokenPayload,
} from "./fixtures.ts";

const AT = "2030-06-15T12:00:00.000Z";

function createMountedCommerceQuotePort(options: {
  readonly rateAdapter: ReturnType<typeof createUpsCarrierRateAdapter> | null;
  readonly freeThresholdMinor: number;
  readonly promoCodePort?: PromotionCodeQuotePort;
}) {
  const taxProfile = {
    included: true as const,
    country: "US",
    category: "standard",
    vatRateBps: 0,
    legalBasis: "Test",
  };
  const catalogItem: CommerceQuoteCatalogItem = {
    skuId: "sku-1",
    skuCode: "STARTER-BOX",
    variantId: "var-1",
    productSlug: "starter-box",
    netWeightG: 1500,
    isAddon: false,
    sellability: { oneTime: true, subscription: true },
    documentRevision: { id: null, digest: null },
  };
  const adjust = createQuotePromotionCodeAdjustments({ minimumProductPayableMinor: 100 });

  const shippingPromotions = createQuoteShippingPromotions({
    ...(options.promoCodePort !== undefined ? { promotionCodeQuotePort: options.promoCodePort } : {}),
    commerceSettingsPort: {
      async getShippingSettings(): Promise<ShippingSettings> {
        if (!options.rateAdapter) {
          return {
            legacyFlatMinor: 0,
            policy: {
              version: "shipping-policy.v1",
              current: {
                enabled: false,
                flatMinor: 0,
                freeThresholdMinor: options.freeThresholdMinor,
                effectiveFrom: AT,
              },
            },
          };
        }
        const quoted = await options.rateAdapter.quoteRates({
          contractVersion: CARRIER_RATE_QUOTE_CONTRACT_VERSION,
          requestKey: "commerce-quote-ups-1",
          origin: { countryCode: "US", postalCode: "30328", stateOrProvince: "GA", city: "Atlanta" },
          destination: { countryCode: "US", postalCode: "10001", stateOrProvince: "NY", city: "New York" },
          parcels: [{ weightGrams: catalogItem.netWeightG, lengthMm: 250, widthMm: 180, heightMm: 120 }],
          currency: "USD",
        });
        if (quoted.kind !== "quoted") {
          throw new Error(`SHIPPING_QUOTE_UNAVAILABLE:${quoted.kind}:${quoted.diagnosticCode}`);
        }
        const cheapest = selectCheapestCarrierRate(quoted.rates);
        if (!cheapest) {
          throw new Error("SHIPPING_QUOTE_UNAVAILABLE:no_rates");
        }
        return {
          legacyFlatMinor: cheapest.amountMinor,
          policy: {
            version: "shipping-policy.v1",
            current: {
              enabled: true,
              flatMinor: cheapest.amountMinor,
              freeThresholdMinor: options.freeThresholdMinor,
              effectiveFrom: AT,
            },
          },
        };
      },
    },
    resolveAutomaticQuotePromotions: async () => ({ discounts: [], codeRejections: [] }),
    applyPromotionCodesV2: adjust.applyPromotionCodesV2,
  });

  return createDbBackedCommerceQuotePort({
    taxProfile,
    supportedTaxProfiles: [taxProfile],
    regionCode: "US",
    currency: "USD",
    now: () => AT,
    quoteCatalogReadPort: { listQuoteCatalogItems: async () => [catalogItem] },
    isStrictD1Quote: false,
    pricingResolverPort: {
      resolvePrice: async (value) => ({
        variantId: value.variantId,
        mode: value.mode,
        currency: "USD",
        unitPriceMinor: 2500,
        priceEntryId: "price-1",
        priceListId: "list-us",
        amountKind: "gross",
        resolvedAt: AT,
        matchedMinQty: 1,
      }),
    },
    hasPromotionCodePort: Boolean(options.promoCodePort),
    resolveAutomaticQuotePromotions: async () => ({ discounts: [], codeRejections: [] }),
    applyPromotionCodesV2: adjust.applyPromotionCodesV2,
    resolveQuoteShippingPromotions: shippingPromotions.resolveQuoteShippingPromotions,
    lineContext: () => ({}),
    quoteContext: (req) => () => ({ mode: req.mode, promoCodes: req.promoCodes }),
  });
}

describe("recipes/shipping/ups — Stage 3 real-flow mount proof (+ negative controls)", () => {
  it("wires UPS carrier rates into createDbBackedCommerceQuotePort + createQuoteShippingPromotions", async () => {
    const fetchSpy = vi.fn(async (url: string | URL) => {
      if (String(url) === UPS_OAUTH_TOKEN_URLS.sandbox) {
        return new Response(JSON.stringify(buildUpsOAuthTokenPayload()), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      expect(String(url)).toBe(UPS_RATING_SHOP_URLS.sandbox);
      return new Response(JSON.stringify(UPS_HAPPY_PAYLOAD), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    const rateAdapter = createUpsCarrierRateAdapter({
      client: createUpsHttpClient({
        clientId: UPS_TEST_CANARIES.clientId,
        clientSecret: UPS_TEST_CANARIES.clientSecret,
        accountNumber: UPS_TEST_CANARIES.accountNumber,
        environment: "sandbox",
        fetchImpl: fetchSpy,
      }),
      accountNumber: UPS_TEST_CANARIES.accountNumber,
      supportedCurrencies: ["USD"],
    });

    // 1. Below free-shipping threshold ($25.00 < $50.00): cheapest UPS Ground negotiated rate (1085 minor) applies.
    const belowThresholdPort = createMountedCommerceQuotePort({
      rateAdapter,
      freeThresholdMinor: 5000,
    });
    const quoteBelow = await belowThresholdPort.createServerAuthoritativeQuote({
      mode: "one_time",
      lines: [{ sku: "STARTER-BOX", quantity: 1 }],
      promoCodes: [],
    });
    expect(fetchSpy).toHaveBeenCalledTimes(2); // 1 OAuth2 token + 1 Rating Shop
    expect(quoteBelow.quote.subtotalGross.amountMinor).toBe(2500);
    expect(quoteBelow.quote.shippingGross?.amountMinor).toBe(1085);
    expect(quoteBelow.quote.totalGross.amountMinor).toBe(3585);

    // 2. With free_shipping promo code: shippingDiscountGross zeroes the UPS rate (reuses cached OAuth2 token).
    const freeShippingCodePort: PromotionCodeQuotePort = {
      resolve: async () => ({
        candidates: [
          {
            promotionId: "promo-free-ship",
            name: "Free Shipping",
            source: "code",
            code: "FREESHIP",
            codeId: "code-fs-1",
            scopes: ["one_time"],
            codeRevision: 1,
            definitionFingerprint: "a".repeat(64),
            minimumReferenceMinor: 0,
            validTo: null,
            lane: "shipping",
            kind: "free_shipping",
          },
        ],
        codeRejections: [],
        codeRejectionDetails: [],
      }),
    };
    const promoPort = createMountedCommerceQuotePort({
      rateAdapter,
      freeThresholdMinor: 5000,
      promoCodePort: freeShippingCodePort,
    });
    const quoteFreeShip = await promoPort.createServerAuthoritativeQuote({
      mode: "one_time",
      lines: [{ sku: "STARTER-BOX", quantity: 1 }],
      promoCodes: ["FREESHIP"],
    });
    expect(fetchSpy).toHaveBeenCalledTimes(3); // Reused cached OAuth2 token + 1 Rating Shop
    expect(quoteFreeShip.quote.shippingGross?.amountMinor).toBe(1085);
    expect(quoteFreeShip.quote.shippingDiscountGross?.amountMinor).toBe(1085);
    expect(quoteFreeShip.quote.totalGross.amountMinor).toBe(2500);

    const serialized = JSON.stringify({ quoteBelow, quoteFreeShip });
    expect(serialized).not.toContain(UPS_TEST_CANARIES.clientSecret);
    expect(serialized).not.toContain(UPS_TEST_CANARIES.accessToken);
    expect(serialized).not.toContain(UPS_TEST_CANARIES.marker);
  });

  it("fails closed on UPS refusal and proves unmounting breaks carrier rate propagation (negative controls)", async () => {
    // Negative control #1: OAuth2 401 refusal prevents quote completion.
    const failingAdapter = createUpsCarrierRateAdapter({
      client: createUpsHttpClient({
        clientId: UPS_TEST_CANARIES.clientId,
        clientSecret: UPS_TEST_CANARIES.clientSecret,
        environment: "sandbox",
        fetchImpl: async () => new Response(JSON.stringify({ message: "unauthorized" }), { status: 401 }),
      }),
      supportedCurrencies: ["USD"],
    });
    const failingPort = createMountedCommerceQuotePort({
      rateAdapter: failingAdapter,
      freeThresholdMinor: 5000,
    });
    await expect(
      failingPort.createServerAuthoritativeQuote({
        mode: "one_time",
        lines: [{ sku: "STARTER-BOX", quantity: 1 }],
        promoCodes: [],
      }),
    ).rejects.toThrow("SHIPPING_QUOTE_UNAVAILABLE:refused:UPS_OAUTH_AUTH_FAILED");

    // Negative control #2: Unsupported currency refuses at zero HTTP I/O.
    const spyFetch = vi.fn(async () => {
      throw new Error("must not dispatch");
    });
    const usdOnlyAdapter = createUpsCarrierRateAdapter({
      client: createUpsHttpClient({
        clientId: UPS_TEST_CANARIES.clientId,
        clientSecret: UPS_TEST_CANARIES.clientSecret,
        environment: "sandbox",
        fetchImpl: spyFetch,
      }),
      supportedCurrencies: ["USD"],
    });
    const res = await usdOnlyAdapter.quoteRates({
      contractVersion: CARRIER_RATE_QUOTE_CONTRACT_VERSION,
      requestKey: "quote-jpy-1",
      origin: { countryCode: "US", postalCode: "30328" },
      destination: { countryCode: "US", postalCode: "10001" },
      parcels: [{ weightGrams: 500 }],
      currency: "JPY",
    });
    expect(res).toMatchObject({
      kind: "refused",
      reason: "unsupported_currency",
      retryable: false,
      diagnosticCode: "UNSUPPORTED_CURRENCY",
    });
    expect(spyFetch).not.toHaveBeenCalled();

    // Negative control #3: Detaching/unmounting UPS from the commerce quote port fails live rate propagation.
    const detachedPort = createMountedCommerceQuotePort({
      rateAdapter: null,
      freeThresholdMinor: 5000,
    });
    const detachedQuote = await detachedPort.createServerAuthoritativeQuote({
      mode: "one_time",
      lines: [{ sku: "STARTER-BOX", quantity: 1 }],
      promoCodes: [],
    });
    expect(detachedQuote.quote.shippingGross?.amountMinor ?? 0).not.toBe(1085);
    expect(detachedQuote.quote.totalGross.amountMinor).toBe(2500);
  });
});
