import type { DuckDBConnection, DuckDBInstance } from "@duckdb/node-api";
import {
  type CompareQuery,
  type ComparisonResult,
  ComparisonResultSchema,
  type FinancialAidExposure,
  type FinancialAidPolicy,
  FinancialAidPolicySchema,
  type HospitalResult,
  COMPARABILITY_POLICY_V1 as POLICY,
  type QualityMeasure,
  QualityMeasureSchema,
  type VerifiedFinancialAidEntry,
} from "../shared/schemas.js";
import { sqlString, toSafeNumber, withConnection } from "./db.js";
import type { Snapshot } from "./manifest.js";

// code_type + billing_code select candidate rows; every other strict field gates eligibility.
const GATE_FIELDS = POLICY.strict_match_fields.filter(
  (f) => f !== "code_type" && f !== "billing_code",
);

// First failing rule wins, so each excluded row carries exactly one reason. NULL never equals a
// value but does match NULL (IS DISTINCT FROM); low_volume NULL (negotiated_dollar rows) is kept.
const CANDIDATES_SQL = `
WITH candidates AS (
  SELECT r.rate_id, i.mrf_id, r.amount_usd,
    CASE
      WHEN r.sentinel_excluded THEN 'sentinel_amount'
      WHEN r.low_volume THEN 'low_volume_allowed_amount'
      WHEN i.is_package THEN 'package_item'
      ${GATE_FIELDS.map((f) => `WHEN ${f} IS DISTINCT FROM $${f} THEN '${f}_mismatch'`).join("\n      ")}
    END AS reason
  FROM rates r JOIN items i USING (item_id) JOIN item_codes c USING (item_id)
  WHERE c.code_type = $code_type AND c.billing_code = $billing_code
)`;

// Aggregate per distinct eligible MRF in exact DECIMAL(18,3) (preserving half-cent medians so exact
// ties never split on IEEE-754 rounding) and rank BEFORE fanning out to CCNs.
const PRICES_SQL = `${CANDIDATES_SQL},
per_mrf AS (
  SELECT mrf_id,
    ((quantile_disc(amount_usd, 0.5 ORDER BY amount_usd ASC)::DECIMAL(18,3)
      + quantile_disc(amount_usd, 0.5 ORDER BY amount_usd DESC)::DECIMAL(18,3)) / 2)::DECIMAL(18,3) AS mrf_median_usd,
    min(amount_usd) AS mrf_min_usd,
    max(amount_usd) AS mrf_max_usd,
    count(*) AS eligible_row_count
  FROM candidates WHERE reason IS NULL GROUP BY mrf_id
),
ranked AS (
  SELECT *, percent_rank() OVER (ORDER BY mrf_median_usd) AS price_percentile_rank,
    count(*) OVER () AS price_cohort_n,
    quantile_cont(mrf_median_usd::DOUBLE, 0.25) OVER () AS cohort_p25,
    quantile_cont(mrf_median_usd::DOUBLE, 0.50) OVER () AS cohort_p50,
    quantile_cont(mrf_median_usd::DOUBLE, 0.75) OVER () AS cohort_p75
  FROM per_mrf
),
ccns AS (
  SELECT mrf_id, ccn, list(DISTINCT campus_name ORDER BY campus_name) AS campus_names
  FROM mrf_to_ccn GROUP BY mrf_id, ccn
)
SELECT ranked.mrf_id,
  ranked.mrf_median_usd::DOUBLE AS mrf_median_usd,
  ranked.mrf_min_usd::DOUBLE AS mrf_min_usd,
  ranked.mrf_max_usd::DOUBLE AS mrf_max_usd,
  ranked.eligible_row_count,
  ranked.price_percentile_rank,
  ranked.price_cohort_n,
  ranked.cohort_p25,
  ranked.cohort_p50,
  ranked.cohort_p75,
  ccns.ccn, ccns.campus_names, h.hospital_name,
  count(ccns.ccn) OVER (PARTITION BY ranked.mrf_id) > 1 AS shared_mrf_sibling
FROM ranked LEFT JOIN ccns USING (mrf_id) LEFT JOIN hospitals h USING (ccn)
ORDER BY ranked.mrf_median_usd, ccns.ccn`;

