import {
  CARRIER_RATE_QUOTE_CONTRACT_VERSION,
  type CarrierRateQuoteRequest,
} from "@openlup/platform/shipping";
import {
  createScriptedShippingRateFake,
  type ScriptedShippingRateOutcome,
  type ShippingRateAdapterTestSubject,
  type ShippingRateScenarioHarness,
} from "@openlup/platform/shipping/testing";
import {
  createDhlCarrierRateAdapter,
  createDhlHttpClient,
  type DhlRatesResponse,
} from "../server/index.js";

/** Synthetic high-visibility canaries used to prove zero secret/PII leakage. */
export const DHL_TEST_CANARIES = Object.freeze({
  marker: ["dhl", "canary", "marker", "eu+01"].join("-"),
  apiKey: ["dhl", "canary", "api", "key", "0001"].join("_"),
  apiSecret: ["dhl", "canary", "api", "secret", "0002"].join("_"),
  accountNumber: "123456789",
});

export const FIXED_CLOCK_MS = Date.UTC(2030, 5, 15, 12, 0, 0);

export const DHL_BASE_REQUEST: CarrierRateQuoteRequest = {
  contractVersion: CARRIER_RATE_QUOTE_CONTRACT_VERSION,
  requestKey: "dhl-quote-req-001",
  origin: {
    countryCode: "PL",
    postalCode: "00-001",
    city: "Warsaw",
    residential: false,
  },
  destination: {
    countryCode: "DE",
    postalCode: "10115",
    city: "Berlin",
    residential: true,
  },
  parcels: [
    {
      weightGrams: 1500,
      lengthMm: 250,
      widthMm: 180,
      heightMm: 120,
      declaredValueMinor: 5000,
    },
  ],
  currency: "EUR",
};

/** Intentionally unsorted (Express 9:00, Express 12:00, Express Worldwide EU) to prove ascending sort. */
export const DHL_HAPPY_PAYLOAD: DhlRatesResponse = {
  products: [
    {
      productName: "DHL Express 9:00",
      productCode: "K",
      totalPrice: [{ currencyType: "BILLC", priceCurrency: "EUR", price: 42.5 }],
      deliveryCapabilities: { totalTransitDays: 1 },
    },
    {
      productName: "DHL Express 12:00",
      productCode: "T",
      totalPrice: [{ currencyType: "BILLC", priceCurrency: "EUR", price: "26.90" }],
      deliveryCapabilities: { totalTransitDays: 1 },
    },
    {
      productName: "DHL Express Worldwide (EU)",
      productCode: "U",
      totalPrice: [
        { currencyType: "PULCL", priceCurrency: "PLN", price: "79.00" },
        { currencyType: "BILLC", priceCurrency: "EUR", price: "16.45" },
      ],
      deliveryCapabilities: { totalTransitDays: 2 },
    },
  ],
};

export const DHL_NO_RATES_PAYLOAD: DhlRatesResponse = {
  products: [],
};

type FakeCalls = {
  getRates: Response;
};

export function createDhlScenarioHarness(
  outcome: ScriptedShippingRateOutcome<Response>,
  options?: {
    readonly supportedCurrencies?: readonly string[];
    readonly environment?: "production" | "sandbox";
    readonly apiKey?: string;
    readonly apiSecret?: string;
    readonly clock?: () => number;
  },
): ShippingRateScenarioHarness {
  const fake = createScriptedShippingRateFake<FakeCalls>();
  fake.enqueue("getRates", outcome);
  let totalHttpCalls = 0;

  const client = createDhlHttpClient({
    apiKey: options?.apiKey ?? DHL_TEST_CANARIES.apiKey,
    apiSecret: options?.apiSecret ?? DHL_TEST_CANARIES.apiSecret,
    environment: options?.environment ?? "sandbox",
    clock: options?.clock ?? (() => FIXED_CLOCK_MS),
    fetchImpl: async () => {
      totalHttpCalls += 1;
      return await fake.invoke("getRates");
    },
  });

  const adapter = createDhlCarrierRateAdapter({
    client,
    accountNumber: DHL_TEST_CANARIES.accountNumber,
    supportedCurrencies: options?.supportedCurrencies ?? ["EUR", "PLN", "USD"],
    clock: options?.clock ?? (() => FIXED_CLOCK_MS),
  });

  return {
    adapter,
    request: DHL_BASE_REQUEST,
    readIoCount: () => totalHttpCalls,
    readFaultLog: () => fake.calls,
  };
}

export function createDhlFullSubject(): ShippingRateAdapterTestSubject {
  return {
    id: "dhl-mydhl-v2",
    sensitiveValues: [
      DHL_TEST_CANARIES.marker,
      DHL_TEST_CANARIES.apiKey,
      DHL_TEST_CANARIES.apiSecret,
    ],
    happyQuote: () =>
      createDhlScenarioHarness({
        kind: "success",
        value: new Response(JSON.stringify(DHL_HAPPY_PAYLOAD), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      }),
    noRatesQuote: () =>
      createDhlScenarioHarness({
        kind: "success",
        value: new Response(JSON.stringify(DHL_NO_RATES_PAYLOAD), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      }),
    certification: {
      http5xx: () =>
        createDhlScenarioHarness({
          kind: "http-failure",
          status: 503,
          response: new Response(
            JSON.stringify({
              detail: `upstream error ${DHL_TEST_CANARIES.apiSecret} ${DHL_TEST_CANARIES.marker}`,
            }),
            { status: 503 },
          ),
        }),
      httpAuthFailure: () =>
        createDhlScenarioHarness({
          kind: "http-failure",
          status: 401,
          response: new Response(
            JSON.stringify({
              detail: `unauthorized ${DHL_TEST_CANARIES.apiKey}`,
            }),
            { status: 401 },
          ),
        }),
      rateLimited429: () =>
        createDhlScenarioHarness({
          kind: "rate-limited-429",
          retryAfterSeconds: 30,
          response: new Response(JSON.stringify({ detail: "Too Many Requests" }), {
            status: 429,
            headers: { "retry-after": "30" },
          }),
        }),
      timeout: () =>
        createDhlScenarioHarness({
          kind: "timeout",
        }),
      transportError: () =>
        createDhlScenarioHarness({
          kind: "transport-error",
        }),
    },
  };
}
