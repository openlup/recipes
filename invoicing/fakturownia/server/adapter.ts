import { createHash } from "node:crypto";
import type {
  InvoiceCapabilities,
  InvoiceFacts,
  InvoiceIdentity,
  InvoiceProof,
  InvoiceProviderPort,
  InvoiceReadbackResult,
  InvoiceUnsupported,
  InvoiceWriteResult,
} from "@openlup/platform/invoicing/contracts";
import {
  FAKTUROWNIA_DEFAULT_PER_PAGE,
  FakturowniaTransportError,
  minorToDecimalString,
  type FakturowniaCreateInvoicePayload,
  type FakturowniaInvoiceClient,
  type FakturowniaInvoicePositionPayload,
  type FakturowniaInvoiceRecord,
} from "./client-contract.js";

export const FAKTUROWNIA_PROVIDER_REF = "fakturownia" as const;

const CURRENCY_PATTERN = /^[A-Z]{3}$/u;

export interface FakturowniaInvoiceProviderOptions {
  /** Narrow structural client (use createFakturowniaHttpClient for zero-SDK REST v1). */
  readonly client: FakturowniaInvoiceClient;
  /** Optional Fakturownia department ID applied when seller.routingRef is unset. */
  readonly departmentId?: string;
  /** Optional clock in epoch milliseconds for deterministic proof timestamps. */
  readonly clock?: () => number;
}

/** Static protocol capability descriptor for Fakturownia REST API v1. */
export const fakturowniaInvoiceCapabilities: Readonly<InvoiceCapabilities> =
  Object.freeze<InvoiceCapabilities>({
    version: "invoicing.capabilities.v1",
    providerRef: FAKTUROWNIA_PROVIDER_REF,
    fiscalScope: Object.freeze({
      scopeRef: "fakturownia.rest.v1",
      version: "1",
    }),
    policies: Object.freeze({
      identifierRef: "host.identifier.v1",
      taxRef: "host.tax.v1",
      roundingRef: "host.rounding.v1",
    }),
    documentKinds: Object.freeze(["vat", "receipt", "correction"] as const),
    correctionKinds: Object.freeze(["full_reversal"] as const),
    numberingOwner: "provider",
    sellerTiming: "first_claim",
    operations: Object.freeze({
      issue: Object.freeze({ supported: true as const }),
      correction: Object.freeze({ supported: true as const }),
      recovery: Object.freeze({ supported: true as const }),
      readback: Object.freeze({ supported: true as const }),
      exactAbsence: Object.freeze({ supported: true as const }),
      artifact: Object.freeze({ supported: false as const, reason: "host_required" as const }),
      clearance: Object.freeze({ supported: false as const, reason: "host_required" as const }),
      settlement: Object.freeze({ supported: false as const, reason: "host_required" as const }),
      companyLookup: Object.freeze({ supported: false as const, reason: "host_required" as const }),
      remoteVoid: Object.freeze({ supported: false as const, reason: "not_implemented" as const }),
    }),
    defaultOff: true,
  });

/**
 * Deterministic serializable projection of static capabilities, cross-checked
 * mechanically against `recipe.json#staticCapabilities`.
 */
export function projectFakturowniaStaticCapabilities(
  capabilities: InvoiceCapabilities = fakturowniaInvoiceCapabilities,
): InvoiceCapabilities {
  return JSON.parse(JSON.stringify(capabilities)) as InvoiceCapabilities;
}

function buildSanitizedProof(
  scope: string,
  parts: readonly (string | null | undefined)[],
  clock: () => number,
): InvoiceProof {
  const digest = createHash("sha256")
    .update([FAKTUROWNIA_PROVIDER_REF, scope, ...parts.map((p) => p ?? "")].join("|"))
    .digest("hex");
  return {
    evidenceRef: `fakturownia:${scope}:${digest.slice(0, 16)}`,
    fingerprint: `sha256:${digest}`,
    observedAt: new Date(clock()).toISOString(),
  };
}

function toFakturowniaKind(documentKind: string): "vat" | "receipt" {
  return documentKind.trim().toLowerCase() === "receipt" ? "receipt" : "vat";
}

function toTaxRateValue(taxRateBps: number, label?: string): number | string {
  if (label && /^(?:zw|np)$/iu.test(label.trim())) {
    return label.trim().toLowerCase();
  }
  return Number((taxRateBps / 100).toFixed(2));
}

