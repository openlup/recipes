import { createHash } from "node:crypto";
import {
  COMPANY_IDENTITY_CONTRACT_VERSION,
  isCompleteCompanyIdentity,
} from "@openlup/core/company-identity";
import type {
  CompanyIdentityCompany,
  CompanyIdentityLookupPort,
  CompanyIdentityLookupRequest,
  CompanyIdentityLookupResponse,
  CompanyIdentitySource,
} from "@openlup/platform/company-identity/contracts";
import type {
  CompanyIdentityProvider,
  CompanyIdentityProviderResult,
} from "@openlup/platform/company-identity/server";
import type { ViesCheckVatResponse, ViesVatClient } from "./client-contract.ts";

export const VIES_PROVIDER_KIND = "vies_vat" as const;

export const VIES_SUPPORTED_COUNTRIES = Object.freeze([
  "AT",
  "BE",
  "BG",
  "CY",
  "CZ",
  "DE",
  "DK",
  "EE",
  "EL",
  "ES",
  "FI",
  "FR",
  "GR",
  "HR",
  "HU",
  "IE",
  "IT",
  "LT",
  "LU",
  "LV",
  "MT",
  "NL",
  "PL",
  "PT",
  "RO",
  "SE",
  "SI",
  "SK",
  "XI",
] as const);

const SUPPORTED_COUNTRY_SET: ReadonlySet<string> = new Set(VIES_SUPPORTED_COUNTRIES);

const SUPPORTED_IDENTIFIER_KINDS = Object.freeze(["vat", "eu_vat", "tax_id"] as const);
const SUPPORTED_KIND_SET: ReadonlySet<string> = new Set(SUPPORTED_IDENTIFIER_KINDS);

const VAT_BODY_PATTERN = /^[A-Z0-9]{2,15}$/u;

const VIES_TRANSIENT_USER_ERRORS: ReadonlySet<string> = new Set([
  "MS_UNAVAILABLE",
  "MS_MAX_CONCURRENT_REQ",
  "GLOBAL_MAX_CONCURRENT_REQ",
  "SERVICE_UNAVAILABLE",
  "TIMEOUT",
  "SERVER_BUSY",
]);

export interface ViesVatStaticCapabilities {
  readonly contractVersion: typeof COMPANY_IDENTITY_CONTRACT_VERSION;
  readonly providerKind: typeof VIES_PROVIDER_KIND;
  readonly supportedCountries: readonly string[];
  readonly supportedIdentifierKinds: readonly string[];
  readonly requiresCredentials: false;
  readonly providesVatStatus: true;
  readonly providesRegisteredAddress: true;
}

export const viesVatStaticCapabilities: Readonly<ViesVatStaticCapabilities> = Object.freeze({
  contractVersion: COMPANY_IDENTITY_CONTRACT_VERSION,
  providerKind: VIES_PROVIDER_KIND,
  supportedCountries: VIES_SUPPORTED_COUNTRIES,
  supportedIdentifierKinds: SUPPORTED_IDENTIFIER_KINDS,
  requiresCredentials: false,
  providesVatStatus: true,
  providesRegisteredAddress: true,
});

export function projectViesVatStaticCapabilities(
  capabilities: ViesVatStaticCapabilities = viesVatStaticCapabilities,
): ViesVatStaticCapabilities {
  return JSON.parse(JSON.stringify(capabilities)) as ViesVatStaticCapabilities;
}

export interface ViesVatCompanyIdentityAdapterOptions {
  /** Narrow structural VIES client (use createViesHttpClient for zero-SDK REST v1). */
  readonly client: ViesVatClient;
  /** Optional requester EU member state code (e.g. "PL") to obtain a consultation number. */
  readonly requesterMemberStateCode?: string;
  /** Optional requester VAT number (without country prefix) paired with requesterMemberStateCode. */
  readonly requesterNumber?: string;
  /** Optional clock in epoch milliseconds for deterministic observedAt timestamps. */
  readonly clock?: () => number;
}

export interface NormalizedEuVatId {
  /** Canonical ISO-3166 alpha-2 country code (e.g. "GR" for Greece). */
  readonly isoCountryCode: string;
  /** VIES member state prefix (e.g. "EL" for Greece). */
  readonly viesCountryCode: string;
  /** Normalized alphanumeric VAT body without country prefix. */
  readonly vatNumber: string;
}

export function toViesCountryCode(country: string): string {
  const upper = country.trim().toUpperCase();
  return upper === "GR" ? "EL" : upper;
}

