import { z } from "zod";
import { AmountBasisSchema, BillingClassSchema, SettingSchema } from "./ingest-schemas.js";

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

/**
 * Accepts `rawUrl` only as https on the default port, without credentials, on one of
 * `allowedHosts` (exact, case-insensitive). Returns the parsed URL, or null when disallowed.
 */
export function parseAllowedPolicyUrl(rawUrl: string, allowedHosts: readonly string[]): URL | null {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.port !== "" || url.username !== "" || url.password !== "") {
    return null;
  }
  const host = url.hostname.toLowerCase();
  return allowedHosts.some((h) => h.toLowerCase() === host) ? url : null;
}

const policyRowBase = { ccn: z.string().min(1), policy_url: z.url() };

/**
 * Raw row from financial_aid_policies.parquet. OCR fields are drafts and never exposed.
 * PDF rows (doc_type "pdf", or null/absent in pre-Phase-6B snapshots) carry a page of an exact
 * PDF; "html_link" rows record a non-PDF policy page as a link only, with every PDF field null.
 */
export const FinancialAidPolicySchema = z.union([
  z.object({
    ...policyRowBase,
    doc_type: z.literal("pdf").nullable().optional(),
    pdf_sha256: sha256,
    page_number: z.number().int().positive(),
    ocr_excerpt: z.string().nullable(),
    ocr_fpl_free_care_max_pct: z.number().nullable(),
    ocr_fpl_discount_max_pct: z.number().nullable(),
    parser_version: z.string().nullable().optional(),
  }),
  z.object({
    ...policyRowBase,
    doc_type: z.literal("html_link"),
    pdf_sha256: z.null(),
    page_number: z.null(),
    ocr_excerpt: z.null(),
    ocr_fpl_free_care_max_pct: z.null(),
    ocr_fpl_discount_max_pct: z.null(),
    parser_version: z.null().optional(),
  }),
]);
export type FinancialAidPolicy = z.infer<typeof FinancialAidPolicySchema>;

/** One financial_aid_policies.parquet row, column for column (PARQUET_TABLE_COLUMNS order). */
export type FinancialAidPolicyRow = {
  ccn: string;
  policy_url: string;
  pdf_sha256: string | null;
  page_number: number | null;
  ocr_excerpt: string | null;
  ocr_fpl_free_care_max_pct: number | null;
  ocr_fpl_discount_max_pct: number | null;
  doc_type: "pdf" | "html_link" | null;
  parser_version: string | null;
};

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

export const RelaxableFieldSchema = z.enum(COMPARABILITY_POLICY_V1.relaxable_fields);
export type RelaxableField = z.infer<typeof RelaxableFieldSchema>;

export const PolicyTierSchema = z.enum(["strict", "relaxed"]);
export type PolicyTier = z.infer<typeof PolicyTierSchema>;

const optionalField = z.string().min(1).nullable().default(null);

export const CompareQuerySchema = z
  .strictObject({
    code_type: z.string().min(1),
    billing_code: z.string().min(1),
    setting: SettingSchema,
    billing_class: BillingClassSchema,
    amount_basis: AmountBasisSchema,
    methodology: optionalField,
    modifiers: optionalField,
    drug_unit: optionalField,
    drug_type: optionalField,
    payer_canonical: z.string().min(1),
    line_of_business: z.string().min(1),
    measure_id: z.string().min(1),
    reporting_period: z.string().min(1),
    tier: PolicyTierSchema.default("strict"),
    relaxed_dimensions: z.array(RelaxableFieldSchema).default([]),
    snapshot_id: z.string().min(1).optional(),
  })
  .superRefine((q, ctx) => {
    if (q.tier === "strict" && q.relaxed_dimensions.length > 0) {
      ctx.addIssue({
        code: "custom",
        path: ["relaxed_dimensions"],
        message: 'relaxing dimensions requires tier "relaxed"',
      });
    }
    if (q.tier === "relaxed" && q.relaxed_dimensions.length === 0) {
      ctx.addIssue({
        code: "custom",
        path: ["relaxed_dimensions"],
        message: 'tier "relaxed" must name at least one relaxed dimension',
      });
    }
  });
