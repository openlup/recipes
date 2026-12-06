import { createHash } from "node:crypto";
import {
  CatalogueMoneyV2Error,
  calculateCatalogueMoneyV2,
  planCatalogueMoneyV2,
  type CatalogueMoneyV2Tax,
} from "@openlup/core/pricing";
import {
  reconcileTaxCoverage,
  verifyTaxQuoteRequest,
  verifyTaxQuoteResult,
} from "@openlup/platform/tax";
import {
  TAX_CALCULATION_CONTRACT_VERSION,
  taxCloseInputV1Schema,
  taxCommitRequestV1Schema,
  taxReverseRequestV1Schema,
  type TaxCalculationEvidenceV1,
  type TaxCalculationPortV1,
  type TaxCalculationRefV1,
  type TaxCapabilitiesV1,
  type TaxCloseReasonV1,
  type TaxCloseResultV1,
  type TaxCommitRequestV1,
  type TaxCommitResultV1,
  type TaxCoverageInputV1,
  type TaxFiscalValidityResultV1,
  type TaxQuoteRequestV1,
  type TaxQuoteResultV1,
  type TaxRefusal,
  type TaxReverseRequestV1,
  type TaxReverseResultV1,
  type TaxScopeV1,
} from "@openlup/platform/tax/contracts";
import {
  NumeralTransportError,
  type NumeralCalculationRequest,
  type NumeralCalculationResponse,
  type NumeralClient,
  type NumeralJurisdictionTax,
  type NumeralLineItemInput,
  type NumeralTransactionResponse,
  type NumeralUsAddress,
} from "./client-contract.js";
import {
  buildNumeralCommitReference,
  buildNumeralReversalReference,
  computeEvidenceDigest,
  computeFiscalDigest,
  computeResolutionDigest,
  fractionalRateToPercentString,
  getCurrencyExponent,
  taxTaggedDigest,
} from "./digests.js";

export const NUMERAL_ADAPTER_NAME = "numeral" as const;
export const NUMERAL_ADAPTER_VERSION = "1" as const;
export const DEFAULT_NUMERAL_CALCULATION_LIFETIME_MS = 86_400_000;

const MAX_RETAINED_RECORDS = 2048;
const US_STATE_REGEX = /^[A-Z]{2}$/u;
const US_ZIP_REGEX = /^\d{5}(?:-\d{4})?$/u;

export interface NumeralStaticTaxCapabilities {
  readonly adapter: typeof NUMERAL_ADAPTER_NAME;
  readonly adapterVersion: typeof NUMERAL_ADAPTER_VERSION;
  readonly markets: readonly string[];
  readonly currencies: readonly string[];
  readonly bases: readonly ["exclusive"];
  readonly sourcing: readonly ("destination" | "ship_from")[];
  readonly evidence: Readonly<{ lines: boolean; delivery: boolean; fees: boolean }>;
  readonly registrations: "effective_intervals";
  readonly validity: "probe_by_recalculation";
  readonly calculationLifetimeMs: number;
  readonly posting: "provider";
  readonly reversals: readonly ("full" | "lines")[];
  readonly recovery: readonly ("commit" | "reverse")[];
}

export const numeralStaticTaxCapabilities: Readonly<NumeralStaticTaxCapabilities> = Object.freeze({
  adapter: NUMERAL_ADAPTER_NAME,
  adapterVersion: NUMERAL_ADAPTER_VERSION,
  markets: Object.freeze([]),
  currencies: Object.freeze([]),
  bases: Object.freeze(["exclusive"] as const),
  sourcing: Object.freeze(["destination", "ship_from"] as const),
  evidence: Object.freeze({ lines: true, delivery: true, fees: true }),
  registrations: "effective_intervals",
  validity: "probe_by_recalculation",
  calculationLifetimeMs: DEFAULT_NUMERAL_CALCULATION_LIFETIME_MS,
  posting: "provider",
  reversals: Object.freeze(["full", "lines"] as const),
  recovery: Object.freeze(["commit", "reverse"] as const),
});

export function projectNumeralTaxStaticCapabilities(): NumeralStaticTaxCapabilities {
  return JSON.parse(JSON.stringify(numeralStaticTaxCapabilities)) as NumeralStaticTaxCapabilities;
}

export interface NumeralJurisdictionBinding {
  readonly jurisdiction: string;
  readonly level: string;
  readonly taxKind: string;
  readonly sourcing: "destination" | "ship_from";
  readonly state: string;
  readonly postalCodePrefix?: string;
  readonly taxType?: string;
}

export interface NumeralRegistrationRecord {
  readonly jurisdiction: string;
  readonly taxKind: string;
  readonly state: "active" | "inactive";
  readonly effective: Readonly<{ from: string; until?: string }>;
  readonly evidenceRef: string;
}

export interface NumeralFeeBinding {
  readonly jurisdiction: string;
  readonly taxKind: string;
  readonly feeKey: string;
  readonly feeKind: string;
  readonly refundRule: Readonly<{ ref: string; revision: string }>;
  readonly taxType: string;
}

export interface NumeralMarketPack {
  readonly markets: readonly string[];
  readonly currencies: readonly string[];
  readonly taxCodes: Readonly<Record<string, string>>;
  readonly shipFromOrigins: Readonly<Record<string, NumeralUsAddress>>;
  readonly jurisdictions: readonly NumeralJurisdictionBinding[];
  readonly registrations: readonly NumeralRegistrationRecord[];
  readonly feeBindings?: readonly NumeralFeeBinding[];
}

export interface CreateNumeralTaxAdapterOptions {
  readonly client: NumeralClient;
  readonly scope: TaxScopeV1;
  readonly marketPack: NumeralMarketPack;
  readonly clock: () => string;
  readonly calculationLifetimeMs?: number;
  readonly hasCommitReservation?: (request: TaxCommitRequestV1) => boolean;
}

type FinalQuote = Extract<TaxQuoteResultV1, { kind: "final" }>;
type ProviderTax = Extract<CatalogueMoneyV2Tax, { kind: "provider" }>;
type ProviderComponent = ProviderTax["components"][number];
type ProviderComponentState = ProviderComponent["states"][number];
type CoverageCell = TaxCoverageInputV1["required"][number];
type CoverageObservation = TaxCoverageInputV1["observations"][number];

interface StoredQuote {
  readonly request: TaxQuoteRequestV1;
  readonly result: FinalQuote;
  readonly posting: "required" | "skip";
  readonly calculationId?: string;
  readonly shipFrom: NumeralUsAddress;
  readonly shipTo: NumeralUsAddress;
  readonly customerRef: string;
  readonly finalLines: readonly NumeralLineItemInput[];
  readonly originalPositionRefs: readonly string[];
  readonly positionTaxCodes: ReadonlyMap<string, string>;
}

interface StoredCommit {
  readonly bindingDigest: string;
  readonly result: Extract<TaxCommitResultV1, { kind: "committed" }>;
  readonly providerRef: string;
  readonly quote: StoredQuote;
  readonly payableMinor: number;
  refundedMinor: number;
}

interface StoredReversal {
  readonly bindingDigest: string;
  readonly result: Extract<TaxReverseResultV1, { kind: "reversed" }>;
}

function boundedSet<K, V>(map: Map<K, V>, key: K, value: V, maxEntries: number): void {
  if (map.has(key)) {
    map.delete(key);
  } else if (map.size >= maxEntries) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

function refuse(
  code: TaxRefusal["code"],
  field: string,
  remedy: string,
  extra?: Readonly<{ jurisdiction?: string; taxKind?: string }>,
): TaxRefusal {
  return {
    kind: "refused",
    code,
    field,
    remedy,
    ...(extra?.jurisdiction ? { jurisdiction: extra.jurisdiction } : {}),
    ...(extra?.taxKind ? { taxKind: extra.taxKind } : {}),
  };
}

function sameScope(a: TaxScopeV1, b: TaxScopeV1): boolean {
  return (
    a.adapter === b.adapter
    && a.adapterVersion === b.adapterVersion
    && a.accountRef === b.accountRef
    && a.mode === b.mode
  );
}

function includesInstant(interval: Readonly<{ from: string; until?: string }>, instantIso: string): boolean {
  return interval.from <= instantIso && (interval.until === undefined || instantIso < interval.until);
}

function toCanonicalUtcInstant(value: string): string {
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) {
    throw new Error("numeral_invalid_clock_instant");
  }
  return new Date(ms).toISOString();
}

