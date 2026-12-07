import { createReadStream } from "node:fs";
import { parse } from "csv-parse";
import type { HospitalEntryConfig, HospitalRow } from "../shared/ingest-schemas.js";
import { type QualityMeasure, QualityMeasureSchema } from "../shared/schemas.js";
import { fetchJson } from "./http.js";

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
type CsvRow = Record<string, string>;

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
  valueColumn: string;
  footnoteColumn: string | null;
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

/** Streams a CSV as raw trimmed strings (no casting, so leading-zero CCNs survive). */
async function* streamCsv(filePath: string): AsyncGenerator<CsvRow> {
  const input = createReadStream(filePath);
  const parser = parse({ columns: true, bom: true, trim: true, cast: false });
  input.on("error", (err) => parser.destroy(err));
  input.pipe(parser);
  try {
    for await (const record of parser) yield record as CsvRow;
  } finally {
    // An early throw/return from the consumer must not leak the open file descriptor.
    input.destroy();
    parser.destroy();
  }
}

function col(row: CsvRow, name: string, datasetId: string): string {
  const value = row[name];
  if (value === undefined) {
    throw new Error(`CMS dataset ${datasetId} is missing expected column "${name}"`);
  }
  return value;
}

const NUMERIC = /^-?\d+(\.\d+)?$/;

/** "Not Available" / "Not Applicable" / "" / any non-numeric text -> null. */
function toNumberOrNull(raw: string): number | null {
  const cleaned = raw.replaceAll(",", "");
  return NUMERIC.test(cleaned) ? Number(cleaned) : null;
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
  const ds = CMS_DATASET_IDS.generalInfo;
  const configByCcn = new Map((opts.hospitalConfigs ?? []).map((h) => [h.ccn, h]));
  const hospitals: HospitalRow[] = [];
  const qualityMeasures: QualityMeasure[] = [];

  for await (const row of streamCsv(filePath)) {
    const ccn = col(row, "Facility ID", ds);
    if (!wanted(ccn, opts.targetCcns)) continue;
    const config = configByCcn.get(ccn);
    const ratingRaw = col(row, "Hospital overall rating", ds);
    const rating = toNumberOrNull(ratingRaw);

    hospitals.push({
      ccn,
      hospital_name: col(row, "Facility Name", ds),
      hospital_type: col(row, "Hospital Type", ds),
      health_system: config?.health_system ?? null,
      address: emptyToNull(col(row, "Address", ds)) ?? config?.address ?? null,
      city: emptyToNull(col(row, "City/Town", ds)) ?? config?.city ?? null,
      state: emptyToNull(col(row, "State", ds)) ?? config?.state ?? null,
      zip_code: emptyToNull(col(row, "ZIP Code", ds)) ?? config?.zip_code ?? null,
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
        footnote: emptyToNull(col(row, "Hospital overall rating footnote", ds)),
      } satisfies QualityMeasure),
    );
  }
  return { hospitals, qualityMeasures };
}

export async function parseComplicationsCsv(
  filePath: string,
  opts: { targetCcns?: ReadonlySet<string> } = {},
): Promise<QualityMeasure[]> {
  const ds = CMS_DATASET_IDS.complications;
  const out: QualityMeasure[] = [];

  for await (const row of streamCsv(filePath)) {
    // Validate every row's measure ID before filtering so a new CMS measure never slips through.
    const measureId = col(row, "Measure ID", ds);
    const meta = COMPLICATION_MEASURES.get(measureId);
    if (!meta) throw new UnmappedScoreUnitError(ds, measureId);

    const ccn = col(row, "Facility ID", ds);
    if (!wanted(ccn, opts.targetCcns)) continue;

    const scoreRaw = col(row, "Score", ds);
    out.push(
      QualityMeasureSchema.parse({
        facility_id: ccn,
        measure_id: measureId,
        measure_label: col(row, "Measure Name", ds),
        score_raw: scoreRaw,
        score_numeric: toNumberOrNull(scoreRaw),
        score_unit: meta.score_unit,
        scope: meta.scope,
        direction: "lower_is_better",
        reporting_period: `${normalizeDate(col(row, "Start Date", ds))}..${normalizeDate(col(row, "End Date", ds))}`,
        compared_to_national: emptyToNull(col(row, "Compared to National", ds)),
        lower_estimate: toNumberOrNull(col(row, "Lower Estimate", ds)),
        higher_estimate: toNumberOrNull(col(row, "Higher Estimate", ds)),
        denominator: toNumberOrNull(col(row, "Denominator", ds)),
        footnote: emptyToNull(col(row, "Footnote", ds)),
      } satisfies QualityMeasure),
    );
  }
  return out;
}

export async function parseHcahpsCsv(
  filePath: string,
  opts: { targetCcns?: ReadonlySet<string> } = {},
): Promise<QualityMeasure[]> {
  const ds = CMS_DATASET_IDS.hcahps;
  const out: QualityMeasure[] = [];

  for await (const row of streamCsv(filePath)) {
    const measureId = col(row, "HCAHPS Measure ID", ds);
    const meta = HCAHPS_MEASURES.get(measureId);
    if (!meta) throw new UnmappedScoreUnitError(ds, measureId);

    const ccn = col(row, "Facility ID", ds);
    if (meta.direction === "neutral" || !wanted(ccn, opts.targetCcns)) continue;

    const scoreRaw = col(row, meta.valueColumn, ds);
    const question = col(row, "HCAHPS Question", ds);
    out.push(
      QualityMeasureSchema.parse({
        facility_id: ccn,
        measure_id: measureId,
        measure_label: question || col(row, "HCAHPS Answer Description", ds),
        score_raw: scoreRaw,
        score_numeric: toNumberOrNull(scoreRaw),
        score_unit: meta.score_unit,
        scope: "hospital_wide",
        direction: meta.direction,
        reporting_period: `${normalizeDate(col(row, "Start Date", ds))}..${normalizeDate(col(row, "End Date", ds))}`,
        compared_to_national: null,
        lower_estimate: null,
        higher_estimate: null,
        denominator: toNumberOrNull(col(row, "Number of Completed Surveys", ds)),
        footnote: meta.footnoteColumn ? emptyToNull(col(row, meta.footnoteColumn, ds)) : null,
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
