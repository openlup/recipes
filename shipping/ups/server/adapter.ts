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
  minorToMajorString,
  resolveCurrencyExponent,
  toSafeDiagnosticCode,
  UpsTransportError,
  type UpsAddressPayload,
  type UpsPackagePayload,
  type UpsRateClient,
  type UpsRatedShipment,
  type UpsRateShopRequest,
} from "./client-contract.js";

export const UPS_PROVIDER_KIND = "ups" as const;
export const UPS_CARRIER_CODE = "ups" as const;

const CURRENCY_PATTERN = /^[A-Z]{3}$/u;
const US_POSTAL_PATTERN = /^\d{5}(?:-\d{4})?$/u;
const CA_POSTAL_PATTERN = /^[A-Z]\d[A-Z]\s?\d[A-Z]\d$/u;
const GENERIC_POSTAL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9\s-]{1,14}$/u;

export const UPS_SERVICE_NAMES: Readonly<Record<string, string>> = Object.freeze({
  "01": "UPS Next Day Air",
  "02": "UPS 2nd Day Air",
  "03": "UPS Ground",
  "07": "UPS Worldwide Express",
  "08": "UPS Worldwide Expedited",
  "11": "UPS Standard",
  "12": "UPS 3 Day Select",
  "13": "UPS Next Day Air Saver",
  "14": "UPS Next Day Air Early",
  "54": "UPS Worldwide Express Plus",
  "59": "UPS 2nd Day Air A.M.",
  "65": "UPS Worldwide Saver",
});

export interface UpsCarrierRateAdapterOptions {
  /** Narrow structural client (use createUpsHttpClient for zero-SDK REST v2409). */
  readonly client: UpsRateClient;
  /** Host-configured canonical 3-letter ISO-4217 uppercase currency codes. */
  readonly supportedCurrencies: readonly string[];
  /** Optional UPS shipper account number for negotiated rates. */
  readonly accountNumber?: string;
  /** Request UPS negotiated rates when accountNumber is provided (default true when accountNumber is set). */
  readonly useNegotiatedRates?: boolean;
}

/** Static protocol capability descriptor; host supplies supportedCurrencies at construction. */
export const upsCarrierRateCapabilities: Readonly<CarrierRateCapabilities> =
  Object.freeze<CarrierRateCapabilities>({
    contractVersion: CARRIER_RATE_QUOTE_CONTRACT_VERSION,
    providerKind: UPS_PROVIDER_KIND,
    multiParcel: true,
    dimensionsRequired: false,
    supportedOriginCountries: "any",
    supportedDestinationCountries: "any",
    /** Host-configured via UpsCarrierRateAdapterOptions.supportedCurrencies. */
    supportedCurrencies: Object.freeze([]),
    deliveryKinds: Object.freeze(["courier"] as const),
    requiresCredentials: true,
  });

/**
 * Deterministic serializable projection of static capabilities (redacting host-configured
 * `supportedCurrencies`), cross-checked mechanically against `recipe.json#staticCapabilities`.
 */
export function projectUpsStaticCapabilities(
  capabilities: CarrierRateCapabilities = upsCarrierRateCapabilities,
): CarrierRateCapabilities {
  return projectCarrierRateStaticCapabilities(capabilities, {
    redactSupportedCurrencies: true,
  });
}

