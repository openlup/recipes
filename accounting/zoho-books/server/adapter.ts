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
  assertSafeZohoReferenceNumber,
  ZohoBooksClientError,
  type ZohoBooksClient,
  type ZohoBooksDocumentPayload,
  type ZohoBooksJournalPayload,
  type ZohoBooksResourceKind,
  type ZohoBooksResourcePayload,
} from "./client-contract.js";

export const ZOHO_BOOKS_PROVIDER_KIND = "zoho_books" as const;

const EXPONENT_LOOKUP_LOCALE = "en-US";

export const zohoBooksDefaultCapabilities: AccountingCapabilities = Object.freeze({
  contractVersion: ACCOUNTING_EXPORT_CONTRACT_VERSION,
  providerKind: ZOHO_BOOKS_PROVIDER_KIND,
  supportedEntryKinds: Object.freeze([...ACCOUNTING_ENTRY_KINDS]),
  supportedCurrencies: Object.freeze([]),
  supportsReadback: true,
  supportsIdempotencyKey: true,
  requiresCredentials: true,
});

export function projectZohoBooksStaticCapabilities(): AccountingCapabilities {
  return projectAccountingStaticCapabilities(zohoBooksDefaultCapabilities, {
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

export type ZohoBooksDocumentMode = "journal" | "auto";

export interface CreateZohoBooksAdapterOptions {
  readonly client: ZohoBooksClient;
  readonly documentMode?: ZohoBooksDocumentMode;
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
    diagnosticCode: sanitizeDiagnosticCode(diagnosticCode, "ZOHO_BOOKS_REFUSED"),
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
    diagnosticCode: sanitizeDiagnosticCode(diagnosticCode, "ZOHO_BOOKS_UNKNOWN"),
    ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
  };
}

function mapExportError(providerKind: string, error: unknown): AccountingExportResult {
  if (error instanceof ZohoBooksClientError) {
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
      return refusedResult(providerKind, "authentication_failed", "ZOHO_BOOKS_OAUTH_AUTH_FAILED");
    }
    if (error.kind === "rate_limited") {
      return unknownResult(
        providerKind,
        "rate_limited",
        "ZOHO_BOOKS_OAUTH_RATE_LIMITED",
        error.retryAfterSeconds,
      );
    }
    if (error.kind === "timeout") {
      return unknownResult(providerKind, "timeout", "ZOHO_BOOKS_OAUTH_TIMEOUT");
    }
    return unknownResult(providerKind, "provider_unavailable", "ZOHO_BOOKS_OAUTH_UNAVAILABLE");
  }
  if (error instanceof HardenedFetchError) {
    if (error.kind === "timeout") {
      return unknownResult(providerKind, "timeout", "ZOHO_BOOKS_TIMEOUT");
    }
    if (error.kind === "network_error") {
      return unknownResult(providerKind, "transport_error", "ZOHO_BOOKS_TRANSPORT_ERROR");
    }
    if (error.kind === "http_error") {
      if (error.status === 401 || error.status === 403) {
        return refusedResult(providerKind, "authentication_failed", "ZOHO_BOOKS_AUTH_FAILED");
      }
      if (error.status === 408 || error.status === 409) {
        return unknownResult(providerKind, "ambiguous_conflict", "ZOHO_BOOKS_AMBIGUOUS_CONFLICT");
      }
      if (error.status === 429) {
        return unknownResult(
          providerKind,
          "rate_limited",
          "ZOHO_BOOKS_RATE_LIMITED",
          error.retryAfterSeconds,
        );
      }
      if (error.status !== undefined && error.status >= 500) {
        return unknownResult(
          providerKind,
          "provider_unavailable",
          "ZOHO_BOOKS_PROVIDER_UNAVAILABLE",
        );
      }
      return refusedResult(providerKind, "provider_rejected", "ZOHO_BOOKS_PROVIDER_REJECTED");
    }
    return unknownResult(providerKind, "provider_unavailable", "ZOHO_BOOKS_PROVIDER_UNAVAILABLE");
  }
  if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")) {
    return unknownResult(providerKind, "timeout", "ZOHO_BOOKS_TIMEOUT");
  }
  return unknownResult(providerKind, "transport_error", "ZOHO_BOOKS_TRANSPORT_ERROR");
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
    diagnosticCode: "ZOHO_BOOKS_READBACK_UNAVAILABLE",
  };
}

/**
 * Resolves the target Zoho Books REST v3 resource kind from the OpenLup record and document mode.
 */
export function resolveZohoBooksResourceKind(
  record: AccountingExportRecord,
  documentMode: ZohoBooksDocumentMode,
): ZohoBooksResourceKind {
  if (documentMode === "auto") {
    const hasEntity = record.lines.some(
      (line) => typeof line.entityRef === "string" && line.entityRef.trim().length > 0,
    );
    if (hasEntity && record.entryKind === "sale") {
      return "invoices";
    }
    if (hasEntity && record.entryKind === "refund") {
      return "creditnotes";
    }
  }
  return "journals";
}

