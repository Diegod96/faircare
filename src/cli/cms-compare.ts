import type { HospitalEntryConfig, HospitalRow } from "../shared/ingest-schemas.js";
import { type QualityMeasure, QualityMeasureSchema } from "../shared/schemas.js";
import { fetchJson } from "./http.js";
import { streamReferenceCsv } from "./reference-csv.js";

const DKAN_METASTORE = "https://data.cms.gov/provider-data/api/1/metastore/schemas/dataset/items";

export const CMS_DATASET_IDS = {
  generalInfo: "xubh-q36u",
  complications: "ynj2-r877",
  hcahps: "dgck-syfz",
} as const;

/** Thrown when CMS publishes a measure ID we have no unit/scope/direction mapping for. */
export class UnmappedScoreUnitError extends Error {
  readonly datasetId: string;
  readonly measureId: string;

  constructor(datasetId: string, measureId: string) {
    super(`Unmapped CMS measure ID "${measureId}" in dataset ${datasetId}`);
    this.name = "UnmappedScoreUnitError";
    this.datasetId = datasetId;
    this.measureId = measureId;
  }
}

type ScoreUnit = QualityMeasure["score_unit"];
type Scope = QualityMeasure["scope"];
type Direction = QualityMeasure["direction"];

const GENERAL_INFO_COLUMNS = [
  "Facility ID",
  "Facility Name",
  "Hospital Type",
  "Address",
  "City/Town",
  "State",
  "ZIP Code",
  "Hospital overall rating",
  "Hospital overall rating footnote",
] as const;
const COMPLICATION_COLUMNS = [
  "Facility ID",
  "Measure ID",
  "Measure Name",
  "Score",
  "Start Date",
  "End Date",
  "Compared to National",
  "Lower Estimate",
  "Higher Estimate",
  "Denominator",
  "Footnote",
] as const;
const HCAHPS_COLUMNS = [
  "Facility ID",
  "HCAHPS Measure ID",
  "HCAHPS Question",
  "HCAHPS Answer Description",
  "Patient Survey Star Rating",
  "Patient Survey Star Rating Footnote",
  "HCAHPS Answer Percent",
  "HCAHPS Answer Percent Footnote",
  "HCAHPS Linear Mean Value",
  "Number of Completed Surveys",
  "Start Date",
  "End Date",
] as const;

// ---------------------------------------------------------------------------------------------
// Complications and Deaths (ynj2-r877): every measure is lower-is-better.
// ---------------------------------------------------------------------------------------------

type ComplicationMeta = { score_unit: ScoreUnit; scope: Scope };

const pct = (scope: Scope): ComplicationMeta => ({ score_unit: "percent", scope });
const per1000: ComplicationMeta = { score_unit: "rate_per_1000", scope: "hospital_wide" };

const COMPLICATION_MEASURES: ReadonlyMap<string, ComplicationMeta> = new Map([
  ["COMP_HIP_KNEE", pct("procedure_specific")],
  ["MORT_30_CABG", pct("procedure_specific")],
  ["MORT_30_AMI", pct("procedure_specific")],
  ["MORT_30_COPD", pct("procedure_specific")],
  ["MORT_30_HF", pct("procedure_specific")],
  ["MORT_30_PN", pct("procedure_specific")],
  ["MORT_30_STK", pct("procedure_specific")],
  ["Hybrid_HWM", pct("hospital_wide")],
  ["ISCMR", per1000],
  ["PSI_03", per1000],
  ["PSI_06", per1000],
  ["PSI_08", per1000],
  ["PSI_09", per1000],
  ["PSI_10", per1000],
  ["PSI_11", per1000],
  ["PSI_12", per1000],
  ["PSI_13", per1000],
  ["PSI_14", per1000],
  ["PSI_15", per1000],
  ["PSI_90", { score_unit: "ratio", scope: "hospital_wide" }],
]);

// ---------------------------------------------------------------------------------------------
// HCAHPS Patient Survey (dgck-syfz): exact 107-ID catalog, all hospital-wide.
// ---------------------------------------------------------------------------------------------

type HcahpsMeta = {
  valueColumn: (typeof HCAHPS_COLUMNS)[number];
  footnoteColumn: (typeof HCAHPS_COLUMNS)[number] | null;
  score_unit: ScoreUnit;
  direction: Direction | "neutral";
};

const STAR_META: HcahpsMeta = {
  valueColumn: "Patient Survey Star Rating",
  footnoteColumn: "Patient Survey Star Rating Footnote",
  score_unit: "stars_1_to_5",
  direction: "higher_is_better",
};
const LINEAR_META: HcahpsMeta = {
  valueColumn: "HCAHPS Linear Mean Value",
  footnoteColumn: null,
  score_unit: "linear_mean_0_100",
  direction: "higher_is_better",
};
const percentMeta = (direction: HcahpsMeta["direction"]): HcahpsMeta => ({
  valueColumn: "HCAHPS Answer Percent",
  footnoteColumn: "HCAHPS Answer Percent Footnote",
  score_unit: "percent",
  direction,
});

