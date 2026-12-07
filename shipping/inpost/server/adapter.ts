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
  InpostTransportError,
  minorToMajorNumber,
  resolveCurrencyExponent,
  toSafeDiagnosticCode,
  type InpostAddressPayload,
  type InpostCalculatedOffer,
  type InpostCalculateRequest,
  type InpostParcelPayload,
  type InpostRateClient,
} from "./client-contract.js";

export const INPOST_PROVIDER_KIND = "inpost" as const;
export const INPOST_CARRIER_CODE = "inpost" as const;

export const INPOST_LOCKER_STANDARD_SERVICE = "inpost_locker_standard" as const;
export const INPOST_COURIER_STANDARD_SERVICE = "inpost_courier_standard" as const;

export const INPOST_DEFAULT_SERVICES: readonly string[] = Object.freeze([
  INPOST_LOCKER_STANDARD_SERVICE,
  INPOST_COURIER_STANDARD_SERVICE,
]);

export const INPOST_SERVICE_NAMES: Readonly<Record<string, string>> = Object.freeze({
  inpost_locker_standard: "InPost Paczkomat 24/7 Standard",
  inpost_locker_economy: "InPost Paczkomat 24/7 Economy",
  inpost_locker_allegro: "InPost Paczkomat Allegro",
  inpost_courier_standard: "InPost Kurier Standard",
  inpost_courier_express_1000: "InPost Kurier Express 10:00",
  inpost_courier_express_1200: "InPost Kurier Express 12:00",
  inpost_courier_express_1700: "InPost Kurier Express 17:00",
});

const CURRENCY_PATTERN = /^[A-Z]{3}$/u;
const PL_POSTAL_PATTERN = /^\d{2}-?\d{3}$/u;
const DE_POSTAL_PATTERN = /^\d{5}$/u;
const GENERIC_POSTAL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9\s-]{1,14}$/u;

export interface InpostCarrierRateAdapterOptions {
  /** Narrow structural client (use createInpostHttpClient for zero-SDK ShipX API v1). */
  readonly client: InpostRateClient;
  /** Host-configured canonical 3-letter ISO-4217 uppercase currency codes. */
  readonly supportedCurrencies: readonly string[];
  /** Optional list of ShipX services to request (defaults to locker + courier standard). */
  readonly services?: readonly string[];
}

/** Static protocol capability descriptor; host supplies supportedCurrencies at construction. */
export const inpostCarrierRateCapabilities: Readonly<CarrierRateCapabilities> =
  Object.freeze<CarrierRateCapabilities>({
    contractVersion: CARRIER_RATE_QUOTE_CONTRACT_VERSION,
    providerKind: INPOST_PROVIDER_KIND,
    multiParcel: true,
    dimensionsRequired: false,
    supportedOriginCountries: "any",
    supportedDestinationCountries: "any",
    /** Host-configured via InpostCarrierRateAdapterOptions.supportedCurrencies. */
    supportedCurrencies: Object.freeze([]),
    deliveryKinds: Object.freeze(["courier", "parcel-locker"] as const),
    requiresCredentials: true,
  });

/**
 * Deterministic serializable projection of static capabilities (redacting host-configured
 * `supportedCurrencies`), cross-checked mechanically against `recipe.json#staticCapabilities`.
 */
export function projectInpostStaticCapabilities(
  capabilities: CarrierRateCapabilities = inpostCarrierRateCapabilities,
): CarrierRateCapabilities {
  return projectCarrierRateStaticCapabilities(capabilities, {
    redactSupportedCurrencies: true,
  });
}

export function isValidInpostPostalCode(countryCode: string, postalCode: string): boolean {
  if (typeof postalCode !== "string") return false;
  const trimmed = postalCode.trim();
  if (!trimmed) return false;
  if (countryCode === "PL") {
    return PL_POSTAL_PATTERN.test(trimmed);
  }
  if (countryCode === "DE") {
    return DE_POSTAL_PATTERN.test(trimmed);
  }
  return GENERIC_POSTAL_PATTERN.test(trimmed);
}

export function resolveInpostDeliveryKind(serviceCode: string): CarrierRateOption["deliveryKind"] {
  return serviceCode.startsWith("inpost_locker_") ? "parcel-locker" : "courier";
}

function toInpostAddress(address: CarrierRateAddress): InpostAddressPayload {
  return {
    post_code: address.postalCode.trim(),
    city: address.city?.trim().slice(0, 64) || address.postalCode.trim(),
    country_code: address.countryCode,
  };
}

function gramsToKilogramsNumber(weightGrams: number): number {
  return Math.max(0.01, Math.round((weightGrams / 1000 + Number.EPSILON) * 1000) / 1000);
}

