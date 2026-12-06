import {
  CARRIER_RATE_QUOTE_CONTRACT_VERSION,
  projectCarrierRateStaticCapabilities,
  sortCarrierRateOptions,
  validateCarrierRateRequestAgainstCapabilities,
  type CarrierRateAddress,
  type CarrierRateCapabilities,
  type CarrierRateOption,
  type CarrierRateQuotePort,
  type CarrierRateQuoteRequest,
  type CarrierRateQuoteResult,
  type CarrierRateTransitEstimate,
} from "@openlup/platform/shipping";
import {
  decimalAmountToMinor,
  FedExTransportError,
  minorToMajorNumber,
  resolveCurrencyExponent,
  toSafeDiagnosticCode,
  type FedExAddressPayload,
  type FedExPackageLineItem,
  type FedExRateClient,
  type FedExRatedShipmentDetail,
  type FedExRateQuotesRequest,
  type FedExRateReplyDetail,
} from "./client-contract.js";

export const FEDEX_PROVIDER_KIND = "fedex" as const;
export const FEDEX_CARRIER_CODE = "fedex" as const;

const CURRENCY_PATTERN = /^[A-Z]{3}$/u;
const US_POSTAL_PATTERN = /^\d{5}(?:-\d{4})?$/u;
const CA_POSTAL_PATTERN = /^[A-Z]\d[A-Z]\s?\d[A-Z]\d$/u;
const GENERIC_POSTAL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9\s-]{1,14}$/u;

export const FEDEX_SERVICE_NAMES: Readonly<Record<string, string>> = Object.freeze({
  FEDEX_GROUND: "FedEx Ground",
  GROUND_HOME_DELIVERY: "FedEx Home Delivery",
  FEDEX_EXPRESS_SAVER: "FedEx Express Saver",
  FEDEX_2_DAY: "FedEx 2Day",
  FEDEX_2_DAY_AM: "FedEx 2Day A.M.",
  STANDARD_OVERNIGHT: "FedEx Standard Overnight",
  PRIORITY_OVERNIGHT: "FedEx Priority Overnight",
  FIRST_OVERNIGHT: "FedEx First Overnight",
  INTERNATIONAL_ECONOMY: "FedEx International Economy",
  INTERNATIONAL_PRIORITY: "FedEx International Priority",
  FEDEX_INTERNATIONAL_CONNECT_PLUS: "FedEx International Connect Plus",
});

const FEDEX_TRANSIT_TIME_DAYS: Readonly<Record<string, number>> = Object.freeze({
  ONE_DAY: 1,
  TWO_DAYS: 2,
  THREE_DAYS: 3,
  FOUR_DAYS: 4,
  FIVE_DAYS: 5,
  SIX_DAYS: 6,
  SEVEN_DAYS: 7,
  EIGHT_DAYS: 8,
  NINE_DAYS: 9,
  TEN_DAYS: 10,
});

export interface FedExCarrierRateAdapterOptions {
  /** Narrow structural client (use createFedExHttpClient for zero-SDK REST v1). */
  readonly client: FedExRateClient;
  /** FedEx shipper account number required by Rate & Transit Times v1. */
  readonly accountNumber: string;
  /** Host-configured canonical 3-letter ISO-4217 uppercase currency codes. */
  readonly supportedCurrencies: readonly string[];
  /** Optional FedEx pickup type (default "DROPOFF_AT_FEDEX_LOCATION"). */
  readonly pickupType?:
    | "DROPOFF_AT_FEDEX_LOCATION"
    | "CONTACT_FEDEX_TO_SCHEDULE"
    | "USE_SCHEDULED_PICKUP";
}

/** Static protocol capability descriptor; host supplies supportedCurrencies at construction. */
export const fedexCarrierRateCapabilities: Readonly<CarrierRateCapabilities> =
  Object.freeze<CarrierRateCapabilities>({
    contractVersion: CARRIER_RATE_QUOTE_CONTRACT_VERSION,
    providerKind: FEDEX_PROVIDER_KIND,
    multiParcel: true,
    dimensionsRequired: false,
    supportedOriginCountries: "any",
    supportedDestinationCountries: "any",
    /** Host-configured via FedExCarrierRateAdapterOptions.supportedCurrencies. */
    supportedCurrencies: Object.freeze([]),
    deliveryKinds: Object.freeze(["courier"] as const),
    requiresCredentials: true,
  });