export type CompareQuery = z.infer<typeof CompareQuerySchema>;
export type CompareQueryInput = z.input<typeof CompareQuerySchema>;

export const HospitalResultSchema = z.object({
  ccn: z.string(),
  hospital_name: z.string(),
  health_system: z.string().nullable().default(null),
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
  relaxed_badges: z.array(z.string()).default([]),
  /** Rooftop coordinates; both null unless the hospital row carries a valid lat/lon pair. */
  latitude: z.number().min(-90).max(90).nullable().default(null),
  longitude: z.number().min(-180).max(180).nullable().default(null),
});
export type HospitalResult = z.infer<typeof HospitalResultSchema>;

export const ComparisonResultSchema = z.object({
  snapshot_id: z.string(),
  is_synthetic_demo: z.boolean(),
  policy_version: z.literal(COMPARABILITY_POLICY_V1.version),
  policy_tier: PolicyTierSchema.default("strict"),
  relaxed_dimensions: z.array(RelaxableFieldSchema).default([]),
  price_cohort_n: z.number().int(),
  rated_ccn_count: z.number().int(),
  rated_distinct_mrf_count: z.number().int(),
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
      amount_usd: z.number().nullable(),
      reason: z.string(),
    }),
  ),
});
export type ComparisonResult = z.infer<typeof ComparisonResultSchema>;

// ---- Phase 3: CMS shoppable-services catalog, provenance, and deterministic brief inputs ----

export const ShoppableCms70ServiceSchema = z.strictObject({
  service_id: z.string().min(1),
  category: z.enum([
    "evaluation_and_management",
    "laboratory_and_pathology",
    "radiology",
    "medicine_and_surgery",
  ]),
  code_type: z.enum(["CPT", "HCPCS", "MS-DRG"]),
  billing_codes: z.array(z.string().min(1)).nonempty(),
  consumer_label: z.string().min(1),
  code_status: z.enum(["active", "retired_fy2025", "scheduled_deletion_2027"]),
});
export type ShoppableCms70Service = z.infer<typeof ShoppableCms70ServiceSchema>;

export const ShoppableCms70ConfigSchema = z.strictObject({
  version: z.string().min(1),
  source: z.string().min(1),
  services: z.array(ShoppableCms70ServiceSchema),
});
export type ShoppableCms70Config = z.infer<typeof ShoppableCms70ConfigSchema>;

/** Accepts a real boolean or the HTTP query-string forms ("true"/"false"/"1"/"0"...). */
const queryBoolean = z.union([z.boolean(), z.stringbool()]);

export const CatalogQuerySchema = z.strictObject({
  q: z.string().min(1).optional(),
  code_type: z.string().min(1).optional(),
  cms70_only: queryBoolean.default(false),
  limit: z.coerce.number().int().min(1).max(100).default(25),
  snapshot_id: z.string().min(1).optional(),
});
export type CatalogQuery = z.infer<typeof CatalogQuerySchema>;

const CatalogDrugBillingOptionSchema = z.object({
  payer_canonical: z.string(),
  line_of_business: z.string(),
  amount_basis: z.string(),
  setting: z.string(),
  billing_class: z.string(),
  methodology: z.string().nullable(),
  modifiers: z.string().nullable(),
  drug_unit: z.string().min(1).nullable(),
  drug_type: z.string().min(1).nullable(),
});

