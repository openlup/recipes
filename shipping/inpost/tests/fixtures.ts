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
  INPOST_COURIER_STANDARD_SERVICE,
  INPOST_LOCKER_STANDARD_SERVICE,
  createInpostCarrierRateAdapter,
  createInpostHttpClient,
  type InpostCalculateResponse,
} from "../server/index.js";

/** Synthetic high-visibility canaries used to prove zero secret/PII leakage. */
export const INPOST_TEST_CANARIES = Object.freeze({
  marker: ["inpost", "canary", "marker", "pl+01"].join("-"),
  apiToken: ["inpost", "canary", "api", "token", "0001"].join("_"),
  organizationId: "org-inpost-9001",
});

export const FIXED_CLOCK_MS = Date.UTC(2030, 5, 15, 12, 0, 0);

export const INPOST_BASE_REQUEST: CarrierRateQuoteRequest = {
  contractVersion: CARRIER_RATE_QUOTE_CONTRACT_VERSION,
  requestKey: "inpost-quote-req-001",
  origin: {
    countryCode: "PL",
    postalCode: "00-001",
    city: "Warsaw",
    residential: false,
  },
  destination: {
    countryCode: "PL",
    postalCode: "31-001",
    city: "Krakow",
    residential: true,
  },
  parcels: [
    {
      weightGrams: 1200,
      lengthMm: 280,
      widthMm: 190,
      heightMm: 110,
      declaredValueMinor: 15000,
    },
  ],
  currency: "PLN",
};

/** Intentionally unsorted (courier first, locker second) to prove ascending sort + dual deliveryKind support. */
export const INPOST_HAPPY_PAYLOAD: InpostCalculateResponse = {
  offers: [
    {
      id: INPOST_COURIER_STANDARD_SERVICE,
      service: INPOST_COURIER_STANDARD_SERVICE,
      service_name: "InPost Kurier Standard",
      calculated_charge_amount: 19.99,
      currency: "PLN",
      estimated_delivery_days: 1,
    },
    {
      id: INPOST_LOCKER_STANDARD_SERVICE,
      service: INPOST_LOCKER_STANDARD_SERVICE,
      service_name: "InPost Paczkomat 24/7 Standard",
      calculated_charge_amount: "14.69",
      currency: "PLN",
      estimated_delivery_days: 1,
    },
  ],
};

export const INPOST_NO_RATES_PAYLOAD: InpostCalculateResponse = {
  offers: [],
};

type FakeCalls = {
  calculateRates: Response;
};

export function createInpostScenarioHarness(
  outcome: ScriptedShippingRateOutcome<Response>,
  options?: {
    readonly supportedCurrencies?: readonly string[];
    readonly environment?: "production" | "sandbox";
    readonly apiToken?: string;
    readonly organizationId?: string;
    readonly clock?: () => number;
  },
): ShippingRateScenarioHarness {
  const fake = createScriptedShippingRateFake<FakeCalls>();
  fake.enqueue("calculateRates", outcome);
  let totalHttpCalls = 0;

  const client = createInpostHttpClient({
    apiToken: options?.apiToken ?? INPOST_TEST_CANARIES.apiToken,
    organizationId: options?.organizationId ?? INPOST_TEST_CANARIES.organizationId,
    environment: options?.environment ?? "sandbox",
    clock: options?.clock ?? (() => FIXED_CLOCK_MS),
    fetchImpl: async () => {
      totalHttpCalls += 1;
      return await fake.invoke("calculateRates");
    },
  });

  const adapter = createInpostCarrierRateAdapter({
    client,
    supportedCurrencies: options?.supportedCurrencies ?? ["PLN", "EUR"],
  });

  return {
    adapter,
    request: INPOST_BASE_REQUEST,
    readIoCount: () => totalHttpCalls,
    readFaultLog: () => fake.calls,
  };
}

export function createInpostFullSubject(): ShippingRateAdapterTestSubject {
  return {
    id: "inpost-shipx-v1",
    sensitiveValues: [
      INPOST_TEST_CANARIES.marker,
      INPOST_TEST_CANARIES.apiToken,
    ],
    happyQuote: () =>
      createInpostScenarioHarness({
        kind: "success",
        value: new Response(JSON.stringify(INPOST_HAPPY_PAYLOAD), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      }),
    noRatesQuote: () =>
      createInpostScenarioHarness({
        kind: "success",
        value: new Response(JSON.stringify(INPOST_NO_RATES_PAYLOAD), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      }),
    certification: {
      http5xx: () =>
        createInpostScenarioHarness({
          kind: "http-failure",
          status: 503,
          response: new Response(
            JSON.stringify({
              message: `upstream error ${INPOST_TEST_CANARIES.apiToken} ${INPOST_TEST_CANARIES.marker}`,
            }),
            { status: 503 },
          ),
        }),
      httpAuthFailure: () =>
        createInpostScenarioHarness({
          kind: "http-failure",
          status: 401,
          response: new Response(
            JSON.stringify({
              message: `unauthorized ${INPOST_TEST_CANARIES.apiToken}`,
            }),
            { status: 401 },
          ),
        }),
      rateLimited429: () =>
        createInpostScenarioHarness({
          kind: "rate-limited-429",
          retryAfterSeconds: 30,
          response: new Response(JSON.stringify({ message: "Too Many Requests" }), {
            status: 429,
            headers: { "retry-after": "30" },
          }),
        }),
      timeout: () =>
        createInpostScenarioHarness({
          kind: "timeout",
        }),
      transportError: () =>
        createInpostScenarioHarness({
          kind: "transport-error",
        }),
    },
  };
}
