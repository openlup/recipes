import {
  ACCOUNTING_ENTRY_KINDS,
  ACCOUNTING_EXPORT_CONTRACT_VERSION,
  projectAccountingStaticCapabilities,
  validateAccountingExportRecord,
} from "@openlup/platform/accounting";
import type {
  AccountingCapabilities,
  AccountingEntryKind,
  AccountingExportRecord,
  AccountingExportResult,
  AccountingLedgerExportPort,
  AccountingReadbackResult,
  AccountingRefusalReason,
  AccountingUnknownReason,
} from "@openlup/platform/accounting/contracts";
import {
  HardenedFetchError,
  OAuth2TokenError,
  sanitizeDiagnosticCode,
} from "@openlup/platform/adapter-kit";
import {
  assertSafeSageIntacctReference,
  SageIntacctClientError,
  type SageIntacctArDocumentPayload,
  type SageIntacctClient,
  type SageIntacctJournalEntryPayload,
  type SageIntacctObjectPayload,
  type SageIntacctObjectType,
} from "./client-contract.js";

export const SAGE_INTACCT_PROVIDER_KIND = "sage_intacct" as const;
export const SAGE_INTACCT_DEFAULT_JOURNAL_SYMBOL = "GJ" as const;

const EXPONENT_LOOKUP_LOCALE = "en-US";

export const sageIntacctDefaultCapabilities: AccountingCapabilities = Object.freeze({
  contractVersion: ACCOUNTING_EXPORT_CONTRACT_VERSION,
  providerKind: SAGE_INTACCT_PROVIDER_KIND,
  supportedEntryKinds: Object.freeze([...ACCOUNTING_ENTRY_KINDS]),
  supportedCurrencies: Object.freeze([]),
  supportsReadback: true,
  supportsIdempotencyKey: true,
  requiresCredentials: true,
});

export function projectSageIntacctStaticCapabilities(): AccountingCapabilities {
  return projectAccountingStaticCapabilities(sageIntacctDefaultCapabilities, {
    redactSupportedCurrencies: true,
  });
}

/**
 * Resolves the ISO-4217 minor-unit exponent from ICU via `Intl.NumberFormat`.
 */
export function getCurrencyExponent(currency: string): number {
  const { minimumFractionDigits } = new Intl.NumberFormat(EXPONENT_LOOKUP_LOCALE, {
    style: "currency",
    currency,
  }).resolvedOptions();
  if (
    typeof minimumFractionDigits !== "number" ||
    !Number.isInteger(minimumFractionDigits) ||
    minimumFractionDigits < 0
  ) {
    throw new RangeError(`Unresolvable currency exponent for ${currency}`);
  }
  return minimumFractionDigits;
}

/**
 * Converts an exact integer minor-unit amount to a major decimal string using
 * `Intl.NumberFormat` currency exponent and `BigInt` arithmetic (zero IEEE-754 float math).
 */
export function minorUnitsToMajorDecimalString(amountMinor: number, currency: string): string {
  if (!Number.isSafeInteger(amountMinor)) {
    throw new RangeError("amountMinor must be a safe integer");
  }
  const exponent = getCurrencyExponent(currency);
  const minor = BigInt(amountMinor);
  if (exponent === 0) {
    return minor.toString();
  }
  const factor = 10n ** BigInt(exponent);
  const negative = minor < 0n;
  const absMinor = negative ? -minor : minor;
  const whole = absMinor / factor;
  const frac = (absMinor % factor).toString().padStart(exponent, "0");
  return `${negative ? "-" : ""}${whole.toString()}.${frac}`;
}

export type SageIntacctDocumentMode = "journal" | "auto";

export interface CreateSageIntacctAdapterOptions {
  readonly client: SageIntacctClient;
  readonly journalSymbol?: string;
  readonly documentMode?: SageIntacctDocumentMode;
  readonly supportedCurrencies?: readonly string[];
  readonly supportedEntryKinds?: readonly AccountingEntryKind[];
}

