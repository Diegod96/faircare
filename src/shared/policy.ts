// Imported at runtime by the browser app: keep this module free of dependencies (especially zod).

export function isDrugHcpcs(code: { code_type: string; billing_code: string }) {
  return code.code_type === "HCPCS" && /^[JQC]\d{4}$/i.test(code.billing_code);
}

/** FDA NDCs are 10 or 11 digits once hyphens are removed; shorter "NDC" values are chargemaster IDs. */
export function isFdaNdc(code: { code_type: string; billing_code: string }) {
  return code.code_type === "NDC" && /^\d{10,11}$/.test(code.billing_code.replace(/-/g, ""));
}

/** Whether the code itself says which drug it is. */
export function namesDrug(code: { code_type: string; billing_code: string }) {
  return isFdaNdc(code) || isDrugHcpcs(code);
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
