import type { CompanyIdentityLookupRequest } from "@openlup/platform/company-identity/contracts";
import type { ViesCheckVatResponse } from "../server/index.js";

/** Synthetic high-visibility canaries used to prove zero secret/PII leakage. */
export const VIES_TEST_CANARIES = Object.freeze({
  marker: ["vies", "canary", "marker", "eu+01"].join("-"),
  requesterVat: ["999", "CANARY", "888"].join(""),
});

export const FIXED_CLOCK_MS = Date.UTC(2030, 5, 15, 12, 0, 0);
export const FIXED_CLOCK_ISO = new Date(FIXED_CLOCK_MS).toISOString();

export const VIES_PL_REQUEST: CompanyIdentityLookupRequest = {
  country: "PL",
  identifierKind: "vat",
  identifierValue: "PL 525-234-40-78",
  purpose: "checkout_invoice",
};

export const VIES_DE_REQUEST: CompanyIdentityLookupRequest = {
  country: "DE",
  identifierKind: "eu_vat",
  identifierValue: "DE123456789",
  purpose: "checkout_invoice",
};

export const VIES_GR_REQUEST: CompanyIdentityLookupRequest = {
  country: "GR",
  identifierKind: "vat",
  identifierValue: "EL094014201",
  purpose: "customer_billing_profile",
};

export const VIES_HAPPY_PL_RESPONSE: ViesCheckVatResponse = {
  isValid: true,
  requestDate: FIXED_CLOCK_ISO,
  userError: "VALID",
  name: "OPENLUP DEMO SPOLKA Z O.O.",
  address: "UL. MARSZALKOWSKA 1\n00-001 WARSZAWA",
  requestIdentifier: "WAPIAAAA12345678",
  vatNumber: "5252344078",
  countryCode: "PL",
};

/** German VIES responses commonly redact name and address as "---". */
export const VIES_PARTIAL_DE_RESPONSE: ViesCheckVatResponse = {
  isValid: true,
  requestDate: FIXED_CLOCK_ISO,
  userError: "VALID",
  name: "---",
  address: "---",
  requestIdentifier: "WAPIAAAA87654321",
  vatNumber: "123456789",
  countryCode: "DE",
};

export const VIES_NOT_FOUND_RESPONSE: ViesCheckVatResponse = {
  isValid: false,
  requestDate: FIXED_CLOCK_ISO,
  userError: "VALID",
  name: "---",
  address: "---",
  vatNumber: "0000000000",
  countryCode: "PL",
};
