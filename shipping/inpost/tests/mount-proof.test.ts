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
  buildInpostCalculateUrl,
  createInpostCarrierRateAdapter,
  createInpostHttpClient,
} from "../server/index.js";
import {
  FIXED_CLOCK_MS,
  INPOST_HAPPY_PAYLOAD,
  INPOST_TEST_CANARIES,
} from "./fixtures.js";

const AT = "2030-06-15T12:00:00.000Z";

function createMountedCommerceQuotePort(options: {
  readonly rateAdapter: ReturnType<typeof createInpostCarrierRateAdapter> | null;
  readonly freeThresholdMinor: number;
  readonly promoCodePort?: PromotionCodeQuotePort;
}) {
  const taxProfile = {
    included: true as const,
    country: "PL",
    category: "standard",
    vatRateBps: 2300,
    legalBasis: "Test",
  };
  const catalogItem: CommerceQuoteCatalogItem = {
    skuId: "sku-1",
    skuCode: "STARTER-BOX",
    variantId: "var-1",
    productSlug: "starter-box",
    netWeightG: 1200,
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
          requestKey: "commerce-quote-inpost-1",
          origin: { countryCode: "PL", postalCode: "00-001", city: "Warsaw" },
          destination: { countryCode: "PL", postalCode: "31-001", city: "Krakow" },
          parcels: [{ weightGrams: catalogItem.netWeightG, lengthMm: 280, widthMm: 190, heightMm: 110 }],
          currency: "PLN",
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
    regionCode: "PL",
    currency: "PLN",
    now: () => AT,
    quoteCatalogReadPort: { listQuoteCatalogItems: async () => [catalogItem] },
    isStrictD1Quote: false,
    pricingResolverPort: {
      resolvePrice: async (value) => ({
        variantId: value.variantId,
        mode: value.mode,
        currency: "PLN",
        unitPriceMinor: 12000,
        priceEntryId: "price-1",
        priceListId: "list-pl",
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

describe("recipes/shipping/inpost — Stage 3 real-flow mount proof (+ negative controls)", () => {
  it("wires InPost ShipX locker/courier rates into createDbBackedCommerceQuotePort + createQuoteShippingPromotions", async () => {
    const fetchSpy = vi.fn(async (url: string | URL) => {
      expect(String(url)).toBe(
        buildInpostCalculateUrl("sandbox", INPOST_TEST_CANARIES.organizationId),
      );
      return new Response(JSON.stringify(INPOST_HAPPY_PAYLOAD), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    const rateAdapter = createInpostCarrierRateAdapter({
      client: createInpostHttpClient({
        apiToken: INPOST_TEST_CANARIES.apiToken,
        organizationId: INPOST_TEST_CANARIES.organizationId,
        environment: "sandbox",
        fetchImpl: fetchSpy,
        clock: () => FIXED_CLOCK_MS,
      }),
      supportedCurrencies: ["PLN"],
    });

    // 1. Below free-shipping threshold (120.00 PLN < 250.00 PLN): cheapest InPost Paczkomat rate (1469 minor) applies.
    const belowThresholdPort = createMountedCommerceQuotePort({
      rateAdapter,
      freeThresholdMinor: 25000,
    });
    const quoteBelow = await belowThresholdPort.createServerAuthoritativeQuote({
      mode: "one_time",
      lines: [{ sku: "STARTER-BOX", quantity: 1 }],
      promoCodes: [],
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(quoteBelow.quote.subtotalGross.amountMinor).toBe(12000);
    expect(quoteBelow.quote.shippingGross?.amountMinor).toBe(1469);
    expect(quoteBelow.quote.totalGross.amountMinor).toBe(13469);

    // 2. With free_shipping promo code: shippingDiscountGross zeroes the InPost rate.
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
      freeThresholdMinor: 25000,
      promoCodePort: freeShippingCodePort,
    });
    const quoteFreeShip = await promoPort.createServerAuthoritativeQuote({
      mode: "one_time",
      lines: [{ sku: "STARTER-BOX", quantity: 1 }],
      promoCodes: ["FREESHIP"],
    });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(quoteFreeShip.quote.shippingGross?.amountMinor).toBe(1469);
    expect(quoteFreeShip.quote.shippingDiscountGross?.amountMinor).toBe(1469);
    expect(quoteFreeShip.quote.totalGross.amountMinor).toBe(12000);

    const serialized = JSON.stringify({ quoteBelow, quoteFreeShip });
    expect(serialized).not.toContain(INPOST_TEST_CANARIES.apiToken);
    expect(serialized).not.toContain(INPOST_TEST_CANARIES.marker);
  });

  it("fails closed on InPost refusal and proves unmounting breaks carrier rate propagation (negative controls)", async () => {
    // Negative control #1: 401 auth refusal prevents quote completion.
    const failingAdapter = createInpostCarrierRateAdapter({
      client: createInpostHttpClient({
        apiToken: INPOST_TEST_CANARIES.apiToken,
        organizationId: INPOST_TEST_CANARIES.organizationId,
        environment: "sandbox",
        fetchImpl: async () => new Response(JSON.stringify({ message: "unauthorized" }), { status: 401 }),
        clock: () => FIXED_CLOCK_MS,
      }),
      supportedCurrencies: ["PLN"],
    });
    const failingPort = createMountedCommerceQuotePort({
      rateAdapter: failingAdapter,
      freeThresholdMinor: 25000,
    });
    await expect(
      failingPort.createServerAuthoritativeQuote({
        mode: "one_time",
        lines: [{ sku: "STARTER-BOX", quantity: 1 }],
        promoCodes: [],
      }),
    ).rejects.toThrow("SHIPPING_QUOTE_UNAVAILABLE:refused:INPOST_AUTH_FAILED");

    // Negative control #2: Detaching/unmounting InPost from the commerce quote port fails live rate propagation.
    const detachedPort = createMountedCommerceQuotePort({
      rateAdapter: null,
      freeThresholdMinor: 25000,
    });
    const detachedQuote = await detachedPort.createServerAuthoritativeQuote({
      mode: "one_time",
      lines: [{ sku: "STARTER-BOX", quantity: 1 }],
      promoCodes: [],
    });
    expect(detachedQuote.quote.shippingGross?.amountMinor ?? 0).not.toBe(1469);
    expect(detachedQuote.quote.totalGross.amountMinor).toBe(12000);
  });
});
