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
import {
  CeidgTransportError,
  type CeidgAddressRecord,
  type CeidgFirmaRecord,
  type CeidgRegistryClient,
  type MfWhiteListSubject,
  type PolishRegistryQueryKind,
} from "./client-contract.ts";

export const CEIDG_PROVIDER_KIND = "ceidg_pl" as const;

const SUPPORTED_IDENTIFIER_KINDS = Object.freeze(["nip", "vat", "tax_id", "regon"] as const);
const SUPPORTED_KIND_SET: ReadonlySet<string> = new Set(SUPPORTED_IDENTIFIER_KINDS);

const NIP_WEIGHTS = [6, 5, 7, 2, 3, 4, 5, 6, 7] as const;
const REGON_9_WEIGHTS = [8, 9, 2, 3, 4, 5, 6, 7] as const;
const REGON_14_WEIGHTS = [2, 4, 8, 5, 0, 9, 7, 3, 6, 1, 2, 4, 8] as const;

export interface CeidgStaticCapabilities {
  readonly contractVersion: typeof COMPANY_IDENTITY_CONTRACT_VERSION;
  readonly providerKind: typeof CEIDG_PROVIDER_KIND;
  readonly supportedCountries: readonly ["PL"];
  readonly supportedIdentifierKinds: readonly string[];
  readonly requiresCredentials: false;
  readonly supportsOptionalCeidgEnrichment: true;
  readonly providesVatStatus: true;
  readonly providesRegon: true;
}

export const ceidgStaticCapabilities: Readonly<CeidgStaticCapabilities> = Object.freeze({
  contractVersion: COMPANY_IDENTITY_CONTRACT_VERSION,
  providerKind: CEIDG_PROVIDER_KIND,
  supportedCountries: Object.freeze(["PL"] as const),
  supportedIdentifierKinds: SUPPORTED_IDENTIFIER_KINDS,
  requiresCredentials: false,
  supportsOptionalCeidgEnrichment: true,
  providesVatStatus: true,
  providesRegon: true,
});

export function projectCeidgStaticCapabilities(
  capabilities: CeidgStaticCapabilities = ceidgStaticCapabilities,
): CeidgStaticCapabilities {
  return JSON.parse(JSON.stringify(capabilities)) as CeidgStaticCapabilities;
}

export interface CeidgCompanyIdentityAdapterOptions {
  /** Narrow structural client (use createCeidgHttpClient for MF White List + CEIDG v2). */
  readonly client: CeidgRegistryClient;
  /** Optional clock in epoch milliseconds for deterministic query date and observedAt. */
  readonly clock?: () => number;
}

export interface NormalizedPolishIdentifier {
  readonly queryKind: PolishRegistryQueryKind;
  readonly normalizedValue: string;
}

export function isValidPolishNip(digits: string): boolean {
  if (!/^\d{10}$/u.test(digits)) return false;
  let sum = 0;
  for (let i = 0; i < 9; i += 1) {
    sum += Number(digits[i]) * NIP_WEIGHTS[i]!;
  }
  const control = sum % 11;
  return control < 10 && control === Number(digits[9]);
}

export function isValidPolishRegon(digits: string): boolean {
  if (/^\d{9}$/u.test(digits)) {
    let sum = 0;
    for (let i = 0; i < 8; i += 1) {
      sum += Number(digits[i]) * REGON_9_WEIGHTS[i]!;
    }
    return (sum % 11) % 10 === Number(digits[8]);
  }
  if (/^\d{14}$/u.test(digits)) {
    if (!isValidPolishRegon(digits.slice(0, 9))) return false;
    let sum = 0;
    for (let i = 0; i < 13; i += 1) {
      sum += Number(digits[i]) * REGON_14_WEIGHTS[i]!;
    }
    return (sum % 11) % 10 === Number(digits[13]);
  }
  return false;
}

export function normalizePolishIdentifier(
  identifierKind: string,
  rawValue: string,
): NormalizedPolishIdentifier | null {
  const kind = identifierKind.trim().toLowerCase();
  if (!SUPPORTED_KIND_SET.has(kind)) return null;

  const compact = rawValue.replace(/[\s.-]+/gu, "").toUpperCase();
  if (!compact) return null;

  if (kind === "regon") {
    if (!isValidPolishRegon(compact)) return null;
    return { queryKind: "regon", normalizedValue: compact };
  }

  const digits = compact.startsWith("PL") ? compact.slice(2) : compact;
  if (!isValidPolishNip(digits)) return null;
  return { queryKind: "nip", normalizedValue: digits };
}

