import type { DuckDBConnection, DuckDBInstance } from "@duckdb/node-api";
import { PARQUET_TABLE_COLUMNS } from "../shared/ingest-schemas.js";
import {
  type CompareQuery,
  type CompareQueryInput,
  CompareQuerySchema,
  type ComparisonResult,
  COMPARABILITY_POLICY_V1 as POLICY,
  type VerifiedFinancialAidEntry,
} from "../shared/schemas.js";
import { sqlString, withConnection } from "./db.js";
import type { Snapshot } from "./manifest.js";
import {
  failedPolicyUrlKeys,
  loadPolicyLookupFailures,
  policyLookupUrlKey,
} from "./policy-lookups.js";
import {
  type ComparisonRows,
  comparisonParams,
  type FinancialAidInputs,
  relaxedDimensions,
  renderComparison,
} from "./render.js";

export {
  type ComparisonRows,
  createFinancialAidResolver,
  type FinancialAidInputs,
  type PriceRow,
  rejectOtherSnapshot,
  renderComparison,
  type SnapshotIdentity,
} from "./render.js";

// code_type + billing_code select candidate rows; every other strict field gates eligibility.
const GATE_FIELDS = POLICY.strict_match_fields.filter(
  (f) => f !== "code_type" && f !== "billing_code",
);

type SnapshotFiles = { files: Partial<Snapshot["files"]> };
const viewStatements = new WeakMap<SnapshotFiles, Promise<readonly string[]>>();

async function describeSnapshotViews(conn: DuckDBConnection, snapshot: SnapshotFiles) {
  const statements: string[] = [];
  for (const [table, file] of Object.entries(snapshot.files) as [
    keyof Snapshot["files"],
    string,
  ][]) {
    const src = `read_parquet(${sqlString(file)}${table === "rates" ? ", file_row_number = true" : ""})`;
    const present = new Set(
      (await rows<{ column_name: string }>(conn, `DESCRIBE SELECT * FROM ${src}`)).map(
        (c) => c.column_name,
      ),
    );
    const missing = Object.entries(PARQUET_TABLE_COLUMNS[table])
      .filter(([col]) => !present.has(col))
      .map(([col, type]) => `, NULL::${type} AS ${col}`)
      .join("");
    statements.push(`CREATE OR REPLACE TEMP VIEW ${table} AS SELECT *${missing} FROM ${src}`);
  }
  return statements;
}

/**
 * One temp view per snapshot table. Columns from the canonical Phase 2 schema that an older
 * Parquet file lacks are backfilled as typed NULLs, so every query sees the same shape.
 * Snapshot files are immutable, so their columns are inspected once per Snapshot object.
 */
export async function createSnapshotViews(conn: DuckDBConnection, snapshot: SnapshotFiles) {
  let statements = viewStatements.get(snapshot);
  if (!statements) {
    statements = describeSnapshotViews(conn, snapshot).catch((error) => {
      viewStatements.delete(snapshot);
      throw error;
    });
    viewStatements.set(snapshot, statements);
  }
  for (const statement of await statements) await conn.run(statement);
}

/** Never relaxable, in order. The first match wins, ahead of every field mismatch. */
export const HARD_EXCLUSIONS_SQL = `
      WHEN r.sentinel_excluded OR r.amount_usd = ${POLICY.sentinel_amount_usd} THEN 'sentinel_amount'
      WHEN r.amount_usd IS NULL THEN 'missing_amount'
      WHEN r.low_volume THEN 'low_volume_allowed_amount'
      WHEN i.is_package THEN 'package_item'`;

// First failing rule wins, so each excluded row carries exactly one reason. NULL never equals a
// value but does match NULL (IS DISTINCT FROM); low_volume NULL (negotiated_dollar rows) is kept.
// Materialized once per connection so prices, exclusions and badges share a single rates scan. One
// code can match millions of rows, so excluded rows are only counted by reason. Eligible rows stay
// separate through their row number (ingestion lists each code once per item, so no rate joins
// twice). Only the relaxed dimensions badges need are kept.
const candidatesSql = (relaxedDims: readonly string[]) => `
CREATE TEMP TABLE candidates AS
SELECT reason,${["mrf_id", "amount_usd", ...relaxedDims]
  .map((c) => ` CASE WHEN reason IS NULL THEN ${c} END AS ${c},`)
  .join("")} CASE WHEN reason IS NULL THEN file_row_number END AS eligible_row, count(*) AS n
FROM (
  SELECT r.file_row_number, i.mrf_id, r.amount_usd,${relaxedDims.map((d) => ` ${d},`).join("")}
    CASE${HARD_EXCLUSIONS_SQL}
      ${GATE_FIELDS.filter((f) => !relaxedDims.includes(f))
        .map((f) => `WHEN ${f} IS DISTINCT FROM $${f} THEN '${f}_mismatch'`)
        .join("\n      ")}
    END AS reason
  FROM rates r JOIN items i USING (item_id) JOIN item_codes c USING (item_id)
  WHERE c.code_type = $code_type AND c.billing_code = $billing_code
)
GROUP BY ALL`;

