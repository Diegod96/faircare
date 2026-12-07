import { z } from "zod";
import type { Manifest } from "./schemas.js";

export const NORMALIZER_VERSION = "2.1.0";

export const AmountBasisSchema = z.enum([
  "negotiated_dollar",
  "v3_allowed_median",
  "v2_estimated_amount",
  "discounted_cash",
  "gross_charge",
  "deidentified_min",
  "deidentified_max",
]);
export type AmountBasis = z.infer<typeof AmountBasisSchema>;

export const BillingClassSchema = z.enum(["facility", "professional", "both", "unknown"]);
export type BillingClass = z.infer<typeof BillingClassSchema>;

export const SettingSchema = z.enum(["inpatient", "outpatient", "both"]);
export type Setting = z.infer<typeof SettingSchema>;

export const MethodologySchema = z.enum([
  "case rate",
  "fee schedule",
  "percent of total billed charges",
  "per diem",
  "other",
]);
export type Methodology = z.infer<typeof MethodologySchema>;

export const LineOfBusinessSchema = z.enum([
  "commercial",
  "medicare_advantage",
  "medicaid_managed_care",
  "medicare_ffs",
  "medicaid_ffs",
  "tricare",
  "self_pay",
  "other",
]);
export type LineOfBusiness = z.infer<typeof LineOfBusinessSchema>;

export const HospitalEntryConfigSchema = z.strictObject({
  health_system: z.string().min(1),
  ccn: z.string().min(1),
  hospital_name: z.string().min(1),
  campus_names: z.array(z.string().min(1)).min(1),
  address: z.string().min(1),
  city: z.string().min(1),
  state: z.string().length(2),
  zip_code: z.string().min(5),
  lat: z.number().min(-90).max(90),
  lon: z.number().min(-180).max(180),
  coordinates_source: z.string().min(1),
  cms_hpt_url: z.url(),
  mrf_url: z.url(),
  mrf_url_source: z.enum(["live_cms_hpt", "archived_cms_hpt_fallback"]),
  type_2_npis: z.array(z.string().regex(/^\d{10}$/)).min(1),
  allowed_policy_hosts: z.array(z.string().min(1)).min(1),
  policy_url_hint: z.url().nullable(),
  is_unrated_specialty: z.boolean().default(false),
});
export type HospitalEntryConfig = z.infer<typeof HospitalEntryConfigSchema>;

export const HospitalsConfigSchema = z.strictObject({
  region: z.string().min(1),
  verified_on: z.iso.date(),
  hospitals: z.array(HospitalEntryConfigSchema).min(1),
});
export type HospitalsConfig = z.infer<typeof HospitalsConfigSchema>;

export const PayerAliasRuleSchema = z.strictObject({
  payer_canonical: z.string().min(1),
  line_of_business: LineOfBusinessSchema,
  payer_patterns: z.array(z.string().min(1)).min(1),
  plan_patterns: z.array(z.string().min(1)).optional(),
  exclude_plan_patterns: z.array(z.string().min(1)).optional(),
});
export type PayerAliasRule = z.infer<typeof PayerAliasRuleSchema>;

export const PayerAliasesConfigSchema = z.strictObject({
  version: z.string().min(1),
  rules: z.array(PayerAliasRuleSchema).min(1),
});
export type PayerAliasesConfig = z.infer<typeof PayerAliasesConfigSchema>;

export type MrfSourceRow = {
  mrf_id: string;
  source_url: string;
  mrf_content_hash: string;
  normalizer_version: string;
  schema_version: string;
  last_updated_on: string | null;
  hospital_name: string;
  reported_hospital_name: string;
  location_names: string[];
  type_2_npis: string[];
  financial_aid_policy_url: string | null;
  dropped_unmapped_code_rows: number;
  parse_warnings: string[];
};

export type ItemRow = {
  item_id: string;
  mrf_id: string;
  description: string;
  setting: Setting;
  is_package: boolean;
  code_set_signature: string;
  drug_unit: string | null;
  drug_type: string | null;
  unit_or_bundle_notes: string | null;
};

export type ItemCodeRow = {
  item_id: string;
  code_type: string;
  billing_code: string;
  code_system: string;
  source_release: string | null;
  license_rights: string;
};

export type RateRow = {
  rate_id: string;
  item_id: string;
  billing_class: BillingClass;
  amount_basis: AmountBasis;
  methodology: Methodology | null;
  modifiers: string | null;
  payer_raw: string | null;
  plan_raw: string | null;
  payer_canonical: string;
  line_of_business: LineOfBusiness;
  amount_usd: string | null;
  standard_charge_percentage: string | null;
  standard_charge_algorithm: string | null;
  allowed_p10: string | null;
  allowed_p90: string | null;
  count_raw: string | null;
  allowed_count_raw: string | null;
  low_volume: boolean | null;
  sentinel_excluded: boolean;
};

