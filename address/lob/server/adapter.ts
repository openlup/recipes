import {
  createRetryAfterCooldown,
  type RetryAfterCooldown,
} from "@openlup/platform/adapter-kit";
import type {
  AddressDeliverability,
  AddressValidationCapabilities,
  AddressValidationInput,
  AddressValidationPort,
  AddressValidationResult,
  ValidatedPostalAddress,
} from "@openlup/platform/shipping";
import {
  createLobHttpClient,
  LobClientError,
  type LobClient,
  type LobFetchLike,
  type LobUsVerificationResponsePayload,
} from "./client-contract.js";

export const LOB_PROVIDER_KIND = "lob" as const;

export const LOB_STATIC_CAPABILITIES: AddressValidationCapabilities = Object.freeze({
  supportedCountries: Object.freeze(["US"]),
  cassCertified: true,
  ncoaSupported: true,
  residentialClassification: true,
});

export function projectLobStaticCapabilities(
  capabilities: AddressValidationCapabilities = LOB_STATIC_CAPABILITIES,
): AddressValidationCapabilities {
  return {
    supportedCountries:
      capabilities.supportedCountries === "global"
        ? "global"
        : [...capabilities.supportedCountries],
    ...(capabilities.cassCertified !== undefined
      ? { cassCertified: capabilities.cassCertified }
      : {}),
    ...(capabilities.ncoaSupported !== undefined
      ? { ncoaSupported: capabilities.ncoaSupported }
      : {}),
    ...(capabilities.residentialClassification !== undefined
      ? { residentialClassification: capabilities.residentialClassification }
      : {}),
  };
}

export type LobAddressValidationAdapterOptions =
  | {
      readonly client: LobClient;
      readonly clock?: () => number;
      readonly maxCooldownSeconds?: number;
    }
  | {
      readonly apiKey: string;
      readonly fetchImpl: LobFetchLike;
      readonly timeoutMs?: number;
      readonly maxResponseBytes?: number;
      readonly clock?: () => number;
      readonly maxCooldownSeconds?: number;
    };

const ISO_COUNTRY_PATTERN = /^[A-Z]{2}$/u;

export function mapLobDeliverability(rawDeliverability: string | undefined): {
  readonly deliverability: AddressDeliverability;
  readonly suggestion?: string;
} {
  switch (rawDeliverability?.trim().toLowerCase()) {
    case "deliverable":
      return { deliverability: "deliverable" };
    case "deliverable_unnecessary_unit":
      return {
        deliverability: "deliverable",
        suggestion: "Secondary unit designator is unnecessary for this address.",
      };
    case "deliverable_missing_unit":
      return {
        deliverability: "deliverable_missing_secondary",
        suggestion: "Address requires a secondary unit or apartment number for delivery.",
      };
    case "deliverable_incorrect_unit":
      return {
        deliverability: "deliverable_incorrect_secondary",
        suggestion: "Secondary unit or apartment number is incorrect; verify the unit.",
      };
    case "undeliverable":
      return {
        deliverability: "undeliverable",
        suggestion: "Address could not be verified as deliverable by USPS CASS.",
      };
    default:
      return {
        deliverability: "unverified",
        suggestion: "Deliverability status was not confirmed by Lob.",
      };
  }
}

function trimOptional(value: string | null | undefined, maxLength: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;
  return trimmed.length <= maxLength ? trimmed : trimmed.slice(0, maxLength);
}

function mapResidentialFlag(addressType: string | undefined): boolean | null {
  const normalized = addressType?.trim().toLowerCase();
  if (normalized === "residential") return true;
  if (normalized === "commercial") return false;
  return null;
}