export function normalizeEuVatIdentifier(
  country: string,
  rawIdentifier: string,
): NormalizedEuVatId | null {
  const isoCountry = country.trim().toUpperCase();
  if (!SUPPORTED_COUNTRY_SET.has(isoCountry)) {
    return null;
  }
  const viesCountry = toViesCountryCode(isoCountry);
  const compact = rawIdentifier.replace(/[\s.-]+/gu, "").toUpperCase();
  if (!compact) return null;

  let body = compact;
  if (body.startsWith(viesCountry)) {
    body = body.slice(viesCountry.length);
  } else if (body.startsWith(isoCountry)) {
    body = body.slice(isoCountry.length);
  }

  if (!VAT_BODY_PATTERN.test(body)) {
    return null;
  }

  return {
    isoCountryCode: isoCountry === "EL" ? "GR" : isoCountry,
    viesCountryCode: viesCountry,
    vatNumber: body,
  };
}

function cleanViesText(raw: string | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "---" || trimmed === "-") return null;
  return trimmed;
}

function parseViesAddress(
  rawAddress: string | undefined,
  countryCode: string,
): CompanyIdentityCompany["registeredAddress"] {
  const cleaned = cleanViesText(rawAddress);
  if (!cleaned) return null;

  const lines = cleaned
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0) return null;

  const line1 = lines[0]!;
  const tail = lines.slice(1).join(" ").trim();
  const postalMatch = /\b([A-Z0-9]{2,5}(?:-[A-Z0-9]{2,4})?)\s+(.+)$/u.exec(tail);

  if (postalMatch) {
    return {
      line1,
      postalCode: postalMatch[1]!.trim(),
      city: postalMatch[2]!.trim(),
      country: countryCode,
    };
  }

  if (lines.length >= 2) {
    return {
      line1,
      postalCode: "00000",
      city: lines[lines.length - 1]!,
      country: countryCode,
    };
  }

  return null;
}

function computeEvidenceHash(parts: readonly (string | boolean | null | undefined)[]): string {
  return createHash("sha256")
    .update([VIES_PROVIDER_KIND, ...parts.map((p) => String(p ?? ""))].join("|"))
    .digest("hex");
}

function mapViesResponse(
  request: CompanyIdentityLookupRequest,
  normalized: NormalizedEuVatId,
  data: ViesCheckVatResponse,
  observedAt: string,
): CompanyIdentityProviderResult {
  const userError = typeof data.userError === "string" ? data.userError.trim().toUpperCase() : "";

  if (userError && userError !== "VALID") {
    if (VIES_TRANSIENT_USER_ERRORS.has(userError)) {
      return {
        status: "provider_unavailable",
        company: null,
        source: {
          providerKind: VIES_PROVIDER_KIND,
          status: "provider_unavailable",
          observedAt,
          evidenceHash: null,
        },
      };
    }
    if (userError === "INVALID_INPUT" || userError === "INVALID_REQUESTER_INFO") {
      return {
        status: "invalid",
        company: null,
        source: {
          providerKind: VIES_PROVIDER_KIND,
          status: "invalid",
          observedAt,
          evidenceHash: null,
        },
      };
    }
  }

  const evidenceHash = computeEvidenceHash([
    normalized.viesCountryCode,
    normalized.vatNumber,
    Boolean(data.isValid),
    data.requestIdentifier ?? "",
  ]);

  if (data.isValid !== true) {
    return {
      status: "not_found",
      company: null,
      source: {
        providerKind: VIES_PROVIDER_KIND,
        status: "not_found",
        observedAt,
        evidenceHash,
      },
    };
  }

  const legalName = cleanViesText(data.name);
  const registeredAddress = parseViesAddress(data.address, normalized.isoCountryCode);

  const company: CompanyIdentityCompany = {
    country: normalized.isoCountryCode,
    identifierKind: request.identifierKind.trim().toLowerCase(),
    identifierValue: `${normalized.viesCountryCode}${normalized.vatNumber}`,
    legalName,
    registeredAddress,
    registryStatus: "active",
    vatStatus: "active",
  };

  const complete = isCompleteCompanyIdentity(company);
  const status = complete ? "found" : "partial";

  return {
    status,
    company,
    source: {
      providerKind: VIES_PROVIDER_KIND,
      status,
      observedAt,
      evidenceHash,
    },
  };
}

/**
 * Provider-level factory compatible with `createCompanyIdentityLookupPort`
 * from `@openlup/platform/company-identity/server`.
 */
