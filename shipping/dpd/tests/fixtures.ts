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
  createDpdCarrierRateAdapter,
  createDpdHttpClient,
  type DpdRatesResponse,
} from "../server/index.js";

/** Synthetic high-visibility canaries used to prove zero secret/PII leakage. */
export const DPD_TEST_CANARIES = Object.freeze({
  marker: ["dpd", "canary", "marker", "eu+01"].join("-"),
  apiKey: ["dpd", "canary", "api", "key", "0001"].join("_"),
  accountNumber: "DPD-ACCT-987654",
});

export const FIXED_CLOCK_MS = Date.UTC(2030, 5, 15, 12, 0, 0);

export const DPD_BASE_REQUEST: CarrierRateQuoteRequest = {
  contractVersion: CARRIER_RATE_QUOTE_CONTRACT_VERSION,
  requestKey: "dpd-quote-req-001",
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
      weightGrams: 1800,
      lengthMm: 300,
      widthMm: 200,
      heightMm: 150,
      declaredValueMinor: 6000,
    },
  ],
  currency: "EUR",
};

/** Intentionally unsorted (Express 10:00, Express 12:00, Classic) to prove ascending sort. */
export const DPD_HAPPY_PAYLOAD: DpdRatesResponse = {
  rates: [
    {
      serviceCode: "DPD_EXPRESS_10",
      serviceName: "DPD Express 10:00",
      totalPrice: { amount: 29.9, currency: "EUR" },
      transitDays: { min: 1, max: 1 },
    },
    {
      serviceCode: "DPD_EXPRESS_12",
      serviceName: "DPD Express 12:00",
      totalPrice: { amount: "19.50", currency: "EUR" },
      transitDays: 1,
    },
    {
      serviceCode: "DPD_CLASSIC",
      serviceName: "DPD Classic",
      totalPrice: { amount: "11.45", currency: "EUR" },
      transitDays: { min: 2, max: 3 },
    },
  ],
};

export const DPD_NO_RATES_PAYLOAD: DpdRatesResponse = {
  rates: [],
};

type FakeCalls = {
  getRates: Response;
};

export function createDpdScenarioHarness(
  outcome: ScriptedShippingRateOutcome<Response>,
  options?: {
    readonly supportedCurrencies?: readonly string[];
    readonly environment?: "production" | "sandbox";
    readonly apiKey?: string;
    readonly clock?: () => number;
  },
): ShippingRateScenarioHarness {
  const fake = createScriptedShippingRateFake<FakeCalls>();
  fake.enqueue("getRates", outcome);
  let totalHttpCalls = 0;

  const client = createDpdHttpClient({
    apiKey: options?.apiKey ?? DPD_TEST_CANARIES.apiKey,
    environment: options?.environment ?? "sandbox",
    clock: options?.clock ?? (() => FIXED_CLOCK_MS),
    fetchImpl: async () => {
      totalHttpCalls += 1;
      return await fake.invoke("getRates");
    },
  });

  const adapter = createDpdCarrierRateAdapter({
    client,
    accountNumber: DPD_TEST_CANARIES.accountNumber,
    supportedCurrencies: options?.supportedCurrencies ?? ["EUR", "PLN"],
  });

  return {
    adapter,
    request: DPD_BASE_REQUEST,
    readIoCount: () => totalHttpCalls,
    readFaultLog: () => fake.calls,
  };
}

export function createDpdFullSubject(): ShippingRateAdapterTestSubject {
  return {
    id: "dpd-geopost-v1",
    sensitiveValues: [
      DPD_TEST_CANARIES.marker,
      DPD_TEST_CANARIES.apiKey,
    ],
    happyQuote: () =>
      createDpdScenarioHarness({
        kind: "success",
        value: new Response(JSON.stringify(DPD_HAPPY_PAYLOAD), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      }),
    noRatesQuote: () =>
      createDpdScenarioHarness({
        kind: "success",
        value: new Response(JSON.stringify(DPD_NO_RATES_PAYLOAD), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      }),
    certification: {
      http5xx: () =>
        createDpdScenarioHarness({
          kind: "http-failure",
          status: 503,
          response: new Response(
            JSON.stringify({
              detail: `upstream error ${DPD_TEST_CANARIES.apiKey} ${DPD_TEST_CANARIES.marker}`,
            }),
            { status: 503 },
          ),
        }),
      httpAuthFailure: () =>
        createDpdScenarioHarness({
          kind: "http-failure",
          status: 401,
          response: new Response(
            JSON.stringify({
              detail: `unauthorized ${DPD_TEST_CANARIES.apiKey}`,
            }),
            { status: 401 },
          ),
        }),
      rateLimited429: () =>
        createDpdScenarioHarness({
          kind: "rate-limited-429",
          retryAfterSeconds: 30,
          response: new Response(JSON.stringify({ detail: "Too Many Requests" }), {
            status: 429,
            headers: { "retry-after": "30" },
          }),
        }),
      timeout: () =>
        createDpdScenarioHarness({
          kind: "timeout",
        }),
      transportError: () =>
        createDpdScenarioHarness({
          kind: "transport-error",
        }),
    },
  };
}
