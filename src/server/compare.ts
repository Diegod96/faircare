import type { DuckDBConnection, DuckDBInstance } from "@duckdb/node-api";
import { compareText } from "../shared/compare-text.js";
import { PARQUET_TABLE_COLUMNS } from "../shared/ingest-schemas.js";
import { computeParetoFrontier } from "../shared/pareto.js";
import { isDrugHcpcs } from "../shared/policy.js";
import {
  type CompareQuery,
  type CompareQueryInput,
  CompareQuerySchema,
  type ComparisonResult,
  ComparisonResultSchema,
  type FinancialAidExposure,
  type FinancialAidPolicy,
  FinancialAidPolicySchema,
  type HospitalResult,
  COMPARABILITY_POLICY_V1 as POLICY,
  parseAllowedPolicyUrl,
  QualityMeasureSchema,
  type VerifiedFinancialAidEntry,
} from "../shared/schemas.js";
import { sqlString, toSafeNumber, withConnection } from "./db.js";
import type { Snapshot } from "./manifest.js";
import {
  failedPolicyUrlKeys,
  loadPolicyLookupFailures,
  type PolicyLookupFailure,
  policyLookupUrlKey,
} from "./policy-lookups.js";
import { ReleaseUnavailableError } from "./release-format.js";

// code_type + billing_code select candidate rows; every other strict field gates eligibility.
const GATE_FIELDS = POLICY.strict_match_fields.filter(
  (f) => f !== "code_type" && f !== "billing_code",
);

type SnapshotFiles = { files: Partial<Snapshot["files"]> };
/** What a response says about the release that answered it. */
export type SnapshotIdentity = Pick<
  Snapshot,
  "snapshot_id" | "created_at" | "normalizer_version" | "is_synthetic_demo"
>;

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

// For relaxed drug fields keep matching values too. Mismatch badges alone cannot distinguish
// a homogeneous alternative from a file that also contains the requested quantity.
const badgesSql = (dims: readonly string[]) =>
  dims
    .map(
      (d) =>
        `SELECT DISTINCT mrf_id, '${d}' AS dim, ${d}::VARCHAR AS value FROM candidates WHERE reason IS NULL${d === "drug_unit" || d === "drug_type" ? "" : ` AND ${d} IS DISTINCT FROM $${d}`}`,
    )
    .join("\nUNION ALL\n");

export type PriceRow = {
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
  health_system: string | null;
  lat: number | null;
  lon: number | null;
  shared_mrf_sibling: boolean;
};

const coord = (v: number | null, limit: number) =>
  typeof v === "number" && Number.isFinite(v) && Math.abs(v) <= limit ? v : null;

/** Exposes rooftop coordinates only as a complete, in-range pair; otherwise both are null. */
function coordinates(p: Pick<PriceRow, "lat" | "lon">) {
  const latitude = coord(p.lat, 90);
  const longitude = coord(p.lon, 180);
  return latitude === null || longitude === null
    ? { latitude: null, longitude: null }
    : { latitude, longitude };
}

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

/** Everything a comparison reads from one release. Policy review and rendering come after. */
export type ComparisonRows = {
  /** One row per eligible file and mapped CCN, ordered by exact median, CCN (nulls last), file. */
  prices: PriceRow[];
  /** Counts over every payer, ordered by reason. */
  excluded: { reason: string; count: bigint }[];
  /** Distinct values of the relaxed dimensions among eligible rates, in any order. */
  badges: { mrf_id: string; dim: string; value: string | null }[];
  quality: unknown[];
  aidInputs: FinancialAidInputs;
};

const relaxedDimensions = (query: CompareQuery) =>
  query.tier === "relaxed" ? [...new Set(query.relaxed_dimensions)] : [];

const comparisonParams = (query: CompareQuery) => ({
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
});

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

/** Rows that name a snapshot must name the one the request resolved. */
export function rejectOtherSnapshot(snapshot: SnapshotIdentity, read: object) {
  for (const key of ["snapshot_id", "is_synthetic_demo"] as const) {
    if (key in read && (read as SnapshotIdentity)[key] !== snapshot[key]) {
      throw new ReleaseUnavailableError(`Rows from another snapshot: ${key} differs`);
    }
  }
}