export function isValidUpsPostalCode(countryCode: string, postalCode: string): boolean {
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

function toUpsAddress(address: CarrierRateAddress): UpsAddressPayload {
  return {
    ...(address.city?.trim() ? { City: address.city.trim().slice(0, 30) } : {}),
    ...(address.stateOrProvince?.trim()
      ? { StateProvinceCode: address.stateOrProvince.trim().slice(0, 5) }
      : {}),
    PostalCode: address.postalCode.trim(),
    CountryCode: address.countryCode,
    ...(address.residential === true ? { ResidentialAddressIndicator: "" } : {}),
  };
}

function gramsToKilogramsString(weightGrams: number): string {
  const kg = Math.max(0.01, Math.round((weightGrams / 1000 + Number.EPSILON) * 100) / 100);
  return kg.toFixed(2);
}

function mmToCentimetersString(mm: number): string {
  const cm = Math.max(0.1, Math.round((mm / 10 + Number.EPSILON) * 10) / 10);
  return cm.toFixed(1);
}

function parseBusinessDays(raw: unknown): CarrierRateTransitEstimate | undefined {
  let days: number | null = null;
  if (typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 0) {
    days = raw;
  } else if (typeof raw === "string" && /^\d+$/u.test(raw.trim())) {
    const parsed = Number.parseInt(raw.trim(), 10);
    if (Number.isSafeInteger(parsed) && parsed >= 0) {
      days = parsed;
    }
  }
  return days !== null ? { min: days, max: days } : undefined;
}

function mapRatedShipment(
  shipment: UpsRatedShipment,
  expectedCurrency: string,
): CarrierRateOption | null {
  const serviceCode = shipment.Service?.Code?.trim();
  if (!serviceCode) return null;

  const negotiated = shipment.NegotiatedRateCharges?.TotalCharge;
  const standard = shipment.TotalCharges;
  const charge =
    negotiated && negotiated.MonetaryValue !== undefined && negotiated.CurrencyCode?.toUpperCase() === expectedCurrency
      ? negotiated
      : standard;

  if (!charge || charge.CurrencyCode?.toUpperCase() !== expectedCurrency) {
    return null;
  }

  const amountMinor = decimalAmountToMinor(charge.MonetaryValue, expectedCurrency);
  if (amountMinor === null) {
    return null;
  }

  const serviceName =
    shipment.Service?.Description?.trim() ||
    UPS_SERVICE_NAMES[serviceCode] ||
    `UPS Service ${serviceCode}`;

  const guaranteedDays = parseBusinessDays(shipment.GuaranteedDelivery?.BusinessDaysInTransit);
  const transitDays =
    guaranteedDays ??
    parseBusinessDays(
      shipment.TimeInTransit?.ServiceSummary?.EstimatedArrival?.BusinessDaysInTransit,
    );

  return {
    carrierCode: UPS_CARRIER_CODE,
    serviceCode: serviceCode.slice(0, 128),
    serviceName: serviceName.slice(0, 160),
    deliveryKind: "courier",
    amountMinor,
    currency: expectedCurrency,
    ...(transitDays ? { estimatedTransitDays: transitDays } : {}),
    ...(guaranteedDays !== undefined ? { deliveryDateGuaranteed: true } : {}),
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
    providerKind: UPS_PROVIDER_KIND,
    reason,
    retryable,
    diagnosticCode,
    ...(retryable && retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
  };
}

function mapFailureToRefusal(error: unknown): Extract<CarrierRateQuoteResult, { kind: "refused" }> {
  if (error instanceof UpsTransportError) {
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
      toSafeDiagnosticCode(error.diagnosticCode, "UPS_PROVIDER_ERROR"),
    );
  }

  if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")) {
    return refused("timeout", true, "UPS_TIMEOUT");
  }

  return refused("provider_unavailable", true, "UPS_TRANSPORT_ERROR");
}

/**
 * Explicit factory for the UPS Rating REST OAuth2 API (v2409) `CarrierRateQuotePort`.
 * Importing this module performs zero I/O, reads zero environment variables,
 * and registers no routes, schedules, or global state.
 */