function positiveMm(mm: number | undefined, fallbackMm: number): number {
  if (mm === undefined) return fallbackMm;
  return Math.max(10, Math.round(mm));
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

function mapOfferQuote(
  offer: InpostCalculatedOffer,
  expectedCurrency: string,
): CarrierRateOption | null {
  const serviceCode = offer.service?.trim() || offer.id?.trim();
  if (!serviceCode) return null;

  const offerCurrency = offer.currency?.trim().toUpperCase();
  if (offerCurrency !== expectedCurrency) return null;

  const amountMinor = decimalAmountToMinor(offer.calculated_charge_amount, expectedCurrency);
  if (amountMinor === null) return null;

  const serviceName =
    offer.service_name?.trim() ||
    INPOST_SERVICE_NAMES[serviceCode] ||
    `InPost ${serviceCode}`;

  const transitDays = parseTransitDays(offer.estimated_delivery_days);

  return {
    carrierCode: INPOST_CARRIER_CODE,
    serviceCode: serviceCode.slice(0, 128),
    serviceName: serviceName.slice(0, 160),
    deliveryKind: resolveInpostDeliveryKind(serviceCode),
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
    providerKind: INPOST_PROVIDER_KIND,
    reason,
    retryable,
    diagnosticCode,
    ...(retryable && retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
  };
}

function mapFailureToRefusal(error: unknown): Extract<CarrierRateQuoteResult, { kind: "refused" }> {
  if (error instanceof InpostTransportError) {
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
      toSafeDiagnosticCode(error.diagnosticCode, "INPOST_PROVIDER_ERROR"),
    );
  }

  if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")) {
    return refused("timeout", true, "INPOST_TIMEOUT");
  }

  return refused("provider_unavailable", true, "INPOST_TRANSPORT_ERROR");
}

/**
 * Explicit factory for the InPost ShipX API (v1) `CarrierRateQuotePort`.
 * Supports parcel locker (`inpost_locker_standard`) and courier (`inpost_courier_standard`)
 * live rate quotes. Importing this module performs zero I/O, reads zero environment variables,
 * and registers no routes, schedules, or global state.
 */
export function createInpostCarrierRateAdapter(
  options: InpostCarrierRateAdapterOptions,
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
      "InPost adapter requires a non-empty list of valid 3-letter ISO-4217 supportedCurrencies",
    );
  }

  const supportedCurrencies = Object.freeze([...new Set(options.supportedCurrencies)].sort());
  const configuredServices =
    options.services && options.services.length > 0
      ? Object.freeze(
          [...new Set(options.services.map((s) => s.trim()).filter((s) => s.length > 0))],
        )
      : INPOST_DEFAULT_SERVICES;

  const capabilities: CarrierRateCapabilities = Object.freeze({
    ...inpostCarrierRateCapabilities,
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

      if (!isValidInpostPostalCode(request.origin.countryCode, request.origin.postalCode)) {
        return refused("invalid_address", false, "INPOST_INVALID_ORIGIN_POSTAL_CODE");
      }

      if (!isValidInpostPostalCode(request.destination.countryCode, request.destination.postalCode)) {
        return refused("invalid_address", false, "INPOST_INVALID_DESTINATION_POSTAL_CODE");
      }

      if (request.signal?.aborted) {
        return refused("timeout", true, "INPOST_REQUEST_ABORTED");
      }

      const parcels: InpostParcelPayload[] = request.parcels.map((parcel) => ({
        dimensions: {
          length: positiveMm(parcel.lengthMm, 250),
          width: positiveMm(parcel.widthMm, 180),
          height: positiveMm(parcel.heightMm, 100),
          unit: "mm" as const,
        },
        weight: {
          amount: gramsToKilogramsNumber(parcel.weightGrams),
          unit: "kg" as const,
        },
      }));

      const totalDeclaredMinor = request.parcels.reduce(
        (sum, parcel) => sum + (parcel.declaredValueMinor ?? 0),
        0,
      );
      const insurance =
        totalDeclaredMinor > 0
          ? {
              amount: minorToMajorNumber(totalDeclaredMinor, request.currency),
              currency: request.currency,
            }
          : undefined;

      const senderAddress = toInpostAddress(request.origin);
      const receiverAddress = toInpostAddress(request.destination);

      const allowedServices = request.serviceFilter
        ? new Set(
            request.serviceFilter
              .map((entry) => entry.trim())
              .filter((entry) => entry.length > 0),
          )
        : null;

      const requestedServices = allowedServices
        ? configuredServices.filter((svc) => allowedServices.has(svc))
        : configuredServices;

      if (requestedServices.length === 0) {
        return {
          kind: "no_rates",
          providerKind: INPOST_PROVIDER_KIND,
          diagnosticCode: "INPOST_NO_MATCHING_RATES",
        };
      }

      const payload: InpostCalculateRequest = {
        shipments: requestedServices.map((service) => ({
          id: service,
          service,
          sender: { address: senderAddress },
          receiver: { address: receiverAddress },
          parcels,
          ...(insurance ? { insurance } : {}),
        })),
      };

      try {
        const response = await options.client.calculateRates(payload, {
          ...(request.signal ? { signal: request.signal } : {}),
          requestId: request.requestKey,
        });

        if (!response || !Array.isArray(response.offers)) {
          return refused("provider_error", false, "INPOST_MALFORMED_RESPONSE");
        }

        const mapped: CarrierRateOption[] = [];
        for (const item of response.offers) {
          if (!item || typeof item !== "object") continue;
          const option = mapOfferQuote(item, request.currency);
          if (option) mapped.push(option);
        }

        const filtered = allowedServices
          ? mapped.filter((option) => allowedServices.has(option.serviceCode))
          : mapped;

        if (filtered.length === 0) {
          return {
            kind: "no_rates",
            providerKind: INPOST_PROVIDER_KIND,
            diagnosticCode: allowedServices ? "INPOST_NO_MATCHING_RATES" : "INPOST_NO_RATES",
          };
        }

        return {
          kind: "quoted",
          providerKind: INPOST_PROVIDER_KIND,
          currency: request.currency,
          rates: sortCarrierRateOptions(filtered),
        };
      } catch (error) {
        return mapFailureToRefusal(error);
      }
    },
  };
}