const EXCLUDED_SQL = `${CANDIDATES_SQL}
SELECT rate_id, mrf_id, amount_usd::DOUBLE AS amount_usd, reason FROM candidates WHERE reason IS NOT NULL ORDER BY rate_id`;

type PriceRow = {
  mrf_id: string;
  mrf_median_usd: number;
  mrf_min_usd: number;
  mrf_max_usd: number;
  eligible_row_count: bigint;
  price_percentile_rank: number;
  price_cohort_n: bigint;
  cohort_p25: number;
  cohort_p50: number;
  cohort_p75: number;
  ccn: string | null;
  campus_names: string[] | null;
  hospital_name: string | null;
  shared_mrf_sibling: boolean;
};

async function rows<T>(conn: DuckDBConnection, sql: string, params = {}): Promise<T[]> {
  return (await conn.runAndReadAll(sql, params)).getRowObjectsJS() as T[];
}

export async function runComparison(
  db: DuckDBInstance,
  snapshot: Snapshot,
  query: CompareQuery,
  verifiedFinancialAid: readonly VerifiedFinancialAidEntry[],
  allowedPolicyHosts: readonly string[],
): Promise<ComparisonResult> {
  const params = {
    code_type: query.code_type,
    billing_code: query.billing_code,
    code_set_signature: `${query.code_type}:${query.billing_code}`,
    setting: query.setting,
    billing_class: query.billing_class,
    amount_basis: query.amount_basis,
    methodology: query.methodology,
    modifiers: query.modifiers,
    drug_unit: query.drug_unit,
    drug_type: query.drug_type,
    payer_canonical: query.payer_canonical,
    line_of_business: query.line_of_business,
  };

  const [prices, excluded, quality, aid] = await withConnection(db, async (conn) => {
    for (const [table, file] of Object.entries(snapshot.files)) {
      await conn.run(`CREATE TEMP VIEW ${table} AS SELECT * FROM read_parquet(${sqlString(file)})`);
    }
    return [
      await rows<PriceRow>(conn, PRICES_SQL, params),
      await rows<ComparisonResult["excluded_rows"][number]>(conn, EXCLUDED_SQL, params),
      await rows<unknown>(
        conn,
        "SELECT * FROM quality_measures WHERE measure_id = $measure_id AND reporting_period = $reporting_period",
        { measure_id: query.measure_id, reporting_period: query.reporting_period },
      ),
      await rows<unknown>(conn, "SELECT * FROM financial_aid_policies"),
    ] as const;
  });

  const qualityByCcn = new Map(
    quality.map((r) => QualityMeasureSchema.parse(r)).map((q) => [q.facility_id, q]),
  );
  const aidByCcn = new Map(
    aid.map((r) => FinancialAidPolicySchema.parse(r)).map((a) => [a.ccn, a]),
  );
  const verified = new Map(verifiedFinancialAid.map((v) => [aidKey(v), v]));
  const hosts = new Set(allowedPolicyHosts);

  const cohortN = prices[0] ? toSafeNumber(prices[0].price_cohort_n) : 0;
  const all: HospitalResult[] = prices.flatMap((p) =>
    p.ccn === null
      ? []
      : [
          {
            ccn: p.ccn,
            hospital_name: p.hospital_name ?? p.ccn,
            mrf_id: p.mrf_id,
            campus_names: p.campus_names ?? [],
            shared_mrf_sibling: p.shared_mrf_sibling,
            mrf_median_usd: p.mrf_median_usd,
            mrf_min_usd: p.mrf_min_usd,
            mrf_max_usd: p.mrf_max_usd,
            eligible_row_count: toSafeNumber(p.eligible_row_count),
            price_percentile_rank:
              cohortN >= POLICY.min_cohort_for_percentile ? p.price_percentile_rank : null,
            quality: qualityByCcn.get(p.ccn) ?? null,
            pareto_nondominated: null,
            quality_note: null,
            financial_aid: exposeFinancialAid(aidByCcn.get(p.ccn), verified, hosts),
          },
        ],
  );
  const rated = all.filter((h) => h.quality?.score_numeric != null);
  applyParetoFrontier(rated);

  return ComparisonResultSchema.parse({
    snapshot_id: snapshot.snapshot_id,
    is_synthetic_demo: snapshot.is_synthetic_demo,
    policy_version: POLICY.version,
    price_cohort_n: cohortN,
    rated_ccn_count: new Set(rated.map((h) => h.ccn)).size,
    cohort_p25: prices[0]?.cohort_p25 ?? null,
    cohort_p50: prices[0]?.cohort_p50 ?? null,
    cohort_p75: prices[0]?.cohort_p75 ?? null,
    quality_distinguishable: rated.every((h) => h.quality_note === null),
    hospitals: rated,
    unrated_hospitals: all.filter((h) => !rated.includes(h)),
    excluded_rows: excluded,
  });
}

