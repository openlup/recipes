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
  UPS_OAUTH_TOKEN_PATH,
  createUpsCarrierRateAdapter,
  createUpsHttpClient,
  type UpsRateShopResponse,
} from "../server/index.js";

/** Synthetic high-visibility canaries used to prove zero secret/PII leakage. */
export const UPS_TEST_CANARIES = Object.freeze({
  marker: ["ups", "canary", "marker", "alpha+01"].join("-"),
  clientId: ["ups", "canary", "client", "id", "0001"].join("_"),
  clientSecret: ["ups", "canary", "client", "secret", "0002"].join("_"),
  accessToken: ["ups", "canary", "access", "token", "0003"].join("_"),
  refreshedToken: ["ups", "canary", "refreshed", "token", "0004"].join("_"),
  accountNumber: "1Z999AA1",
});

export const UPS_BASE_REQUEST: CarrierRateQuoteRequest = {
  contractVersion: CARRIER_RATE_QUOTE_CONTRACT_VERSION,
  requestKey: "ups-quote-req-001",
  origin: {
    countryCode: "US",
    postalCode: "30328",
    stateOrProvince: "GA",
    city: "Atlanta",
    residential: false,
  },
  destination: {
    countryCode: "US",
    postalCode: "10001",
    stateOrProvince: "NY",
    city: "New York",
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
  currency: "USD",
};

export function buildUpsOAuthTokenPayload(
  accessToken: string = UPS_TEST_CANARIES.accessToken,
  expiresIn = 3600,
): { readonly access_token: string; readonly token_type: string; readonly expires_in: string } {
  return {
    access_token: accessToken,
    token_type: "Bearer",
    expires_in: String(expiresIn),
  };
}

/** Intentionally unsorted (Next Day Air, 2nd Day Air, Ground) to prove ascending minor-unit sort. */
export const UPS_HAPPY_PAYLOAD: UpsRateShopResponse = {
  RateResponse: {
    Response: {
      ResponseStatus: { Code: "1", Description: "Success" },
      TransactionReference: { CustomerContext: "ups-quote-req-001" },
    },
    RatedShipment: [
      {
        Service: { Code: "01", Description: "" },
        TotalCharges: { CurrencyCode: "USD", MonetaryValue: "34.50" },
        GuaranteedDelivery: { BusinessDaysInTransit: "1" },
      },
      {
        Service: { Code: "02", Description: "" },
        TotalCharges: { CurrencyCode: "USD", MonetaryValue: "19.95" },
        GuaranteedDelivery: { BusinessDaysInTransit: "2" },
      },
      {
        Service: { Code: "03", Description: "" },
        TotalCharges: { CurrencyCode: "USD", MonetaryValue: "12.40" },
        NegotiatedRateCharges: {
          TotalCharge: { CurrencyCode: "USD", MonetaryValue: "10.85" },
        },
        TimeInTransit: {
          ServiceSummary: {
            EstimatedArrival: { BusinessDaysInTransit: "4" },
          },
        },
      },
    ],
  },
};

export const UPS_NO_RATES_PAYLOAD: UpsRateShopResponse = {
  RateResponse: {
    Response: {
      ResponseStatus: { Code: "1", Description: "Success" },
    },
    RatedShipment: [],
  },
};

type FakeCalls = {
  shopRates: Response;
};

export function createUpsScenarioHarness(
  outcome: ScriptedShippingRateOutcome<Response>,
  options?: {
    readonly supportedCurrencies?: readonly string[];
    readonly environment?: "production" | "sandbox";
    readonly clientId?: string;
    readonly clientSecret?: string;
  },
): ShippingRateScenarioHarness {
  const fake = createScriptedShippingRateFake<FakeCalls>();
  fake.enqueue("shopRates", outcome);
  let totalHttpCalls = 0;

  let cachedToken: { readonly accessToken: string; readonly expiresAtMs: number } | null = {
    accessToken: UPS_TEST_CANARIES.accessToken,
    expiresAtMs: Date.now() + 3_600_000,
  };

  const client = createUpsHttpClient({
    clientId: options?.clientId ?? UPS_TEST_CANARIES.clientId,
    clientSecret: options?.clientSecret ?? UPS_TEST_CANARIES.clientSecret,
    accountNumber: UPS_TEST_CANARIES.accountNumber,
    environment: options?.environment ?? "sandbox",
    tokenCache: {
      get: () => cachedToken,
      set: (token) => {
        cachedToken = token;
      },
      clear: () => {
        cachedToken = null;
      },
    },
    fetchImpl: async (url) => {
      totalHttpCalls += 1;
      if (String(url).includes(UPS_OAUTH_TOKEN_PATH)) {
        return new Response(JSON.stringify(buildUpsOAuthTokenPayload()), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return await fake.invoke("shopRates");
    },
  });

  const adapter = createUpsCarrierRateAdapter({
    client,
    accountNumber: UPS_TEST_CANARIES.accountNumber,
    supportedCurrencies: options?.supportedCurrencies ?? ["USD", "CAD", "EUR"],
  });

  return {
    adapter,
    request: UPS_BASE_REQUEST,
    readIoCount: () => totalHttpCalls,
    readFaultLog: () => fake.calls,
  };
}

export function createUpsFullSubject(): ShippingRateAdapterTestSubject {
  return {
    id: "ups-rating-v2409",
    sensitiveValues: [
      UPS_TEST_CANARIES.marker,
      UPS_TEST_CANARIES.clientId,
      UPS_TEST_CANARIES.clientSecret,
      UPS_TEST_CANARIES.accessToken,
      UPS_TEST_CANARIES.refreshedToken,
    ],
    happyQuote: () =>
      createUpsScenarioHarness({
        kind: "success",
        value: new Response(JSON.stringify(UPS_HAPPY_PAYLOAD), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      }),
    noRatesQuote: () =>
      createUpsScenarioHarness({
        kind: "success",
        value: new Response(JSON.stringify(UPS_NO_RATES_PAYLOAD), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      }),
    certification: {
      http5xx: () =>
        createUpsScenarioHarness({
          kind: "http-failure",
          status: 503,
          response: new Response(
            JSON.stringify({
              response: {
                errors: [
                  {
                    code: "503",
                    message: `leak ${UPS_TEST_CANARIES.clientSecret} ${UPS_TEST_CANARIES.marker}`,
                  },
                ],
              },
            }),
            { status: 503 },
          ),
        }),
      httpAuthFailure: () =>
        createUpsScenarioHarness({
          kind: "http-failure",
          status: 401,
          response: new Response(
            JSON.stringify({
              response: {
                errors: [{ code: "250003", message: `bad token ${UPS_TEST_CANARIES.accessToken}` }],
              },
            }),
            { status: 401 },
          ),
        }),
      rateLimited429: () =>
        createUpsScenarioHarness({
          kind: "rate-limited-429",
          retryAfterSeconds: 42,
          response: new Response(JSON.stringify({ message: "Too Many Requests" }), {
            status: 429,
            headers: { "retry-after": "42" },
          }),
        }),
      timeout: () =>
        createUpsScenarioHarness({
          kind: "timeout",
        }),
      transportError: () =>
        createUpsScenarioHarness({
          kind: "transport-error",
        }),
    },
  };
}
