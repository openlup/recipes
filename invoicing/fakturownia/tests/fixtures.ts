import { createHash } from "node:crypto";
import type {
  InvoiceFacts,
  InvoiceIdentity,
  InvoiceProof,
  InvoiceProviderPort,
} from "@openlup/platform/invoicing/contracts";
import {
  FAKTUROWNIA_PROVIDER_REF,
  createFakturowniaHttpClient,
  createFakturowniaInvoiceProvider,
  fakturowniaInvoiceCapabilities,
  type FakturowniaCreateInvoicePayload,
  type FakturowniaInvoiceRecord,
} from "../server/index.js";

/** Synthetic high-visibility canaries used to prove zero secret/PII leakage. */
export const FAKTUROWNIA_TEST_CANARIES = Object.freeze({
  marker: ["fakturownia", "canary", "marker", "pl+01"].join("-"),
  apiToken: ["fk", "canary", "api", "token", "987654"].join("_"),
  accountSubdomain: "openlup-test-tenant",
  buyerEmail: "canary.buyer+invoice@example.test",
  buyerTaxId: "PL5252344078",
});

export const FIXED_CLOCK_MS = Date.UTC(2030, 5, 15, 12, 0, 0);
export const FIXED_CLOCK_ISO = new Date(FIXED_CLOCK_MS).toISOString();

export function expectedProof(
  scope: string,
  parts: readonly (string | null | undefined)[],
): InvoiceProof {
  const digest = createHash("sha256")
    .update([FAKTUROWNIA_PROVIDER_REF, scope, ...parts.map((p) => p ?? "")].join("|"))
    .digest("hex");
  return {
    evidenceRef: `fakturownia:${scope}:${digest.slice(0, 16)}`,
    fingerprint: `sha256:${digest}`,
    observedAt: FIXED_CLOCK_ISO,
  };
}

export const SAMPLE_INVOICE_FACTS: InvoiceFacts = {
  factRevision: "rev-2030-06-15-01",
  policyVersion: "pl-vat-v1",
  refs: {
    orderId: "ord-1001",
    orderRef: "ORD-2030-1001",
    invoiceRef: "inv-1001",
  },
  dates: {
    issueDate: "2030-06-15",
    sellDate: "2030-06-15",
    handedOverAt: "2030-06-15T10:00:00.000Z",
    paymentCompletedAt: "2030-06-15T09:55:00.000Z",
  },
  documentKind: "vat",
  clearanceRequired: false,
  currency: "PLN",
  buyer: {
    name: "Jan Kowalski",
    email: FAKTUROWNIA_TEST_CANARIES.buyerEmail,
    taxIdentifier: { scheme: "pl_nip", value: FAKTUROWNIA_TEST_CANARIES.buyerTaxId },
    companyName: "Kowalski Sp. z o.o.",
    address: {
      line1: "ul. Marszalkowska 1",
      postalCode: "00-001",
      city: "Warszawa",
      country: "PL",
    },
  },
  seller: {
    name: "OpenLup Demo Store Sp. z o.o.",
    address: {
      line1: "ul. Prosta 20",
      postalCode: "00-850",
      city: "Warszawa",
    },
    taxIdentifier: { scheme: "pl_nip", value: "5250001009" },
    bankAccount: "PL61109010140000071219812874",
    routingRef: "dept-1",
  },
  payment: {
    intentRef: "pi-1001",
    providerRef: "tpay",
    providerPaymentRef: "tr-1001",
    amountMinor: 12300,
    currency: "PLN",
    localSettlementState: "matched",
  },
  orderMoney: {
    subtotalMinor: 10000,
    discountMinor: 0,
    shippingMinor: 2300,
    shippingDiscountMinor: 0,
    totalMinor: 12300,
  },
  lines: [
    {
      description: "Monthly Subscription Box",
      quantity: 1,
      quantityUnit: "szt",
      unitNetMinor: 8130,
      unitGrossMinor: 10000,
      totalNetMinor: 8130,
      totalTaxMinor: 1870,
      totalGrossMinor: 10000,
      taxRateBps: 2300,
      positionKind: "item",
      catalogTotalGrossMinor: 10000,
      discountAllocatedMinor: 0,
      shippingGrossMinor: null,
      shippingDiscountMinor: null,
    },
    {
      description: "Courier Delivery",
      quantity: 1,
      quantityUnit: "szt",
      unitNetMinor: 1870,
      unitGrossMinor: 2300,
      totalNetMinor: 1870,
      totalTaxMinor: 430,
      totalGrossMinor: 2300,
      taxRateBps: 2300,
      positionKind: "delivery",
      catalogTotalGrossMinor: null,
      discountAllocatedMinor: null,
      shippingGrossMinor: 2300,
      shippingDiscountMinor: 0,
    },
  ],
  totalNetMinor: 10000,
  totalTaxMinor: 2300,
  totalGrossMinor: 12300,
  chargedTotalGrossMinor: 12300,
};