function refusedResult(
  providerKind: string,
  reason: AccountingRefusalReason,
  diagnosticCode: string,
): Extract<AccountingExportResult, { kind: "refused" }> {
  return {
    kind: "refused",
    providerKind,
    reason,
    retryable: false,
    effectMayHaveSucceeded: false,
    diagnosticCode: sanitizeDiagnosticCode(diagnosticCode, "SAGE_INTACCT_REFUSED"),
  };
}

function unknownResult(
  providerKind: string,
  reason: AccountingUnknownReason,
  diagnosticCode: string,
  retryAfterSeconds?: number,
): Extract<AccountingExportResult, { kind: "unknown" }> {
  return {
    kind: "unknown",
    providerKind,
    reason,
    retryable: true,
    effectMayHaveSucceeded: true,
    diagnosticCode: sanitizeDiagnosticCode(diagnosticCode, "SAGE_INTACCT_UNKNOWN"),
    ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
  };
}

function mapExportError(providerKind: string, error: unknown): AccountingExportResult {
  if (error instanceof SageIntacctClientError) {
    switch (error.kind) {
      case "invalid_request":
        return refusedResult(providerKind, "invalid_record", error.diagnosticCode);
      case "auth_failed":
      case "config_error":
        return refusedResult(providerKind, "authentication_failed", error.diagnosticCode);
      case "provider_rejected":
        return refusedResult(providerKind, "provider_rejected", error.diagnosticCode);
      case "ambiguous_conflict":
        return unknownResult(providerKind, "ambiguous_conflict", error.diagnosticCode);
      case "rate_limited":
        return unknownResult(
          providerKind,
          "rate_limited",
          error.diagnosticCode,
          error.retryAfterSeconds,
        );
      case "provider_unavailable":
        return unknownResult(providerKind, "provider_unavailable", error.diagnosticCode);
      case "timeout":
        return unknownResult(providerKind, "timeout", error.diagnosticCode);
      case "transport_error":
        return unknownResult(providerKind, "transport_error", error.diagnosticCode);
    }
  }
  if (error instanceof OAuth2TokenError) {
    if (error.kind === "auth_failed" || error.kind === "config_error") {
      return refusedResult(providerKind, "authentication_failed", "SAGE_INTACCT_OAUTH_AUTH_FAILED");
    }
    if (error.kind === "rate_limited") {
      return unknownResult(
        providerKind,
        "rate_limited",
        "SAGE_INTACCT_OAUTH_RATE_LIMITED",
        error.retryAfterSeconds,
      );
    }
    if (error.kind === "timeout") {
      return unknownResult(providerKind, "timeout", "SAGE_INTACCT_OAUTH_TIMEOUT");
    }
    return unknownResult(providerKind, "provider_unavailable", "SAGE_INTACCT_OAUTH_UNAVAILABLE");
  }
  if (error instanceof HardenedFetchError) {
    if (error.kind === "timeout") {
      return unknownResult(providerKind, "timeout", "SAGE_INTACCT_TIMEOUT");
    }
    if (error.kind === "network_error") {
      return unknownResult(providerKind, "transport_error", "SAGE_INTACCT_TRANSPORT_ERROR");
    }
    if (error.kind === "http_error") {
      if (error.status === 401 || error.status === 403) {
        return refusedResult(providerKind, "authentication_failed", "SAGE_INTACCT_AUTH_FAILED");
      }
      if (error.status === 408 || error.status === 409) {
        return unknownResult(providerKind, "ambiguous_conflict", "SAGE_INTACCT_AMBIGUOUS_CONFLICT");
      }
      if (error.status === 429) {
        return unknownResult(
          providerKind,
          "rate_limited",
          "SAGE_INTACCT_RATE_LIMITED",
          error.retryAfterSeconds,
        );
      }
      if (error.status !== undefined && error.status >= 500) {
        return unknownResult(
          providerKind,
          "provider_unavailable",
          "SAGE_INTACCT_PROVIDER_UNAVAILABLE",
        );
      }
      return refusedResult(providerKind, "provider_rejected", "SAGE_INTACCT_PROVIDER_REJECTED");
    }
    return unknownResult(providerKind, "provider_unavailable", "SAGE_INTACCT_PROVIDER_UNAVAILABLE");
  }
  if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")) {
    return unknownResult(providerKind, "timeout", "SAGE_INTACCT_TIMEOUT");
  }
  return unknownResult(providerKind, "transport_error", "SAGE_INTACCT_TRANSPORT_ERROR");
}