function mapInvoicePositions(
  facts: InvoiceFacts,
  sign: 1 | -1,
): readonly FakturowniaInvoicePositionPayload[] {
  return facts.lines.map((line) => ({
    name: line.description.trim().slice(0, 200),
    quantity: line.quantity,
    ...(line.quantityUnit?.trim() ? { quantity_unit: line.quantityUnit.trim().slice(0, 24) } : {}),
    tax: toTaxRateValue(line.taxRateBps, line.taxRateLabel),
    total_price_gross: minorToDecimalString(sign * line.totalGrossMinor, facts.currency),
    price_gross: minorToDecimalString(sign * line.unitGrossMinor, facts.currency),
  }));
}

function buildCreatePayload(
  identity: InvoiceIdentity,
  facts: InvoiceFacts,
  options: {
    readonly kind: "vat" | "receipt" | "correction";
    readonly departmentId?: string | undefined;
    readonly fromInvoiceId?: string;
    readonly correctionReason?: string;
    readonly sign: 1 | -1;
  },
): FakturowniaCreateInvoicePayload {
  const seller = facts.seller;
  const buyer = facts.buyer;
  const resolvedDepartment = seller?.routingRef?.trim() || options.departmentId?.trim() || undefined;
  const buyerTaxNo = buyer.taxIdentifier?.value?.trim() || buyer.taxId?.trim() || undefined;

  return {
    kind: options.kind,
    oid: identity.providerCreateIdentity,
    sell_date: facts.dates.sellDate,
    issue_date: facts.dates.issueDate,
    currency: facts.currency,
    ...(resolvedDepartment ? { department_id: resolvedDepartment } : {}),
    ...(options.fromInvoiceId ? { from_invoice_id: options.fromInvoiceId } : {}),
    ...(options.correctionReason ? { correction_reason: options.correctionReason } : {}),
    ...(seller
      ? {
          seller_name: seller.name,
          seller_tax_no: seller.taxIdentifier.value,
          seller_street: seller.address.line1,
          seller_post_code: seller.address.postalCode,
          seller_city: seller.address.city,
          ...(seller.bankAccount ? { seller_bank_account: seller.bankAccount } : {}),
        }
      : {}),
    buyer_name: buyer.companyName?.trim() || buyer.name,
    ...(buyerTaxNo ? { buyer_tax_no: buyerTaxNo } : {}),
    ...(buyer.email ? { buyer_email: buyer.email } : {}),
    ...(buyer.address?.line1 ? { buyer_street: buyer.address.line1 } : {}),
    ...(buyer.address?.postalCode ? { buyer_post_code: buyer.address.postalCode } : {}),
    ...(buyer.address?.city ? { buyer_city: buyer.address.city } : {}),
    ...(buyer.address?.country ? { buyer_country: buyer.address.country } : {}),
    positions: mapInvoicePositions(facts, options.sign),
  };
}

function isRecordMatchingOperation(
  record: FakturowniaInvoiceRecord,
  operation: InvoiceIdentity["operation"],
): boolean {
  const kind = record.kind?.trim().toLowerCase() ?? "";
  if (operation === "full_reversal") {
    return kind === "correction";
  }
  if (operation === "issue") {
    return kind !== "correction";
  }
  return false;
}

function extractDocumentRef(record: FakturowniaInvoiceRecord): string | null {
  if (record.id === undefined || record.id === null) return null;
  const ref = String(record.id).trim();
  return ref.length > 0 ? ref : null;
}

function extractDocumentNumber(record: FakturowniaInvoiceRecord): string | null {
  if (typeof record.number !== "string") return null;
  const trimmed = record.number.trim();
  return trimmed.length > 0 ? trimmed : null;
}

interface InternalLookupClassification {
  readonly kind: "found" | "absent" | "parent_mismatch" | "unknown";
  readonly record?: FakturowniaInvoiceRecord;
}

async function classifyOidLookup(
  client: FakturowniaInvoiceClient,
  identity: InvoiceIdentity,
): Promise<InternalLookupClassification> {
  if (
    identity.providerRef !== FAKTUROWNIA_PROVIDER_REF ||
    identity.providerCreateIdentity.trim().length === 0
  ) {
    return { kind: "unknown" };
  }

  let records: readonly FakturowniaInvoiceRecord[];
  try {
    records = await client.listByOid(identity.providerCreateIdentity, {
      perPage: FAKTUROWNIA_DEFAULT_PER_PAGE,
    });
  } catch {
    return { kind: "unknown" };
  }

  // Truncated page cannot prove exact complete absence or uniqueness.
  if (records.length >= FAKTUROWNIA_DEFAULT_PER_PAGE) {
    return { kind: "unknown" };
  }

  const sameOidAndOp = records.filter(
    (rec) =>
      rec.oid === identity.providerCreateIdentity &&
      isRecordMatchingOperation(rec, identity.operation),
  );

  if (sameOidAndOp.length === 0) {
    return { kind: "absent" };
  }

  if (identity.operation === "full_reversal") {
    const parentMatches = sameOidAndOp.filter(
      (rec) =>
        rec.from_invoice_id !== undefined &&
        rec.from_invoice_id !== null &&
        String(rec.from_invoice_id).trim() === identity.parentProviderDocumentRef,
    );
    if (parentMatches.length === 1 && sameOidAndOp.length === 1) {
      return { kind: "found", record: parentMatches[0]! };
    }
    if (parentMatches.length === 0) {
      return { kind: "parent_mismatch" };
    }
    return { kind: "unknown" };
  }

  if (sameOidAndOp.length === 1) {
    return { kind: "found", record: sameOidAndOp[0]! };
  }

  return { kind: "unknown" };
}