/** Turns one release's rows into the response. Every reader shares this step. */
export function renderComparison(
  snapshot: SnapshotIdentity,
  query: CompareQuery,
  read: ComparisonRows,
  verifiedFinancialAid: readonly VerifiedFinancialAidEntry[],
  allowedPolicyHosts: readonly string[],
  allowedHostsByCcn?: ReadonlyMap<string, readonly string[]>,
): ComparisonResult {
  rejectOtherSnapshot(snapshot, read);
  const { prices, excluded, badges, quality, aidInputs } = read;
  const relaxedDims = relaxedDimensions(query);
  const params = comparisonParams(query);

  const values = (field: "drug_unit" | "drug_type") =>
    relaxedDims.includes(field)
      ? new Set(badges.filter((b) => b.dim === field).map((b) => b.value))
      : new Set([query[field]]);
  const units = values("drug_unit");
  const types = values("drug_type");
  const comparable =
    units.size === 1 &&
    types.size === 1 &&
    ((!units.has(null) && !types.has(null)) ||
      (query.code_type !== "NDC" && !isDrugHcpcs(query) && units.has(null) && types.has(null)));

  const badgesByMrf = new Map<string, string[]>();
  for (const b of badges) {
    const requested = params[b.dim as keyof typeof params];
    if (requested === b.value) continue;
    const list = badgesByMrf.get(b.mrf_id) ?? [];
    list.push(`${b.dim}: ${b.value ?? "null"} (requested ${requested ?? "null"})`);
    badgesByMrf.set(b.mrf_id, list);
  }
  const qualityByCcn = new Map(
    quality.map((r) => QualityMeasureSchema.parse(r)).map((q) => [q.facility_id, q]),
  );
  const resolveAid = createFinancialAidResolver(
    aidInputs,
    verifiedFinancialAid,
    allowedPolicyHosts,
    allowedHostsByCcn,
  );

  const cohortN = prices[0] ? toSafeNumber(prices[0].price_cohort_n) : 0;
  const all: HospitalResult[] = prices.flatMap((p) =>
    p.ccn === null
      ? []
      : [
          {
            ccn: p.ccn,
            hospital_name: p.hospital_name ?? p.ccn,
            health_system: p.health_system,
            mrf_id: p.mrf_id,
            campus_names: p.campus_names ?? [],
            shared_mrf_sibling: p.shared_mrf_sibling,
            mrf_median_usd: p.mrf_median_usd,
            mrf_min_usd: p.mrf_min_usd,
            mrf_max_usd: p.mrf_max_usd,
            eligible_row_count: toSafeNumber(p.eligible_row_count),
            price_percentile_rank:
              comparable && cohortN >= POLICY.min_cohort_for_percentile
                ? p.price_percentile_rank
                : null,
            quality: qualityByCcn.get(p.ccn) ?? null,
            pareto_nondominated: null,
            quality_note: null,
            financial_aid: resolveAid(p.ccn, [p.mrf_id]),
            relaxed_badges: [...(badgesByMrf.get(p.mrf_id) ?? [])].sort(compareText),
            ...coordinates(p),
          },
        ],
  );
  if (!comparable)
    all.sort((a, b) => compareText(a.hospital_name, b.hospital_name) || compareText(a.ccn, b.ccn));
  const rated = all.filter((h) => h.quality?.score_numeric != null);
  // Retain quality overlap notes independently of price eligibility.
  computeParetoFrontier(rated);
  if (!comparable) {
    for (const h of rated) h.pareto_nondominated = null;
  }

  return ComparisonResultSchema.parse({
    snapshot_id: snapshot.snapshot_id,
    is_synthetic_demo: snapshot.is_synthetic_demo,
    policy_version: POLICY.version,
    policy_tier: query.tier,
    relaxed_dimensions: relaxedDims,
    price_cohort_n: cohortN,
    rated_ccn_count: new Set(rated.map((h) => h.ccn)).size,
    rated_distinct_mrf_count: new Set(rated.map((h) => h.mrf_id)).size,
    cohort_p25: comparable ? (prices[0]?.cohort_p25 ?? null) : null,
    cohort_p50: comparable ? (prices[0]?.cohort_p50 ?? null) : null,
    cohort_p75: comparable ? (prices[0]?.cohort_p75 ?? null) : null,
    quality_distinguishable: rated.every((h) => h.quality_note === null),
    hospitals: rated,
    unrated_hospitals: all.filter((h) => !rated.includes(h)),
    excluded_counts: excluded.map((e) => ({ ...e, count: toSafeNumber(e.count) })),
  });
}