export const ISSUE_IDENTITY_HAPPY: InvoiceIdentity & {
  readonly operation: "issue";
  readonly correctionRef: null;
  readonly parentProviderDocumentRef: null;
} = {
  providerRef: FAKTUROWNIA_PROVIDER_REF,
  requestKey: "req-issue-1001",
  providerCreateIdentity: "oid-issue-1001",
  factRevision: SAMPLE_INVOICE_FACTS.factRevision,
  orderRef: "ORD-2030-1001",
  invoiceRef: "inv-1001",
  operation: "issue",
  correctionRef: null,
  parentProviderDocumentRef: null,
};

export const ISSUE_IDENTITY_UNKNOWN_RECOVERY: InvoiceIdentity & {
  readonly operation: "issue";
  readonly correctionRef: null;
  readonly parentProviderDocumentRef: null;
} = {
  ...ISSUE_IDENTITY_HAPPY,
  requestKey: "req-issue-unknown-1002",
  providerCreateIdentity: "oid-unknown-readback-issue",
  invoiceRef: "inv-1002",
};

export const ISSUE_IDENTITY_ABSENT: InvoiceIdentity = {
  ...ISSUE_IDENTITY_HAPPY,
  requestKey: "req-issue-absent-1003",
  providerCreateIdentity: "oid-absent-1003",
  invoiceRef: "inv-1003",
};

export const CORRECTION_IDENTITY_HAPPY: InvoiceIdentity & {
  readonly operation: "full_reversal";
  readonly correctionRef: string;
  readonly parentProviderDocumentRef: string;
} = {
  providerRef: FAKTUROWNIA_PROVIDER_REF,
  requestKey: "req-corr-1001",
  providerCreateIdentity: "oid-corr-1001",
  factRevision: SAMPLE_INVOICE_FACTS.factRevision,
  orderRef: "ORD-2030-1001",
  invoiceRef: "inv-1001",
  operation: "full_reversal",
  correctionRef: "corr-1001",
  parentProviderDocumentRef: "9001",
};

export const CORRECTION_IDENTITY_PARENT_MISMATCH: InvoiceIdentity & {
  readonly operation: "full_reversal";
  readonly correctionRef: string;
  readonly parentProviderDocumentRef: string;
} = {
  ...CORRECTION_IDENTITY_HAPPY,
  parentProviderDocumentRef: "9999",
};

export const CORRECTION_IDENTITY_UNKNOWN_RECOVERY: InvoiceIdentity & {
  readonly operation: "full_reversal";
  readonly correctionRef: string;
  readonly parentProviderDocumentRef: string;
} = {
  ...CORRECTION_IDENTITY_HAPPY,
  requestKey: "req-corr-unknown-1002",
  providerCreateIdentity: "oid-unknown-readback-corr",
  correctionRef: "corr-1002",
};

export const VOID_IDENTITY: InvoiceIdentity & { readonly operation: "remote_void" } = {
  providerRef: FAKTUROWNIA_PROVIDER_REF,
  requestKey: "req-void-1001",
  providerCreateIdentity: "oid-issue-1001",
  factRevision: SAMPLE_INVOICE_FACTS.factRevision,
  orderRef: "ORD-2030-1001",
  invoiceRef: "inv-1001",
  operation: "remote_void",
  correctionRef: null,
  parentProviderDocumentRef: null,
};

export interface FakeFakturowniaHarness {
  readonly provider: InvoiceProviderPort;
  readonly readWriteCount: () => number;
  readonly readTotalCalls: () => number;
  readonly recordedPayloads: readonly FakturowniaCreateInvoicePayload[];
}