/**
 * Explicit factory for the Fakturownia REST API (v1) `InvoiceProviderPort`.
 * Importing this module performs zero I/O, reads zero environment variables,
 * and registers no routes, schedules, or global state.
 */
export function createFakturowniaInvoiceProvider(
  options: FakturowniaInvoiceProviderOptions,
): InvoiceProviderPort {
  const clock = options.clock ?? (() => Date.now());
  const departmentId = options.departmentId?.trim() || undefined;

  async function read(identity: InvoiceIdentity): Promise<InvoiceReadbackResult> {
    if (identity.operation === "remote_void") {
      return {
        kind: "unsupported",
        code: "unsupported",
        retryable: false,
        effectMayHaveSucceeded: false,
      };
    }

    const classified = await classifyOidLookup(options.client, identity);
    if (classified.kind === "found" && classified.record) {
      const ref = extractDocumentRef(classified.record);
      if (!ref) {
        return { kind: "unknown", identity, code: "unknown" };
      }
      const number = extractDocumentNumber(classified.record);
      return {
        kind: "found",
        identity,
        providerDocumentRef: ref,
        providerDocumentNumber: number,
        proof: buildSanitizedProof(
          "read_found",
          [identity.providerCreateIdentity, identity.operation, ref, number],
          clock,
        ),
      };
    }

    if (classified.kind === "absent") {
      const proof = buildSanitizedProof(
        "read_absent",
        [
          identity.providerCreateIdentity,
          identity.operation,
          identity.factRevision,
          identity.parentProviderDocumentRef,
        ],
        clock,
      );
      return {
        kind: "absent",
        identity,
        evidence: {
          ...proof,
          exact: true,
          complete: true,
          scope: identity,
        },
      };
    }

    return { kind: "unknown", identity, code: "unknown" };
  }

  return {
    async issue(input): Promise<InvoiceWriteResult> {
      const { identity, facts } = input;
      if (
        identity.providerRef !== FAKTUROWNIA_PROVIDER_REF ||
        identity.operation !== "issue" ||
        identity.providerCreateIdentity.trim().length === 0 ||
        facts.factRevision !== identity.factRevision
      ) {
        return {
          kind: "refused",
          identity,
          code: "identity_mismatch",
          retryable: false,
          effectMayHaveSucceeded: false,
        };
      }

      if (
        facts.lines.length === 0 ||
        !CURRENCY_PATTERN.test(facts.currency) ||
        facts.buyer.name.trim().length === 0
      ) {
        return {
          kind: "refused",
          identity,
          code: "missing_facts",
          retryable: false,
          effectMayHaveSucceeded: false,
        };
      }

      if (!Number.isSafeInteger(facts.totalGrossMinor) || facts.totalGrossMinor < 0) {
        return {
          kind: "refused",
          identity,
          code: "money_mismatch",
          retryable: false,
          effectMayHaveSucceeded: false,
        };
      }

      if (input.recoveryLookupRequired) {
        const recovered = await read(identity);
        if (recovered.kind === "found") {
          return {
            kind: "issued",
            identity,
            providerDocumentRef: recovered.providerDocumentRef,
            providerDocumentNumber: recovered.providerDocumentNumber,
            proof: recovered.proof,
            replayed: true,
          };
        }
        if (recovered.kind !== "absent") {
          return {
            kind: "unknown",
            identity,
            code: "unknown",
            effectMayHaveSucceeded: true,
          };
        }
      }

      const payload = buildCreatePayload(identity, facts, {
        kind: toFakturowniaKind(facts.documentKind),
        departmentId,
        sign: 1,
      });

      try {
        const created = await options.client.createInvoice(payload);
        const ref = extractDocumentRef(created);
        if (!ref) {
          return {
            kind: "unknown",
            identity,
            code: "unknown",
            effectMayHaveSucceeded: true,
          };
        }
        const number = extractDocumentNumber(created);
        return {
          kind: "issued",
          identity,
          providerDocumentRef: ref,
          providerDocumentNumber: number,
          proof: buildSanitizedProof(
            "issue_created",
            [identity.providerCreateIdentity, ref, number],
            clock,
          ),
          replayed: false,
        };
      } catch (error) {
        if (error instanceof FakturowniaTransportError && !error.dispatched) {
          return {
            kind: "refused",
            identity,
            code: error.kind === "rate_limited" ? "retryable" : "blocked",
            retryable: error.kind === "rate_limited",
            effectMayHaveSucceeded: false,
          };
        }
        return {
          kind: "unknown",
          identity,
          code: "unknown",
          effectMayHaveSucceeded: true,
        };
      }
    },

    async correct(input): Promise<InvoiceWriteResult> {
      const { identity, before, after, reason } = input;
      if (
        identity.providerRef !== FAKTUROWNIA_PROVIDER_REF ||
        identity.operation !== "full_reversal" ||
        identity.providerCreateIdentity.trim().length === 0 ||
        identity.correctionRef.trim().length === 0 ||
        identity.parentProviderDocumentRef.trim().length === 0 ||
        before.factRevision !== identity.factRevision
      ) {
        return {
          kind: "refused",
          identity,
          code: "identity_mismatch",
          retryable: false,
          effectMayHaveSucceeded: false,
        };
      }

      if (
        !Number.isSafeInteger(before.totalGrossMinor) ||
        before.totalGrossMinor <= 0 ||
        after.totalNetMinor !== 0 ||
        after.totalTaxMinor !== 0 ||
        after.totalGrossMinor !== 0
      ) {
        return {
          kind: "refused",
          identity,
          code: "money_mismatch",
          retryable: false,
          effectMayHaveSucceeded: false,
        };
      }

      if (before.lines.length === 0 || reason.trim().length === 0) {
        return {
          kind: "refused",
          identity,
          code: "missing_facts",
          retryable: false,
          effectMayHaveSucceeded: false,
        };
      }

      if (input.recoveryLookupRequired) {
        const classified = await classifyOidLookup(options.client, identity);
        if (classified.kind === "parent_mismatch") {
          return {
            kind: "refused",
            identity,
            code: "parent_mismatch",
            retryable: false,
            effectMayHaveSucceeded: false,
          };
        }
        if (classified.kind === "found" && classified.record) {
          const ref = extractDocumentRef(classified.record);
          if (!ref) {
            return {
              kind: "unknown",
              identity,
              code: "unknown",
              effectMayHaveSucceeded: true,
            };
          }
          const number = extractDocumentNumber(classified.record);
          return {
            kind: "issued",
            identity,
            providerDocumentRef: ref,
            providerDocumentNumber: number,
            proof: buildSanitizedProof(
              "correction_recovered",
              [identity.providerCreateIdentity, identity.parentProviderDocumentRef, ref, number],
              clock,
            ),
            replayed: true,
          };
        }
        if (classified.kind !== "absent") {
          return {
            kind: "unknown",
            identity,
            code: "unknown",
            effectMayHaveSucceeded: true,
          };
        }
      }

      const payload = buildCreatePayload(identity, before, {
        kind: "correction",
        departmentId,
        fromInvoiceId: identity.parentProviderDocumentRef,
        correctionReason: reason.trim().slice(0, 240),
        sign: -1,
      });

      try {
        const created = await options.client.createInvoice(payload);
        const ref = extractDocumentRef(created);
        if (!ref) {
          return {
            kind: "unknown",
            identity,
            code: "unknown",
            effectMayHaveSucceeded: true,
          };
        }
        const number = extractDocumentNumber(created);
        return {
          kind: "issued",
          identity,
          providerDocumentRef: ref,
          providerDocumentNumber: number,
          proof: buildSanitizedProof(
            "correction_created",
            [identity.providerCreateIdentity, identity.parentProviderDocumentRef, ref, number],
            clock,
          ),
          replayed: false,
        };
      } catch (error) {
        if (error instanceof FakturowniaTransportError && !error.dispatched) {
          return {
            kind: "refused",
            identity,
            code: error.kind === "rate_limited" ? "retryable" : "blocked",
            retryable: error.kind === "rate_limited",
            effectMayHaveSucceeded: false,
          };
        }
        return {
          kind: "unknown",
          identity,
          code: "unknown",
          effectMayHaveSucceeded: true,
        };
      }
    },

    read,

    async void(): Promise<InvoiceUnsupported> {
      return {
        kind: "unsupported",
        code: "unsupported",
        retryable: false,
        effectMayHaveSucceeded: false,
      };
    },
  };
}
