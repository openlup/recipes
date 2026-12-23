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
  DPD_RATES_URLS,
  createDpdCarrierRateAdapter,
  createDpdHttpClient,
} from "../server/index.ts";
import {
  DPD_HAPPY_PAYLOAD,
  DPD_TEST_CANARIES,
  FIXED_CLOCK_MS,
} from "./fixtures.ts";

const AT = "2030-06-15T12:00:00.000Z";

function createMountedCommerceQuotePort(options: {
  readonly rateAdapter: ReturnType<typeof createDpdCarrierRateAdapter> | null;
  readonly freeThresholdMinor: number;
  readonly promoCodePort?: PromotionCodeQuotePort;
}) {
  const taxProfile = {
    included: true as const,
    country: "DE",
    category: "standard",
    vatRateBps: 1900,
    legalBasis: "Test",
  };
  const catalogItem: CommerceQuoteCatalogItem = {
    skuId: "sku-1",
    skuCode: "STARTER-BOX",
    variantId: "var-1",
    productSlug: "starter-box",
    netWeightG: 1800,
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
          requestKey: "commerce-quote-dpd-1",
          origin: { countryCode: "PL", postalCode: "00-001", city: "Warsaw" },
          destination: { countryCode: "DE", postalCode: "10115", city: "Berlin" },
          parcels: [{ weightGrams: catalogItem.netWeightG, lengthMm: 300, widthMm: 200, heightMm: 150 }],
          currency: "EUR",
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
    regionCode: "DE",
    currency: "EUR",
    now: () => AT,
    quoteCatalogReadPort: { listQuoteCatalogItems: async () => [catalogItem] },
    isStrictD1Quote: false,
    pricingResolverPort: {
      resolvePrice: async (value) => ({
        variantId: value.variantId,
        mode: value.mode,
        currency: "EUR",
        unitPriceMinor: 3000,
        priceEntryId: "price-1",
        priceListId: "list-eu",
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

describe("recipes/shipping/dpd — Stage 3 real-flow mount proof (+ negative controls)", () => {
  it("wires DPD GeoPost rates into createDbBackedCommerceQuotePort + createQuoteShippingPromotions", async () => {
    const fetchSpy = vi.fn(async (url: string | URL) => {
      expect(String(url)).toBe(DPD_RATES_URLS.sandbox);
      return new Response(JSON.stringify(DPD_HAPPY_PAYLOAD), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    const rateAdapter = createDpdCarrierRateAdapter({
      client: createDpdHttpClient({
        apiKey: DPD_TEST_CANARIES.apiKey,
        environment: "sandbox",
        fetchImpl: fetchSpy,
        clock: () => FIXED_CLOCK_MS,
      }),
      accountNumber: DPD_TEST_CANARIES.accountNumber,
      supportedCurrencies: ["EUR"],
    });

    // 1. Below free-shipping threshold (€30.00 < €60.00): cheapest DPD Classic rate (1145 minor) applies.
    const belowThresholdPort = createMountedCommerceQuotePort({
      rateAdapter,
      freeThresholdMinor: 6000,
    });
    const quoteBelow = await belowThresholdPort.createServerAuthoritativeQuote({
      mode: "one_time",
      lines: [{ sku: "STARTER-BOX", quantity: 1 }],
      promoCodes: [],
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(quoteBelow.quote.subtotalGross.amountMinor).toBe(3000);
    expect(quoteBelow.quote.shippingGross?.amountMinor).toBe(1145);
    expect(quoteBelow.quote.totalGross.amountMinor).toBe(4145);

    // 2. With free_shipping promo code: shippingDiscountGross zeroes the DPD rate.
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
      freeThresholdMinor: 6000,
      promoCodePort: freeShippingCodePort,
    });
    const quoteFreeShip = await promoPort.createServerAuthoritativeQuote({
      mode: "one_time",
      lines: [{ sku: "STARTER-BOX", quantity: 1 }],
      promoCodes: ["FREESHIP"],
    });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(quoteFreeShip.quote.shippingGross?.amountMinor).toBe(1145);
    expect(quoteFreeShip.quote.shippingDiscountGross?.amountMinor).toBe(1145);
    expect(quoteFreeShip.quote.totalGross.amountMinor).toBe(3000);

    const serialized = JSON.stringify({ quoteBelow, quoteFreeShip });
    expect(serialized).not.toContain(DPD_TEST_CANARIES.apiKey);
    expect(serialized).not.toContain(DPD_TEST_CANARIES.marker);
  });

  it("fails closed on DPD refusal and proves unmounting breaks carrier rate propagation (negative controls)", async () => {
    // Negative control #1: 401 auth refusal prevents quote completion.
    const failingAdapter = createDpdCarrierRateAdapter({
      client: createDpdHttpClient({
        apiKey: DPD_TEST_CANARIES.apiKey,
        environment: "sandbox",
        fetchImpl: async () => new Response(JSON.stringify({ detail: "unauthorized" }), { status: 401 }),
        clock: () => FIXED_CLOCK_MS,
      }),
      supportedCurrencies: ["EUR"],
    });
    const failingPort = createMountedCommerceQuotePort({
      rateAdapter: failingAdapter,
      freeThresholdMinor: 6000,
    });
    await expect(
      failingPort.createServerAuthoritativeQuote({
        mode: "one_time",
        lines: [{ sku: "STARTER-BOX", quantity: 1 }],
        promoCodes: [],
      }),
    ).rejects.toThrow("SHIPPING_QUOTE_UNAVAILABLE:refused:DPD_AUTH_FAILED");

    // Negative control #2: Detaching/unmounting DPD from the commerce quote port fails live rate propagation.
    const detachedPort = createMountedCommerceQuotePort({
      rateAdapter: null,
      freeThresholdMinor: 6000,
    });
    const detachedQuote = await detachedPort.createServerAuthoritativeQuote({
      mode: "one_time",
      lines: [{ sku: "STARTER-BOX", quantity: 1 }],
      promoCodes: [],
    });
    expect(detachedQuote.quote.shippingGross?.amountMinor ?? 0).not.toBe(1145);
    expect(detachedQuote.quote.totalGross.amountMinor).toBe(3000);
  });
});
