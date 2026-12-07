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
  DpdTransportError,
  minorToMajorNumber,
  resolveCurrencyExponent,
  toSafeDiagnosticCode,
  type DpdAddressPayload,
  type DpdParcelPayload,
  type DpdRateClient,
  type DpdRateQuote,
  type DpdRatesRequest,
} from "./client-contract.js";

export const DPD_PROVIDER_KIND = "dpd" as const;
export const DPD_CARRIER_CODE = "dpd" as const;

const CURRENCY_PATTERN = /^[A-Z]{3}$/u;
const PL_POSTAL_PATTERN = /^\d{2}-?\d{3}$/u;
const DE_POSTAL_PATTERN = /^\d{5}$/u;
const FR_POSTAL_PATTERN = /^\d{5}$/u;
const NL_POSTAL_PATTERN = /^\d{4}\s?[A-Za-z]{2}$/u;
const GENERIC_POSTAL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9\s-]{1,14}$/u;

export const DPD_SERVICE_NAMES: Readonly<Record<string, string>> = Object.freeze({
  DPD_CLASSIC: "DPD Classic",
  DPD_HOME: "DPD Home",
  DPD_EXPRESS_10: "DPD Express 10:00",
  DPD_EXPRESS_12: "DPD Express 12:00",
  DPD_EXPRESS_18: "DPD Express 18:00",
});

export interface DpdCarrierRateAdapterOptions {
  /** Narrow structural client (use createDpdHttpClient for zero-SDK DPD GeoPost Rate API v1). */
  readonly client: DpdRateClient;
  /** Host-configured canonical 3-letter ISO-4217 uppercase currency codes. */
  readonly supportedCurrencies: readonly string[];
  /** Optional DPD GeoPost shipper account number for contract tariff pricing. */
  readonly accountNumber?: string;
}

/** Static protocol capability descriptor; host supplies supportedCurrencies at construction. */
export const dpdCarrierRateCapabilities: Readonly<CarrierRateCapabilities> =
  Object.freeze<CarrierRateCapabilities>({
    contractVersion: CARRIER_RATE_QUOTE_CONTRACT_VERSION,
    providerKind: DPD_PROVIDER_KIND,
    multiParcel: true,
    dimensionsRequired: false,
    supportedOriginCountries: "any",
    supportedDestinationCountries: "any",
    /** Host-configured via DpdCarrierRateAdapterOptions.supportedCurrencies. */
    supportedCurrencies: Object.freeze([]),
    deliveryKinds: Object.freeze(["courier"] as const),
    requiresCredentials: true,
  });

/**
 * Deterministic serializable projection of static capabilities (redacting host-configured
 * `supportedCurrencies`), cross-checked mechanically against `recipe.json#staticCapabilities`.
 */
export function projectDpdStaticCapabilities(
  capabilities: CarrierRateCapabilities = dpdCarrierRateCapabilities,
): CarrierRateCapabilities {
  return projectCarrierRateStaticCapabilities(capabilities, {
    redactSupportedCurrencies: true,
  });
}

export function isValidDpdPostalCode(countryCode: string, postalCode: string): boolean {
  if (typeof postalCode !== "string") return false;
  const trimmed = postalCode.trim();
  if (!trimmed) return false;
  if (countryCode === "PL") {
    return PL_POSTAL_PATTERN.test(trimmed);
  }
  if (countryCode === "DE") {
    return DE_POSTAL_PATTERN.test(trimmed);
  }
  if (countryCode === "FR") {
    return FR_POSTAL_PATTERN.test(trimmed);
  }
  if (countryCode === "NL") {
    return NL_POSTAL_PATTERN.test(trimmed);
  }
  return GENERIC_POSTAL_PATTERN.test(trimmed);
}

function toDpdAddress(address: CarrierRateAddress): DpdAddressPayload {
  return {
    countryCode: address.countryCode,
    postalCode: address.postalCode.trim(),
    city: address.city?.trim().slice(0, 64) || address.postalCode.trim(),
    ...(address.residential !== undefined ? { residential: address.residential } : {}),
  };
}

function gramsToKilogramsNumber(weightGrams: number): number {
  return Math.max(0.01, Math.round((weightGrams / 1000 + Number.EPSILON) * 1000) / 1000);
}

function mmToCentimetersNumber(mm: number | undefined, fallbackCm: number): number {
  if (mm === undefined) return fallbackCm;
  return Math.max(1, Math.round((mm / 10 + Number.EPSILON) * 10) / 10);
}

function parseNonNegativeInt(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 0) {
    return raw;
  }
  if (typeof raw === "string" && /^\d+$/u.test(raw.trim())) {
    const parsed = Number.parseInt(raw.trim(), 10);
    if (Number.isSafeInteger(parsed) && parsed >= 0) {
      return parsed;
    }
  }
  return null;
}

function parseTransitDays(raw: DpdRateQuote["transitDays"]): CarrierRateTransitEstimate | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw === "object") {
    const min = parseNonNegativeInt(raw.min);
    const max = parseNonNegativeInt(raw.max);
    if (min !== null && max !== null && max >= min) {
      return { min, max };
    }
    if (min !== null) return { min, max: min };
    if (max !== null) return { min: max, max };
    return undefined;
  }
  const exact = parseNonNegativeInt(raw);
  return exact !== null ? { min: exact, max: exact } : undefined;
}