/**
 * Deterministic serializable projection of static capabilities (redacting host-configured
 * `supportedCurrencies`), cross-checked mechanically against `recipe.json#staticCapabilities`.
 */
export function projectFedExStaticCapabilities(
  capabilities: CarrierRateCapabilities = fedexCarrierRateCapabilities,
): CarrierRateCapabilities {
  return projectCarrierRateStaticCapabilities(capabilities, {
    redactSupportedCurrencies: true,
  });
}

export function isValidFedExPostalCode(countryCode: string, postalCode: string): boolean {
  if (typeof postalCode !== "string") return false;
  const trimmed = postalCode.trim();
  if (!trimmed) return false;
  if (countryCode === "US") {
    return US_POSTAL_PATTERN.test(trimmed);
  }
  if (countryCode === "CA") {
    return CA_POSTAL_PATTERN.test(trimmed.toUpperCase());
  }
  return GENERIC_POSTAL_PATTERN.test(trimmed);
}

function toFedExAddress(address: CarrierRateAddress): FedExAddressPayload {
  return {
    postalCode: address.postalCode.trim(),
    countryCode: address.countryCode,
    ...(address.city?.trim() ? { city: address.city.trim().slice(0, 35) } : {}),
    ...(address.stateOrProvince?.trim()
      ? { stateOrProvinceCode: address.stateOrProvince.trim().slice(0, 5) }
      : {}),
    ...(address.residential !== undefined ? { residential: address.residential } : {}),
  };
}

function gramsToKilograms(weightGrams: number): number {
  return Math.max(0.01, Math.round((weightGrams / 1000 + Number.EPSILON) * 100) / 100);
}

function mmToCentimeters(mm: number): number {
  return Math.max(1, Math.ceil(mm / 10));
}

function parseFedExTransitToken(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 0) {
    return raw;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim().toUpperCase();
    if (Object.hasOwn(FEDEX_TRANSIT_TIME_DAYS, trimmed)) {
      return FEDEX_TRANSIT_TIME_DAYS[trimmed]!;
    }
    if (/^\d+$/u.test(trimmed)) {
      const parsed = Number.parseInt(trimmed, 10);
      if (Number.isSafeInteger(parsed) && parsed >= 0) return parsed;
    }
  }
  return null;
}

function parseFedExTransitEstimate(detail: FedExRateReplyDetail): CarrierRateTransitEstimate | undefined {
  const minFromCommit = parseFedExTransitToken(detail.commit?.transitDays?.minimumTransitTime);
  const maxFromCommit = parseFedExTransitToken(detail.commit?.transitDays?.maximumTransitTime);
  if (minFromCommit !== null) {
    const max = maxFromCommit !== null && maxFromCommit >= minFromCommit ? maxFromCommit : minFromCommit;
    return { min: minFromCommit, max };
  }
  const opDays = parseFedExTransitToken(detail.operationalDetail?.transitTime);
  if (opDays !== null) {
    return { min: opDays, max: opDays };
  }
  return undefined;
}

function extractDetailCharge(
  entry: FedExRatedShipmentDetail,
  expectedCurrency: string,
): number | null {
  const topCurrency = entry.currency?.toUpperCase() ?? entry.shipmentRateDetail?.currency?.toUpperCase();
  const rawNet = entry.totalNetCharge ?? entry.totalNetFedExCharge;
  if (rawNet !== undefined && topCurrency === expectedCurrency) {
    return decimalAmountToMinor(rawNet, expectedCurrency);
  }
  const nested = entry.shipmentRateDetail?.totalNetCharge;
  if (nested && typeof nested === "object") {
    const nestedCurrency = nested.currency?.toUpperCase() ?? topCurrency;
    if (nestedCurrency === expectedCurrency) {
      return decimalAmountToMinor(nested.amount, expectedCurrency);
    }
  } else if (nested !== undefined && topCurrency === expectedCurrency) {
    return decimalAmountToMinor(nested, expectedCurrency);
  }
  return null;
}