function buildZohoBooksPayload(
  record: AccountingExportRecord,
  resourceKind: ZohoBooksResourceKind,
): ZohoBooksResourcePayload {
  const notes = record.memo
    ? `${record.entryKind}:${record.sourceRef} - ${record.memo}`
    : `${record.entryKind}:${record.sourceRef}`;

  if (resourceKind === "invoices" || resourceKind === "creditnotes") {
    const customerId = record.lines.find((l) => l.entityRef?.trim())?.entityRef?.trim() ?? "";
    const documentSide = resourceKind === "invoices" ? "credit" : "debit";
    const documentLines = record.lines.filter((l) => l.side === documentSide);
    const docPayload: ZohoBooksDocumentPayload = {
      customer_id: customerId,
      date: record.entryDate,
      reference_number: record.exportKey,
      notes,
      currency_code: record.currency,
      line_items: documentLines.map((line) => ({
        account_id: line.accountCode.trim(),
        rate: minorUnitsToMajorDecimalString(line.amountMinor, record.currency),
        quantity: 1,
        ...(line.memo ? { description: line.memo } : {}),
        ...(line.taxCode ? { tax_id: line.taxCode.trim() } : {}),
      })),
    };
    return docPayload;
  }

  const journalPayload: ZohoBooksJournalPayload = {
    journal_date: record.entryDate,
    reference_number: record.exportKey,
    notes,
    currency_code: record.currency,
    line_items: record.lines.map((line) => ({
      account_id: line.accountCode.trim(),
      debit_or_credit: line.side,
      amount: minorUnitsToMajorDecimalString(line.amountMinor, record.currency),
      ...(line.memo ? { description: line.memo } : {}),
      ...(line.taxCode ? { tax_id: line.taxCode.trim() } : {}),
    })),
  };
  return journalPayload;
}

/**
 * Creates a Zoho Books REST API v3 `AccountingLedgerExportPort` adapter backed by
 * a narrow `ZohoBooksClient` with zero-I/O balance preflight, exact BigInt currency formatting,
 * multi-region data-center pinning, and `reference_number` readback support.
 */
export function createZohoBooksAdapter(
  options: CreateZohoBooksAdapterOptions,
): AccountingLedgerExportPort {
  const documentMode: ZohoBooksDocumentMode = options.documentMode ?? "journal";
  const readbackResources: readonly ZohoBooksResourceKind[] =
    documentMode === "auto" ? ["journals", "invoices", "creditnotes"] : ["journals"];

  const capabilities: AccountingCapabilities = Object.freeze({
    contractVersion: ACCOUNTING_EXPORT_CONTRACT_VERSION,
    providerKind: ZOHO_BOOKS_PROVIDER_KIND,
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
        assertSafeZohoReferenceNumber(record.exportKey);
      } catch {
        return refusedResult(
          ZOHO_BOOKS_PROVIDER_KIND,
          "invalid_record",
          "ZOHO_BOOKS_INVALID_REFERENCE",
        );
      }

      const resourceKind = resolveZohoBooksResourceKind(record, documentMode);
      let payload: ZohoBooksResourcePayload;
      try {
        payload = buildZohoBooksPayload(record, resourceKind);
      } catch {
        return refusedResult(
          ZOHO_BOOKS_PROVIDER_KIND,
          "unsupported_currency",
          "UNSUPPORTED_CURRENCY",
        );
      }

      try {
        const created = await options.client.createResource(
          resourceKind,
          record.exportKey,
          payload,
          signal,
        );
        return {
          kind: "exported",
          providerKind: ZOHO_BOOKS_PROVIDER_KIND,
          externalRef: created.id,
          exportKey: record.exportKey,
        };
      } catch (error) {
        return mapExportError(ZOHO_BOOKS_PROVIDER_KIND, error);
      }
    },

    async readEntryByKey(
      exportKey: string,
      signal?: AbortSignal,
    ): Promise<AccountingReadbackResult> {
      let safeKey: string;
      try {
        safeKey = assertSafeZohoReferenceNumber(exportKey);
      } catch {
        return {
          kind: "unknown",
          providerKind: ZOHO_BOOKS_PROVIDER_KIND,
          reason: "transport_error",
          retryable: true,
          diagnosticCode: "ZOHO_BOOKS_INVALID_REFERENCE",
        };
      }

      try {
        const found = await options.client.findResourceByReferenceNumber(
          safeKey,
          readbackResources,
          signal,
        );
        if (!found) {
          return {
            kind: "absent",
            providerKind: ZOHO_BOOKS_PROVIDER_KIND,
            exportKey: safeKey,
          };
        }
        return {
          kind: "found",
          providerKind: ZOHO_BOOKS_PROVIDER_KIND,
          externalRef: found.id,
          exportKey: safeKey,
        };
      } catch (error) {
        return mapReadbackError(ZOHO_BOOKS_PROVIDER_KIND, error);
      }
    },
  });
}
