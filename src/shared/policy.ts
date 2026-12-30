// Imported at runtime by the browser app: keep this module free of dependencies (especially zod).

export function isDrugHcpcs(code: { code_type: string; billing_code: string }) {
  return code.code_type === "HCPCS" && /^[JQC]\d{4}$/i.test(code.billing_code);
}

/** FDA NDCs are 10 or 11 digits once hyphens are removed; shorter "NDC" values are chargemaster IDs. */
export function isFdaNdc(code: { code_type: string; billing_code: string }) {
  return code.code_type === "NDC" && /^\d{10,11}$/.test(code.billing_code.replace(/-/g, ""));
}

/**
 * Codes that say only that a drug or item has no code of its own, so one covers many.
 *
 * From CMS's HCPCS file for January 2027 (updated November 24, 2026): in its list of codes "not
 * otherwise classified", each J, Q or C code and each other drug whose text gives no dose. A9150
 * (non-prescription drugs), A9270 (non-covered item) and J0799 are only in its full list. The two
 * CPT codes are the unlisted immune globulin and vaccine. A release has no official code texts to
 * tell by, so compare this with each new file:
 * https://www.cms.gov/medicare/coding-billing/healthcare-common-procedure-system/quarterly-update
 */
const CATCH_ALL = new Set(
  [
    "90399 90749",
    "A4641 A9150 A9152 A9153 A9270 A9597 A9598 A9599 A9698 A9699",
    "C1889 C2698 C2699 C9399",
    "J0799 J3490 J3590 J3591 J7199 J7599 J7699 J7799 J7999 J8498 J8499 J8597 J8999 J9999",
    "P9099 Q0181 Q0507 Q0508 Q0509 Q2039 Q4050 Q4051 Q4082 Q4100 Q4431 Q4432 Q4433 Q5009 Q9977",
  ].flatMap((codes) => codes.split(" ")),
);
export function isCatchAll(code: { code_type: string; billing_code: string }) {
  return /^(CPT|HCPCS)$/.test(code.code_type) && CATCH_ALL.has(code.billing_code.toUpperCase());
}

/** Whether the code stands for a group of items or services, as a revenue code or an APC does. */
export function isGroupCode(code: { code_type: string }) {
  return !/^(CPT|HCPCS|NDC|CDM|LOCAL)$/.test(code.code_type);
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