function mapRateQuote(
  quote: DpdRateQuote,
  expectedCurrency: string,
): CarrierRateOption | null {
  const serviceCode = quote.serviceCode?.trim();
  if (!serviceCode) return null;

  const priceCurrency = quote.totalPrice?.currency?.trim().toUpperCase();
  if (priceCurrency !== expectedCurrency) return null;

  const amountMinor = decimalAmountToMinor(quote.totalPrice?.amount, expectedCurrency);
  if (amountMinor === null) return null;

  const serviceName =
    quote.serviceName?.trim() ||
    DPD_SERVICE_NAMES[serviceCode] ||
    `DPD ${serviceCode}`;

  const transitDays = parseTransitDays(quote.transitDays);

  return {
    carrierCode: DPD_CARRIER_CODE,
    serviceCode: serviceCode.slice(0, 128),
    serviceName: serviceName.slice(0, 160),
    deliveryKind: "courier",
    amountMinor,
    currency: expectedCurrency,
    ...(transitDays ? { estimatedTransitDays: transitDays } : {}),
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
    providerKind: DPD_PROVIDER_KIND,
    reason,
    retryable,
    diagnosticCode,
    ...(retryable && retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
  };
}

function mapFailureToRefusal(error: unknown): Extract<CarrierRateQuoteResult, { kind: "refused" }> {
  if (error instanceof DpdTransportError) {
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
      toSafeDiagnosticCode(error.diagnosticCode, "DPD_PROVIDER_ERROR"),
    );
  }

  if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")) {
    return refused("timeout", true, "DPD_TIMEOUT");
  }

  return refused("provider_unavailable", true, "DPD_TRANSPORT_ERROR");
}

/**
 * Explicit factory for the DPD GeoPost Parcel Shipping Rate API (v1) `CarrierRateQuotePort`.
 * Importing this module performs zero I/O, reads zero environment variables,
 * and registers no routes, schedules, or global state.
 */
export function createDpdCarrierRateAdapter(
  options: DpdCarrierRateAdapterOptions,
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
      "DPD adapter requires a non-empty list of valid 3-letter ISO-4217 supportedCurrencies",
    );
  }

  const supportedCurrencies = Object.freeze([...new Set(options.supportedCurrencies)].sort());
  const accountNumber = options.accountNumber?.trim() || undefined;

  const capabilities: CarrierRateCapabilities = Object.freeze({
    ...dpdCarrierRateCapabilities,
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

      if (!isValidDpdPostalCode(request.origin.countryCode, request.origin.postalCode)) {
        return refused("invalid_address", false, "DPD_INVALID_ORIGIN_POSTAL_CODE");
      }

      if (!isValidDpdPostalCode(request.destination.countryCode, request.destination.postalCode)) {
        return refused("invalid_address", false, "DPD_INVALID_DESTINATION_POSTAL_CODE");
      }

      if (request.signal?.aborted) {
        return refused("timeout", true, "DPD_REQUEST_ABORTED");
      }

      const parcels: DpdParcelPayload[] = request.parcels.map((parcel) => ({
        weightKg: gramsToKilogramsNumber(parcel.weightGrams),
        lengthCm: mmToCentimetersNumber(parcel.lengthMm, 20),
        widthCm: mmToCentimetersNumber(parcel.widthMm, 15),
        heightCm: mmToCentimetersNumber(parcel.heightMm, 10),
        ...(parcel.declaredValueMinor !== undefined && parcel.declaredValueMinor > 0
          ? {
              declaredValue: {
                amount: minorToMajorNumber(parcel.declaredValueMinor, request.currency),
                currency: request.currency,
              },
            }
          : {}),
      }));

      const payload: DpdRatesRequest = {
        sender: toDpdAddress(request.origin),
        recipient: toDpdAddress(request.destination),
        ...(accountNumber ? { accountNumber } : {}),
        currency: request.currency,
        parcels,
      };

      try {
        const response = await options.client.getRates(payload, {
          ...(request.signal ? { signal: request.signal } : {}),
          correlationId: request.requestKey,
        });

        if (!response || !Array.isArray(response.rates)) {
          return refused("provider_error", false, "DPD_MALFORMED_RESPONSE");
        }

        const mapped: CarrierRateOption[] = [];
        for (const item of response.rates) {
          if (!item || typeof item !== "object") continue;
          const option = mapRateQuote(item, request.currency);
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
            providerKind: DPD_PROVIDER_KIND,
            diagnosticCode: allowedServices ? "DPD_NO_MATCHING_RATES" : "DPD_NO_RATES",
          };
        }

        return {
          kind: "quoted",
          providerKind: DPD_PROVIDER_KIND,
          currency: request.currency,
          rates: sortCarrierRateOptions(filtered),
        };
      } catch (error) {
        return mapFailureToRefusal(error);
      }
    },
  };
}