function mapReadbackError(providerKind: string, error: unknown): AccountingReadbackResult {
  const mapped = mapExportError(providerKind, error);
  if (mapped.kind === "unknown") {
    return {
      kind: "unknown",
      providerKind,
      reason: mapped.reason,
      retryable: true,
      diagnosticCode: mapped.diagnosticCode,
      ...(mapped.retryAfterSeconds !== undefined
        ? { retryAfterSeconds: mapped.retryAfterSeconds }
        : {}),
    };
  }
  if (mapped.kind === "refused") {
    return {
      kind: "unknown",
      providerKind,
      reason: "provider_unavailable",
      retryable: true,
      diagnosticCode: mapped.diagnosticCode,
    };
  }
  return {
    kind: "unknown",
    providerKind,
    reason: "transport_error",
    retryable: true,
    diagnosticCode: "SAGE_INTACCT_READBACK_UNAVAILABLE",
  };
}

/**
 * Resolves the target Sage Intacct REST object type from the OpenLup record and document mode.
 */
export function resolveSageIntacctObjectType(
  record: AccountingExportRecord,
  documentMode: SageIntacctDocumentMode,
): SageIntacctObjectType {
  if (documentMode === "auto") {
    const hasEntity = record.lines.some(
      (line) => typeof line.entityRef === "string" && line.entityRef.trim().length > 0,
    );
    if (hasEntity && record.entryKind === "sale") {
      return "accounts-receivable/invoice";
    }
    if (hasEntity && record.entryKind === "refund") {
      return "accounts-receivable/adjustment";
    }
  }
  return "general-ledger/journal-entry";
}

function buildSageIntacctPayload(
  record: AccountingExportRecord,
  objectType: SageIntacctObjectType,
  journalSymbol: string,
): SageIntacctObjectPayload {
  const description = record.memo
    ? `${record.entryKind}:${record.sourceRef} - ${record.memo}`
    : `${record.entryKind}:${record.sourceRef}`;

  if (
    objectType === "accounts-receivable/invoice" ||
    objectType === "accounts-receivable/adjustment"
  ) {
    const customerId = record.lines.find((l) => l.entityRef?.trim())?.entityRef?.trim() ?? "";
    const documentSide = objectType === "accounts-receivable/invoice" ? "credit" : "debit";
    const documentLines = record.lines.filter((l) => l.side === documentSide);
    const docPayload: SageIntacctArDocumentPayload = {
      customer: { id: customerId },
      ...(objectType === "accounts-receivable/invoice"
        ? { invoiceDate: record.entryDate }
        : { createdDate: record.entryDate }),
      referenceNumber: record.exportKey,
      description,
      currency: { txnCurrency: record.currency },
      lines: documentLines.map((line) => ({
        glAccount: { id: line.accountCode.trim() },
        txnAmount: minorUnitsToMajorDecimalString(
          objectType === "accounts-receivable/adjustment" ? -line.amountMinor : line.amountMinor,
          record.currency,
        ),
        ...(line.memo ? { memo: line.memo } : {}),
      })),
    };
    return docPayload;
  }

  const journalPayload: SageIntacctJournalEntryPayload = {
    glJournal: { id: journalSymbol },
    postingDate: record.entryDate,
    description,
    referenceNumber: record.exportKey,
    txnCurrency: record.currency,
    lines: record.lines.map((line) => ({
      glAccount: { id: line.accountCode.trim() },
      txnAmount: minorUnitsToMajorDecimalString(
        line.side === "debit" ? line.amountMinor : -line.amountMinor,
        record.currency,
      ),
      ...(line.memo ? { memo: line.memo } : {}),
    })),
  };
  return journalPayload;
}

