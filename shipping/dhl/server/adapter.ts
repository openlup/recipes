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
  DhlTransportError,
  minorToMajorNumber,
  resolveCurrencyExponent,
  toSafeDiagnosticCode,
  type DhlAddressPayload,
  type DhlPackagePayload,
  type DhlProductQuote,
  type DhlRateClient,
  type DhlRatesRequest,
} from "./client-contract.js";

export const DHL_PROVIDER_KIND = "dhl" as const;
export const DHL_CARRIER_CODE = "dhl" as const;

const CURRENCY_PATTERN = /^[A-Z]{3}$/u;
const US_POSTAL_PATTERN = /^\d{5}(?:-\d{4})?$/u;
const PL_POSTAL_PATTERN = /^\d{2}-?\d{3}$/u;
const DE_POSTAL_PATTERN = /^\d{5}$/u;
const GENERIC_POSTAL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9\s-]{1,14}$/u;

export const DHL_PRODUCT_NAMES: Readonly<Record<string, string>> = Object.freeze({
  P: "DHL Express Worldwide",
  U: "DHL Express Worldwide (EU)",
  N: "DHL Express Domestic",
  K: "DHL Express 9:00",
  T: "DHL Express 12:00",
  Y: "DHL Express 12:00 (Non-Doc)",
  D: "DHL Express Worldwide (Doc)",
  W: "DHL Economy Select",
});

export interface DhlCarrierRateAdapterOptions {
  /** Narrow structural client (use createDhlHttpClient for zero-SDK MyDHL API v2). */
  readonly client: DhlRateClient;
  /** Host-configured canonical 3-letter ISO-4217 uppercase currency codes. */
  readonly supportedCurrencies: readonly string[];
  /** Optional DHL Express shipper account number for account-specific tariff rates. */
  readonly accountNumber?: string;
  /** Optional clock for deterministic plannedShippingDateAndTime generation. */
  readonly clock?: () => number;
}

/** Static protocol capability descriptor; host supplies supportedCurrencies at construction. */
export const dhlCarrierRateCapabilities: Readonly<CarrierRateCapabilities> =
  Object.freeze<CarrierRateCapabilities>({
    contractVersion: CARRIER_RATE_QUOTE_CONTRACT_VERSION,
    providerKind: DHL_PROVIDER_KIND,
    multiParcel: true,
    dimensionsRequired: false,
    supportedOriginCountries: "any",
    supportedDestinationCountries: "any",
    /** Host-configured via DhlCarrierRateAdapterOptions.supportedCurrencies. */
    supportedCurrencies: Object.freeze([]),
    deliveryKinds: Object.freeze(["courier"] as const),
    requiresCredentials: true,
  });

/**
 * Deterministic serializable projection of static capabilities (redacting host-configured
 * `supportedCurrencies`), cross-checked mechanically against `recipe.json#staticCapabilities`.
 */
export function projectDhlStaticCapabilities(
  capabilities: CarrierRateCapabilities = dhlCarrierRateCapabilities,
): CarrierRateCapabilities {
  return projectCarrierRateStaticCapabilities(capabilities, {
    redactSupportedCurrencies: true,
  });
}

export function isValidDhlPostalCode(countryCode: string, postalCode: string): boolean {
  if (typeof postalCode !== "string") return false;
  const trimmed = postalCode.trim();
  if (!trimmed) return false;
  if (countryCode === "US") {
    return US_POSTAL_PATTERN.test(trimmed);
  }
  if (countryCode === "PL") {
    return PL_POSTAL_PATTERN.test(trimmed);
  }
  if (countryCode === "DE") {
    return DE_POSTAL_PATTERN.test(trimmed);
  }
  return GENERIC_POSTAL_PATTERN.test(trimmed);
}

function toDhlAddress(address: CarrierRateAddress): DhlAddressPayload {
  return {
    postalCode: address.postalCode.trim(),
    cityName: address.city?.trim().slice(0, 45) || address.postalCode.trim(),
    countryCode: address.countryCode,
    ...(address.stateOrProvince?.trim()
      ? { provinceCode: address.stateOrProvince.trim().slice(0, 10) }
      : {}),
  };
}

function gramsToKilogramsNumber(weightGrams: number): number {
  return Math.max(0.01, Math.round((weightGrams / 1000 + Number.EPSILON) * 1000) / 1000);
}

function mmToCentimetersNumber(mm: number | undefined, fallbackCm: number): number {
  if (mm === undefined) return fallbackCm;
  return Math.max(1, Math.round((mm / 10 + Number.EPSILON) * 10) / 10);
}

