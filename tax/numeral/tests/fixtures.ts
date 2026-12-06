import { makeTaxQuoteRequest } from "@openlup/platform/tax";
import type {
  TaxCoverageV1,
  TaxQuoteInputV1,
  TaxQuoteRequestV1,
  TaxScopeV1,
} from "@openlup/platform/tax/contracts";
import type {
  NumeralCalculationResponse,
  NumeralJurisdictionTax,
  NumeralMarketPack,
  NumeralUsAddress,
} from "../server/index.js";

export const NUMERAL_NOW_ISO = "2030-06-15T12:00:00.000Z";
export const NUMERAL_LATER_ISO = "2030-06-15T13:00:00.000Z";
export const NUMERAL_EXPIRED_ISO = "2030-06-17T12:00:00.000Z";

export const NUMERAL_SCOPE: TaxScopeV1 = Object.freeze({
  adapter: "numeral",
  adapterVersion: "1",
  accountRef: "numeral-acct-us-001",
  mode: "test",
});

export const NUMERAL_FOREIGN_SCOPE: TaxScopeV1 = Object.freeze({
  adapter: "numeral",
  adapterVersion: "1",
  accountRef: "numeral-acct-other-999",
  mode: "test",
});

export const NUMERAL_SENSITIVE_CANARIES = Object.freeze({
  apiKey: ["num", "live", "canary", "secret", "0001"].join("_"),
  customerStreet: "1600 Numeral Canary Way",
  customerPostal: "80202",
});

export const NUMERAL_SHIP_FROM_US: NumeralUsAddress = Object.freeze({
  line1: "500 Warehouse Blvd",
  city: "Denver",
  state: "CO",
  postal_code: "80201",
  country: "US",
});

export function buildNumeralMarketPack(overrides: Partial<NumeralMarketPack> = {}): NumeralMarketPack {
  return {
    markets: ["US"],
    currencies: ["USD"],
    taxCodes: {
      standard: "GENERAL_TANGIBLE",
      exempt_food: "GROCERY_EXEMPT",
      shipping: "SHIPPING_STANDARD",
      rdf_fee: "RETAIL_DELIVERY_FEE",
    },
    shipFromOrigins: {
      "wh-us-co": NUMERAL_SHIP_FROM_US,
    },
    jurisdictions: [
      {
        jurisdiction: "US-CO",
        level: "state",
        taxKind: "sales_tax",
        sourcing: "destination",
        state: "CO",
        taxType: "sales_tax",
      },
      {
        jurisdiction: "US-OR",
        level: "state",
        taxKind: "sales_tax",
        sourcing: "destination",
        state: "OR",
        taxType: "sales_tax",
      },
      {
        jurisdiction: "US-CA",
        level: "state",
        taxKind: "sales_tax",
        sourcing: "destination",
        state: "CA",
        taxType: "sales_tax",
      },
    ],
    registrations: [
      {
        jurisdiction: "US-CO",
        taxKind: "sales_tax",
        state: "active",
        effective: { from: "2029-01-01T00:00:00.000Z" },
        evidenceRef: "reg-us-co-sales",
      },
      {
        jurisdiction: "US-CO",
        taxKind: "retail_delivery_fee",
        state: "active",
        effective: { from: "2029-01-01T00:00:00.000Z" },
        evidenceRef: "reg-us-co-rdf",
      },
      {
        jurisdiction: "US-OR",
        taxKind: "sales_tax",
        state: "inactive",
        effective: { from: "2029-01-01T00:00:00.000Z" },
        evidenceRef: "reg-us-or-inactive",
      },
      {
        jurisdiction: "US-CA",
        taxKind: "sales_tax",
        state: "inactive",
        effective: { from: "2029-01-01T00:00:00.000Z" },
        evidenceRef: "reg-us-ca-inactive",
      },
    ],
    feeBindings: [
      {
        jurisdiction: "US-CO",
        taxKind: "retail_delivery_fee",
        feeKey: "co-rdf",
        feeKind: "retail_delivery_fee",
        refundRule: { ref: "refund-a", revision: "1" },
        taxType: "retail_delivery_fee",
      },
    ],
    ...overrides,
  };
}

export function buildNumeralCoverage(
  declarations: TaxCoverageV1["declarations"],
  accountRef = NUMERAL_SCOPE.accountRef,
): TaxCoverageV1 {
  return {
    schemaVersion: 1,
    accountRef,
    revision: "cov-rev-1",
    declarations,
  };
}

export function buildBaseNumeralQuoteInput(overrides: Partial<TaxQuoteInputV1> = {}): TaxQuoteInputV1 {
  return {
    scope: NUMERAL_SCOPE,
    market: "US",
    currency: "USD",
    money: {
      amountBasis: "exclusive",
      sources: [
        {
          lineKey: "line-1",
          sourceOrdinal: 1,
          quantity: 1,
          unitBasisMinor: 100,
        },
      ],
      delivery: [],
      adjustments: [],
      fees: [],
    },
    purpose: "final",
    taxDate: NUMERAL_NOW_ISO,
    destination: {
      snapshotRef: "dest-snap-co-1",
      digest: "d".repeat(64),
      policyRevision: "dest-pol-1",
      address: {
        line1: NUMERAL_SENSITIVE_CANARIES.customerStreet,
        city: "Denver",
        subdivisionCode: "CO",
        postalCode: NUMERAL_SENSITIVE_CANARIES.customerPostal,
        countryCode: "US",
      },
    },
    shipFromRef: "wh-us-co",
    policyRevision: "pol-rev-1",
    classMapRevision: "cls-rev-1",
    lines: [
      {
        lineKey: "line-1",
        sku: "SKU-TAX-01",
        mode: "one_time",
        taxClass: "standard",
        assignmentRef: "assign-line-1",
      },
    ],
    delivery: [],
    required: [
      {
        target: { kind: "line", key: "line-1" },
        jurisdiction: "US-CO",
        level: "state",
        taxKind: "sales_tax",
        sourcing: "destination",
      },
    ],
    coverage: buildNumeralCoverage([
      {
        jurisdiction: "US-CO",
        taxKind: "sales_tax",
        effective: { from: "2029-01-01T00:00:00.000Z" },
        actorRef: "actor-1",
        recordedAt: "2029-01-01T00:00:00.000Z",
        status: "registered",
      },
    ]),
    ...overrides,
  };
}

export function makeNumeralFixtureRequest(key: string, overrides: Partial<TaxQuoteInputV1> = {}): TaxQuoteRequestV1 {
  return makeTaxQuoteRequest(key, buildBaseNumeralQuoteInput(overrides));
}

export function buildNumeralCalculationResponse(params: {
  readonly id: string;
  readonly currency?: string;
  readonly lines: readonly {
    readonly reference_id: string;
    readonly amount: number;
    readonly taxable_amount: number;
    readonly tax_amount: number;
    readonly jurisdictions: readonly NumeralJurisdictionTax[];
  }[];
}): NumeralCalculationResponse {
  const subtotal_amount = params.lines.reduce((s, l) => s + l.amount, 0);
  const total_tax_amount = params.lines.reduce((s, l) => s + l.tax_amount, 0);
  return {
    id: params.id,
    status: "calculated",
    currency: params.currency ?? "USD",
    subtotal_amount,
    total_tax_amount,
    line_items: params.lines.map((l) => ({
      reference_id: l.reference_id,
      amount: l.amount,
      taxable_amount: l.taxable_amount,
      tax_amount: l.tax_amount,
      tax_included: false,
      jurisdictions: l.jurisdictions,
    })),
  };
}