export function createFakturowniaHarness(options?: {
  readonly unknownReadbackOids?: readonly string[];
  readonly seedRecords?: readonly FakturowniaInvoiceRecord[];
  readonly failPostWithStatus?: number;
}): FakeFakturowniaHarness {
  const store: FakturowniaInvoiceRecord[] = [...(options?.seedRecords ?? [])];
  const unknownOids = new Set(
    options?.unknownReadbackOids ?? [
      ISSUE_IDENTITY_UNKNOWN_RECOVERY.providerCreateIdentity,
      CORRECTION_IDENTITY_UNKNOWN_RECOVERY.providerCreateIdentity,
    ],
  );
  const recordedPayloads: FakturowniaCreateInvoicePayload[] = [];
  let writeCount = 0;
  let totalCalls = 0;
  let nextId = 9001;

  const client = createFakturowniaHttpClient({
    accountSubdomain: FAKTUROWNIA_TEST_CANARIES.accountSubdomain,
    apiToken: FAKTUROWNIA_TEST_CANARIES.apiToken,
    clock: () => FIXED_CLOCK_MS,
    fetchImpl: async (url, init) => {
      totalCalls += 1;
      const parsed = new URL(String(url));
      const method = (init?.method ?? "GET").toUpperCase();

      if (method === "POST" && parsed.pathname === "/invoices.json") {
        writeCount += 1;
        if (options?.failPostWithStatus !== undefined) {
          return new Response(
            JSON.stringify({
              message: `error ${FAKTUROWNIA_TEST_CANARIES.apiToken} ${FAKTUROWNIA_TEST_CANARIES.marker}`,
            }),
            { status: options.failPostWithStatus },
          );
        }
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          api_token?: string;
          invoice?: FakturowniaCreateInvoicePayload;
        };
        if (body.api_token !== FAKTUROWNIA_TEST_CANARIES.apiToken || !body.invoice) {
          return new Response(JSON.stringify({ message: "unauthorized" }), { status: 401 });
        }
        recordedPayloads.push(body.invoice);
        const id = nextId;
        nextId += 1;
        const number =
          body.invoice.kind === "correction" ? `FK/${id}/06/2030` : `FV/${id}/06/2030`;
        const record: FakturowniaInvoiceRecord = {
          id,
          number,
          kind: body.invoice.kind,
          oid: body.invoice.oid,
          from_invoice_id: body.invoice.from_invoice_id ?? null,
          currency: body.invoice.currency,
        };
        store.push(record);
        return new Response(JSON.stringify(record), {
          status: 201,
          headers: { "content-type": "application/json" },
        });
      }

      if (method === "GET" && parsed.pathname === "/invoices.json") {
        if (parsed.searchParams.get("api_token") !== FAKTUROWNIA_TEST_CANARIES.apiToken) {
          return new Response(JSON.stringify({ message: "unauthorized" }), { status: 401 });
        }
        const oid = parsed.searchParams.get("oid") ?? "";
        if (unknownOids.has(oid)) {
          return new Response(
            JSON.stringify({
              message: `upstream unavailable ${FAKTUROWNIA_TEST_CANARIES.apiToken} ${FAKTUROWNIA_TEST_CANARIES.marker}`,
            }),
            { status: 503 },
          );
        }
        const matches = store.filter((r) => r.oid === oid);
        return new Response(JSON.stringify(matches), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }

      return new Response(JSON.stringify({ message: "not found" }), { status: 404 });
    },
  });

  const provider = createFakturowniaInvoiceProvider({
    client,
    departmentId: "dept-default",
    clock: () => FIXED_CLOCK_MS,
  });

  return {
    provider,
    readWriteCount: () => writeCount,
    readTotalCalls: () => totalCalls,
    recordedPayloads,
  };
}

