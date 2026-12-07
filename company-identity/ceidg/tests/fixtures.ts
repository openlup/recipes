import type { CompanyIdentityLookupRequest } from "@openlup/platform/company-identity/contracts";
import type { CeidgSearchResponse, MfWhiteListResponse } from "../server/index.js";

/** Synthetic high-visibility canaries used to prove zero secret/PII leakage. */
export const CEIDG_TEST_CANARIES = Object.freeze({
  marker: ["ceidg", "canary", "marker", "pl+01"].join("-"),
  apiToken: ["ceidg", "canary", "jwt", "token", "777888"].join("_"),
});

export const FIXED_CLOCK_MS = Date.UTC(2030, 5, 15, 12, 0, 0);
export const FIXED_CLOCK_ISO = new Date(FIXED_CLOCK_MS).toISOString();

export const VALID_PL_NIP = "5252344078" as const;
export const VALID_PL_REGON = "012100784" as const;

export const CEIDG_NIP_REQUEST: CompanyIdentityLookupRequest = {
  country: "PL",
  identifierKind: "nip",
  identifierValue: "PL 525-234-40-78",
  purpose: "checkout_invoice",
};

export const CEIDG_REGON_REQUEST: CompanyIdentityLookupRequest = {
  country: "PL",
  identifierKind: "regon",
  identifierValue: "012-100-784",
  purpose: "customer_billing_profile",
};

export const MF_WHITELIST_FOUND_RESPONSE: MfWhiteListResponse = {
  result: {
    subject: {
      name: "OPENLUP POLSKA SPOLKA Z O.O.",
      nip: VALID_PL_NIP,
      statusVat: "Czynny",
      regon: VALID_PL_REGON,
      residenceAddress: "UL. PROSTA 20, 00-850 WARSZAWA",
    },
    requestId: "mf-req-20300615-001",
    requestDateTime: "15-06-2030 12:00:00",
  },
};

export const MF_WHITELIST_PARTIAL_RESPONSE: MfWhiteListResponse = {
  result: {
    subject: {
      name: "JAN KOWALSKI USLUGI",
      nip: VALID_PL_NIP,
      statusVat: "Zwolniony",
      regon: VALID_PL_REGON,
      residenceAddress: null,
      workingAddress: null,
    },
    requestId: "mf-req-20300615-002",
    requestDateTime: "15-06-2030 12:00:00",
  },
};

export const MF_WHITELIST_EMPTY_RESPONSE: MfWhiteListResponse = {
  result: {
    subject: null,
    requestId: "mf-req-20300615-003",
    requestDateTime: "15-06-2030 12:00:00",
  },
};

export const CEIDG_V2_FOUND_RESPONSE: CeidgSearchResponse = {
  firma: [
    {
      id: "ceidg-uuid-001",
      nazwa: "JAN KOWALSKI USLUGI",
      status: "AKTYWNY",
      wlasciciel: {
        nip: VALID_PL_NIP,
        regon: VALID_PL_REGON,
        imie: "Jan",
        nazwisko: "Kowalski",
      },
      adresDzialalnosci: {
        ulica: "ul. Marszalkowska",
        budynek: "10",
        lokal: "2",
        kod: "00-001",
        miasto: "Warszawa",
        kraj: "PL",
      },
    },
  ],
};