/**
 * Creates a Sage Intacct Modern REST API v1 `AccountingLedgerExportPort` adapter backed by
 * a narrow `SageIntacctClient` with zero-I/O balance preflight, exact BigInt currency formatting,
 * multi-entity scoping, and `referenceNumber` Core Query readback support.
 */
export function createSageIntacctAdapter(
  options: CreateSageIntacctAdapterOptions,
): AccountingLedgerExportPort {
  const journalSymbol = options.journalSymbol?.trim() || SAGE_INTACCT_DEFAULT_JOURNAL_SYMBOL;
  const documentMode: SageIntacctDocumentMode = options.documentMode ?? "journal";
  const readbackObjectTypes: readonly SageIntacctObjectType[] =
    documentMode === "auto"
      ? [
          "general-ledger/journal-entry",
          "accounts-receivable/invoice",
          "accounts-receivable/adjustment",
        ]
      : ["general-ledger/journal-entry"];

  const capabilities: AccountingCapabilities = Object.freeze({
    contractVersion: ACCOUNTING_EXPORT_CONTRACT_VERSION,
    providerKind: SAGE_INTACCT_PROVIDER_KIND,
    supportedEntryKinds: Object.freeze(
      options.supportedEntryKinds && options.supportedEntryKinds.length > 0
        ? [...options.supportedEntryKinds]
        : [...ACCOUNTING_ENTRY_KINDS],
    ),
    supportedCurrencies: Object.freeze(
      options.supportedCurrencies ? [...options.supportedCurrencies] : [],
    ),
    supportsReadback: true,
    supportsIdempotencyKey: true,
    requiresCredentials: true,
  });

  return Object.freeze({
    capabilities,

    async exportEntry(
      record: AccountingExportRecord,
      signal?: AbortSignal,
    ): Promise<AccountingExportResult> {
      const refusal = validateAccountingExportRecord(record, capabilities);
      if (refusal) {
        return refusal;
      }

      try {
        assertSafeSageIntacctReference(record.exportKey);
      } catch {
        return refusedResult(
          SAGE_INTACCT_PROVIDER_KIND,
          "invalid_record",
          "SAGE_INTACCT_INVALID_REFERENCE",
        );
      }

      const objectType = resolveSageIntacctObjectType(record, documentMode);
      let payload: SageIntacctObjectPayload;
      try {
        payload = buildSageIntacctPayload(record, objectType, journalSymbol);
      } catch {
        return refusedResult(
          SAGE_INTACCT_PROVIDER_KIND,
          "unsupported_currency",
          "UNSUPPORTED_CURRENCY",
        );
      }

      try {
        const created = await options.client.createObject(
          objectType,
          record.exportKey,
          payload,
          signal,
        );
        return {
          kind: "exported",
          providerKind: SAGE_INTACCT_PROVIDER_KIND,
          externalRef: created.key,
          exportKey: record.exportKey,
        };
      } catch (error) {
        return mapExportError(SAGE_INTACCT_PROVIDER_KIND, error);
      }
    },

    async readEntryByKey(
      exportKey: string,
      signal?: AbortSignal,
    ): Promise<AccountingReadbackResult> {
      let safeKey: string;
      try {
        safeKey = assertSafeSageIntacctReference(exportKey);
      } catch {
        return {
          kind: "unknown",
          providerKind: SAGE_INTACCT_PROVIDER_KIND,
          reason: "transport_error",
          retryable: true,
          diagnosticCode: "SAGE_INTACCT_INVALID_REFERENCE",
        };
      }

      try {
        const found = await options.client.findObjectByReferenceNumber(
          safeKey,
          readbackObjectTypes,
          signal,
        );
        if (!found) {
          return {
            kind: "absent",
            providerKind: SAGE_INTACCT_PROVIDER_KIND,
            exportKey: safeKey,
          };
        }
        return {
          kind: "found",
          providerKind: SAGE_INTACCT_PROVIDER_KIND,
          externalRef: found.key,
          exportKey: safeKey,
        };
      } catch (error) {
        return mapReadbackError(SAGE_INTACCT_PROVIDER_KIND, error);
      }
    },
  });
}
