import type { AddressValidationInput } from "@openlup/platform/shipping";
import type { LobUsVerificationResponsePayload } from "../server/index.js";

export const FIXTURE_LOB_API_KEY = "test_lob_canary_key_7a8b9c0d/+=999";
export const FIXTURE_PII_RECIPIENT = "Alex Canary Buyer";

export const FIXTURE_DELIVERABLE_INPUT: AddressValidationInput = {
  line1: "185 berry st ste 6100",
  city: "San Francisco",
  subdivision: "CA",
  postalCode: "94107",
  countryCode: "US",
  recipientName: FIXTURE_PII_RECIPIENT,
};

export const FIXTURE_DELIVERABLE_RESPONSE: LobUsVerificationResponsePayload = {
  id: "us_ver_01J9LOBDELIVERABLE",
  recipient: "ALEX CANARY BUYER",
  primary_line: "185 BERRY ST STE 6100",
  secondary_line: "",
  last_line: "SAN FRANCISCO CA 94107-1741",
  deliverability: "deliverable",
  components: {
    city: "SAN FRANCISCO",
    state: "CA",
    zip_code: "94107",
    zip_code_plus_4: "1741",
    address_type: "commercial",
  },
  deliverability_analysis: {
    dpv_confirmation: "Y",
    dpv_cmra: "N",
    dpv_vacant: "N",
    dpv_active: "Y",
    dpv_footnotes: ["AA", "BB"],
  },
};

export const FIXTURE_MISSING_UNIT_RESPONSE: LobUsVerificationResponsePayload = {
  id: "us_ver_01J9LOBMISSINGUNIT",
  primary_line: "210 KING ST",
  secondary_line: "",
  last_line: "SAN FRANCISCO CA 94107-1741",
  deliverability: "deliverable_missing_unit",
  components: {
    city: "SAN FRANCISCO",
    state: "CA",
    zip_code: "94107",
    zip_code_plus_4: "1741",
    address_type: "residential",
  },
  deliverability_analysis: {
    dpv_confirmation: "D",
    dpv_cmra: "N",
    dpv_vacant: "N",
    dpv_footnotes: ["AA", "N1"],
  },
};

export const FIXTURE_UNDELIVERABLE_INPUT: AddressValidationInput = {
  line1: "999999 NONEXISTENT BLVD",
  city: "Austin",
  subdivision: "TX",
  postalCode: "78701",
  countryCode: "US",
};

export const FIXTURE_UNDELIVERABLE_RESPONSE: LobUsVerificationResponsePayload = {
  id: "us_ver_01J9LOBUNDELIVERABLE",
  primary_line: "999999 NONEXISTENT BLVD",
  secondary_line: "",
  last_line: "AUSTIN TX 78701",
  deliverability: "undeliverable",
  components: {
    city: "AUSTIN",
    state: "TX",
    zip_code: "78701",
  },
  deliverability_analysis: {
    dpv_confirmation: "N",
    dpv_vacant: "Y",
    dpv_footnotes: ["A1", "M3"],
  },
};