function parsePolishAddressString(raw: string | null | undefined): CompanyIdentityCompany["registeredAddress"] {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const match = /^(.*?)[,\s]+(\d{2}-\d{3})\s+(.+)$/u.exec(trimmed);
  if (!match) return null;

  const line1 = match[1]!.replace(/,\s*$/u, "").trim();
  const postalCode = match[2]!.trim();
  const city = match[3]!.trim();
  if (!line1 || !postalCode || !city) return null;

  return { line1, postalCode, city, country: "PL" };
}

function formatCeidgAddress(addr: CeidgAddressRecord | null | undefined): CompanyIdentityCompany["registeredAddress"] {
  if (!addr) return null;
  const street = addr.ulica?.trim() ?? "";
  const building = addr.budynek?.trim() ?? "";
  const flat = addr.lokal?.trim() ?? "";
  const postalCode = addr.kod?.trim() ?? "";
  const city = addr.miasto?.trim() ?? "";
  const country = addr.kraj?.trim().toUpperCase() || "PL";

  const buildingPart = building && flat ? `${building}/${flat}` : building;
  const line1 = [street, buildingPart].filter((p) => p.length > 0).join(" ").trim();
  if (!line1 || !postalCode || !city) return null;

  return { line1, postalCode, city, country };
}

function mapVatStatus(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const normalized = raw.trim().toLowerCase();
  if (normalized === "czynny") return "active";
  if (normalized === "zwolniony") return "exempt";
  if (normalized === "niezarejestrowany") return "not_registered";
  return normalized || null;
}

function computeEvidenceHash(parts: readonly (string | null | undefined)[]): string {
  return createHash("sha256")
    .update([CEIDG_PROVIDER_KIND, ...parts.map((p) => p ?? "")].join("|"))
    .digest("hex");
}

function buildCompanyFromMfSubject(
  request: CompanyIdentityLookupRequest,
  normalized: NormalizedPolishIdentifier,
  subject: MfWhiteListSubject,
): CompanyIdentityCompany {
  const address =
    parsePolishAddressString(subject.residenceAddress) ??
    parsePolishAddressString(subject.workingAddress);
  const vatStatus = mapVatStatus(subject.statusVat);
  return {
    country: "PL",
    identifierKind: request.identifierKind.trim().toLowerCase(),
    identifierValue: normalized.normalizedValue,
    legalName: subject.name?.trim() || null,
    registeredAddress: address,
    registryStatus: vatStatus === "active" || vatStatus === "exempt" ? "active" : vatStatus,
    regon: subject.regon?.trim() || null,
    vatStatus,
  };
}

function mergeCeidgRecord(
  request: CompanyIdentityLookupRequest,
  normalized: NormalizedPolishIdentifier,
  existing: CompanyIdentityCompany | null,
  firma: CeidgFirmaRecord,
): CompanyIdentityCompany {
  const ceidgAddress =
    formatCeidgAddress(firma.adresDzialalnosci) ??
    formatCeidgAddress(firma.adresKorespondencyjny);
  const ceidgName = firma.nazwa?.trim() || null;
  const ceidgStatus = firma.status?.trim().toLowerCase() || null;

  return {
    country: "PL",
    identifierKind: request.identifierKind.trim().toLowerCase(),
    identifierValue: normalized.normalizedValue,
    legalName: existing?.legalName ?? ceidgName,
    registeredAddress: existing?.registeredAddress ?? ceidgAddress,
    registryStatus: existing?.registryStatus ?? ceidgStatus,
    regon: existing?.regon ?? firma.wlasciciel?.regon?.trim() ?? null,
    vatStatus: existing?.vatStatus ?? null,
  };
}

/**
 * Provider-level factory compatible with `createCompanyIdentityLookupPort`
 * from `@openlup/platform/company-identity/server`.
 */