function pointEffectiveInterval(taxDateIso: string): Readonly<{ from: string; until: string }> {
  const ms = Date.parse(taxDateIso);
  return {
    from: new Date(ms).toISOString(),
    until: new Date(ms + 1).toISOString(),
  };
}

function buildOpaqueCustomerRef(destinationSnapshotRef: string): string {
  const hash = createHash("sha256").update(destinationSnapshotRef, "utf8").digest("hex");
  return `ol-cust-${hash.slice(0, 24)}`;
}

function cellIdentityKey(cell: CoverageCell): string {
  return JSON.stringify([
    cell.target.kind,
    cell.target.key,
    cell.target.kind === "fee" ? (cell.target.deliveryKey ?? "") : "",
    cell.jurisdiction,
    cell.level,
    cell.taxKind,
    cell.sourcing,
  ]);
}

function validateUsDestinationAddress(
  address: TaxQuoteRequestV1["input"]["destination"]["address"],
): { ok: true; address: NumeralUsAddress } | { ok: false; refusal: TaxRefusal } {
  if (address.countryCode.toUpperCase() !== "US") {
    return {
      ok: false,
      refusal: refuse(
        "tax_scope_mismatch",
        "/input/destination/address/countryCode",
        "Numeral US Sales Tax adapter supports US destination addresses only.",
      ),
    };
  }
  const state = (address.subdivisionCode ?? "").trim().toUpperCase();
  if (!US_STATE_REGEX.test(state)) {
    return {
      ok: false,
      refusal: refuse(
        "tax_invalid_input",
        "/input/destination/address/subdivisionCode",
        "Provide a valid 2-letter US state subdivisionCode for Numeral sales tax calculation.",
      ),
    };
  }
  const postalCode = address.postalCode.trim();
  if (!US_ZIP_REGEX.test(postalCode)) {
    return {
      ok: false,
      refusal: refuse(
        "tax_invalid_input",
        "/input/destination/address/postalCode",
        "Provide a valid 5-digit US ZIP or ZIP+4 postalCode for Numeral sales tax calculation.",
      ),
    };
  }
  if (!address.line1.trim() || !address.city.trim()) {
    return {
      ok: false,
      refusal: refuse(
        "tax_invalid_input",
        "/input/destination/address",
        "Provide non-empty US street line1 and city.",
      ),
    };
  }
  return {
    ok: true,
    address: {
      line1: address.line1.trim(),
      ...(address.line2?.trim() ? { line2: address.line2.trim() } : {}),
      city: address.city.trim(),
      state,
      postal_code: postalCode,
      country: "US",
    },
  };
}

function detailMatchesBinding(detail: NumeralJurisdictionTax, binding: NumeralJurisdictionBinding): boolean {
  if (detail.country.toUpperCase() !== "US") return false;
  if ((detail.state ?? "").toUpperCase() !== binding.state.toUpperCase()) return false;
  if (detail.level.toLowerCase() !== binding.level.toLowerCase()) return false;
  if (binding.postalCodePrefix && !(detail.postal_code ?? "").startsWith(binding.postalCodePrefix)) {
    return false;
  }
  if (binding.taxType && detail.tax_type.toLowerCase() !== binding.taxType.toLowerCase()) {
    return false;
  }
  return true;
}

function detailMatchesFeeBinding(detail: NumeralJurisdictionTax, binding: NumeralFeeBinding): boolean {
  return detail.tax_type.toLowerCase() === binding.taxType.toLowerCase();
}

function isMissingTaxClassField(field: string): boolean {
  return /^\/input\/(?:lines|delivery|required)\/\d+\/(?:target\/)?taxClass$/u.test(field);
}

/**
 * Create a zero-SDK Numeral US Sales Tax REST v1 `TaxCalculationPortV1` adapter.
 * Enforces US state + ZIP nexus validation at 0 I/O, exclusive sales tax calculations
 * (`POST /v1/tax/calculations`), idempotent transaction commit, partial line refunds,
 * and full void.
 */