export type MrfToCcnRow = {
  mrf_id: string;
  ccn: string;
  campus_name: string;
  mapping_source: string;
};

export type HospitalRow = {
  ccn: string;
  hospital_name: string;
  hospital_type: string;
  health_system: string | null;
  address: string | null;
  city: string | null;
  state: string | null;
  zip_code: string | null;
  lat: number | null;
  lon: number | null;
  overall_rating: number | null;
  cms_last_updated: string | null;
};

/**
 * Explicit DuckDB column schemas for NDJSON -> Parquet loads.
 * Preserves leading-zero billing codes & CCNs as VARCHAR and money as DECIMAL(14,2).
 */
export const PARQUET_TABLE_COLUMNS: Record<keyof Manifest["files"], Record<string, string>> = {
  mrf_sources: {
    mrf_id: "VARCHAR",
    source_url: "VARCHAR",
    mrf_content_hash: "VARCHAR",
    normalizer_version: "VARCHAR",
    schema_version: "VARCHAR",
    last_updated_on: "VARCHAR",
    hospital_name: "VARCHAR",
    reported_hospital_name: "VARCHAR",
    location_names: "VARCHAR[]",
    type_2_npis: "VARCHAR[]",
    financial_aid_policy_url: "VARCHAR",
    dropped_unmapped_code_rows: "BIGINT",
    parse_warnings: "VARCHAR[]",
  },
  items: {
    item_id: "VARCHAR",
    mrf_id: "VARCHAR",
    description: "VARCHAR",
    setting: "VARCHAR",
    is_package: "BOOLEAN",
    code_set_signature: "VARCHAR",
    drug_unit: "VARCHAR",
    drug_type: "VARCHAR",
    unit_or_bundle_notes: "VARCHAR",
  },
  item_codes: {
    item_id: "VARCHAR",
    code_type: "VARCHAR",
    billing_code: "VARCHAR",
    code_system: "VARCHAR",
    source_release: "VARCHAR",
    license_rights: "VARCHAR",
  },
  rates: {
    rate_id: "VARCHAR",
    item_id: "VARCHAR",
    billing_class: "VARCHAR",
    amount_basis: "VARCHAR",
    methodology: "VARCHAR",
    modifiers: "VARCHAR",
    payer_raw: "VARCHAR",
    plan_raw: "VARCHAR",
    payer_canonical: "VARCHAR",
    line_of_business: "VARCHAR",
    amount_usd: "DECIMAL(14,2)",
    standard_charge_percentage: "DECIMAL(10,4)",
    standard_charge_algorithm: "VARCHAR",
    allowed_p10: "DECIMAL(14,2)",
    allowed_p90: "DECIMAL(14,2)",
    count_raw: "VARCHAR",
    allowed_count_raw: "VARCHAR",
    low_volume: "BOOLEAN",
    sentinel_excluded: "BOOLEAN",
  },
  mrf_to_ccn: {
    mrf_id: "VARCHAR",
    ccn: "VARCHAR",
    campus_name: "VARCHAR",
    mapping_source: "VARCHAR",
  },
  hospitals: {
    ccn: "VARCHAR",
    hospital_name: "VARCHAR",
    hospital_type: "VARCHAR",
    health_system: "VARCHAR",
    address: "VARCHAR",
    city: "VARCHAR",
    state: "VARCHAR",
    zip_code: "VARCHAR",
    lat: "DOUBLE",
    lon: "DOUBLE",
    overall_rating: "INTEGER",
    cms_last_updated: "VARCHAR",
  },
  quality_measures: {
    facility_id: "VARCHAR",
    measure_id: "VARCHAR",
    measure_label: "VARCHAR",
    score_raw: "VARCHAR",
    score_numeric: "DOUBLE",
    score_unit: "VARCHAR",
    scope: "VARCHAR",
    direction: "VARCHAR",
    reporting_period: "VARCHAR",
    compared_to_national: "VARCHAR",
    lower_estimate: "DOUBLE",
    higher_estimate: "DOUBLE",
    denominator: "INTEGER",
    footnote: "VARCHAR",
  },
  financial_aid_policies: {
    ccn: "VARCHAR",
    policy_url: "VARCHAR",
    pdf_sha256: "VARCHAR",
    page_number: "INTEGER",
    ocr_excerpt: "VARCHAR",
    ocr_fpl_free_care_max_pct: "DOUBLE",
    ocr_fpl_discount_max_pct: "DOUBLE",
    doc_type: "VARCHAR",
    parser_version: "VARCHAR",
  },
};