function selectPreferredChargeMinor(
  details: readonly FedExRatedShipmentDetail[] | undefined,
  expectedCurrency: string,
): number | null {
  if (!Array.isArray(details) || details.length === 0) return null;
  const preferredOrder = ["ACCOUNT", "PREFERRED_ACCOUNT_SHIPMENT", "PREFERRED_CURRENCY", "LIST"];
  for (const rateType of preferredOrder) {
    for (const entry of details) {
      if (!entry || typeof entry !== "object") continue;
      if (entry.rateType?.toUpperCase() === rateType) {
        const minor = extractDetailCharge(entry, expectedCurrency);
        if (minor !== null) return minor;
      }
    }
  }
  for (const entry of details) {
    if (!entry || typeof entry !== "object") continue;
    const minor = extractDetailCharge(entry, expectedCurrency);
    if (minor !== null) return minor;
  }
  return null;
}

function mapFedExRateReply(
  detail: FedExRateReplyDetail,
  expectedCurrency: string,
): CarrierRateOption | null {
  const serviceCode = detail.serviceType?.trim();
  if (!serviceCode) return null;

  const amountMinor = selectPreferredChargeMinor(detail.ratedShipmentDetails, expectedCurrency);
  if (amountMinor === null) return null;

  const serviceName =
    detail.serviceName?.trim() ||
    FEDEX_SERVICE_NAMES[serviceCode] ||
    serviceCode;

  const estimatedTransitDays = parseFedExTransitEstimate(detail);
  const guaranteed =
    typeof detail.operationalDetail?.ineligibleForMoneyBackGuarantee === "boolean"
      ? !detail.operationalDetail.ineligibleForMoneyBackGuarantee
      : undefined;

  return {
    carrierCode: FEDEX_CARRIER_CODE,
    serviceCode: serviceCode.slice(0, 128),
    serviceName: serviceName.slice(0, 160),
    deliveryKind: "courier",
    amountMinor,
    currency: expectedCurrency,
    ...(estimatedTransitDays ? { estimatedTransitDays } : {}),
    ...(guaranteed !== undefined ? { deliveryDateGuaranteed: guaranteed } : {}),
  };
}

function refused(
  reason: Extract<CarrierRateQuoteResult, { kind: "refused" }>["reason"],
  retryable: boolean,
  diagnosticCode: string,
  retryAfterSeconds?: number,
): Extract<CarrierRateQuoteResult, { kind: "refused" }> {
  return {
    kind: "refused",
    providerKind: FEDEX_PROVIDER_KIND,
    reason,
    retryable,
    diagnosticCode,
    ...(retryable && retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
  };
}

function mapFailureToRefusal(error: unknown): Extract<CarrierRateQuoteResult, { kind: "refused" }> {
  if (error instanceof FedExTransportError) {
    if (error.kind === "authentication_failed") {
      return refused("authentication_failed", false, error.diagnosticCode);
    }
    if (error.kind === "rate_limited") {
      return refused("rate_limited", true, error.diagnosticCode, error.retryAfterSeconds);
    }
    if (error.kind === "invalid_address") {
      return refused("invalid_address", false, error.diagnosticCode);
    }
    if (error.kind === "timeout") {
      return refused("timeout", true, error.diagnosticCode);
    }
    if (error.kind === "provider_unavailable") {
      return refused("provider_unavailable", true, error.diagnosticCode);
    }
    return refused(
      "provider_error",
      false,
      toSafeDiagnosticCode(error.diagnosticCode, "FEDEX_PROVIDER_ERROR"),
    );
  }

  if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")) {
    return refused("timeout", true, "FEDEX_TIMEOUT");
  }

  return refused("provider_unavailable", true, "FEDEX_TRANSPORT_ERROR");
}

/**
 * Explicit factory for the FedEx Rate & Transit Times REST OAuth2 API (v1) `CarrierRateQuotePort`.
 * Importing this module performs zero I/O, reads zero environment variables,
 * and registers no routes, schedules, or global state.
 */