const HCAHPS_STAR_IDS = [
  "H_STAR_RATING",
  "H_COMP_1_STAR_RATING",
  "H_COMP_2_STAR_RATING",
  "H_COMP_3_STAR_RATING",
  "H_COMP_5_STAR_RATING",
  "H_COMP_6_STAR_RATING",
  "H_COMP_8_STAR_RATING",
  "H_COMP_9_STAR_RATING",
  "H_SYMP_STAR_RATING",
  "H_CLEAN_STAR_RATING",
  "H_HSP_RATING_STAR_RATING",
  "H_RECMND_STAR_RATING",
] as const;

const HCAHPS_LINEAR_IDS = [
  "H_COMP_1_LINEAR_SCORE",
  "H_COMP_2_LINEAR_SCORE",
  "H_COMP_3_LINEAR_SCORE",
  "H_COMP_5_LINEAR_SCORE",
  "H_COMP_6_LINEAR_SCORE",
  "H_COMP_8_LINEAR_SCORE",
  "H_COMP_9_LINEAR_SCORE",
  "H_SYMP_LINEAR_SCORE",
  "H_CLEAN_LINEAR_SCORE",
  "H_HSP_RATING_LINEAR_SCORE",
  "H_RECMND_LINEAR_SCORE",
] as const;

/** Answer-percent suffix -> direction. "neutral" middle-box answers are recognized but not emitted. */
type SuffixDirections = Readonly<Record<string, HcahpsMeta["direction"]>>;
const ALWAYS_USUALLY_NEVER: SuffixDirections = {
  _A_P: "higher_is_better",
  _U_P: "neutral",
  _SN_P: "lower_is_better",
};
const YES_NO: SuffixDirections = { _Y_P: "higher_is_better", _N_P: "lower_is_better" };
const DEFINITELY_SOMEWHAT_NO: SuffixDirections = {
  _Y_D_P: "higher_is_better",
  _Y_SW_P: "neutral",
  _N_P: "lower_is_better",
};

const HCAHPS_PERCENT_GROUPS: ReadonlyArray<
  readonly [stems: readonly string[], suffixes: SuffixDirections]
> = [
  [
    [
      "H_COMP_1",
      "H_COMP_2",
      "H_COMP_3",
      "H_COMP_5",
      "H_COMP_8",
      "H_COMP_9",
      "H_NURSE_RESPECT",
      "H_NURSE_LISTEN",
      "H_NURSE_EXPLAIN",
      "H_DOCTOR_RESPECT",
      "H_DOCTOR_LISTEN",
      "H_DOCTOR_EXPLAIN",
      "H_REST_ENV",
      "H_REST_QUIET_HSP",
      "H_INFORM_STAY",
      "H_HSP_STAFF",
      "H_BATH_HELP",
      "H_RIGHT_AWAY",
      "H_MED_FOR",
      "H_SIDE_EFFECTS",
      "H_CLEAN_HSP",
    ],
    ALWAYS_USUALLY_NEVER,
  ],
  [["H_COMP_6", "H_DISCH_HELP", "H_SYMPTOMS"], YES_NO],
  [["H_REST_REC", "H_CARE_STAY", "H_SYMP_AFTER"], DEFINITELY_SOMEWHAT_NO],
  [["H_HSP_RATING"], { _9_10: "higher_is_better", _7_8: "neutral", _0_6: "lower_is_better" }],
  [["H_RECMND"], { _DY: "higher_is_better", _PY: "neutral", _DN: "lower_is_better" }],
];

const HCAHPS_CATALOG_SIZE = 107;

function buildHcahpsCatalog(): ReadonlyMap<string, HcahpsMeta> {
  const catalog = new Map<string, HcahpsMeta>();
  const add = (id: string, meta: HcahpsMeta) => {
    if (catalog.has(id)) throw new Error(`Duplicate HCAHPS measure ID in catalog: ${id}`);
    catalog.set(id, meta);
  };
  for (const id of HCAHPS_STAR_IDS) add(id, STAR_META);
  for (const id of HCAHPS_LINEAR_IDS) add(id, LINEAR_META);
  for (const [stems, suffixes] of HCAHPS_PERCENT_GROUPS) {
    for (const stem of stems) {
      for (const [suffix, direction] of Object.entries(suffixes)) {
        add(`${stem}${suffix}`, percentMeta(direction));
      }
    }
  }
  if (catalog.size !== HCAHPS_CATALOG_SIZE) {
    throw new Error(`HCAHPS catalog has ${catalog.size} IDs, expected ${HCAHPS_CATALOG_SIZE}`);
  }
  return catalog;
}