export function createNumeralTaxAdapter(options: CreateNumeralTaxAdapterOptions): TaxCalculationPortV1 {
  const calculationLifetimeMs = options.calculationLifetimeMs ?? DEFAULT_NUMERAL_CALCULATION_LIFETIME_MS;
  if (!Number.isSafeInteger(calculationLifetimeMs) || calculationLifetimeMs <= 0) {
    throw new Error("numeral_invalid_calculation_lifetime_ms");
  }
  if (options.scope.adapter !== NUMERAL_ADAPTER_NAME || options.scope.adapterVersion !== NUMERAL_ADAPTER_VERSION) {
    throw new Error("numeral_invalid_scope_adapter");
  }

  const expectedEnv = options.scope.mode === "live" ? "production" : "sandbox";
  if (options.client.environment !== expectedEnv) {
    throw new Error("numeral_scope_environment_mismatch");
  }

  const markets = [...options.marketPack.markets];
  const currencies = [...options.marketPack.currencies];
  const feeBindings = options.marketPack.feeBindings ?? [];

  const quotesByRef = new Map<string, StoredQuote>();
  const closedByRef = new Map<string, { readonly ref: TaxCalculationRefV1; readonly key: string }>();
  const commitsByTxRef = new Map<string, StoredCommit>();
  const commitsByProviderRef = new Map<string, StoredCommit>();
  const reversalsByRef = new Map<string, StoredReversal>();

  const capabilities: TaxCapabilitiesV1 = Object.freeze({
    scope: Object.freeze({ ...options.scope }),
    markets: Object.freeze([...markets]),
    currencies: Object.freeze([...currencies]),
    bases: Object.freeze(["exclusive"] as const),
    sourcing: Object.freeze(["destination", "ship_from"] as const),
    evidence: Object.freeze({ lines: true, delivery: true, fees: true }),
    registrations: "effective_intervals",
    validity: "probe_by_recalculation",
    calculationLifetimeMs,
    posting: "provider",
    reversals: Object.freeze(["full", "lines"] as const),
    recovery: Object.freeze(["commit", "reverse"] as const),
  });

  function findRegistration(jurisdiction: string, taxKind: string, taxDate: string) {
    return options.marketPack.registrations.find(
      (reg) =>
        reg.jurisdiction === jurisdiction
        && reg.taxKind === taxKind
        && includesInstant(reg.effective, taxDate),
    );
  }

  function findFeeBinding(jurisdiction: string, taxKind: string): NumeralFeeBinding | undefined {
    return feeBindings.find((b) => b.jurisdiction === jurisdiction && b.taxKind === taxKind);
  }

  function findJurisdictionBinding(cell: CoverageCell): NumeralJurisdictionBinding | undefined {
    return options.marketPack.jurisdictions.find(
      (b) =>
        b.jurisdiction === cell.jurisdiction
        && b.level === cell.level
        && b.taxKind === cell.taxKind
        && b.sourcing === cell.sourcing,
    );
  }

  return {
    contractVersion: TAX_CALCULATION_CONTRACT_VERSION,

    capabilities(): TaxCapabilitiesV1 {
      return capabilities;
    },

    async quote(request: TaxQuoteRequestV1): Promise<TaxQuoteResultV1> {
      // 1. Validate canonical request before any I/O.
      const requestError = verifyTaxQuoteRequest(request);
      if (requestError) {
        if (requestError.code === "tax_invalid_input" && isMissingTaxClassField(requestError.field)) {
          return refuse(
            "tax_class_missing",
            requestError.field,
            "Assign a configured taxClass to every line, delivery bucket, and fee cell.",
          );
        }
        return requestError;
      }

      const { input } = request;

      // 2. Scope, market, currency, exclusive basis, and US address checks (0 I/O).
      if (!sameScope(input.scope, options.scope)) {
        return refuse("tax_scope_mismatch", "/input/scope", "Match the configured Numeral tax scope.");
      }
      if (!markets.includes(input.market)) {
        return refuse("tax_scope_mismatch", "/input/market", "Use a market configured on this Numeral tax adapter.");
      }
      const exponent = getCurrencyExponent(input.currency);
      if (!currencies.includes(input.currency) || exponent === null) {
        return refuse(
          "tax_scope_mismatch",
          "/input/currency",
          "Use an ISO-4217 currency configured on this Numeral tax adapter.",
        );
      }
      if (input.money.amountBasis !== "exclusive") {
        return refuse(
          "tax_scope_mismatch",
          "/input/money/amountBasis",
          "Use exclusive amountBasis for Numeral US sales tax calculation.",
        );
      }

      const validatedAddress = validateUsDestinationAddress(input.destination.address);
      if (!validatedAddress.ok) {
        return validatedAddress.refusal;
      }
      const shipTo = validatedAddress.address;

      // 3. Tax class -> Numeral tax_code validation (0 I/O).
      const lineByKey = new Map(input.lines.map((line) => [line.lineKey, line]));
      for (let i = 0; i < input.lines.length; i += 1) {
        const line = input.lines[i]!;
        if (!Object.hasOwn(options.marketPack.taxCodes, line.taxClass)) {
          return refuse(
            "tax_class_missing",
            `/input/lines/${i}/taxClass`,
            "Map every merchandise taxClass to a Numeral tax_code in marketPack.taxCodes.",
          );
        }
      }
      const deliveryByKey = new Map(input.delivery.map((d) => [d.bucketKey, d]));
      for (let i = 0; i < input.delivery.length; i += 1) {
        const del = input.delivery[i]!;
        if (!Object.hasOwn(options.marketPack.taxCodes, del.taxClass)) {
          return refuse(
            "tax_class_missing",
            `/input/delivery/${i}/taxClass`,
            "Map every delivery taxClass to a Numeral tax_code in marketPack.taxCodes.",
          );
        }
      }
      for (let i = 0; i < input.required.length; i += 1) {
        const cell = input.required[i]!;
        if (cell.target.kind === "fee" && !Object.hasOwn(options.marketPack.taxCodes, cell.target.taxClass)) {
          return refuse(
            "tax_class_missing",
            `/input/required/${i}/target/taxClass`,
            "Map every fee taxClass in marketPack.taxCodes.",
          );
        }
      }

      // 4. Ship-from origin & jurisdiction/fee binding checks (0 I/O).
      const shipFrom = Object.hasOwn(options.marketPack.shipFromOrigins, input.shipFromRef)
        ? options.marketPack.shipFromOrigins[input.shipFromRef]
        : undefined;
      if (!shipFrom) {
        return refuse(
          "tax_rule_missing",
          "/input/shipFromRef",
          "Configure the shipFromRef US origin address in marketPack.shipFromOrigins.",
        );
      }
      for (let i = 0; i < input.required.length; i += 1) {
        const cell = input.required[i]!;
        if (cell.target.kind === "fee") {
          if (!findFeeBinding(cell.jurisdiction, cell.taxKind)) {
            return refuse(
              "tax_rule_missing",
              `/input/required/${i}`,
              "Configure an explicit feeBinding for every required fee cell.",
              { jurisdiction: cell.jurisdiction, taxKind: cell.taxKind },
            );
          }
        } else if (!findJurisdictionBinding(cell)) {
          return refuse(
            "tax_rule_missing",
            `/input/required/${i}`,
            "Configure a US jurisdiction nexus binding for every required tax cell.",
            { jurisdiction: cell.jurisdiction, taxKind: cell.taxKind },
          );
        }
      }

      // 5. Plan CatalogueMoneyV2 discount sequences (0 I/O).
      let plan;
      try {
        plan = planCatalogueMoneyV2(input.money);
      } catch (error) {
        if (error instanceof CatalogueMoneyV2Error) {
          return refuse(
            error.code === "money_amount_out_of_range" ? "tax_amount_out_of_range" : "tax_invalid_input",
            `/input/money/${error.field.replace(/\[(\d+)\]/gu, ".$1").replaceAll(".", "/")}`,
            error.remedy,
          );
        }
        throw error;
      }

      // 6. Inspect coverage declarations & nexus registrations (0 I/O short-circuit).
      const declByCoord = new Map<string, TaxQuoteRequestV1["input"]["coverage"]["declarations"][number]>();
      for (const decl of input.coverage.declarations) {
        if (includesInstant(decl.effective, input.taxDate)) {
          declByCoord.set(`${decl.jurisdiction}\0${decl.taxKind}`, decl);
        }
      }

      let hasAnyRegisteredCell = false;
      let hasPreflightCoverageConflict = false;
      for (const cell of input.required) {
        const decl = declByCoord.get(`${cell.jurisdiction}\0${cell.taxKind}`);
        const reg = findRegistration(cell.jurisdiction, cell.taxKind, input.taxDate);
        if (!decl) {
          hasPreflightCoverageConflict = true;
        } else if (decl.status === "registered") {
          if (reg?.state === "active") {
            hasAnyRegisteredCell = true;
          } else {
            hasPreflightCoverageConflict = true;
          }
        } else if (decl.status === "not_registered_acknowledged") {
          if (!reg || reg.state !== "inactive") {
            hasPreflightCoverageConflict = true;
          }
        }
      }

      const customerRef = buildOpaqueCustomerRef(input.destination.snapshotRef);

      const distinctSequences = [
        ...new Set(
          plan.components.flatMap((c) =>
            c.allocations.filter((a) => a.basisReductionMinor > 0).map((a) => a.sequence),
          ),
        ),
      ].sort((a, b) => a - b);
      const sequences = [0, ...distinctSequences];

      const componentKeys = plan.components.map((c) => ({
        planComp: c,
        ref: c.ref,
        lineRef: c.ref.kind === "merchandise" ? `ol-m-${c.ref.lineKey}` : `ol-d-${c.ref.bucketKey}`,
        preDiscountMinor: c.preDiscountMinor,
      }));

      const amountAtSequence = (comp: (typeof componentKeys)[number], seq: number): number => {
        if (seq === 0) return comp.preDiscountMinor;
        let current = comp.preDiscountMinor;
        for (const alloc of comp.planComp.allocations) {
          if (alloc.sequence <= seq && alloc.basisReductionMinor > 0) {
            current = alloc.afterMinor;
          }
        }
        return current;
      };

      const buildStageLines = (seq: number): NumeralLineItemInput[] => {
        const resultLines: NumeralLineItemInput[] = [];
        for (const comp of componentKeys) {
          const stageNetMinor = amountAtSequence(comp, seq);
          if (comp.ref.kind === "merchandise") {
            const lineMeta = lineByKey.get(comp.ref.lineKey)!;
            resultLines.push({
              reference_id: comp.lineRef,
              quantity: 1,
              amount: stageNetMinor,
              tax_code: options.marketPack.taxCodes[lineMeta.taxClass]!,
              item_code: lineMeta.sku,
              tax_included: false,
            });
          } else {
            const delMeta = deliveryByKey.get(comp.ref.bucketKey)!;
            resultLines.push({
              reference_id: comp.lineRef,
              quantity: 1,
              amount: stageNetMinor,
              tax_code: options.marketPack.taxCodes[delMeta.taxClass]!,
              item_code: `delivery:${delMeta.bucketKey}`,
              tax_included: false,
            });
          }
        }
        return resultLines;
      };

      // 7. Short-circuit preflight coverage refusal or pure out-of-scope at 0 HTTP calls.
      if (!hasAnyRegisteredCell || hasPreflightCoverageConflict) {
        const preObservations: CoverageObservation[] = input.required.map((cell) => {
          const decl = declByCoord.get(`${cell.jurisdiction}\0${cell.taxKind}`);
          const reg = findRegistration(cell.jurisdiction, cell.taxKind, input.taxDate);
          return {
            cell,
            ...(reg ? { registration: { state: reg.state, effective: reg.effective, evidenceRef: reg.evidenceRef } } : {}),
            ...(decl?.status === "not_registered_acknowledged"
              ? {
                  treatment: {
                    kind: "not_applicable" as const,
                    reason: "not_registered",
                    ruleRef: `numeral:not_reg:${cell.jurisdiction}:${cell.taxKind}`,
                  },
                }
              : {}),
            assessedMinor: 0,
          };
        });
        const preCoverage = reconcileTaxCoverage({
          scope: input.scope,
          taxDate: input.taxDate,
          coverage: input.coverage,
          required: input.required,
          observations: preObservations,
        });
        if (preCoverage.kind === "refused") {
          return {
            kind: "refused",
            code: preCoverage.code,
            field: preCoverage.field,
            remedy: preCoverage.remedy,
            ...(preCoverage.jurisdiction ? { jurisdiction: preCoverage.jurisdiction } : {}),
            ...(preCoverage.taxKind ? { taxKind: preCoverage.taxKind } : {}),
            coverage: { vector: preCoverage.vector, digest: preCoverage.digest },
          };
        }
        if (preCoverage.kind === "unavailable") {
          return {
            kind: "unavailable",
            code: preCoverage.code,
            effect: preCoverage.effect,
            coverage: { vector: preCoverage.vector, digest: preCoverage.digest },
          };
        }
        if (preCoverage.posting === "skip") {
          const emptyComponents: ProviderComponent[] = componentKeys.map((c) => {
            const compStates: ProviderComponentState[] = [
              { afterSequence: 0, amountMinor: c.preDiscountMinor, taxPositions: [] },
              ...c.planComp.allocations
                .filter((a) => a.basisReductionMinor > 0)
                .map((a) => ({ afterSequence: a.sequence, amountMinor: a.afterMinor, taxPositions: [] })),
            ];
            return { ref: c.ref, states: compStates };
          });
          const totalNet = componentKeys.reduce((sum, c) => sum + c.planComp.effectiveMinor, 0);
          const money = calculateCatalogueMoneyV2(
            { ...input.money, fees: [] },
            {
              kind: "provider",
              payableMinor: totalNet,
              components: emptyComponents,
            },
          );
          const calculatedAt = toCanonicalUtcInstant(options.clock());
          const expiresAt = new Date(Date.parse(calculatedAt) + calculationLifetimeMs).toISOString();
          const fiscalDigest = computeFiscalDigest({
            scope: input.scope,
            destinationDigest: input.destination.digest,
            shipFromRef: input.shipFromRef,
            policyRevision: input.policyRevision,
            classMapRevision: input.classMapRevision,
            coverage: preCoverage.vector,
            tax: [],
            fees: [],
          });
          const calcRef = `numeral-oos-${taxTaggedDigest("numeral.calc.v1", [request.key, request.inputDigest, fiscalDigest]).slice(0, 24)}`;
          const providerLines = input.lines.map((line) => ({
            lineKey: line.lineKey,
            providerLineRef: `ol-m-${line.lineKey}`,
          }));
          const evidence: TaxCalculationEvidenceV1 = {
            requestKey: request.key,
            scope: input.scope,
            calculationRef: calcRef,
            status: input.purpose,
            calculatedAt,
            expiresAt,
            taxDate: input.taxDate,
            destinationDigest: input.destination.digest,
            shipFromRef: input.shipFromRef,
            inputDigest: request.inputDigest,
            policyRevision: input.policyRevision,
            classMapRevision: input.classMapRevision,
            coverage: { vector: preCoverage.vector, digest: preCoverage.digest },
            fiscalDigest,
            providerLines,
            positions: { tax: [], fees: [] },
          };
          const evidenceDigest = computeEvidenceDigest(evidence);
          const success = {
            kind: input.purpose,
            money,
            evidence,
            evidenceDigest,
          } as TaxQuoteResultV1;
          const verifiedErr = verifyTaxQuoteResult(request, success);
          if (verifiedErr) return verifiedErr;
          if (success.kind === "final") {
            boundedSet(
              quotesByRef,
              calcRef,
              {
                request,
                result: success,
                posting: "skip",
                shipFrom,
                shipTo,
                customerRef,
                finalLines: buildStageLines(sequences[sequences.length - 1]!),
                originalPositionRefs: [],
                positionTaxCodes: new Map(),
              },
              MAX_RETAINED_RECORDS,
            );
          }
          return success;
        }
      }

      // 8. Execute POST /v1/tax/calculations against Numeral (one per discount sequence).
      const stageResponses: {
        readonly sequence: number;
        readonly lines: readonly NumeralLineItemInput[];
        readonly response: NumeralCalculationResponse;
      }[] = [];

      for (const seq of sequences) {
        const stageLines = buildStageLines(seq);
        const payload: NumeralCalculationRequest = {
          reference_id: `${request.key}:seq:${seq}`,
          currency: input.currency,
          tax_date: input.taxDate.slice(0, 10),
          customer_reference: customerRef,
          ship_from: shipFrom,
          ship_to: shipTo,
          line_items: stageLines,
        };
        let response: NumeralCalculationResponse;
        try {
          response = await options.client.calculateTax(payload);
        } catch (error) {
          if (error instanceof NumeralTransportError && (error.status === 400 || error.status === 422)) {
            return refuse(
              "tax_invalid_input",
              "/input/destination",
              "Numeral rejected the calculation request as invalid.",
            );
          }
          return {
            kind: "unavailable",
            code: "tax_adapter_unavailable",
            effect: "none",
          };
        }

        if (response.currency !== input.currency) {
          return refuse(
            "tax_breakdown_incomplete",
            "/input/currency",
            "Numeral response currency did not match requested currency.",
          );
        }
        const sentLineByRef = new Map(stageLines.map((l) => [l.reference_id, l]));
        const seenResponseLines = new Set<string>();
        for (const respLine of response.line_items) {
          if (respLine.tax_included === true) {
            return refuse(
              "tax_scope_mismatch",
              "/input/money/amountBasis",
              "Numeral returned tax_included=true for an exclusive tax request.",
            );
          }
          const sentLine = sentLineByRef.get(respLine.reference_id);
          if (!sentLine || seenResponseLines.has(respLine.reference_id)) {
            return refuse(
              "tax_breakdown_incomplete",
              "/input/lines",
              "Numeral response lines did not match sent lines 1:1.",
            );
          }
          if (
            !Number.isSafeInteger(respLine.amount)
            || !Number.isSafeInteger(respLine.tax_amount)
            || respLine.amount !== sentLine.amount
          ) {
            return refuse(
              "tax_breakdown_incomplete",
              "/input/lines",
              "Numeral response line amount did not echo sent minor units.",
            );
          }
          for (const j of respLine.jurisdictions) {
            if (!Number.isFinite(j.rate) || j.rate < 0 || !Number.isSafeInteger(j.tax_amount)) {
              return refuse(
                "tax_breakdown_incomplete",
                "/input/lines",
                "Numeral jurisdiction detail contained invalid rate or tax_amount.",
              );
            }
          }
          seenResponseLines.add(respLine.reference_id);
        }
        if (seenResponseLines.size !== sentLineByRef.size) {
          return refuse(
            "tax_breakdown_incomplete",
            "/input/lines",
            "Numeral response omitted one or more requested lines.",
          );
        }

        stageResponses.push({ sequence: seq, lines: stageLines, response });
      }

      // 9. Project final stage response into coverage observations, money positions, fees, and evidence.
      const finalStage = stageResponses[stageResponses.length - 1]!;
      const finalRespLineByRef = new Map(finalStage.response.line_items.map((l) => [l.reference_id, l]));
      const effectiveInterval = pointEffectiveInterval(input.taxDate);

      const observations: CoverageObservation[] = [];
      const feeFinalEntries: {
        readonly cell: CoverageCell;
        readonly binding: NumeralFeeBinding;
        readonly amountMinor: number;
        readonly detail: NumeralJurisdictionTax;
      }[] = [];
      const taxCellBindings = new Map<
        string,
        { readonly cell: CoverageCell; readonly binding: NumeralJurisdictionBinding }
      >();
      const attributedFinalDetails = new Set<NumeralJurisdictionTax>();

      for (const cell of input.required) {
        const reg = findRegistration(cell.jurisdiction, cell.taxKind, input.taxDate);
        const decl = declByCoord.get(`${cell.jurisdiction}\0${cell.taxKind}`);
        const registration = reg
          ? { state: reg.state, effective: reg.effective, evidenceRef: reg.evidenceRef }
          : undefined;

        if (cell.target.kind === "fee") {
          const feeBinding = findFeeBinding(cell.jurisdiction, cell.taxKind)!;
          const targetLineRef =
            cell.target.deliveryKey !== undefined ? `ol-d-${cell.target.deliveryKey}` : null;
          const candidateLines = targetLineRef
            ? [finalRespLineByRef.get(targetLineRef)].filter(
                (l): l is NonNullable<typeof l> => Boolean(l),
              )
            : finalStage.response.line_items;
          const matchedFeeDetails: NumeralJurisdictionTax[] = [];
          for (const respLine of candidateLines) {
            for (const detail of respLine.jurisdictions) {
              if (detailMatchesFeeBinding(detail, feeBinding)) {
                matchedFeeDetails.push(detail);
                attributedFinalDetails.add(detail);
              }
            }
          }
          const feeMinor = matchedFeeDetails.reduce((sum, d) => sum + d.tax_amount, 0);
          if (decl?.status === "not_registered_acknowledged") {
            observations.push({
              cell,
              ...(registration ? { registration } : {}),
              treatment: {
                kind: "not_applicable",
                reason: "not_registered",
                ruleRef: `numeral:not_reg:${cell.jurisdiction}:${cell.taxKind}`,
              },
              assessedMinor: feeMinor,
            });
          } else if (feeMinor > 0 && matchedFeeDetails.length > 0) {
            observations.push({
              cell,
              ...(registration ? { registration } : {}),
              treatment: {
                kind: "taxable",
                reason: "fee_assessed",
                ruleRef: `numeral:fee:${feeBinding.feeKey}`,
              },
              assessedMinor: feeMinor,
            });
            feeFinalEntries.push({
              cell,
              binding: feeBinding,
              amountMinor: feeMinor,
              detail: matchedFeeDetails[0]!,
            });
          } else {
            observations.push({
              cell,
              ...(registration ? { registration } : {}),
              treatment: {
                kind: "not_applicable",
                reason: "fee_not_applicable",
                ruleRef: `numeral:fee:${feeBinding.feeKey}`,
              },
              assessedMinor: 0,
            });
          }
          continue;
        }

        const binding = findJurisdictionBinding(cell)!;
        taxCellBindings.set(cellIdentityKey(cell), { cell, binding });
        const lineRef =
          cell.target.kind === "line" ? `ol-m-${cell.target.key}` : `ol-d-${cell.target.key}`;
        const respLine = finalRespLineByRef.get(lineRef);
        const matchingDetails = (respLine?.jurisdictions ?? []).filter(
          (d) =>
            detailMatchesBinding(d, binding)
            && !feeBindings.some((fb) => detailMatchesFeeBinding(d, fb)),
        );
        for (const d of matchingDetails) {
          attributedFinalDetails.add(d);
        }

        const assessedMinor = matchingDetails.reduce((sum, d) => sum + d.tax_amount, 0);
        const exemptMinor = matchingDetails.reduce((sum, d) => sum + (d.exempt_amount ?? 0), 0);
        const nonTaxableMinor = matchingDetails.reduce((sum, d) => sum + (d.non_taxable_amount ?? 0), 0);

        if (decl?.status === "not_registered_acknowledged") {
          observations.push({
            cell,
            ...(registration ? { registration } : {}),
            treatment: {
              kind: "not_applicable",
              reason: "not_registered",
              ruleRef: `numeral:not_reg:${cell.jurisdiction}:${cell.taxKind}`,
            },
            assessedMinor,
          });
        } else if (matchingDetails.length === 0) {
          observations.push({
            cell,
            ...(registration ? { registration } : {}),
          });
        } else if (assessedMinor === 0 && (exemptMinor > 0 || nonTaxableMinor > 0)) {
          const ruleId = matchingDetails[0]?.rule_id ?? "0";
          observations.push({
            cell,
            ...(registration ? { registration } : {}),
            treatment: {
              kind: "exempt",
              reason: "exempt_product_or_entity",
              ruleRef: `numeral:exempt:${cell.jurisdiction}:${ruleId}`,
            },
            assessedMinor: 0,
          });
        } else {
          const ruleId = matchingDetails[0]?.rule_id ?? "0";
          observations.push({
            cell,
            ...(registration ? { registration } : {}),
            treatment: {
              kind: "taxable",
              reason: "taxable",
              ruleRef: `numeral:rule:${cell.jurisdiction}:${cell.taxKind}:${ruleId}`,
            },
            assessedMinor,
          });
        }
      }

      // Fail closed on unmapped non-zero Numeral jurisdiction taxes.
      for (const respLine of finalStage.response.line_items) {
        for (const detail of respLine.jurisdictions) {
          if (!attributedFinalDetails.has(detail) && detail.tax_amount !== 0) {
            return refuse(
              "tax_breakdown_incomplete",
              "/input/required",
              "Numeral returned a non-zero tax jurisdiction not mapped by marketPack.jurisdictions or feeBindings.",
            );
          }
        }
      }

      const coverage = reconcileTaxCoverage({
        scope: input.scope,
        taxDate: input.taxDate,
        coverage: input.coverage,
        required: input.required,
        observations,
      });
      if (coverage.kind === "refused") {
        return {
          kind: "refused",
          code: coverage.code,
          field: coverage.field,
          remedy: coverage.remedy,
          ...(coverage.jurisdiction ? { jurisdiction: coverage.jurisdiction } : {}),
          ...(coverage.taxKind ? { taxKind: coverage.taxKind } : {}),
          coverage: { vector: coverage.vector, digest: coverage.digest },
        };
      }
      if (coverage.kind === "unavailable") {
        return {
          kind: "unavailable",
          code: coverage.code,
          effect: coverage.effect,
          coverage: { vector: coverage.vector, digest: coverage.digest },
        };
      }

      const coverageRowByCellKey = new Map(
        coverage.vector.map((row) => [cellIdentityKey(row.cell), row]),
      );

      const evidenceTaxRows: TaxCalculationEvidenceV1["positions"]["tax"][number][] = [];
      const seenPositionRefs = new Set<string>();
      const positionTaxCodes = new Map<string, string>();
      const stageBySequence = new Map(stageResponses.map((s) => [s.sequence, s]));
      let finalTaxTotal = 0;

      const providerComponents: ProviderComponent[] = [];
      for (const comp of componentKeys) {
        const componentSeqs = [
          { afterSequence: 0, amountMinor: comp.preDiscountMinor },
          ...comp.planComp.allocations
            .filter((a) => a.basisReductionMinor > 0)
            .map((a) => ({ afterSequence: a.sequence, amountMinor: a.afterMinor })),
        ];
        const finalCompSeq = componentSeqs[componentSeqs.length - 1]!.afterSequence;
        const compStates: ProviderComponentState[] = [];

        for (const stateSpec of componentSeqs) {
          const isFinalForComp = stateSpec.afterSequence === finalCompSeq;
          const stage = stageBySequence.get(stateSpec.afterSequence)!;
          const respLine = stage.response.line_items.find((l) => l.reference_id === comp.lineRef);
          const taxPositions: ProviderComponentState["taxPositions"][number][] = [];

          for (const cell of input.required) {
            if (cell.target.kind === "fee") continue;
            const matchesComp =
              (comp.ref.kind === "merchandise"
                && cell.target.kind === "line"
                && cell.target.key === comp.ref.lineKey)
              || (comp.ref.kind === "delivery"
                && cell.target.kind === "delivery"
                && cell.target.key === comp.ref.bucketKey);
            if (!matchesComp) continue;

            const covRow = coverageRowByCellKey.get(cellIdentityKey(cell));
            if (!covRow || covRow.decision !== "in_scope_taxed") continue;

            const bindingInfo = taxCellBindings.get(cellIdentityKey(cell))!;
            const matchingDetails = (respLine?.jurisdictions ?? []).filter(
              (d) =>
                detailMatchesBinding(d, bindingInfo.binding)
                && !feeBindings.some((fb) => detailMatchesFeeBinding(d, fb)),
            );

            const taxMinor = matchingDetails.reduce((sum, d) => sum + d.tax_amount, 0);
            let rateDecimal: string;
            try {
              const distinctRates = new Set(matchingDetails.map((d) => fractionalRateToPercentString(d.rate)));
              if (distinctRates.size > 1) {
                return refuse(
                  "tax_breakdown_incomplete",
                  "/input/required",
                  "Multiple distinct tax rates matched one jurisdiction cell.",
                );
              }
              rateDecimal = matchingDetails[0] ? fractionalRateToPercentString(matchingDetails[0].rate) : "0";
            } catch {
              return refuse("tax_breakdown_incomplete", "/input/lines", "Invalid tax rate in Numeral response.");
            }
            const positionRef = `${comp.lineRef}:${cell.jurisdiction}:${cell.level}:${cell.taxKind}`;

            taxPositions.push({
              positionRef,
              jurisdictionRef: cell.jurisdiction,
              rateDecimal,
              taxableMinor: stateSpec.amountMinor,
              taxMinor,
            });

            if (isFinalForComp) {
              finalTaxTotal += taxMinor;
              if (!seenPositionRefs.has(positionRef)) {
                seenPositionRefs.add(positionRef);
                const assignmentRef =
                  comp.ref.kind === "merchandise"
                    ? lineByKey.get(comp.ref.lineKey)!.assignmentRef
                    : deliveryByKey.get(comp.ref.bucketKey)!.assignmentRef;
                const taxCode =
                  comp.ref.kind === "merchandise"
                    ? options.marketPack.taxCodes[lineByKey.get(comp.ref.lineKey)!.taxClass]!
                    : options.marketPack.taxCodes[deliveryByKey.get(comp.ref.bucketKey)!.taxClass]!;
                const originalPosRef = comp.ref.kind === "merchandise" ? comp.lineRef : positionRef;
                positionTaxCodes.set(originalPosRef, taxCode);
                positionTaxCodes.set(positionRef, taxCode);

                const resolution = {
                  assignmentRef,
                  policyRevision: input.policyRevision,
                  sourceRef: `numeral:${finalStage.response.id}:${comp.lineRef}`,
                  effective: effectiveInterval,
                };
                const ruleRef =
                  covRow.treatment?.ruleRef ?? `numeral:rule:${cell.jurisdiction}:${cell.taxKind}:0`;
                evidenceTaxRows.push({
                  positionRef,
                  cell,
                  ratePercent: rateDecimal,
                  taxabilityReason: covRow.treatment?.reason ?? "taxable",
                  ruleRef,
                  resolution,
                  resolutionDigest: computeResolutionDigest(resolution),
                  ...(comp.ref.kind === "merchandise" ? { providerLineRef: comp.lineRef } : {}),
                });
              }
            }
          }

          compStates.push({
            afterSequence: stateSpec.afterSequence,
            amountMinor: stateSpec.amountMinor,
            taxPositions,
          });
        }

        providerComponents.push({
          ref: comp.ref,
          states: compStates,
        });
      }

      // Build in-scope fee entries.
      const providerFees: { readonly feeKey: string; readonly amountMinor: number }[] = [];
      const evidenceFees: TaxCalculationEvidenceV1["positions"]["fees"][number][] = [];
      let totalFeeMinor = 0;
      for (const entry of feeFinalEntries) {
        const covRow = coverageRowByCellKey.get(cellIdentityKey(entry.cell));
        if (!covRow || covRow.decision !== "in_scope_taxed") continue;
        const target = entry.cell.target;
        if (target.kind !== "fee") continue;
        const scope =
          target.deliveryKey !== undefined
            ? ({ kind: "delivery" as const, key: target.deliveryKey } as const)
            : ({ kind: "order" as const } as const);
        providerFees.push({
          feeKey: entry.binding.feeKey,
          amountMinor: entry.amountMinor,
        });
        totalFeeMinor += entry.amountMinor;
        evidenceFees.push({
          feeKey: entry.binding.feeKey,
          jurisdiction: entry.binding.jurisdiction,
          feeKind: entry.binding.feeKind,
          scope,
          refundRule: { ...entry.binding.refundRule },
          ...(entry.detail.id ? { providerPositionRef: `numeral-fee-${entry.detail.id}` } : {}),
        });
      }

      if (finalTaxTotal + totalFeeMinor !== finalStage.response.total_tax_amount) {
        return refuse(
          "tax_breakdown_incomplete",
          "/input/required",
          "Attributed tax and fee total did not reconcile with Numeral total_tax_amount.",
        );
      }

      const finalNetTotal = componentKeys.reduce((sum, c) => sum + c.planComp.effectiveMinor, 0);
      const payableMinor = finalNetTotal + finalTaxTotal + totalFeeMinor;

      let money;
      try {
        money = calculateCatalogueMoneyV2(
          { ...input.money, fees: providerFees },
          {
            kind: "provider",
            payableMinor,
            components: providerComponents,
          },
        );
      } catch (error) {
        if (error instanceof CatalogueMoneyV2Error) {
          return refuse(
            error.code === "money_amount_out_of_range" ? "tax_amount_out_of_range" : "tax_breakdown_incomplete",
            `/input/money/${error.field.replace(/\[(\d+)\]/gu, ".$1").replaceAll(".", "/")}`,
            error.remedy,
          );
        }
        throw error;
      }

      const calculatedAt = toCanonicalUtcInstant(options.clock());
      const expiresAt = new Date(Date.parse(calculatedAt) + calculationLifetimeMs).toISOString();
      const fiscalDigest = computeFiscalDigest({
        scope: input.scope,
        destinationDigest: input.destination.digest,
        shipFromRef: input.shipFromRef,
        policyRevision: input.policyRevision,
        classMapRevision: input.classMapRevision,
        coverage: coverage.vector,
        tax: evidenceTaxRows,
        fees: evidenceFees,
      });
      const calcRef = `numeral-${finalStage.response.id}-${taxTaggedDigest("numeral.calc.v1", [request.key, request.inputDigest, fiscalDigest]).slice(0, 16)}`;

      const providerLines = input.lines.map((line) => ({
        lineKey: line.lineKey,
        providerLineRef: `ol-m-${line.lineKey}`,
      }));

      const evidence: TaxCalculationEvidenceV1 = {
        requestKey: request.key,
        scope: input.scope,
        calculationRef: calcRef,
        status: input.purpose,
        calculatedAt,
        expiresAt,
        taxDate: input.taxDate,
        destinationDigest: input.destination.digest,
        shipFromRef: input.shipFromRef,
        inputDigest: request.inputDigest,
        policyRevision: input.policyRevision,
        classMapRevision: input.classMapRevision,
        coverage: { vector: coverage.vector, digest: coverage.digest },
        fiscalDigest,
        providerLines,
        positions: {
          tax: evidenceTaxRows,
          fees: evidenceFees,
        },
      };
      const evidenceDigest = computeEvidenceDigest(evidence);
      const quoteSuccess = {
        kind: input.purpose,
        money,
        evidence,
        evidenceDigest,
      } as TaxQuoteResultV1;

      const verifyErr = verifyTaxQuoteResult(request, quoteSuccess);
      if (verifyErr) {
        return verifyErr;
      }

      if (quoteSuccess.kind === "final") {
        const uniqueOriginalPositionRefs = [
          ...new Set(evidenceTaxRows.map((row) => row.providerLineRef ?? row.positionRef)),
        ];
        boundedSet(
          quotesByRef,
          calcRef,
          {
            request,
            result: quoteSuccess,
            posting: coverage.posting,
            calculationId: finalStage.response.id,
            shipFrom,
            shipTo,
            customerRef,
            finalLines: finalStage.lines,
            originalPositionRefs: uniqueOriginalPositionRefs,
            positionTaxCodes,
          },
          MAX_RETAINED_RECORDS,
        );
      }

      return quoteSuccess;
    },

    async readFiscalValidity(): Promise<TaxFiscalValidityResultV1> {
      return {
        kind: "unavailable",
        code: "tax_fiscal_validity_unavailable",
        effect: "none",
      };
    },

    async closeCalculation(
      ref: TaxCalculationRefV1,
      reason: TaxCloseReasonV1,
      key: string,
    ): Promise<TaxCloseResultV1> {
      const parsed = taxCloseInputV1Schema.safeParse({ ref, reason, key });
      if (!parsed.success) {
        return refuse(parsed.error.code, parsed.error.field, parsed.error.message);
      }
      const { ref: validRef, key: validKey } = parsed.data;
      if (!sameScope(validRef.scope, options.scope)) {
        return refuse("tax_scope_mismatch", "/ref/scope", "Match the configured Numeral tax scope.");
      }

      const existing = closedByRef.get(validRef.ref);
      if (existing) {
        if (existing.key === validKey && existing.ref.evidenceDigest === validRef.evidenceDigest) {
          return { kind: "closed", ref: { ...existing.ref }, key: existing.key };
        }
        return refuse(
          "tax_reference_conflict",
          "/key",
          "Reuse the original close key and evidence digest for an already-closed calculation.",
        );
      }
      const storedQuote = quotesByRef.get(validRef.ref);
      if (storedQuote && storedQuote.result.evidenceDigest !== validRef.evidenceDigest) {
        return refuse(
          "tax_reference_conflict",
          "/ref/evidenceDigest",
          "Supply the exact evidenceDigest returned for this calculationRef.",
        );
      }
      const record = {
        ref: { scope: { ...validRef.scope }, ref: validRef.ref, evidenceDigest: validRef.evidenceDigest },
        key: validKey,
      };
      boundedSet(closedByRef, validRef.ref, record, MAX_RETAINED_RECORDS);
      return { kind: "closed", ref: { ...record.ref }, key: validKey };
    },

    async commit(rawRequest: TaxCommitRequestV1): Promise<TaxCommitResultV1> {
      const parsed = taxCommitRequestV1Schema.safeParse(rawRequest);
      if (!parsed.success) {
        return refuse(parsed.error.code, parsed.error.field, parsed.error.message);
      }
      const request = parsed.data;

      if (!sameScope(request.calculationRef.scope, options.scope)) {
        return refuse("tax_scope_mismatch", "/calculationRef/scope", "Match the configured Numeral tax scope.");
      }

      const bindingDigest = taxTaggedDigest("numeral.commit.binding.v1", {
        calculationRef: request.calculationRef,
        transactionRef: request.transactionRef,
        postedAt: request.postedAt,
        capturedAt: request.capturedAt,
        captureEvidenceRef: request.captureEvidenceRef,
      });

      const existing = commitsByTxRef.get(request.transactionRef);
      if (existing) {
        if (existing.bindingDigest === bindingDigest) {
          return JSON.parse(JSON.stringify(existing.result)) as Extract<TaxCommitResultV1, { kind: "committed" }>;
        }
        return refuse(
          "tax_reference_conflict",
          "/transactionRef",
          "Do not reuse a transactionRef with different calculation or capture evidence.",
        );
      }

      if (options.hasCommitReservation && !options.hasCommitReservation(request)) {
        return refuse(
          "tax_calculation_unusable",
          "/captureEvidenceRef",
          "Reserve a verified payment capture before committing a tax transaction.",
        );
      }

      if (closedByRef.has(request.calculationRef.ref)) {
        return refuse(
          "tax_calculation_closed",
          "/calculationRef/ref",
          "Create a fresh quote instead of committing a locally closed calculation.",
        );
      }

      const stored = quotesByRef.get(request.calculationRef.ref);
      if (!stored || stored.result.evidenceDigest !== request.calculationRef.evidenceDigest) {
        return refuse(
          "tax_calculation_unusable",
          "/calculationRef",
          "Commit only a verified final quote produced by this adapter.",
        );
      }
      if (stored.posting === "skip") {
        return refuse(
          "tax_calculation_unusable",
          "/calculationRef",
          "Do not commit an out-of-scope calculation whose coverage posting is skip.",
        );
      }
      if (request.postedAt >= stored.result.evidence.expiresAt) {
        return refuse(
          "tax_calculation_expired",
          "/postedAt",
          "Recalculate a fresh quote before committing after calculation expiry.",
        );
      }

      const commitRef = buildNumeralCommitReference(options.scope, request.transactionRef);
      const expectedTaxAndFeesMinor = stored.result.money.taxTotal + stored.result.money.feeTotal;

      let response: NumeralTransactionResponse | null = null;
      if (request.intent === "recover") {
        try {
          response = await options.client.getTransaction(commitRef);
        } catch {
          return {
            kind: "unavailable",
            code: "tax_adapter_unavailable",
            effect: "unknown",
          };
        }
      }

      if (!response) {
        try {
          response = await options.client.commitTransaction({
            reference_id: commitRef,
            ...(stored.calculationId ? { calculation_id: stored.calculationId } : {}),
            currency: stored.request.input.currency,
            tax_date: stored.result.evidence.taxDate.slice(0, 10),
            customer_reference: stored.customerRef,
            ship_from: stored.shipFrom,
            ship_to: stored.shipTo,
            line_items: stored.finalLines,
          });
        } catch (error) {
          const effect = error instanceof NumeralTransportError ? error.effect : "unknown";
          return {
            kind: "unavailable",
            code: "tax_adapter_unavailable",
            effect,
          };
        }
      }

      if (
        response.reference_id !== commitRef
        || response.status !== "committed"
        || response.currency !== stored.request.input.currency
        || response.subtotal_amount !== stored.result.money.netTotal
        || response.total_tax_amount !== expectedTaxAndFeesMinor
      ) {
        return {
          kind: "unavailable",
          code: "tax_adapter_unavailable",
          effect: "unknown",
        };
      }

      const postedPositions = stored.originalPositionRefs.map((originalPositionRef, index) => ({
        originalPositionRef,
        postedPositionRef: `${response.reference_id}:line:${index + 1}`,
      }));

      const committed: Extract<TaxCommitResultV1, { kind: "committed" }> = {
        kind: "committed",
        providerTransactionRef: response.reference_id,
        positions: postedPositions,
      };

      const record: StoredCommit = {
        bindingDigest,
        result: committed,
        providerRef: response.reference_id,
        quote: stored,
        payableMinor: stored.result.money.payableMinor,
        refundedMinor: 0,
      };
      boundedSet(commitsByTxRef, request.transactionRef, record, MAX_RETAINED_RECORDS);
      boundedSet(commitsByProviderRef, response.reference_id, record, MAX_RETAINED_RECORDS);

      return JSON.parse(JSON.stringify(committed)) as Extract<TaxCommitResultV1, { kind: "committed" }>;
    },

    async reverse(rawRequest: TaxReverseRequestV1): Promise<TaxReverseResultV1> {
      const parsed = taxReverseRequestV1Schema.safeParse(rawRequest);
      if (!parsed.success) {
        return refuse(parsed.error.code, parsed.error.field, parsed.error.message);
      }
      const request = parsed.data;

      if (!sameScope(request.scope, options.scope)) {
        return refuse("tax_scope_mismatch", "/scope", "Match the configured Numeral tax scope.");
      }
      if (request.mode === "amount") {
        return refuse(
          "tax_operation_unsupported",
          "/mode",
          "Use full or lines reversal mode with this Numeral tax adapter.",
        );
      }

      const bindingDigest = taxTaggedDigest("numeral.reverse.binding.v1", {
        scope: request.scope,
        originalRef: request.originalRef,
        reversalRef: request.reversalRef,
        refundEvidenceRef: request.refundEvidenceRef,
        currency: request.currency,
        fromMinor: request.fromMinor,
        toMinor: request.toMinor,
        mode: request.mode,
        positions: request.positions,
        ...(request.feeEvidenceRef ? { feeEvidenceRef: request.feeEvidenceRef } : {}),
      });

      const existingReversal = reversalsByRef.get(request.reversalRef);
      if (existingReversal) {
        if (existingReversal.bindingDigest === bindingDigest) {
          return JSON.parse(JSON.stringify(existingReversal.result)) as Extract<
            TaxReverseResultV1,
            { kind: "reversed" }
          >;
        }
        return refuse(
          "tax_reference_conflict",
          "/reversalRef",
          "Do not reuse a reversalRef with different refund evidence or deltas.",
        );
      }

      const committed = commitsByProviderRef.get(request.originalRef);
      if (!committed) {
        return refuse(
          "tax_reversal_unsubstantiated",
          "/originalRef",
          "Reverse only a committed Numeral transaction reference.",
        );
      }
      if (request.currency !== committed.quote.request.input.currency) {
        return refuse("tax_scope_mismatch", "/currency", "Match the original committed transaction currency.");
      }
      if (
        request.fromMinor < 0
        || request.toMinor <= request.fromMinor
        || request.toMinor > committed.payableMinor
        || request.fromMinor !== committed.refundedMinor
      ) {
        return refuse(
          "tax_reversal_unsubstantiated",
          "/toMinor",
          "Reversal cumulative range must advance contiguously within the remaining committed balance.",
        );
      }
      if (request.mode === "full" && request.toMinor !== committed.payableMinor) {
        return refuse(
          "tax_reversal_unsubstantiated",
          "/toMinor",
          "Full reversal mode requires toMinor to equal the committed payableMinor.",
        );
      }

      const knownPositions = new Set(committed.quote.originalPositionRefs);
      for (let i = 0; i < request.positions.length; i += 1) {
        const pos = request.positions[i]!;
        if (!knownPositions.has(pos.originalPositionRef)) {
          return refuse(
            "tax_reversal_unsubstantiated",
            `/positions/${i}/originalPositionRef`,
            "Reverse only position references committed on the original transaction.",
          );
        }
      }

      const expectedDeltaTotal = request.fromMinor - request.toMinor;
      const totalNetDeltaMinor = request.positions.reduce((sum, p) => sum + p.netDeltaMinor, 0);
      const totalTaxDeltaMinor = request.positions.reduce((sum, p) => sum + p.taxDeltaMinor, 0);
      const totalFeeDeltaMinor = request.positions.reduce((sum, p) => sum + p.feeDeltaMinor, 0);
      const totalTaxAndFeeDeltaMinor = totalTaxDeltaMinor + totalFeeDeltaMinor;
      if (totalNetDeltaMinor + totalTaxAndFeeDeltaMinor !== expectedDeltaTotal) {
        return refuse(
          "tax_reversal_unsubstantiated",
          "/positions",
          "Sum of position deltas must equal fromMinor - toMinor.",
        );
      }

      let providerReversalRef: string;
      if (request.mode === "full" && request.fromMinor === 0 && request.toMinor === committed.payableMinor) {
        let alreadyVoided = false;
        if (request.intent === "recover") {
          try {
            const existingDoc = await options.client.getTransaction(committed.providerRef);
            if (existingDoc && existingDoc.status === "voided") {
              alreadyVoided = true;
            }
          } catch {
            return {
              kind: "unavailable",
              code: "tax_adapter_unavailable",
              effect: "unknown",
            };
          }
        }
        if (alreadyVoided) {
          providerReversalRef = `void:${committed.providerRef}`;
        } else {
          try {
            const voided = await options.client.voidTransaction(committed.providerRef, "order_voided");
            if (voided.reference_id !== committed.providerRef || voided.status !== "voided") {
              return {
                kind: "unavailable",
                code: "tax_adapter_unavailable",
                effect: "unknown",
              };
            }
            providerReversalRef = `void:${voided.reference_id}`;
          } catch (error) {
            const effect = error instanceof NumeralTransportError ? error.effect : "unknown";
            return {
              kind: "unavailable",
              code: "tax_adapter_unavailable",
              effect,
            };
          }
        }
      } else {
        const reversalRef = buildNumeralReversalReference(options.scope, request.reversalRef);
        let returned: NumeralTransactionResponse | null = null;
        if (request.intent === "recover") {
          try {
            returned = await options.client.getTransaction(reversalRef);
          } catch {
            return {
              kind: "unavailable",
              code: "tax_adapter_unavailable",
              effect: "unknown",
            };
          }
        }
        if (!returned) {
          const returnLines: NumeralLineItemInput[] = request.positions.map((pos, idx) => ({
            reference_id: `ol-ret-${idx + 1}`,
            quantity: 1,
            amount: pos.netDeltaMinor,
            tax_code: committed.quote.positionTaxCodes.get(pos.originalPositionRef) ?? "GENERAL",
            tax_included: false,
          }));
          try {
            returned = await options.client.refundTransaction(committed.providerRef, {
              reference_id: reversalRef,
              currency: request.currency,
              refund_date: toCanonicalUtcInstant(options.clock()).slice(0, 10),
              line_items: returnLines,
              ...(totalTaxAndFeeDeltaMinor !== 0 ? { tax_amount_override: totalTaxAndFeeDeltaMinor } : {}),
            });
          } catch (error) {
            const effect = error instanceof NumeralTransportError ? error.effect : "unknown";
            return {
              kind: "unavailable",
              code: "tax_adapter_unavailable",
              effect,
            };
          }
        }

        if (
          returned.reference_id !== reversalRef
          || returned.status !== "committed"
          || returned.currency !== request.currency
          || returned.subtotal_amount !== totalNetDeltaMinor
          || returned.total_tax_amount !== totalTaxAndFeeDeltaMinor
        ) {
          return {
            kind: "unavailable",
            code: "tax_adapter_unavailable",
            effect: "unknown",
          };
        }
        providerReversalRef = returned.reference_id;
      }

      committed.refundedMinor = request.toMinor;
      const reversed: Extract<TaxReverseResultV1, { kind: "reversed" }> = {
        kind: "reversed",
        providerReversalRef,
        positions: request.positions.map((p) => ({ ...p })),
      };
      boundedSet(
        reversalsByRef,
        request.reversalRef,
        { bindingDigest, result: reversed },
        MAX_RETAINED_RECORDS,
      );
      return JSON.parse(JSON.stringify(reversed)) as Extract<TaxReverseResultV1, { kind: "reversed" }>;
    },
  };
}