// Aggregate per distinct eligible MRF in exact DECIMAL(18,3) (preserving half-cent medians so exact
// ties never split on IEEE-754 rounding) and rank BEFORE fanning out to CCNs.
const PRICES_SQL = `
WITH per_mrf AS (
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
  ccns.ccn, ccns.campus_names, h.hospital_name, h.health_system, h.lat, h.lon,
  count(ccns.ccn) OVER (PARTITION BY ranked.mrf_id) > 1 AS shared_mrf_sibling
FROM ranked LEFT JOIN ccns USING (mrf_id) LEFT JOIN hospitals h USING (ccn)
ORDER BY ranked.mrf_median_usd, ccns.ccn, ranked.mrf_id`;

const EXCLUDED_SQL = `
SELECT reason, n AS count FROM candidates WHERE reason IS NOT NULL ORDER BY reason`;

// For relaxed drug fields and signatures keep matching values too. Mismatch badges alone cannot
// distinguish a homogeneous alternative from a file that also contains the requested quantity.
const KEEPS_MATCHES = ["drug_unit", "drug_type", "code_set_signature"];
const badgesSql = (dims: readonly string[]) =>
  dims
    .map(
      (d) =>
        `SELECT DISTINCT mrf_id, '${d}' AS dim, ${d}::VARCHAR AS value FROM candidates WHERE reason IS NULL${KEEPS_MATCHES.includes(d) ? "" : ` AND ${d} IS DISTINCT FROM $${d}`}`,
    )
    .join("\nUNION ALL\n");

/** Runs `sql` binding only the named parameters it references (DuckDB rejects unused ones). */
export async function rows<T>(
  conn: DuckDBConnection,
  sql: string,
  params: Record<string, string | number | boolean | null> = {},
): Promise<T[]> {
  const used = new Set([...sql.matchAll(/\$(\w+)/g)].map((m) => m[1]));
  const bound = Object.fromEntries(Object.entries(params).filter(([k]) => used.has(k)));
  return (await conn.runAndReadAll(sql, bound)).getRowObjectsJS() as T[];
}

/** Reads a comparison through the snapshot views already on `conn`. */
export async function readComparisonRows(
  conn: DuckDBConnection,
  snapshot: PolicyFiles,
  query: CompareQuery,
): Promise<ComparisonRows> {
  const relaxedDims = relaxedDimensions(query);
  const params = comparisonParams(query);
  await rows(conn, candidatesSql(relaxedDims), params);
  return {
    prices: await rows(conn, PRICES_SQL),
    excluded: await rows(conn, EXCLUDED_SQL),
    badges: relaxedDims.length ? await rows(conn, badgesSql(relaxedDims), params) : [],
    quality: await rows(
      conn,
      "SELECT * FROM quality_measures WHERE measure_id = $measure_id AND reporting_period = $reporting_period",
      { measure_id: query.measure_id, reporting_period: query.reporting_period },
    ),
    aidInputs: await loadFinancialAidInputs(conn, snapshot),
  };
}

export async function runComparison(
  db: DuckDBInstance,
  snapshot: Snapshot,
  queryInput: CompareQueryInput,
  verifiedFinancialAid: readonly VerifiedFinancialAidEntry[],
  allowedPolicyHosts: readonly string[],
  allowedHostsByCcn?: ReadonlyMap<string, readonly string[]>,
): Promise<ComparisonResult> {
  const query = CompareQuerySchema.parse(queryInput);
  const read = await withConnection(db, async (conn) => {
    await createSnapshotViews(conn, snapshot);
    return readComparisonRows(conn, snapshot, query);
  });
  return renderComparison(
    snapshot,
    query,
    read,
    verifiedFinancialAid,
    allowedPolicyHosts,
    allowedHostsByCcn,
  );
}

/** The lookup failures file sits next to the policies file. */
export type PolicyFiles = { files: Pick<Snapshot["files"], "financial_aid_policies"> };

/** Reads policy rows, MRF-declared URLs and lookup failures from the same snapshot. */
export async function loadFinancialAidInputs(
  conn: DuckDBConnection,
  snapshot: PolicyFiles,
): Promise<FinancialAidInputs> {
  const lookupFailures = loadPolicyLookupFailures(snapshot);
  const failedUrlKeys = failedPolicyUrlKeys(lookupFailures);
  const declaredUrls = await rows<{ mrf_id: string; financial_aid_policy_url: string }>(
    conn,
    "SELECT mrf_id, financial_aid_policy_url FROM mrf_sources WHERE financial_aid_policy_url IS NOT NULL ORDER BY mrf_id",
  );
  const mrfPolicyUrls = new Map<string, string>();
  for (const { mrf_id, financial_aid_policy_url } of declaredUrls) {
    const key = policyLookupUrlKey(financial_aid_policy_url);
    if (key === null || !failedUrlKeys.has(key))
      mrfPolicyUrls.set(mrf_id, financial_aid_policy_url);
  }
  return {
    policies: await rows<unknown>(
      conn,
      "SELECT * FROM financial_aid_policies ORDER BY ccn, page_number NULLS LAST",
    ),
    mrfPolicyUrls,
    lookupFailures,
  };
}