export const CatalogResultSchema = z.object({
  snapshot_id: z.string(),
  is_synthetic_demo: z.boolean(),
  procedures: z.array(
    z.object({
      code_type: z.string(),
      billing_code: z.string(),
      consumer_label: z.string().nullable(),
      description: z.string().nullable(),
      is_cms70: z.boolean(),
      cms70_category: z.string().nullable(),
      available_mrf_count: z.number().int(),
      available_amount_bases: z.array(z.string()),
      available_settings: z.array(z.string()),
      available_billing_classes: z.array(z.string()),
      available_methodologies: z.array(z.string().nullable()).default([]),
      available_drug_billing: z.array(CatalogDrugBillingOptionSchema).default([]),
      available_relaxed_drug_billing: z.array(CatalogDrugBillingOptionSchema).optional(),
      match_score: z.number(),
    }),
  ),
  payers: z.array(
    z.object({
      payer_canonical: z.string(),
      line_of_business: z.string(),
      mrf_count: z.number().int(),
    }),
  ),
  measures: z.array(
    z.object({
      measure_id: z.string(),
      measure_label: z.string(),
      reporting_period: z.string(),
      scope: QualityMeasureSchema.shape.scope,
      direction: QualityMeasureSchema.shape.direction,
      score_unit: QualityMeasureSchema.shape.score_unit,
      rated_ccn_count: z.number().int(),
      rated_distinct_mrf_count: z.number().int(),
    }),
  ),
});
export type CatalogResult = z.infer<typeof CatalogResultSchema>;

export const ProvenanceQuerySchema = z.strictObject({
  snapshot_id: z.string().min(1),
  mrf_id: z.string().min(1).optional(),
  ccn: z.string().min(1).optional(),
  code_type: z.string().min(1).optional(),
  billing_code: z.string().min(1).optional(),
});
export type ProvenanceQuery = z.infer<typeof ProvenanceQuerySchema>;

export const ProvenanceResultSchema = z.object({
  snapshot_id: z.string(),
  is_synthetic_demo: z.boolean(),
  normalizer_version: z.string(),
  created_at: z.string(),
  mrf_sources: z.array(
    z.object({
      mrf_id: z.string(),
      source_url: z.string(),
      mrf_content_hash: z.string(),
      normalizer_version: z.string(),
      schema_version: z.string(),
      last_updated_on: z.string().nullable(),
      hospital_name: z.string(),
      location_names: z.array(z.string()),
      type_2_npis: z.array(z.string()),
      financial_aid_policy_url: z.string().nullable(),
      dropped_unmapped_code_rows: z.number().int(),
      parse_warnings: z.array(z.string()),
      ccn_mappings: z.array(
        z.object({
          ccn: z.string(),
          hospital_name: z.string().nullable(),
          health_system: z.string().nullable(),
          campus_name: z.string(),
          mapping_source: z.string(),
        }),
      ),
    }),
  ),
  code_provenance: z.array(
    z.object({
      code_type: z.string(),
      billing_code: z.string(),
      code_system: z.string(),
      source_release: z.string().nullable(),
      license_rights: z.string(),
    }),
  ),
  financial_aid: z.array(
    z.object({ ccn: z.string(), exposure: FinancialAidExposureSchema.nullable() }),
  ),
});
export type ProvenanceResult = z.infer<typeof ProvenanceResultSchema>;

export const BriefClaimSchema = z.strictObject({
  id: z.string().min(1),
  kind: z.enum([
    "price_low",
    "price_high",
    "price_spread",
    "quality_leader",
    "quality_indistinguishable",
    "hospital_summary",
    "caveat",
    "cohort_notice",
  ]),
  text: z.string().min(1),
  ccn: z.string().nullable(),
  mrf_id: z.string().nullable(),
  required_comparison_fact: z.boolean(),
  pinned: z.boolean(),
  requires: z.array(z.string()),
  source: z.strictObject({
    snapshot_id: z.string(),
    code_type: z.string(),
    billing_code: z.string(),
    amount_basis: z.string(),
    policy_tier: PolicyTierSchema,
    mrf_last_updated_on: z.string().nullable(),
    measure_id: z.string(),
    reporting_period: z.string(),
  }),
});
export type BriefClaim = z.infer<typeof BriefClaimSchema>;

export const InsuranceModeSchema = z.enum(["insured", "self_pay"]);
export type InsuranceMode = z.infer<typeof InsuranceModeSchema>;