const HCAHPS_MEASURES = buildHcahpsCatalog();

// ---------------------------------------------------------------------------------------------
// Shared CSV helpers
// ---------------------------------------------------------------------------------------------

function facilityId(raw: string, dataset: string): string {
  if (!/^[A-Z0-9]{6}$/.test(raw)) throw new Error(`${dataset}: invalid Facility ID "${raw}"`);
  return raw;
}

const NUMERIC = /^-?(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?$/;

function toNumberOrNull(raw: string, column: string, dataset: string): number | null {
  if (raw === "" || raw === "Not Available" || raw === "Not Applicable") return null;
  const value = Number(raw.replaceAll(",", ""));
  if (!NUMERIC.test(raw) || !Number.isFinite(value)) {
    throw new Error(`${dataset}: invalid ${column} "${raw}"`);
  }
  return value;
}

const emptyToNull = (raw: string): string | null => (raw === "" ? null : raw);

/** `MM/DD/YYYY` -> `YYYY-MM-DD`; ISO dates pass through. Anything else fails loudly. */
export function normalizeDate(raw: string): string {
  const us = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(raw);
  if (us) {
    const [, month = "", day = "", year = ""] = us;
    return `${year}-${month.padStart(2, "0")}-${day.padStart(2, "0")}`;
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return raw;
  throw new Error(`Unrecognized CMS date format: "${raw}"`);
}

const wanted = (ccn: string, targetCcns: ReadonlySet<string> | undefined) =>
  targetCcns === undefined || targetCcns.has(ccn);

// ---------------------------------------------------------------------------------------------
// Parsers
// ---------------------------------------------------------------------------------------------

export async function parseGeneralInfoCsv(
  filePath: string,
  opts: {
    targetCcns?: ReadonlySet<string>;
    hospitalConfigs?: readonly HospitalEntryConfig[];
    modifiedDate?: string;
  } = {},
): Promise<{ hospitals: HospitalRow[]; qualityMeasures: QualityMeasure[] }> {
  const ds = `CMS dataset ${CMS_DATASET_IDS.generalInfo}`;
  const configByCcn = new Map((opts.hospitalConfigs ?? []).map((h) => [h.ccn, h]));
  const hospitals: HospitalRow[] = [];
  const qualityMeasures: QualityMeasure[] = [];

  for await (const row of streamReferenceCsv(filePath, ds, GENERAL_INFO_COLUMNS)) {
    const ccn = facilityId(row["Facility ID"], ds);
    const ratingRaw = row["Hospital overall rating"];
    const rating = toNumberOrNull(ratingRaw, "Hospital overall rating", ds);
    if (!row["Facility Name"].trim() || !row["Hospital Type"].trim()) {
      throw new Error(`${ds}: missing facility name or hospital type for ${ccn}`);
    }
    if (!wanted(ccn, opts.targetCcns)) continue;
    const config = configByCcn.get(ccn);

    hospitals.push({
      ccn,
      hospital_name: row["Facility Name"],
      hospital_type: row["Hospital Type"],
      health_system: config?.health_system ?? null,
      address: emptyToNull(row.Address) ?? config?.address ?? null,
      city: emptyToNull(row["City/Town"]) ?? config?.city ?? null,
      state: emptyToNull(row.State) ?? config?.state ?? null,
      zip_code: emptyToNull(row["ZIP Code"]) ?? config?.zip_code ?? null,
      lat: config?.lat ?? null,
      lon: config?.lon ?? null,
      overall_rating: rating,
      cms_last_updated: opts.modifiedDate ?? null,
    });

    qualityMeasures.push(
      QualityMeasureSchema.parse({
        facility_id: ccn,
        measure_id: "HOSPITAL_OVERALL_RATING",
        measure_label: "Hospital overall star rating",
        score_raw: ratingRaw,
        score_numeric: rating,
        score_unit: "stars_1_to_5",
        scope: "hospital_wide",
        direction: "higher_is_better",
        // The general-information file carries no measurement window; key it to the CMS release.
        reporting_period: opts.modifiedDate ?? "cms_current_release",
        compared_to_national: null,
        lower_estimate: null,
        higher_estimate: null,
        denominator: null,
        footnote: emptyToNull(row["Hospital overall rating footnote"]),
      } satisfies QualityMeasure),
    );
  }
  return { hospitals, qualityMeasures };
}

export async function parseComplicationsCsv(
  filePath: string,
  opts: { targetCcns?: ReadonlySet<string> } = {},
): Promise<QualityMeasure[]> {
  const datasetId = CMS_DATASET_IDS.complications;
  const ds = `CMS dataset ${datasetId}`;
  const out: QualityMeasure[] = [];

  for await (const row of streamReferenceCsv(filePath, ds, COMPLICATION_COLUMNS)) {
    const measureId = row["Measure ID"];
    const meta = COMPLICATION_MEASURES.get(measureId);
    if (!meta) throw new UnmappedScoreUnitError(datasetId, measureId);

    const ccn = facilityId(row["Facility ID"], ds);
    const reportingPeriod = `${normalizeDate(row["Start Date"])}..${normalizeDate(row["End Date"])}`;
    const score = toNumberOrNull(row.Score, "Score", ds);
    const lowerEstimate = toNumberOrNull(row["Lower Estimate"], "Lower Estimate", ds);
    const higherEstimate = toNumberOrNull(row["Higher Estimate"], "Higher Estimate", ds);
    const denominator = toNumberOrNull(row.Denominator, "Denominator", ds);
    if (!row["Measure Name"].trim())
      throw new Error(`${ds}: missing measure name for ${measureId}`);
    if (!wanted(ccn, opts.targetCcns)) continue;

    out.push(
      QualityMeasureSchema.parse({
        facility_id: ccn,
        measure_id: measureId,
        measure_label: row["Measure Name"],
        score_raw: row.Score,
        score_numeric: score,
        score_unit: meta.score_unit,
        scope: meta.scope,
        direction: "lower_is_better",
        reporting_period: reportingPeriod,
        compared_to_national: emptyToNull(row["Compared to National"]),
        lower_estimate: lowerEstimate,
        higher_estimate: higherEstimate,
        denominator,
        footnote: emptyToNull(row.Footnote),
      } satisfies QualityMeasure),
    );
  }
  return out;
}

export async function parseHcahpsCsv(
  filePath: string,
  opts: { targetCcns?: ReadonlySet<string> } = {},
): Promise<QualityMeasure[]> {
  const datasetId = CMS_DATASET_IDS.hcahps;
  const ds = `CMS dataset ${datasetId}`;
  const out: QualityMeasure[] = [];

  for await (const row of streamReferenceCsv(filePath, ds, HCAHPS_COLUMNS)) {
    const measureId = row["HCAHPS Measure ID"];
    const meta = HCAHPS_MEASURES.get(measureId);
    if (!meta) throw new UnmappedScoreUnitError(datasetId, measureId);

    const ccn = facilityId(row["Facility ID"], ds);
    const reportingPeriod = `${normalizeDate(row["Start Date"])}..${normalizeDate(row["End Date"])}`;
    const scoreRaw = row[meta.valueColumn];
    const score = toNumberOrNull(scoreRaw, meta.valueColumn, ds);
    const denominator = toNumberOrNull(
      row["Number of Completed Surveys"],
      "Number of Completed Surveys",
      ds,
    );
    const label = row["HCAHPS Question"] || row["HCAHPS Answer Description"];
    if (!label.trim())
      throw new Error(`${ds}: missing HCAHPS question and answer for ${measureId}`);
    if (meta.direction === "neutral" || !wanted(ccn, opts.targetCcns)) continue;

    out.push(
      QualityMeasureSchema.parse({
        facility_id: ccn,
        measure_id: measureId,
        measure_label: label,
        score_raw: scoreRaw,
        score_numeric: score,
        score_unit: meta.score_unit,
        scope: "hospital_wide",
        direction: meta.direction,
        reporting_period: reportingPeriod,
        compared_to_national: null,
        lower_estimate: null,
        higher_estimate: null,
        denominator,
        footnote: meta.footnoteColumn ? emptyToNull(row[meta.footnoteColumn]) : null,
      } satisfies QualityMeasure),
    );
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// DKAN metastore resolver
// ---------------------------------------------------------------------------------------------

type DkanDistribution = { downloadURL?: unknown; data?: { downloadURL?: unknown } };
type DkanDatasetItem = { modified?: unknown; distribution?: DkanDistribution[] };

export async function resolveDkanDistribution(
  datasetId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ datasetId: string; downloadUrl: string; modified: string | null }> {
  const url = `${DKAN_METASTORE}/${encodeURIComponent(datasetId)}`;
  // fetchJson sends the FairCare User-Agent (Akamai 403s Node's default) and fails on anti-bot pages.
  const item = await fetchJson<DkanDatasetItem>(url, { fetchImpl });
  const dist = item.distribution?.[0];
  const downloadUrl = dist?.downloadURL ?? dist?.data?.downloadURL;
  if (typeof downloadUrl !== "string" || downloadUrl === "") {
    throw new Error(`DKAN dataset ${datasetId} has no distribution[0].downloadURL`);
  }
  return {
    datasetId,
    downloadUrl,
    modified: typeof item.modified === "string" ? item.modified : null,
  };
}