export function createCeidgCompanyIdentityProvider(
  options: CeidgCompanyIdentityAdapterOptions,
): CompanyIdentityProvider {
  const clock = options.clock ?? (() => Date.now());

  return {
    providerKind: CEIDG_PROVIDER_KIND,
    async lookup(request: CompanyIdentityLookupRequest): Promise<CompanyIdentityProviderResult> {
      const nowMs = clock();
      const observedAt = new Date(nowMs).toISOString();
      const dateYmd = observedAt.slice(0, 10);

      if (request.country.trim().toUpperCase() !== "PL") {
        return {
          status: "invalid",
          company: null,
          source: {
            providerKind: CEIDG_PROVIDER_KIND,
            status: "invalid",
            observedAt,
            evidenceHash: null,
          },
        };
      }

      const normalized = normalizePolishIdentifier(request.identifierKind, request.identifierValue);
      if (!normalized) {
        return {
          status: "invalid",
          company: null,
          source: {
            providerKind: CEIDG_PROVIDER_KIND,
            status: "invalid",
            observedAt,
            evidenceHash: null,
          },
        };
      }

      let company: CompanyIdentityCompany | null = null;
      let mfRequestId: string | null = null;
      let mfUnavailable = false;

      try {
        const mfRes = await options.client.lookupMfWhiteList(
          normalized.queryKind,
          normalized.normalizedValue,
          dateYmd,
        );
        mfRequestId = mfRes.result?.requestId ?? null;
        if (mfRes.result?.subject) {
          company = buildCompanyFromMfSubject(request, normalized, mfRes.result.subject);
        }
      } catch (error) {
        if (!(error instanceof CeidgTransportError && error.kind === "not_found")) {
          mfUnavailable = true;
        }
      }

      let ceidgRecordId: string | null = null;
      let ceidgUnavailable = false;

      if (options.client.hasCeidgToken && (!company || !isCompleteCompanyIdentity(company))) {
        try {
          const ceidgRes = await options.client.lookupCeidgV2(
            normalized.queryKind,
            normalized.normalizedValue,
          );
          const first = Array.isArray(ceidgRes.firma) ? ceidgRes.firma[0] : undefined;
          if (first) {
            ceidgRecordId = first.id ?? null;
            company = mergeCeidgRecord(request, normalized, company, first);
          }
        } catch (error) {
          if (!(error instanceof CeidgTransportError && error.kind === "not_found")) {
            ceidgUnavailable = true;
          }
        }
      }

      if (company) {
        const status = isCompleteCompanyIdentity(company) ? "found" : "partial";
        return {
          status,
          company,
          source: {
            providerKind: CEIDG_PROVIDER_KIND,
            status,
            observedAt,
            evidenceHash: computeEvidenceHash([
              normalized.queryKind,
              normalized.normalizedValue,
              dateYmd,
              mfRequestId,
              ceidgRecordId,
              status,
            ]),
          },
        };
      }

      if (mfUnavailable || ceidgUnavailable) {
        return {
          status: "provider_unavailable",
          company: null,
          source: {
            providerKind: CEIDG_PROVIDER_KIND,
            status: "provider_unavailable",
            observedAt,
            evidenceHash: null,
          },
        };
      }

      return {
        status: "not_found",
        company: null,
        source: {
          providerKind: CEIDG_PROVIDER_KIND,
          status: "not_found",
          observedAt,
          evidenceHash: computeEvidenceHash([
            normalized.queryKind,
            normalized.normalizedValue,
            dateYmd,
            mfRequestId,
            "not_found",
          ]),
        },
      };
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
 * Standalone `CompanyIdentityLookupPort` for Poland MF VAT White List + CEIDG v2.
 * Importing this module performs zero I/O, reads zero environment variables,
 * and registers no routes, schedules, or global state.
 */
export function createCeidgCompanyIdentityAdapter(
  options: CeidgCompanyIdentityAdapterOptions,
): CompanyIdentityLookupPort {
  const provider = createCeidgCompanyIdentityProvider(options);

  return {
    async lookupCompanyIdentity(
      request: CompanyIdentityLookupRequest,
    ): Promise<CompanyIdentityLookupResponse> {
      const country = request.country.trim().toUpperCase();
      if (country !== "PL") {
        return {
          contractVersion: COMPANY_IDENTITY_CONTRACT_VERSION,
          status: "unsupported_country",
          verificationLevel: "invalid",
          company: null,
          sources: [],
          warnings: ["unsupported_country"],
        };
      }

      const normalized = normalizePolishIdentifier(request.identifierKind, request.identifierValue);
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