/** The lookup failures file sits next to the policies file. */
export type PolicyFiles = { files: Pick<Snapshot["files"], "financial_aid_policies"> };

export type FinancialAidInputs = {
  policies: unknown[];
  mrfPolicyUrls: ReadonlyMap<string, string>;
  lookupFailures: ReadonlyMap<string, PolicyLookupFailure>;
};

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

const aidKey = (v: { ccn: string; pdf_sha256: string; page_number: number }) =>
  JSON.stringify([v.ccn, v.pdf_sha256, v.page_number]);

/**
 * Builds the single financial-aid exposure gate shared by /api/compare and /api/provenance.
 * Disallowed host -> null (render no link). Allowed but not human-verified for this exact
 * (ccn, pdf_sha256, page_number) -> link only. Verified -> link + verified excerpt/FPL fields.
 * "html_link" rows (no PDF hash/page) are never verified: link only. Per CCN a verified PDF row
 * wins over an unverified PDF row, which wins over an html_link row.
 * The MRF-declared URL is a link-only fallback when both the policy row and lookup failure are absent.
 * When `allowedHostsByCcn` has an entry for a CCN, ONLY those hosts are allowed for it.
 * OCR draft fields are never exposed.
 */
export function createFinancialAidResolver(
  inputs: FinancialAidInputs,
  verifiedFinancialAid: readonly VerifiedFinancialAidEntry[],
  allowedPolicyHosts: readonly string[],
  allowedHostsByCcn?: ReadonlyMap<string, readonly string[]>,
): (ccn: string, mrfIds: readonly string[]) => FinancialAidExposure | null {
  const verified = new Map(verifiedFinancialAid.map((v) => [aidKey(v), v]));
  const verifiedFor = (row: FinancialAidPolicy) =>
    row.doc_type === "html_link" || row.pdf_sha256 === null || row.page_number === null
      ? undefined
      : verified.get(aidKey({ ...row, pdf_sha256: row.pdf_sha256, page_number: row.page_number }));
  const rank = (row: FinancialAidPolicy) =>
    row.doc_type === "html_link" ? 0 : verifiedFor(row) ? 2 : 1;
  const failedUrls = failedPolicyUrlKeys(inputs.lookupFailures);
  const byCcn = new Map<string, FinancialAidPolicy>();
  for (const raw of inputs.policies) {
    const parsed = FinancialAidPolicySchema.safeParse(raw);
    if (!parsed.success) continue;
    const row = parsed.data;
    // A partial retry may leave another hospital's previously saved link in
    // the snapshot. Retain verified PDF evidence through transient outages.
    const key = policyLookupUrlKey(row.policy_url);
    if (key !== null && failedUrls.has(key) && !verifiedFor(row)) continue;
    const prev = byCcn.get(row.ccn);
    if (!prev || rank(row) > rank(prev)) byCcn.set(row.ccn, row);
  }
  const allowed = (ccn: string, policyUrl: string) =>
    parseAllowedPolicyUrl(policyUrl, allowedHostsByCcn?.get(ccn) ?? allowedPolicyHosts) !== null;

  return (ccn, mrfIds) => {
    const row = byCcn.get(ccn);
    if (!row) {
      if (inputs.lookupFailures.has(ccn)) return null;
      const fallback = mrfIds
        .map((id) => inputs.mrfPolicyUrls.get(id))
        .find((u) => u && allowed(ccn, u));
      return fallback ? { status: "unverified_draft", policy_url: fallback } : null;
    }
    if (!allowed(ccn, row.policy_url)) return null;
    const v = verifiedFor(row);
    if (!v) return { status: "unverified_draft", policy_url: row.policy_url };
    return {
      status: "verified",
      policy_url: row.policy_url,
      page_number: v.page_number,
      verified_excerpt: v.verified_excerpt,
      fpl_free_care_max_pct: v.fpl_free_care_max_pct,
      fpl_discount_max_pct: v.fpl_discount_max_pct,
    };
  };
}