export function createViesVatCompanyIdentityProvider(
  options: ViesVatCompanyIdentityAdapterOptions,
): CompanyIdentityProvider {
  const clock = options.clock ?? (() => Date.now());
  const requesterMemberStateCode = options.requesterMemberStateCode?.trim().toUpperCase() || undefined;
  const requesterNumber = options.requesterNumber?.replace(/[\s.-]+/gu, "").toUpperCase() || undefined;

  return {
    providerKind: VIES_PROVIDER_KIND,
    async lookup(request: CompanyIdentityLookupRequest): Promise<CompanyIdentityProviderResult> {
      const observedAt = new Date(clock()).toISOString();
      const normalized = normalizeEuVatIdentifier(request.country, request.identifierValue);
      if (!normalized) {
        return {
          status: "invalid",
          company: null,
          source: {
            providerKind: VIES_PROVIDER_KIND,
            status: "invalid",
            observedAt,
            evidenceHash: null,
          },
        };
      }

      try {
        const data = await options.client.checkVatNumber({
          countryCode: normalized.viesCountryCode,
          vatNumber: normalized.vatNumber,
          ...(requesterMemberStateCode && requesterNumber
            ? { requesterMemberStateCode, requesterNumber }
            : {}),
        });
        return mapViesResponse(request, normalized, data, observedAt);
      } catch {
        return {
          status: "provider_unavailable",
          company: null,
          source: {
            providerKind: VIES_PROVIDER_KIND,
            status: "provider_unavailable",
            observedAt,
            evidenceHash: null,
          },
        };
      }
    },
  };
}

/** The provider payload may carry explicit undefined; the published company type may not. */
function withoutUndefined(company: NonNullable<Awaited<ReturnType<CompanyIdentityProvider["lookup"]>>["company"]>): CompanyIdentityCompany {
  const { regon, vatStatus, ...rest } = company;
  return {
    ...rest,
    ...(regon !== undefined ? { regon } : {}),
    ...(vatStatus !== undefined ? { vatStatus } : {}),
  };
}

/**
 * Standalone `CompanyIdentityLookupPort` for European Commission VIES VAT REST API (v1).
 * Importing this module performs zero I/O, reads zero environment variables,
 * and registers no routes, schedules, or global state.
 */
export function createViesVatCompanyIdentityAdapter(
  options: ViesVatCompanyIdentityAdapterOptions,
): CompanyIdentityLookupPort {
  const provider = createViesVatCompanyIdentityProvider(options);

  return {
    async lookupCompanyIdentity(
      request: CompanyIdentityLookupRequest,
    ): Promise<CompanyIdentityLookupResponse> {
      const country = request.country.trim().toUpperCase();
      const kind = request.identifierKind.trim().toLowerCase();

      if (!SUPPORTED_COUNTRY_SET.has(country)) {
        return {
          contractVersion: COMPANY_IDENTITY_CONTRACT_VERSION,
          status: "unsupported_country",
          verificationLevel: "invalid",
          company: null,
          sources: [],
          warnings: ["unsupported_country"],
        };
      }

      if (!SUPPORTED_KIND_SET.has(kind)) {
        return {
          contractVersion: COMPANY_IDENTITY_CONTRACT_VERSION,
          status: "invalid",
          verificationLevel: "invalid",
          company: null,
          sources: [],
          warnings: ["unsupported_identifier_kind"],
        };
      }

      const normalized = normalizeEuVatIdentifier(country, request.identifierValue);
      if (!normalized) {
        return {
          contractVersion: COMPANY_IDENTITY_CONTRACT_VERSION,
          status: "invalid",
          verificationLevel: "invalid",
          company: null,
          sources: [],
          warnings: ["invalid_identifier"],
        };
      }

      const result = await provider.lookup(request);
      const sources: CompanyIdentitySource[] = [result.source];

      if (result.status === "found" && result.company) {
        return {
          contractVersion: COMPANY_IDENTITY_CONTRACT_VERSION,
          status: "found",
          verificationLevel: "registry_verified",
          company: withoutUndefined(result.company),
          sources,
          warnings: [],
        };
      }

      if (result.status === "partial" && result.company) {
        return {
          contractVersion: COMPANY_IDENTITY_CONTRACT_VERSION,
          status: "partial",
          verificationLevel: "provider_verified",
          company: withoutUndefined(result.company),
          sources,
          warnings: ["partial_company_identity"],
        };
      }

      if (result.status === "provider_unavailable") {
        return {
          contractVersion: COMPANY_IDENTITY_CONTRACT_VERSION,
          status: "provider_unavailable",
          verificationLevel: "invalid",
          company: null,
          sources,
          warnings: ["provider_unavailable"],
        };
      }

      if (result.status === "invalid") {
        return {
          contractVersion: COMPANY_IDENTITY_CONTRACT_VERSION,
          status: "invalid",
          verificationLevel: "invalid",
          company: null,
          sources,
          warnings: ["invalid_identifier"],
        };
      }

      return {
        contractVersion: COMPANY_IDENTITY_CONTRACT_VERSION,
        status: "not_found",
        verificationLevel: "invalid",
        company: null,
        sources,
        warnings: ["not_found"],
      };
    },
  };
}