/** Quality as a [best, worst] interval where lower is always better; no CI means a point. */
function qualityInterval(q: QualityMeasure): [number, number] {
  const score = q.score_numeric as number;
  const lo = q.lower_estimate ?? score;
  const hi = q.higher_estimate ?? score;
  return q.direction === "lower_is_better" ? [lo, hi] : [-hi, -lo];
}

/**
 * CI-aware Pareto frontier over (price asc, quality). A hospital dominates another when it is no
 * more expensive and its quality interval lies strictly on the better side, OR when neither row
 * carries a confidence interval, their point scores are equal, and it is strictly cheaper.
 * Overlapping confidence intervals never crown a winner; both are flagged instead.
 */
function applyParetoFrontier(rated: HospitalResult[]): void {
  const iv = new Map(rated.map((h) => [h, qualityInterval(h.quality as QualityMeasure)]));
  const hasCi = (q: QualityMeasure) => q.lower_estimate !== null || q.higher_estimate !== null;
  const better = (a: HospitalResult, b: HospitalResult) =>
    (iv.get(a) as [number, number])[1] < (iv.get(b) as [number, number])[0];
  const dominates = (o: HospitalResult, h: HospitalResult) => {
    if (o.mrf_median_usd > h.mrf_median_usd) return false;
    if (better(o, h)) return true;
    const oq = o.quality as QualityMeasure;
    const hq = h.quality as QualityMeasure;
    return (
      o.mrf_median_usd < h.mrf_median_usd &&
      !hasCi(oq) &&
      !hasCi(hq) &&
      oq.score_numeric === hq.score_numeric
    );
  };
  for (const h of rated) {
    h.pareto_nondominated = !rated.some((o) => o !== h && dominates(o, h));
    const hq = h.quality as QualityMeasure;
    const overlaps = rated.some(
      (o) =>
        o.ccn !== h.ccn &&
        (hasCi(hq) || hasCi(o.quality as QualityMeasure)) &&
        !better(o, h) &&
        !better(h, o),
    );
    h.quality_note = overlaps ? POLICY.quality_overlap_note : null;
  }
}

const aidKey = (v: { ccn: string; pdf_sha256: string; page_number: number }) =>
  JSON.stringify([v.ccn, v.pdf_sha256, v.page_number]);

/**
 * Disallowed host -> null (render no link). Allowed but not human-verified for this exact
 * (ccn, pdf_sha256, page_number) -> link only. Verified -> link + verified excerpt/FPL fields.
 * OCR draft fields are never exposed.
 */
function exposeFinancialAid(
  row: FinancialAidPolicy | undefined,
  verified: Map<string, VerifiedFinancialAidEntry>,
  hosts: Set<string>,
): FinancialAidExposure | null {
  if (!row) return null;
  const url = new URL(row.policy_url);
  if (url.protocol !== "https:" || !hosts.has(url.hostname)) return null;
  const v = verified.get(aidKey(row));
  if (!v) return { status: "unverified_draft", policy_url: row.policy_url };
  return {
    status: "verified",
    policy_url: row.policy_url,
    page_number: row.page_number,
    verified_excerpt: v.verified_excerpt,
    fpl_free_care_max_pct: v.fpl_free_care_max_pct,
    fpl_discount_max_pct: v.fpl_discount_max_pct,
  };
}
