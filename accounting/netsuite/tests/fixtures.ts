import { generateKeyPairSync } from "node:crypto";
import { ACCOUNTING_EXPORT_CONTRACT_VERSION } from "@openlup/platform/accounting";
import type { AccountingExportRecord } from "@openlup/platform/accounting/contracts";

export const FIXTURE_ACCOUNT_ID = "1234567-sb1";
export const FIXTURE_SUBSIDIARY_ID = "1";

const EPHEMERAL_RSA = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});

export const FIXTURE_PUBLIC_KEY_PEM = EPHEMERAL_RSA.publicKey;
export const FIXTURE_PRIVATE_KEY_PEM = EPHEMERAL_RSA.privateKey;

export const FIXTURE_SENSITIVE_CANARIES = Object.freeze({
  marker: "ns-canary-marker/alpha+01",
  consumerKey: "ns-canary-consumer-key/01",
  certificateId: "ns-canary-cert-id/01",
  privateKeyPem: FIXTURE_PRIVATE_KEY_PEM,
  accessToken: "ns-canary-access/01",
  rotatedAccessToken: "ns-canary-access/02",
});

export function buildNetSuiteExportRecord(
  overrides?: Partial<AccountingExportRecord>,
): AccountingExportRecord {
  return {
    contractVersion: ACCOUNTING_EXPORT_CONTRACT_VERSION,
    exportKey: "ord-1001-sale",
    entryKind: "sale",
    entryDate: "2000-01-15",
    currency: "USD",
    sourceRef: "ord-1001",
    memo: "Storefront order ord-1001",
    lines: [
      { accountCode: "1100", side: "debit", amountMinor: 2505, memo: "Receivable" },
      { accountCode: "4000", side: "credit", amountMinor: 2000, memo: "Product revenue" },
      { accountCode: "2200", side: "credit", amountMinor: 505, taxCode: "TAX", memo: "Sales tax" },
    ],
    ...overrides,
  };
}