export const ApprovedScriptPromptSchema = z.strictObject({
  id: z.string().min(1),
  insurance_mode: InsuranceModeSchema,
  topic: z.string().min(1),
  question: z.string().min(1),
  why_it_matters: z.string().min(1),
  policy_url: z.url().nullable(),
});
export type ApprovedScriptPrompt = z.infer<typeof ApprovedScriptPromptSchema>;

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

// ---- Phase 5: grounded AI (query interpretation + brief ID selection) ----

/** Public AI status: provider/model names and a patient disclosure, never keys or raw env. */
export const AiStatusSchema = z.strictObject({
  enabled: z.boolean(),
  provider: z.string().nullable(),
  model: z.string().nullable(),
  is_local: z.boolean(),
  disclosure: z.string().nullable(),
});
export type AiStatus = z.infer<typeof AiStatusSchema>;

export const HealthResultSchema = z.strictObject({
  ok: z.literal(true),
  snapshot_id: z.string(),
  is_synthetic_demo: z.boolean(),
  ai: AiStatusSchema,
});
export type HealthResult = z.infer<typeof HealthResultSchema>;

/** LLM output contract for query interpretation: search terms only, never prices or ratings. */
export const QueryTermsSchema = z.strictObject({
  procedure_query: z.string().trim().min(1).max(120),
  billing_code: z.string().trim().min(1).max(20).nullable(),
  payer_hint: z.string().trim().min(1).max(80).nullable(),
  setting: SettingSchema.nullable(),
  self_pay: z.boolean().nullable(),
});
export type QueryTerms = z.infer<typeof QueryTermsSchema>;

export const QueryInterpretRequestSchema = z.strictObject({
  query: z.string().trim().min(1).max(300),
  snapshot_id: z.string().min(1).optional(),
});
export type QueryInterpretRequest = z.infer<typeof QueryInterpretRequestSchema>;

export const QueryInterpretResponseSchema = z.strictObject({
  snapshot_id: z.string(),
  raw_query: z.string(),
  mode: z.enum(["ai", "fallback_local", "disabled_local"]),
  requires_confirmation: z.literal(true),
  provider: z.string().nullable(),
  model: z.string().nullable(),
  is_local: z.boolean(),
  disclosure: z.string().nullable(),
  fallback_reason: z.string().nullable(),
  interpreted_terms: QueryTermsSchema.nullable(),
  candidates: z.strictObject({
    procedures: CatalogResultSchema.shape.procedures,
    payer: CatalogResultSchema.shape.payers.element.nullable(),
    setting: SettingSchema.nullable(),
    amount_basis: AmountBasisSchema.nullable(),
  }),
});
export type QueryInterpretResponse = z.infer<typeof QueryInterpretResponseSchema>;

export const BriefRequestSchema = z
  .strictObject({
    snapshot_id: z.string().min(1),
    comparison_params: CompareQuerySchema,
    insurance_mode: InsuranceModeSchema,
  })
  .superRefine((r, ctx) => {
    const inner = r.comparison_params.snapshot_id;
    if (inner !== undefined && inner !== r.snapshot_id) {
      ctx.addIssue({
        code: "custom",
        path: ["comparison_params", "snapshot_id"],
        message: "must match snapshot_id",
      });
    }
  });
export type BriefRequest = z.infer<typeof BriefRequestSchema>;
export type BriefRequestInput = z.input<typeof BriefRequestSchema>;

export const BriefResponseSchema = z.strictObject({
  snapshot_id: z.string(),
  insurance_mode: InsuranceModeSchema,
  mode: z.enum(["ai", "deterministic_fallback", "deterministic_baseline"]),
  attempts: z.number().int().min(0).max(2),
  provider: z.string().nullable(),
  model: z.string().nullable(),
  is_local: z.boolean(),
  disclosure: z.string().nullable(),
  claims: z.array(BriefClaimSchema),
  script_prompts: z.array(ApprovedScriptPromptSchema),
});
export type BriefResponse = z.infer<typeof BriefResponseSchema>;