export function createUpsCarrierRateAdapter(
  options: UpsCarrierRateAdapterOptions,
): CarrierRateQuotePort {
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
      "UPS adapter requires a non-empty list of valid 3-letter ISO-4217 supportedCurrencies",
    );
  }

  const supportedCurrencies = Object.freeze([...new Set(options.supportedCurrencies)].sort());
  const accountNumber = options.accountNumber?.trim() || undefined;
  const useNegotiatedRates =
    accountNumber !== undefined && (options.useNegotiatedRates ?? true);

  const capabilities: CarrierRateCapabilities = Object.freeze({
    ...upsCarrierRateCapabilities,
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

      if (!isValidUpsPostalCode(request.origin.countryCode, request.origin.postalCode)) {
        return refused("invalid_address", false, "UPS_INVALID_ORIGIN_POSTAL_CODE");
      }

      if (!isValidUpsPostalCode(request.destination.countryCode, request.destination.postalCode)) {
        return refused("invalid_address", false, "UPS_INVALID_DESTINATION_POSTAL_CODE");
      }

      if (request.signal?.aborted) {
        return refused("timeout", true, "UPS_REQUEST_ABORTED");
      }

      const packages: UpsPackagePayload[] = request.parcels.map((parcel) => ({
        PackagingType: { Code: "02" },
        ...(parcel.lengthMm !== undefined &&
        parcel.widthMm !== undefined &&
        parcel.heightMm !== undefined
          ? {
              Dimensions: {
                UnitOfMeasurement: { Code: "CM" as const },
                Length: mmToCentimetersString(parcel.lengthMm),
                Width: mmToCentimetersString(parcel.widthMm),
                Height: mmToCentimetersString(parcel.heightMm),
              },
            }
          : {}),
        PackageWeight: {
          UnitOfMeasurement: { Code: "KGS" as const },
          Weight: gramsToKilogramsString(parcel.weightGrams),
        },
        ...(parcel.declaredValueMinor !== undefined
          ? {
              PackageServiceOptions: {
                DeclaredValue: {
                  CurrencyCode: request.currency,
                  MonetaryValue: minorToMajorString(parcel.declaredValueMinor, request.currency),
                },
              },
            }
          : {}),
      }));

      const originAddress = toUpsAddress(request.origin);
      const destinationAddress = toUpsAddress(request.destination);

      const payload: UpsRateShopRequest = {
        RateRequest: {
          Request: {
            TransactionReference: { CustomerContext: request.requestKey.slice(0, 64) },
          },
          Shipment: {
            Shipper: {
              ...(accountNumber ? { ShipperNumber: accountNumber } : {}),
              Address: originAddress,
            },
            ShipTo: { Address: destinationAddress },
            ShipFrom: { Address: originAddress },
            ...(accountNumber
              ? {
                  PaymentDetails: {
                    ShipmentCharge: [
                      {
                        Type: "01" as const,
                        BillShipper: { AccountNumber: accountNumber },
                      },
                    ],
                  },
                }
              : {}),
            ...(useNegotiatedRates
              ? { ShipmentRatingOptions: { NegotiatedRatesIndicator: "" } }
              : {}),
            Package: packages,
          },
        },
      };

      try {
        const response = await options.client.shopRates(payload, {
          ...(request.signal ? { signal: request.signal } : {}),
          transactionId: request.requestKey,
        });

        const ratedRaw = response?.RateResponse?.RatedShipment;
        if (ratedRaw === undefined) {
          return refused("provider_error", false, "UPS_MALFORMED_RESPONSE");
        }

        const ratedList: readonly UpsRatedShipment[] = Array.isArray(ratedRaw)
          ? ratedRaw
          : ratedRaw && typeof ratedRaw === "object"
            ? [ratedRaw]
            : [];

        const mapped: CarrierRateOption[] = [];
        for (const item of ratedList) {
          if (!item || typeof item !== "object") continue;
          const option = mapRatedShipment(item, request.currency);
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
            providerKind: UPS_PROVIDER_KIND,
            diagnosticCode: allowedServices ? "UPS_NO_MATCHING_RATES" : "UPS_NO_RATES",
          };
        }

        return {
          kind: "quoted",
          providerKind: UPS_PROVIDER_KIND,
          currency: request.currency,
          rates: sortCarrierRateOptions(filtered),
        };
      } catch (error) {
        return mapFailureToRefusal(error);
      }
    },
  };
}
