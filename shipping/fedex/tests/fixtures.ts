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
  FEDEX_OAUTH_TOKEN_PATH,
  createFedExCarrierRateAdapter,
  createFedExHttpClient,
  type FedExRateQuotesResponse,
} from "../server/index.js";

/** Synthetic high-visibility canaries used to prove zero secret/PII leakage. */
export const FEDEX_TEST_CANARIES = Object.freeze({
  marker: ["fedex", "canary", "marker", "alpha+01"].join("-"),
  clientId: ["fedex", "canary", "client", "id", "0001"].join("_"),
  clientSecret: ["fedex", "canary", "client", "secret", "0002"].join("_"),
  accessToken: ["fedex", "canary", "access", "token", "0003"].join("_"),
  refreshedToken: ["fedex", "canary", "refreshed", "token", "0004"].join("_"),
  accountNumber: "740561073",
});

export const FEDEX_BASE_REQUEST: CarrierRateQuoteRequest = {
  contractVersion: CARRIER_RATE_QUOTE_CONTRACT_VERSION,
  requestKey: "fedex-quote-req-001",
  origin: {
    countryCode: "US",
    postalCode: "38125",
    stateOrProvince: "TN",
    city: "Memphis",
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

export function buildFedExOAuthTokenPayload(
  accessToken: string = FEDEX_TEST_CANARIES.accessToken,
  expiresIn = 3600,
): { readonly access_token: string; readonly token_type: string; readonly expires_in: number } {
  return {
    access_token: accessToken,
    token_type: "bearer",
    expires_in: expiresIn,
  };
}

/** Intentionally unsorted (Priority Overnight, 2Day, Ground) to prove ascending minor-unit sort. */
export const FEDEX_HAPPY_PAYLOAD: FedExRateQuotesResponse = {
  transactionId: "fedex-tx-10001",
  output: {
    rateReplyDetails: [
      {
        serviceType: "PRIORITY_OVERNIGHT",
        serviceName: "FedEx Priority Overnight",
        ratedShipmentDetails: [
          { rateType: "ACCOUNT", totalNetCharge: 36.8, currency: "USD" },
          { rateType: "LIST", totalNetCharge: 42.1, currency: "USD" },
        ],
        commit: { transitDays: { minimumTransitTime: "ONE_DAY" } },
        operationalDetail: { ineligibleForMoneyBackGuarantee: false },
      },
      {
        serviceType: "FEDEX_2_DAY",
        serviceName: "FedEx 2Day",
        ratedShipmentDetails: [
          { rateType: "ACCOUNT", totalNetCharge: "21.45", currency: "USD" },
        ],
        commit: { transitDays: { minimumTransitTime: "TWO_DAYS" } },
        operationalDetail: { ineligibleForMoneyBackGuarantee: false },
      },
      {
        serviceType: "FEDEX_GROUND",
        serviceName: "FedEx Ground",
        ratedShipmentDetails: [
          { rateType: "LIST", totalNetCharge: 14.95, currency: "USD" },
          { rateType: "ACCOUNT", totalNetCharge: 11.25, currency: "USD" },
        ],
        operationalDetail: {
          transitTime: "FOUR_DAYS",
          ineligibleForMoneyBackGuarantee: true,
        },
      },
    ],
  },
};

export const FEDEX_NO_RATES_PAYLOAD: FedExRateQuotesResponse = {
  transactionId: "fedex-tx-empty",
  output: {
    rateReplyDetails: [],
  },
};

type FakeCalls = {
  quoteRates: Response;
};

export function createFedExScenarioHarness(
  outcome: ScriptedShippingRateOutcome<Response>,
  options?: {
    readonly supportedCurrencies?: readonly string[];
    readonly environment?: "production" | "sandbox";
    readonly clientId?: string;
    readonly clientSecret?: string;
  },
): ShippingRateScenarioHarness {
  const fake = createScriptedShippingRateFake<FakeCalls>();
  fake.enqueue("quoteRates", outcome);
  let totalHttpCalls = 0;

  let cachedToken: { readonly accessToken: string; readonly expiresAtMs: number } | null = {
    accessToken: FEDEX_TEST_CANARIES.accessToken,
    expiresAtMs: Date.now() + 3_600_000,
  };

  const client = createFedExHttpClient({
    clientId: options?.clientId ?? FEDEX_TEST_CANARIES.clientId,
    clientSecret: options?.clientSecret ?? FEDEX_TEST_CANARIES.clientSecret,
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
      if (String(url).includes(FEDEX_OAUTH_TOKEN_PATH)) {
        return new Response(JSON.stringify(buildFedExOAuthTokenPayload()), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return await fake.invoke("quoteRates");
    },
  });

  const adapter = createFedExCarrierRateAdapter({
    client,
    accountNumber: FEDEX_TEST_CANARIES.accountNumber,
    supportedCurrencies: options?.supportedCurrencies ?? ["USD", "CAD", "EUR"],
  });

  return {
    adapter,
    request: FEDEX_BASE_REQUEST,
    readIoCount: () => totalHttpCalls,
    readFaultLog: () => fake.calls,
  };
}

export function createFedExFullSubject(): ShippingRateAdapterTestSubject {
  return {
    id: "fedex-rate-v1",
    sensitiveValues: [
      FEDEX_TEST_CANARIES.marker,
      FEDEX_TEST_CANARIES.clientId,
      FEDEX_TEST_CANARIES.clientSecret,
      FEDEX_TEST_CANARIES.accessToken,
      FEDEX_TEST_CANARIES.refreshedToken,
    ],
    happyQuote: () =>
      createFedExScenarioHarness({
        kind: "success",
        value: new Response(JSON.stringify(FEDEX_HAPPY_PAYLOAD), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      }),
    noRatesQuote: () =>
      createFedExScenarioHarness({
        kind: "success",
        value: new Response(JSON.stringify(FEDEX_NO_RATES_PAYLOAD), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      }),
    certification: {
      http5xx: () =>
        createFedExScenarioHarness({
          kind: "http-failure",
          status: 503,
          response: new Response(
            JSON.stringify({
              errors: [
                {
                  code: "SERVICE.UNAVAILABLE.ERROR",
                  message: `leak ${FEDEX_TEST_CANARIES.clientSecret} ${FEDEX_TEST_CANARIES.marker}`,
                },
              ],
            }),
            { status: 503 },
          ),
        }),
      httpAuthFailure: () =>
        createFedExScenarioHarness({
          kind: "http-failure",
          status: 401,
          response: new Response(
            JSON.stringify({
              errors: [
                { code: "NOT.AUTHORIZED.ERROR", message: `bad token ${FEDEX_TEST_CANARIES.accessToken}` },
              ],
            }),
            { status: 401 },
          ),
        }),
      rateLimited429: () =>
        createFedExScenarioHarness({
          kind: "rate-limited-429",
          retryAfterSeconds: 30,
          response: new Response(JSON.stringify({ message: "Too Many Requests" }), {
            status: 429,
            headers: { "retry-after": "30" },
          }),
        }),
      timeout: () =>
        createFedExScenarioHarness({
          kind: "timeout",
        }),
      transportError: () =>
        createFedExScenarioHarness({
          kind: "transport-error",
        }),
    },
  };
}