export function normalizeLobUsVerification(
  response: LobUsVerificationResponsePayload,
  input: AddressValidationInput,
): {
  readonly deliverability: AddressDeliverability;
  readonly normalized: ValidatedPostalAddress;
  readonly dpvCodes?: readonly string[];
  readonly warnings?: readonly string[];
} {
  const mapped = mapLobDeliverability(response.deliverability);
  const components = response.components;
  const analysis = response.deliverability_analysis;

  const line1 = trimOptional(response.primary_line, 256) ?? input.line1.trim().slice(0, 256);
  const line2 = trimOptional(response.secondary_line, 256);
  const city =
    trimOptional(components?.city, 160) ?? trimOptional(input.city, 160) ?? "UNKNOWN";
  const subdivision =
    trimOptional(components?.state, 64) ?? trimOptional(input.subdivision, 64);
  const postalCode =
    trimOptional(components?.zip_code, 32) ?? trimOptional(input.postalCode, 32) ?? "00000";
  const postalCodeExtension = trimOptional(components?.zip_code_plus_4, 16);
  const residential = mapResidentialFlag(components?.address_type);

  const normalized: ValidatedPostalAddress = {
    line1,
    ...(line2 !== undefined ? { line2 } : {}),
    city,
    ...(subdivision !== undefined ? { subdivision } : {}),
    postalCode,
    ...(postalCodeExtension !== undefined ? { postalCodeExtension } : {}),
    countryCode: "US",
    residential,
  };

  const dpvCodes: string[] = [];
  if (Array.isArray(analysis?.dpv_footnotes)) {
    for (const code of analysis.dpv_footnotes) {
      const cleaned = trimOptional(code, 32);
      if (cleaned) dpvCodes.push(cleaned);
    }
  }
  const dpvConfirmation = trimOptional(analysis?.dpv_confirmation, 16);
  if (dpvConfirmation) {
    dpvCodes.push(`DPV:${dpvConfirmation}`);
  }

  const warnings: string[] = [];
  if (mapped.suggestion) warnings.push(mapped.suggestion);
  if (analysis?.dpv_vacant?.trim().toUpperCase() === "Y") {
    warnings.push("USPS DPV reports this delivery point as vacant.");
  }
  if (analysis?.dpv_cmra?.trim().toUpperCase() === "Y") {
    warnings.push("Address is a Commercial Mail Receiving Agency (CMRA).");
  }

  return {
    deliverability: mapped.deliverability,
    normalized,
    ...(dpvCodes.length > 0 ? { dpvCodes } : {}),
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

function mapAdapterFailure(err: unknown, cooldown: RetryAfterCooldown): AddressValidationResult {
  if (err instanceof LobClientError) {
    if (err.kind === "rate_limited") {
      cooldown.recordRetryAfter(err.retryAfterSeconds);
      return {
        ok: false,
        reason: "rate_limited",
        retryable: true,
        message: "Lob US Verification rate limit exceeded.",
      };
    }
    if (err.kind === "auth_failed" || err.kind === "invalid_config") {
      return {
        ok: false,
        reason: "configuration_error",
        retryable: false,
        message: "Lob adapter configuration or credentials were rejected.",
      };
    }
    return {
      ok: false,
      reason: "provider_rejected",
      retryable: err.retryable,
      message: err.retryable
        ? "Lob address verification service is temporarily unavailable."
        : "Lob rejected the US address verification request.",
    };
  }
  return {
    ok: false,
    reason: "provider_rejected",
    retryable: true,
    message: "Lob address verification request failed.",
  };
}

export function createLobAddressValidationAdapter(
  options: LobAddressValidationAdapterOptions,
): AddressValidationPort {
  const client: LobClient =
    "client" in options
      ? options.client
      : createLobHttpClient({
          apiKey: options.apiKey,
          fetchImpl: options.fetchImpl,
          ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
          ...(options.maxResponseBytes !== undefined
            ? { maxResponseBytes: options.maxResponseBytes }
            : {}),
          ...(options.clock !== undefined ? { clock: options.clock } : {}),
        });

  const cooldown = createRetryAfterCooldown({
    ...(options.clock !== undefined ? { clock: options.clock } : {}),
    ...(options.maxCooldownSeconds !== undefined
      ? { maxCooldownSeconds: options.maxCooldownSeconds }
      : {}),
  });

  const capabilities = LOB_STATIC_CAPABILITIES;

  return Object.freeze({
    providerKind: LOB_PROVIDER_KIND,
    capabilities,

    async validateAddress(input: AddressValidationInput): Promise<AddressValidationResult> {
      const line1 = typeof input.line1 === "string" ? input.line1.trim() : "";
      if (line1.length === 0) {
        return {
          ok: false,
          reason: "invalid_input",
          retryable: false,
          message: "Address line1 must be non-blank.",
        };
      }

      const countryCode =
        typeof input.countryCode === "string" ? input.countryCode.trim().toUpperCase() : "";
      if (!ISO_COUNTRY_PATTERN.test(countryCode)) {
        return {
          ok: false,
          reason: "invalid_input",
          retryable: false,
          message: "Country code must be a valid ISO-3166-1 alpha-2 code.",
        };
      }

      if (countryCode !== "US") {
        return {
          ok: false,
          reason: "unsupported_country",
          retryable: false,
          message: "Lob US Verification supports US addresses only.",
        };
      }

      if (cooldown.isCoolingDown()) {
        return {
          ok: false,
          reason: "rate_limited",
          retryable: true,
          message: "Lob adapter is cooling down after a rate limit response.",
        };
      }

      const line2 = trimOptional(input.line2, 256);
      const city = trimOptional(input.city, 160);
      const state = trimOptional(input.subdivision, 64);
      const zipCode = trimOptional(input.postalCode, 32);
      const recipient = trimOptional(input.recipientName, 160);

      try {
        const response = await client.verifyUsAddress({
          payload: {
            primary_line: line1,
            ...(line2 !== undefined ? { secondary_line: line2 } : {}),
            ...(city !== undefined ? { city } : {}),
            ...(state !== undefined ? { state } : {}),
            ...(zipCode !== undefined ? { zip_code: zipCode } : {}),
            ...(recipient !== undefined ? { recipient } : {}),
          },
          ...(input.signal !== undefined ? { signal: input.signal } : {}),
        });
        const normalizedResult = normalizeLobUsVerification(response, input);
        return {
          ok: true,
          deliverability: normalizedResult.deliverability,
          normalized: normalizedResult.normalized,
          ...(normalizedResult.dpvCodes !== undefined
            ? { dpvCodes: normalizedResult.dpvCodes }
            : {}),
          ...(normalizedResult.warnings !== undefined
            ? { warnings: normalizedResult.warnings }
            : {}),
        };
      } catch (err) {
        return mapAdapterFailure(err, cooldown);
      }
    },
  });
}
