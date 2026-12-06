import { createHash } from "node:crypto";
import { canonicalCatalogDraftJson } from "@openlup/platform/catalog/contracts";
import type { TaxCalculationEvidenceV1, TaxScopeV1 } from "@openlup/platform/tax/contracts";

const ISO_4217_REGEX = /^[A-Z]{3}$/u;

const SUPPORTED_ISO_CURRENCIES: ReadonlySet<string> = new Set(
  typeof Intl.supportedValuesOf === "function" ? Intl.supportedValuesOf("currency") : [],
);

export function getCurrencyExponent(currency: string): number | null {
  if (!ISO_4217_REGEX.test(currency)) return null;
  if (SUPPORTED_ISO_CURRENCIES.size > 0 && !SUPPORTED_ISO_CURRENCIES.has(currency)) {
    return null;
  }
  try {
    const digits = new Intl.NumberFormat("en-US", {
      style: "currency",
      currency,
    }).resolvedOptions().maximumFractionDigits;
    return typeof digits === "number" && Number.isSafeInteger(digits) && digits >= 0 && digits <= 4
      ? digits
      : null;
  } catch {
    return null;
  }
}

function parseExactDecimalParts(major: number): {
  readonly negative: boolean;
  readonly intDigits: string;
  readonly fracDigits: string;
} {
  const negative = major < 0;
  const raw = Math.abs(major).toString().toLowerCase();
  const [mantissa, expPart] = raw.split("e");
  const shift = expPart ? Number.parseInt(expPart, 10) : 0;
  const [wholeRaw = "0", fracRaw = ""] = (mantissa ?? "0").split(".");
  const digits = `${wholeRaw}${fracRaw}`;
  const decimalPos = wholeRaw.length + shift;

  if (decimalPos <= 0) {
    return {
      negative,
      intDigits: "0",
      fracDigits: `${"0".repeat(-decimalPos)}${digits}`,
    };
  }
  if (decimalPos >= digits.length) {
    return {
      negative,
      intDigits: `${digits}${"0".repeat(decimalPos - digits.length)}`,
      fracDigits: "",
    };
  }
  return {
    negative,
    intDigits: digits.slice(0, decimalPos),
    fracDigits: digits.slice(decimalPos),
  };
}

function scaleDecimalHalfAwayFromZero(major: number, scale: number): number {
  if (typeof major !== "number" || !Number.isFinite(major)) {
    throw new Error("numeral_invalid_decimal");
  }
  if (major === 0) return 0;

  const { negative, intDigits, fracDigits } = parseExactDecimalParts(major);
  const paddedFrac = fracDigits.padEnd(scale + 1, "0");
  const baseDigits = `${intDigits}${paddedFrac.slice(0, scale)}`;
  const roundDigit = paddedFrac.charCodeAt(scale) - 48;

  let magnitude = BigInt(baseDigits);
  if (roundDigit >= 5) {
    magnitude += 1n;
  }
  const signed = negative ? -magnitude : magnitude;
  const result = Number(signed);
  if (!Number.isSafeInteger(result)) {
    throw new Error("numeral_amount_overflow");
  }
  return result === 0 ? 0 : result;
}

/**
 * Convert a Numeral fractional tax rate (e.g. `0.0825` = 8.25%) into a canonical
 * OpenLup `CatalogueMoneyV2` percentage-point rate string (e.g. `"8.25"`).
 */
export function fractionalRateToPercentString(fractionalRate: number): string {
  if (typeof fractionalRate !== "number" || !Number.isFinite(fractionalRate) || fractionalRate < 0) {
    throw new Error("numeral_invalid_rate");
  }
  const scaled = scaleDecimalHalfAwayFromZero(fractionalRate, 8);
  if (!Number.isSafeInteger(scaled) || scaled < 0) {
    throw new Error("numeral_invalid_rate");
  }
  const whole = Math.floor(scaled / 1e6);
  const frac = scaled % 1e6;
  if (frac === 0) {
    return String(whole);
  }
  const fracStr = String(frac).padStart(6, "0").replace(/0+$/u, "");
  return `${whole}.${fracStr}`;
}

/** Compute lowercase 64-hex SHA-256 over UTF-8 bytes of `canonicalCatalogDraftJson([tag, payload])`. */
export function taxTaggedDigest(tag: string, payload: unknown): string {
  return createHash("sha256")
    .update(canonicalCatalogDraftJson([tag, payload]), "utf8")
    .digest("hex");
}

export function computeResolutionDigest(
  resolution: TaxCalculationEvidenceV1["positions"]["tax"][number]["resolution"],
): string {
  return taxTaggedDigest("platform.tax.resolution.v1", resolution);
}

export function computeFiscalDigest(params: {
  readonly scope: TaxScopeV1;
  readonly destinationDigest: string;
  readonly shipFromRef: string;
  readonly policyRevision: string;
  readonly classMapRevision: string;
  readonly coverage: TaxCalculationEvidenceV1["coverage"]["vector"];
  readonly tax: TaxCalculationEvidenceV1["positions"]["tax"];
  readonly fees: TaxCalculationEvidenceV1["positions"]["fees"];
}): string {
  return taxTaggedDigest("platform.tax.fiscal.v1", {
    scope: params.scope,
    destinationDigest: params.destinationDigest,
    shipFromRef: params.shipFromRef,
    policyRevision: params.policyRevision,
    classMapRevision: params.classMapRevision,
    coverage: params.coverage,
    tax: params.tax.map(({ resolutionDigest: _rd, providerLineRef: _plr, ...row }) => row),
    fees: params.fees,
  });
}

export function computeEvidenceDigest(evidence: TaxCalculationEvidenceV1): string {
  return taxTaggedDigest("platform.tax.evidence.v1", evidence);
}

export function buildNumeralCommitReference(
  scope: TaxScopeV1,
  transactionRef: string,
): string {
  const hash = taxTaggedDigest("platform.tax.commit.v1", [scope, transactionRef]);
  return `num-${hash.slice(0, 44)}`;
}

export function buildNumeralReversalReference(
  scope: TaxScopeV1,
  reversalRef: string,
): string {
  const hash = taxTaggedDigest("platform.tax.reverse.v1", [scope, reversalRef]);
  return `num-r-${hash.slice(0, 42)}`;
}