export function createFakturowniaConformanceSubject() {
  const harness = createFakturowniaHarness();

  return {
    subjectId: "fakturownia-rest-v1",
    capability: fakturowniaInvoiceCapabilities,
    provider: harness.provider,
    readWriteCount: harness.readWriteCount,
    sensitiveValues: [
      FAKTUROWNIA_TEST_CANARIES.marker,
      FAKTUROWNIA_TEST_CANARIES.apiToken,
      FAKTUROWNIA_TEST_CANARIES.buyerEmail,
      FAKTUROWNIA_TEST_CANARIES.buyerTaxId,
    ],
    fixtures: {
      issue: [
        {
          input: {
            identity: ISSUE_IDENTITY_HAPPY,
            facts: SAMPLE_INVOICE_FACTS,
            recoveryLookupRequired: false,
          },
          expected: {
            kind: "issued" as const,
            identity: ISSUE_IDENTITY_HAPPY,
            providerDocumentRef: "9001",
            providerDocumentNumber: "FV/9001/06/2030",
            proof: expectedProof("issue_created", [
              ISSUE_IDENTITY_HAPPY.providerCreateIdentity,
              "9001",
              "FV/9001/06/2030",
            ]),
            replayed: false,
          },
          replay: true,
        },
        {
          input: {
            identity: ISSUE_IDENTITY_UNKNOWN_RECOVERY,
            facts: SAMPLE_INVOICE_FACTS,
            recoveryLookupRequired: true,
          },
          expected: {
            kind: "unknown" as const,
            identity: ISSUE_IDENTITY_UNKNOWN_RECOVERY,
            code: "unknown" as const,
            effectMayHaveSucceeded: true as const,
          },
        },
      ],
      correction: [
        {
          input: {
            identity: CORRECTION_IDENTITY_HAPPY,
            before: SAMPLE_INVOICE_FACTS,
            after: { totalNetMinor: 0 as const, totalTaxMinor: 0 as const, totalGrossMinor: 0 as const },
            reason: "Customer full refund",
            recoveryLookupRequired: false,
          },
          expected: {
            kind: "issued" as const,
            identity: CORRECTION_IDENTITY_HAPPY,
            providerDocumentRef: "9002",
            providerDocumentNumber: "FK/9002/06/2030",
            proof: expectedProof("correction_created", [
              CORRECTION_IDENTITY_HAPPY.providerCreateIdentity,
              CORRECTION_IDENTITY_HAPPY.parentProviderDocumentRef,
              "9002",
              "FK/9002/06/2030",
            ]),
            replayed: false,
          },
          replay: true,
        },
        {
          input: {
            identity: CORRECTION_IDENTITY_PARENT_MISMATCH,
            before: SAMPLE_INVOICE_FACTS,
            after: { totalNetMinor: 0 as const, totalTaxMinor: 0 as const, totalGrossMinor: 0 as const },
            reason: "Customer full refund",
            recoveryLookupRequired: true,
          },
          expected: {
            kind: "refused" as const,
            identity: CORRECTION_IDENTITY_PARENT_MISMATCH,
            code: "parent_mismatch" as const,
            retryable: false,
            effectMayHaveSucceeded: false as const,
          },
        },
        {
          input: {
            identity: CORRECTION_IDENTITY_UNKNOWN_RECOVERY,
            before: SAMPLE_INVOICE_FACTS,
            after: { totalNetMinor: 0 as const, totalTaxMinor: 0 as const, totalGrossMinor: 0 as const },
            reason: "Customer full refund",
            recoveryLookupRequired: true,
          },
          expected: {
            kind: "unknown" as const,
            identity: CORRECTION_IDENTITY_UNKNOWN_RECOVERY,
            code: "unknown" as const,
            effectMayHaveSucceeded: true as const,
          },
        },
      ],
      readback: [
        {
          input: ISSUE_IDENTITY_HAPPY,
          expected: {
            kind: "found" as const,
            identity: ISSUE_IDENTITY_HAPPY,
            providerDocumentRef: "9001",
            providerDocumentNumber: "FV/9001/06/2030",
            proof: expectedProof("read_found", [
              ISSUE_IDENTITY_HAPPY.providerCreateIdentity,
              "issue",
              "9001",
              "FV/9001/06/2030",
            ]),
          },
        },
        {
          input: ISSUE_IDENTITY_ABSENT,
          expected: {
            kind: "absent" as const,
            identity: ISSUE_IDENTITY_ABSENT,
            evidence: {
              ...expectedProof("read_absent", [
                ISSUE_IDENTITY_ABSENT.providerCreateIdentity,
                "issue",
                ISSUE_IDENTITY_ABSENT.factRevision,
                null,
              ]),
              exact: true as const,
              complete: true as const,
              scope: ISSUE_IDENTITY_ABSENT,
            },
          },
        },
        {
          input: ISSUE_IDENTITY_UNKNOWN_RECOVERY,
          expected: {
            kind: "unknown" as const,
            identity: ISSUE_IDENTITY_UNKNOWN_RECOVERY,
            code: "unknown" as const,
          },
        },
        {
          input: CORRECTION_IDENTITY_UNKNOWN_RECOVERY,
          expected: {
            kind: "unknown" as const,
            identity: CORRECTION_IDENTITY_UNKNOWN_RECOVERY,
            code: "unknown" as const,
          },
        },
      ],
      void: [
        {
          input: VOID_IDENTITY,
          expected: {
            kind: "unsupported" as const,
            code: "unsupported" as const,
            retryable: false as const,
            effectMayHaveSucceeded: false as const,
          },
        },
      ],
    },
  };
}
