// Imported at runtime by the browser app: keep this module free of dependencies (especially zod).

export function isDrugHcpcs(code: { code_type: string; billing_code: string }) {
  return code.code_type === "HCPCS" && /^[JQC]\d{4}$/i.test(code.billing_code);
}

/** FDA NDCs are 10 or 11 digits once hyphens are removed; shorter "NDC" values are chargemaster IDs. */
export function isFdaNdc(code: { code_type: string; billing_code: string }) {
  return code.code_type === "NDC" && /^\d{10,11}$/.test(code.billing_code.replace(/-/g, ""));
}

/** Codes for whatever has no code of its own, by their official text. One covers many drugs. */
const CATCH_ALL = new Set([
  "CPT:90399", // Unlisted immune globulin
  "CPT:90749", // Unlisted vaccine
  "HCPCS:A4641", // Diagnostic radiopharmaceutical, not otherwise classified
  "HCPCS:A9150", // Non-prescription drugs
  "HCPCS:A9152", // Single vitamin, not otherwise specified
  "HCPCS:A9153", // Multiple vitamins, not otherwise specified
  "HCPCS:A9270", // Non-covered item or service
  "HCPCS:A9597", // PET radiopharmaceutical for tumors, not otherwise classified
  "HCPCS:A9598", // PET radiopharmaceutical, not for tumors, not otherwise classified
  "HCPCS:A9698", // Contrast material, not otherwise classified
  "HCPCS:A9699", // Therapeutic radiopharmaceutical, not otherwise classified
  "HCPCS:C9399", // Unclassified drugs or biologicals
  "HCPCS:J3490", // Unclassified drugs
  "HCPCS:J3590", // Unclassified biologics
  "HCPCS:J3591", // Unclassified drug for dialysis
  "HCPCS:J7199", // Clotting factor, not otherwise classified
  "HCPCS:J7599", // Immunosuppressive drug, not otherwise classified
  "HCPCS:J7699", // Inhalation drugs, not otherwise classified
  "HCPCS:J7799", // Other drugs given through equipment, not otherwise classified
  "HCPCS:J7999", // Compounded drug, not otherwise classified
  "HCPCS:J8498", // Rectal antiemetic, not otherwise specified
  "HCPCS:J8499", // Oral drug, not otherwise specified
  "HCPCS:J8597", // Oral antiemetic, not otherwise specified
  "HCPCS:J8999", // Oral cancer drug, not otherwise specified
  "HCPCS:J9999", // Cancer drugs, not otherwise classified
  "HCPCS:Q0181", // Unspecified oral antiemetic
  "HCPCS:Q4082", // Drug or biological, not otherwise classified
  "HCPCS:Q9977", // Compounded drug, not otherwise classified
]);
export function isCatchAll(code: { code_type: string; billing_code: string }) {
  return CATCH_ALL.has(`${code.code_type}:${code.billing_code}`.toUpperCase());
}

/** Whether the code itself says which drug it is. */
export function namesDrug(code: { code_type: string; billing_code: string }) {
  return (isFdaNdc(code) || isDrugHcpcs(code)) && !isCatchAll(code);
}

/** Whether amounts for the code mean nothing without a unit: any NDC, even one that names no drug. */
export function isDrugCode(code: { code_type: string; billing_code: string }) {
  return code.code_type === "NDC" || isDrugHcpcs(code);
}

/** A populated cohort without a median retains file evidence only. */
export function unrankedPrices(c: { price_cohort_n: number; cohort_p50: number | null }) {
  return c.price_cohort_n > 0 && c.cohort_p50 === null;
}

export const AMOUNT_BASES = [
  "negotiated_dollar",
  "v3_allowed_median",
  "v2_estimated_amount",
  "discounted_cash",
  "gross_charge",
  "deidentified_min",
  "deidentified_max",
] as const;

export const BILLING_CLASSES = ["facility", "professional", "both", "unknown"] as const;

export const SETTINGS = ["inpatient", "outpatient", "both"] as const;

export const COMPARABILITY_POLICY_V1 = {
  version: "v1",
  tier: "strict",
  /** Every field must match exactly (NULL matches NULL) for a rate to enter the cohort. */
  strict_match_fields: [
    "code_type",
    "billing_code",
    "code_set_signature",
    "setting",
    "billing_class",
    "amount_basis",
    "methodology",
    "modifiers",
    "drug_unit",
    "drug_type",
    "payer_canonical",
    "line_of_business",
  ],
  exclude_package_items_for_single_code: true,
  exclude_low_volume_allowed_amounts: true,
  exclude_sentinel_amounts: true,
  sentinel_amount_usd: 999_999_999,
  min_cohort_for_percentile: 2,
  quality_overlap_note: "insufficient evidence to distinguish under this policy",
  /** Strict fields a caller may explicitly relax under tier "relaxed"; each relaxation is badged. */
  relaxable_fields: [
    "setting",
    "billing_class",
    "methodology",
    "modifiers",
    "drug_unit",
    "drug_type",
    "code_set_signature",
  ],
} as const;

export function billingScopeNote(billingClass: (typeof BILLING_CLASSES)[number], relaxed: boolean) {
  if (relaxed)
    return "Billing classes may vary. Ask which facility and professional fees are included and which are billed separately.";
  switch (billingClass) {
    case "facility":
      return "These are facility rates. Professional fees may be billed separately.";
    case "professional":
      return "These are professional rates. Facility fees may be billed separately.";
    case "both":
      return "These rates cover facility and professional services. Confirm which clinicians may still bill separately.";
    case "unknown":
      return "The billing class is unspecified. Ask which facility and professional fees are included and which are billed separately.";
  }
}
