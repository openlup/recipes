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
import { HardenedFetchError, sanitizeDiagnosticCode } from "@openlup/platform/adapter-kit";
import {
  assertSafeNetSuiteExternalId,
  NetSuiteClientError,
  type NetSuiteClient,
  type NetSuiteDocumentPayload,
  type NetSuiteJournalEntryPayload,
  type NetSuiteRecordType,
  type NetSuiteTransactionPayload,
} from "./client-contract.js";

export const NETSUITE_PROVIDER_KIND = "netsuite" as const;

const EXPONENT_LOOKUP_LOCALE = "en-US";

export const netSuiteDefaultCapabilities: AccountingCapabilities = Object.freeze({
  contractVersion: ACCOUNTING_EXPORT_CONTRACT_VERSION,
  providerKind: NETSUITE_PROVIDER_KIND,
  supportedEntryKinds: Object.freeze([...ACCOUNTING_ENTRY_KINDS]),
  supportedCurrencies: Object.freeze([]),
  supportsReadback: true,
  supportsIdempotencyKey: true,
  requiresCredentials: true,
});

export function projectNetSuiteStaticCapabilities(): AccountingCapabilities {
  return projectAccountingStaticCapabilities(netSuiteDefaultCapabilities, {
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

export type NetSuiteDocumentMode = "journal" | "auto";

export interface CreateNetSuiteAdapterOptions {
  readonly client: NetSuiteClient;
  readonly subsidiaryId?: string;
  readonly documentMode?: NetSuiteDocumentMode;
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
    diagnosticCode: sanitizeDiagnosticCode(diagnosticCode, "NETSUITE_REFUSED"),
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
    diagnosticCode: sanitizeDiagnosticCode(diagnosticCode, "NETSUITE_UNKNOWN"),
    ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
  };
}

function mapExportError(providerKind: string, error: unknown): AccountingExportResult {
  if (error instanceof NetSuiteClientError) {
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
  if (error instanceof HardenedFetchError) {
    if (error.kind === "timeout") {
      return unknownResult(providerKind, "timeout", "NETSUITE_TIMEOUT");
    }
    if (error.kind === "network_error") {
      return unknownResult(providerKind, "transport_error", "NETSUITE_TRANSPORT_ERROR");
    }
    if (error.kind === "http_error") {
      if (error.status === 401 || error.status === 403) {
        return refusedResult(providerKind, "authentication_failed", "NETSUITE_AUTH_FAILED");
      }
      if (error.status === 408 || error.status === 409) {
        return unknownResult(providerKind, "ambiguous_conflict", "NETSUITE_AMBIGUOUS_CONFLICT");
      }
      if (error.status === 429) {
        return unknownResult(
          providerKind,
          "rate_limited",
          "NETSUITE_RATE_LIMITED",
          error.retryAfterSeconds,
        );
      }
      if (error.status !== undefined && error.status >= 500) {
        return unknownResult(providerKind, "provider_unavailable", "NETSUITE_PROVIDER_UNAVAILABLE");
      }
      return refusedResult(providerKind, "provider_rejected", "NETSUITE_PROVIDER_REJECTED");
    }
    return unknownResult(providerKind, "provider_unavailable", "NETSUITE_PROVIDER_UNAVAILABLE");
  }
  if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")) {
    return unknownResult(providerKind, "timeout", "NETSUITE_TIMEOUT");
  }
  return unknownResult(providerKind, "transport_error", "NETSUITE_TRANSPORT_ERROR");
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
    diagnosticCode: "NETSUITE_READBACK_UNAVAILABLE",
  };
}

/**
 * Resolves the target NetSuite REST record type from the OpenLup entry kind and document mode.
 */
export function resolveNetSuiteRecordType(
  record: AccountingExportRecord,
  documentMode: NetSuiteDocumentMode,
): NetSuiteRecordType {
  if (documentMode === "auto") {
    const hasEntity = record.lines.some(
      (line) => typeof line.entityRef === "string" && line.entityRef.trim().length > 0,
    );
    if (hasEntity && record.entryKind === "sale") {
      return "invoice";
    }
    if (hasEntity && record.entryKind === "refund") {
      return "creditMemo";
    }
  }
  return "journalEntry";
}

function buildNetSuitePayload(
  record: AccountingExportRecord,
  recordType: NetSuiteRecordType,
  subsidiaryId?: string,
): NetSuiteTransactionPayload {
  const memo = record.memo
    ? `${record.entryKind}:${record.sourceRef} - ${record.memo}`
    : `${record.entryKind}:${record.sourceRef}`;
  const trimmedSubsidiary = subsidiaryId?.trim();

  if (recordType === "invoice" || recordType === "creditMemo") {
    const entityRef = record.lines.find((l) => l.entityRef?.trim())?.entityRef?.trim() ?? "";
    const documentSide = recordType === "invoice" ? "credit" : "debit";
    const documentLines = record.lines.filter((l) => l.side === documentSide);
    const payload: NetSuiteDocumentPayload = {
      externalId: record.exportKey,
      tranDate: record.entryDate,
      memo,
      currency: { refName: record.currency },
      entity: { id: entityRef },
      ...(trimmedSubsidiary ? { subsidiary: { id: trimmedSubsidiary } } : {}),
      item: {
        items: documentLines.map((line) => ({
          account: { id: line.accountCode.trim() },
          amount: minorUnitsToMajorDecimalString(line.amountMinor, record.currency),
          ...(line.memo ? { description: line.memo } : {}),
          ...(line.taxCode ? { taxCode: { id: line.taxCode.trim() } } : {}),
        })),
      },
    };
    return payload;
  }

  const journalPayload: NetSuiteJournalEntryPayload = {
    externalId: record.exportKey,
    tranDate: record.entryDate,
    memo,
    currency: { refName: record.currency },
    ...(trimmedSubsidiary ? { subsidiary: { id: trimmedSubsidiary } } : {}),
    line: {
      items: record.lines.map((line) => {
        const amount = minorUnitsToMajorDecimalString(line.amountMinor, record.currency);
        return {
          account: { id: line.accountCode.trim() },
          ...(line.side === "debit" ? { debit: amount } : { credit: amount }),
          ...(line.memo ? { memo: line.memo } : {}),
          ...(line.entityRef ? { entity: { id: line.entityRef.trim() } } : {}),
        };
      }),
    },
  };
  return journalPayload;
}

/**
 * Creates an Oracle NetSuite `AccountingLedgerExportPort` adapter backed by a narrow
 * `NetSuiteClient` with zero-I/O balance preflight, exact BigInt currency formatting,
 * idempotent `externalId` upsert, and SuiteQL readback support.
 */
export function createNetSuiteAdapter(
  options: CreateNetSuiteAdapterOptions,
): AccountingLedgerExportPort {
  const documentMode: NetSuiteDocumentMode = options.documentMode ?? "journal";

  const capabilities: AccountingCapabilities = Object.freeze({
    contractVersion: ACCOUNTING_EXPORT_CONTRACT_VERSION,
    providerKind: NETSUITE_PROVIDER_KIND,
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
        assertSafeNetSuiteExternalId(record.exportKey);
      } catch {
        return refusedResult(
          NETSUITE_PROVIDER_KIND,
          "invalid_record",
          "NETSUITE_INVALID_EXTERNAL_ID",
        );
      }

      const recordType = resolveNetSuiteRecordType(record, documentMode);
      let payload: NetSuiteTransactionPayload;
      try {
        payload = buildNetSuitePayload(record, recordType, options.subsidiaryId);
      } catch {
        return refusedResult(
          NETSUITE_PROVIDER_KIND,
          "unsupported_currency",
          "UNSUPPORTED_CURRENCY",
        );
      }

      try {
        const upserted = await options.client.upsertTransaction(
          recordType,
          record.exportKey,
          payload,
          signal,
        );
        return {
          kind: "exported",
          providerKind: NETSUITE_PROVIDER_KIND,
          externalRef: upserted.id,
          exportKey: record.exportKey,
        };
      } catch (error) {
        return mapExportError(NETSUITE_PROVIDER_KIND, error);
      }
    },

    async readEntryByKey(
      exportKey: string,
      signal?: AbortSignal,
    ): Promise<AccountingReadbackResult> {
      let safeKey: string;
      try {
        safeKey = assertSafeNetSuiteExternalId(exportKey);
      } catch {
        return {
          kind: "unknown",
          providerKind: NETSUITE_PROVIDER_KIND,
          reason: "transport_error",
          retryable: true,
          diagnosticCode: "NETSUITE_INVALID_EXTERNAL_ID",
        };
      }

      try {
        const found = await options.client.findTransactionByExternalId(safeKey, signal);
        if (!found) {
          return {
            kind: "absent",
            providerKind: NETSUITE_PROVIDER_KIND,
            exportKey: safeKey,
          };
        }
        return {
          kind: "found",
          providerKind: NETSUITE_PROVIDER_KIND,
          externalRef: found.id,
          exportKey: safeKey,
        };
      } catch (error) {
        return mapReadbackError(NETSUITE_PROVIDER_KIND, error);
      }
    },
  });
}