export function createFedExCarrierRateAdapter(
  options: FedExCarrierRateAdapterOptions,
): CarrierRateQuotePort {
  if (typeof options.accountNumber !== "string" || options.accountNumber.trim().length === 0) {
    throw new Error("FedEx adapter requires a non-empty accountNumber");
  }
  if (
    !Array.isArray(options.supportedCurrencies) ||
    options.supportedCurrencies.length === 0 ||
    !options.supportedCurrencies.every(
      (c) =>
        typeof c === "string" &&
        CURRENCY_PATTERN.test(c) &&
        resolveCurrencyExponent(c) !== null,
    )
  ) {
    throw new Error(
      "FedEx adapter requires a non-empty list of valid 3-letter ISO-4217 supportedCurrencies",
    );
  }

  const accountNumber = options.accountNumber.trim();
  const supportedCurrencies = Object.freeze([...new Set(options.supportedCurrencies)].sort());
  const pickupType = options.pickupType ?? "DROPOFF_AT_FEDEX_LOCATION";

  const capabilities: CarrierRateCapabilities = Object.freeze({
    ...fedexCarrierRateCapabilities,
    supportedCurrencies,
  });

  return {
    capabilities,
    async quoteRates(request: CarrierRateQuoteRequest): Promise<CarrierRateQuoteResult> {
      const preDispatchRefusal = validateCarrierRateRequestAgainstCapabilities(
        request,
        capabilities,
      );
      if (preDispatchRefusal) {
        return preDispatchRefusal;
      }

      if (!isValidFedExPostalCode(request.origin.countryCode, request.origin.postalCode)) {
        return refused("invalid_address", false, "FEDEX_INVALID_ORIGIN_POSTAL_CODE");
      }

      if (!isValidFedExPostalCode(request.destination.countryCode, request.destination.postalCode)) {
        return refused("invalid_address", false, "FEDEX_INVALID_DESTINATION_POSTAL_CODE");
      }

      if (request.signal?.aborted) {
        return refused("timeout", true, "FEDEX_REQUEST_ABORTED");
      }

      const packages: FedExPackageLineItem[] = request.parcels.map((parcel) => ({
        weight: {
          units: "KG" as const,
          value: gramsToKilograms(parcel.weightGrams),
        },
        ...(parcel.lengthMm !== undefined &&
        parcel.widthMm !== undefined &&
        parcel.heightMm !== undefined
          ? {
              dimensions: {
                length: mmToCentimeters(parcel.lengthMm),
                width: mmToCentimeters(parcel.widthMm),
                height: mmToCentimeters(parcel.heightMm),
                units: "CM" as const,
              },
            }
          : {}),
        ...(parcel.declaredValueMinor !== undefined
          ? {
              declaredValue: {
                amount: minorToMajorNumber(parcel.declaredValueMinor, request.currency),
                currency: request.currency,
              },
            }
          : {}),
      }));

      const payload: FedExRateQuotesRequest = {
        accountNumber: { value: accountNumber },
        rateRequestControlParameters: {
          returnTransitTimes: true,
        },
        requestedShipment: {
          shipper: { address: toFedExAddress(request.origin) },
          recipient: { address: toFedExAddress(request.destination) },
          pickupType,
          rateRequestType: ["ACCOUNT", "LIST"],
          preferredCurrency: request.currency,
          ...(request.atTime ? { shipDateStamp: request.atTime.slice(0, 10) } : {}),
          requestedPackageLineItems: packages,
        },
      };

      try {
        const response = await options.client.quoteRates(payload, {
          ...(request.signal ? { signal: request.signal } : {}),
          transactionId: request.requestKey,
        });

        const details = response?.output?.rateReplyDetails;
        if (!Array.isArray(details)) {
          return refused("provider_error", false, "FEDEX_MALFORMED_RESPONSE");
        }

        const mapped: CarrierRateOption[] = [];
        for (const item of details) {
          if (!item || typeof item !== "object") continue;
          const option = mapFedExRateReply(item, request.currency);
          if (option) mapped.push(option);
        }

        const allowedServices = request.serviceFilter
          ? new Set(
              request.serviceFilter
                .map((entry) => entry.trim())
                .filter((entry) => entry.length > 0),
            )
          : null;
        const filtered = allowedServices
          ? mapped.filter((option) => allowedServices.has(option.serviceCode))
          : mapped;

        if (filtered.length === 0) {
          return {
            kind: "no_rates",
            providerKind: FEDEX_PROVIDER_KIND,
            diagnosticCode: allowedServices ? "FEDEX_NO_MATCHING_RATES" : "FEDEX_NO_RATES",
          };
        }

        const txRef = response.transactionId?.trim();
        return {
          kind: "quoted",
          providerKind: FEDEX_PROVIDER_KIND,
          currency: request.currency,
          rates: sortCarrierRateOptions(filtered),
          ...(txRef ? { providerShipmentRef: txRef.slice(0, 160) } : {}),
        };
      } catch (error) {
        return mapFailureToRefusal(error);
      }
    },
  };
}