function parseTransitDays(raw: unknown): CarrierRateTransitEstimate | undefined {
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

function formatPlannedShippingDate(nowMs: number): string {
  const iso = new Date(nowMs).toISOString();
  return `${iso.slice(0, 19)} GMT+00:00`;
}

function mapProductQuote(
  product: DhlProductQuote,
  expectedCurrency: string,
): CarrierRateOption | null {
  const serviceCode = product.productCode?.trim() || product.localProductCode?.trim();
  if (!serviceCode) return null;

  const prices = Array.isArray(product.totalPrice) ? product.totalPrice : [];
  const preferred =
    prices.find(
      (entry) =>
        entry.currencyType?.toUpperCase() === "BILLC" &&
        entry.priceCurrency?.toUpperCase() === expectedCurrency,
    ) ??
    prices.find((entry) => entry.priceCurrency?.toUpperCase() === expectedCurrency);

  if (!preferred) return null;

  const amountMinor = decimalAmountToMinor(preferred.price, expectedCurrency);
  if (amountMinor === null) return null;

  const serviceName =
    product.productName?.trim() ||
    DHL_PRODUCT_NAMES[serviceCode] ||
    `DHL Express ${serviceCode}`;

  const transitDays = parseTransitDays(product.deliveryCapabilities?.totalTransitDays);

  return {
    carrierCode: DHL_CARRIER_CODE,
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
    providerKind: DHL_PROVIDER_KIND,
    reason,
    retryable,
    diagnosticCode,
    ...(retryable && retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
  };
}

function mapFailureToRefusal(error: unknown): Extract<CarrierRateQuoteResult, { kind: "refused" }> {
  if (error instanceof DhlTransportError) {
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
      toSafeDiagnosticCode(error.diagnosticCode, "DHL_PROVIDER_ERROR"),
    );
  }

  if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")) {
    return refused("timeout", true, "DHL_TIMEOUT");
  }

  return refused("provider_unavailable", true, "DHL_TRANSPORT_ERROR");
}

/**
 * Explicit factory for the DHL Express MyDHL API (v2) `CarrierRateQuotePort`.
 * Importing this module performs zero I/O, reads zero environment variables,
 * and registers no routes, schedules, or global state.
 */
export function createDhlCarrierRateAdapter(
  options: DhlCarrierRateAdapterOptions,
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
      "DHL adapter requires a non-empty list of valid 3-letter ISO-4217 supportedCurrencies",
    );
  }

  const supportedCurrencies = Object.freeze([...new Set(options.supportedCurrencies)].sort());
  const accountNumber = options.accountNumber?.trim() || undefined;
  const clock = options.clock ?? (() => Date.now());

  const capabilities: CarrierRateCapabilities = Object.freeze({
    ...dhlCarrierRateCapabilities,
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

      if (!isValidDhlPostalCode(request.origin.countryCode, request.origin.postalCode)) {
        return refused("invalid_address", false, "DHL_INVALID_ORIGIN_POSTAL_CODE");
      }

      if (!isValidDhlPostalCode(request.destination.countryCode, request.destination.postalCode)) {
        return refused("invalid_address", false, "DHL_INVALID_DESTINATION_POSTAL_CODE");
      }

      if (request.signal?.aborted) {
        return refused("timeout", true, "DHL_REQUEST_ABORTED");
      }

      const packages: DhlPackagePayload[] = request.parcels.map((parcel) => ({
        weight: gramsToKilogramsNumber(parcel.weightGrams),
        dimensions: {
          length: mmToCentimetersNumber(parcel.lengthMm, 20),
          width: mmToCentimetersNumber(parcel.widthMm, 15),
          height: mmToCentimetersNumber(parcel.heightMm, 10),
        },
      }));

      const totalDeclaredMinor = request.parcels.reduce(
        (sum, parcel) => sum + (parcel.declaredValueMinor ?? 0),
        0,
      );
      const isInternational = request.origin.countryCode !== request.destination.countryCode;

      const payload: DhlRatesRequest = {
        customerDetails: {
          shipperDetails: toDhlAddress(request.origin),
          receiverDetails: toDhlAddress(request.destination),
        },
        ...(accountNumber
          ? {
              accounts: [{ typeCode: "shipper" as const, number: accountNumber }],
            }
          : {}),
        plannedShippingDateAndTime: formatPlannedShippingDate(clock()),
        unitOfMeasurement: "metric",
        isCustomsDeclarable: isInternational,
        ...(totalDeclaredMinor > 0
          ? {
              monetaryAmount: [
                {
                  typeCode: "declaredValue" as const,
                  value: minorToMajorNumber(totalDeclaredMinor, request.currency),
                  currency: request.currency,
                },
              ] as const,
            }
          : {}),
        packages,
      };

      try {
        const response = await options.client.getRates(payload, {
          ...(request.signal ? { signal: request.signal } : {}),
          messageReference: request.requestKey,
        });

        if (!response || !Array.isArray(response.products)) {
          return refused("provider_error", false, "DHL_MALFORMED_RESPONSE");
        }

        const mapped: CarrierRateOption[] = [];
        for (const item of response.products) {
          if (!item || typeof item !== "object") continue;
          const option = mapProductQuote(item, request.currency);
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
            providerKind: DHL_PROVIDER_KIND,
            diagnosticCode: allowedServices ? "DHL_NO_MATCHING_RATES" : "DHL_NO_RATES",
          };
        }

        return {
          kind: "quoted",
          providerKind: DHL_PROVIDER_KIND,
          currency: request.currency,
          rates: sortCarrierRateOptions(filtered),
        };
      } catch (error) {
        return mapFailureToRefusal(error);
      }
    },
  };
}
