import { z } from "zod";

const parquetPath = z.string().regex(/\.parquet$/, "must be a .parquet file");

export const ManifestSchema = z.strictObject({
  snapshot_id: z.string().min(1),
  created_at: z.iso.datetime(),
  normalizer_version: z.string().min(1),
  is_synthetic_demo: z.boolean(),
  files: z.strictObject({
    mrf_sources: parquetPath,
    items: parquetPath,
    item_codes: parquetPath,
    rates: parquetPath,
    mrf_to_ccn: parquetPath,
    hospitals: parquetPath,
    quality_measures: parquetPath,
    financial_aid_policies: parquetPath,
  }),
});
export type Manifest = z.infer<typeof ManifestSchema>;

export const QualityMeasureSchema = z.object({
  facility_id: z.string().min(1),
  measure_id: z.string().min(1),
  measure_label: z.string(),
  score_raw: z.string().nullable(),
  score_numeric: z.number().nullable(),
  score_unit: z.enum(["stars_1_to_5", "ratio", "rate_per_1000", "percent", "linear_mean_0_100"]),
  scope: z.enum(["procedure_specific", "hospital_wide"]),
  direction: z.enum(["higher_is_better", "lower_is_better"]),
  reporting_period: z.string().min(1),
  compared_to_national: z.string().nullable(),
  lower_estimate: z.number().nullable(),
  higher_estimate: z.number().nullable(),
  denominator: z.number().nullable(),
  footnote: z.string().nullable(),
});
export type QualityMeasure = z.infer<typeof QualityMeasureSchema>;

const sha256 = z.string().regex(/^[0-9a-f]{64}$/);

/** Raw row from financial_aid_policies.parquet. OCR fields are drafts and never exposed. */
export const FinancialAidPolicySchema = z.object({
  ccn: z.string().min(1),
  policy_url: z.url(),
  pdf_sha256: sha256,
  page_number: z.number().int().positive(),
  ocr_excerpt: z.string().nullable(),
  ocr_fpl_free_care_max_pct: z.number().nullable(),
  ocr_fpl_discount_max_pct: z.number().nullable(),
});
export type FinancialAidPolicy = z.infer<typeof FinancialAidPolicySchema>;

/** Human-verified entry, valid only for the exact (ccn, pdf_sha256, page_number) it was checked against. */
export const VerifiedFinancialAidEntrySchema = z.strictObject({
  ccn: z.string().min(1),
  pdf_sha256: sha256,
  page_number: z.number().int().positive(),
  verified_excerpt: z.string().min(1),
  fpl_free_care_max_pct: z.number().nullable(),
  fpl_discount_max_pct: z.number().nullable(),
  verified_by: z.string().min(1),
  verified_at: z.iso.date(),
});
export type VerifiedFinancialAidEntry = z.infer<typeof VerifiedFinancialAidEntrySchema>;

export const FinancialAidConfigSchema = z.strictObject({
  allowed_policy_hosts: z.array(z.string().min(1)),
  entries: z.array(VerifiedFinancialAidEntrySchema),
});

export const FinancialAidExposureSchema = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("unverified_draft"), policy_url: z.url() }),
  z.strictObject({
    status: z.literal("verified"),
    policy_url: z.url(),
    page_number: z.number().int().positive(),
    verified_excerpt: z.string(),
    fpl_free_care_max_pct: z.number().nullable(),
    fpl_discount_max_pct: z.number().nullable(),
  }),
]);
export type FinancialAidExposure = z.infer<typeof FinancialAidExposureSchema>;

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
} as const;

const optionalField = z.string().min(1).nullable().default(null);

export const CompareQuerySchema = z.strictObject({
  code_type: z.string().min(1),
  billing_code: z.string().min(1),
  setting: z.enum(["inpatient", "outpatient", "both"]),
  billing_class: z.enum(["facility", "professional", "both"]),
  amount_basis: z.enum(["negotiated_dollar", "allowed_amount"]),
  methodology: z.string().min(1),
  modifiers: optionalField,
  drug_unit: optionalField,
  drug_type: optionalField,
  payer_canonical: z.string().min(1),
  line_of_business: z.string().min(1),
  measure_id: z.string().min(1),
  reporting_period: z.string().min(1),
  snapshot_id: z.string().min(1).optional(),
});
export type CompareQuery = z.infer<typeof CompareQuerySchema>;

const HospitalResultSchema = z.object({
  ccn: z.string(),
  hospital_name: z.string(),
  mrf_id: z.string(),
  campus_names: z.array(z.string()),
  shared_mrf_sibling: z.boolean(),
  mrf_median_usd: z.number(),
  mrf_min_usd: z.number(),
  mrf_max_usd: z.number(),
  eligible_row_count: z.number().int(),
  price_percentile_rank: z.number().nullable(),
  quality: QualityMeasureSchema.nullable(),
  pareto_nondominated: z.boolean().nullable(),
  quality_note: z.string().nullable(),
  financial_aid: FinancialAidExposureSchema.nullable(),
});
export type HospitalResult = z.infer<typeof HospitalResultSchema>;

export const ComparisonResultSchema = z.object({
  snapshot_id: z.string(),
  is_synthetic_demo: z.boolean(),
  policy_version: z.literal(COMPARABILITY_POLICY_V1.version),
  price_cohort_n: z.number().int(),
  rated_ccn_count: z.number().int(),
  cohort_p25: z.number().nullable(),
  cohort_p50: z.number().nullable(),
  cohort_p75: z.number().nullable(),
  quality_distinguishable: z.boolean(),
  hospitals: z.array(HospitalResultSchema),
  unrated_hospitals: z.array(HospitalResultSchema),
  excluded_rows: z.array(
    z.object({
      rate_id: z.string(),
      mrf_id: z.string(),
      amount_usd: z.number(),
      reason: z.string(),
    }),
  ),
});
export type ComparisonResult = z.infer<typeof ComparisonResultSchema>;

/** LLM output contract: the model may only pick from IDs we already computed deterministically. */
export function createBriefSelectionSchema(
  allowedClaimIds: readonly [string, ...string[]],
  allowedScriptPromptIds: readonly [string, ...string[]],
  maxClaims: number,
  maxPrompts: number,
) {
  return z.strictObject({
    claim_ids: z.array(z.enum(allowedClaimIds)).min(1).max(maxClaims),
    script_prompt_ids: z.array(z.enum(allowedScriptPromptIds)).max(maxPrompts),
  });
}
