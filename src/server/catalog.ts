import type { DuckDBInstance } from "@duckdb/node-api";
import type { z } from "zod";
import {
  CatalogQuerySchema,
  type CatalogResult,
  CatalogResultSchema,
  COMPARABILITY_POLICY_V1,
  type ShoppableCms70Config,
} from "../shared/schemas.js";
import { createSnapshotViews, rows } from "./compare.js";
import { sqlString, withConnection } from "./db.js";
import type { Snapshot } from "./manifest.js";

export type CatalogQueryInput = z.input<typeof CatalogQuerySchema>;

const FUZZY_MIN = 0.72;

/** Lowercased alphanumeric tokens of a SQL expression. */
const tokens = (expr: string) =>
  `list_filter(regexp_split_to_array(lower(coalesce(${expr}, '')), '[^a-z0-9]+'), lambda t: t <> '')`;

/** Mean over query tokens of the best Jaro-Winkler match among the field's tokens (typo-tolerant). */
const tokenSimilarity = (expr: string) =>
  `coalesce(list_avg(list_transform(qt, lambda t: coalesce(list_max(list_transform(${tokens(expr)}, lambda w: jaro_winkler_similarity(t, w))), 0))), 0)`;

const like = (expr: string, pattern: string) => `${expr} ILIKE ${pattern} ESCAPE '\\'`;

// Both pickers use the same rate predicate so unselectable payers never enter option aggregation.
const SELECTABLE_PAYER_RATE = `
  r.payer_canonical IS NOT NULL AND r.line_of_business IS NOT NULL
  AND NOT starts_with(r.payer_canonical, 'unmapped:')
  AND NOT coalesce(r.sentinel_excluded, false) AND r.amount_usd IS NOT NULL`;

// Rank with DuckDB core string functions, then collect drug billing options for the hits.
// Keep signature mismatches (including legacy NULLs) in a separate list for opt-in relaxation.
const PROCEDURES_SQL = `
WITH procs AS (
  SELECT c.code_type, c.billing_code, min(nullif(i.description, '')) AS description,
    count(DISTINCT i.mrf_id)::INTEGER AS available_mrf_count,
    coalesce(list(DISTINCT r.amount_basis ORDER BY r.amount_basis) FILTER (WHERE r.amount_basis IS NOT NULL), []) AS available_amount_bases,
    coalesce(list(DISTINCT i.setting ORDER BY i.setting) FILTER (WHERE i.setting IS NOT NULL), []) AS available_settings,
    coalesce(list(DISTINCT r.billing_class ORDER BY r.billing_class) FILTER (WHERE r.billing_class IS NOT NULL), []) AS available_billing_classes,
    coalesce(list(DISTINCT r.methodology ORDER BY r.methodology NULLS FIRST), []) AS available_methodologies
  FROM item_codes c JOIN items i USING (item_id) JOIN rates r USING (item_id)
  WHERE NOT coalesce(r.sentinel_excluded, false) AND r.amount_usd IS NOT NULL
    AND ($code_type::VARCHAR IS NULL OR c.code_type = $code_type)
  GROUP BY c.code_type, c.billing_code
),
enriched AS (
  SELECT p.*, m.consumer_label, m.category AS cms70_category, m.billing_code IS NOT NULL AS is_cms70
  FROM procs p LEFT JOIN cms70 m USING (code_type, billing_code)
),
fuzzy AS (
  SELECT e.*, CASE WHEN $q::VARCHAR IS NOT NULL THEN greatest(
    jaro_winkler_similarity($q, lower(e.billing_code)),
    ${tokenSimilarity("e.consumer_label")},
    ${tokenSimilarity("e.description")}) END AS fuzzy
  FROM enriched e, (SELECT ${tokens("$q::VARCHAR")} AS qt)
),
scored AS (
  SELECT *,
    CASE
      WHEN $q::VARCHAR IS NULL THEN 0.0
      WHEN lower(billing_code) = $q THEN 1.0
      WHEN ${like("billing_code", "$like || '%'")} THEN 0.95
      WHEN ${like("consumer_label", "'%' || $like || '%'")} THEN 0.9
      WHEN ${like("billing_code", "'%' || $like || '%'")}
        OR ${like("description", "'%' || $like || '%'")} THEN 0.85
      WHEN fuzzy >= ${FUZZY_MIN} THEN fuzzy * 0.8
    END AS match_score
  FROM fuzzy
),
selected AS (
  SELECT code_type, billing_code, consumer_label, description, is_cms70, cms70_category,
    available_mrf_count, available_amount_bases, available_settings, available_billing_classes,
    available_methodologies, match_score::DOUBLE AS match_score
  FROM scored
  WHERE match_score IS NOT NULL AND (NOT $cms70_only OR is_cms70)
  ORDER BY match_score DESC, is_cms70 DESC, available_mrf_count DESC, billing_code, code_type
  LIMIT $limit
),
drug_options AS (
  SELECT p.code_type, p.billing_code, i.drug_unit, i.drug_type,
    i.code_set_signature IS NOT DISTINCT FROM (p.code_type || ':' || p.billing_code) AS strict_signature,
    struct_pack(payer_canonical := r.payer_canonical, line_of_business := r.line_of_business,
      amount_basis := r.amount_basis, setting := i.setting, billing_class := r.billing_class,
      methodology := r.methodology, modifiers := r.modifiers,
      drug_unit := i.drug_unit, drug_type := i.drug_type) AS billing
  FROM selected p JOIN item_codes c USING (code_type, billing_code)
  JOIN items i USING (item_id) JOIN rates r USING (item_id)
  WHERE ${SELECTABLE_PAYER_RATE}
    AND NOT coalesce(i.is_package, false) AND NOT coalesce(r.low_volume, false)
    AND r.amount_usd <> ${COMPARABILITY_POLICY_V1.sentinel_amount_usd}
    AND r.amount_basis IS NOT NULL AND i.setting IS NOT NULL AND r.billing_class IS NOT NULL
    AND i.drug_unit IS DISTINCT FROM '' AND i.drug_type IS DISTINCT FROM ''
),
drug_billing AS (
  SELECT code_type, billing_code, strict_signature, list(DISTINCT billing ORDER BY billing) AS options
  FROM drug_options
  GROUP BY code_type, billing_code, strict_signature
  HAVING code_type = 'NDC' OR bool_or(drug_unit IS NOT NULL OR drug_type IS NOT NULL)
)
SELECT p.*, coalesce(strict.options, []) AS available_drug_billing,
  relaxed.options AS available_relaxed_drug_billing
FROM selected p
LEFT JOIN drug_billing strict
  ON strict.code_type = p.code_type AND strict.billing_code = p.billing_code AND strict.strict_signature
LEFT JOIN drug_billing relaxed
  ON relaxed.code_type = p.code_type AND relaxed.billing_code = p.billing_code AND NOT relaxed.strict_signature
ORDER BY p.match_score DESC, p.is_cms70 DESC, p.available_mrf_count DESC, p.billing_code, p.code_type`;

const PAYERS_SQL = `
SELECT r.payer_canonical, r.line_of_business, count(DISTINCT i.mrf_id)::INTEGER AS mrf_count
FROM rates r JOIN items i USING (item_id)
WHERE ${SELECTABLE_PAYER_RATE}
GROUP BY ALL
ORDER BY mrf_count DESC, r.payer_canonical, r.line_of_business`;

const MEASURES_SQL = `
SELECT q.measure_id, q.measure_label, q.reporting_period, q.scope, q.direction, q.score_unit,
  count(DISTINCT q.facility_id)::INTEGER AS rated_ccn_count,
  count(DISTINCT m.mrf_id)::INTEGER AS rated_distinct_mrf_count
FROM quality_measures q JOIN mrf_to_ccn m ON m.ccn = q.facility_id
WHERE q.score_numeric IS NOT NULL
GROUP BY ALL
ORDER BY rated_distinct_mrf_count DESC, rated_ccn_count DESC, q.measure_id, q.reporting_period`;

/** Procedure/payer/measure pickers for the compare form, scored deterministically in DuckDB. */
export async function runCatalogQuery(
  db: DuckDBInstance,
  snapshot: Snapshot,
  queryInput: CatalogQueryInput,
  cms70?: ShoppableCms70Config,
): Promise<CatalogResult> {
  const query = CatalogQuerySchema.parse(queryInput);
  const q = query.q?.trim().toLowerCase() || null;
  const cms70Rows = new Map<string, string>();
  for (const s of cms70?.services ?? []) {
    for (const code of s.billing_codes) {
      const key = JSON.stringify([s.code_type, code]);
      if (!cms70Rows.has(key)) {
        cms70Rows.set(key, [s.code_type, code, s.category, s.consumer_label].map(sqlString).join());
      }
    }
  }

  const [procedures, payers, measures] = await withConnection(db, async (conn) => {
    await createSnapshotViews(conn, snapshot);
    await conn.run(
      "CREATE OR REPLACE TEMP TABLE cms70 (code_type VARCHAR, billing_code VARCHAR, category VARCHAR, consumer_label VARCHAR)",
    );
    if (cms70Rows.size) {
      await conn.run(
        `INSERT INTO cms70 VALUES ${[...cms70Rows.values()].map((r) => `(${r})`).join(", ")}`,
      );
    }
    return [
      await rows<{ available_relaxed_drug_billing: unknown }>(conn, PROCEDURES_SQL, {
        q,
        like: q === null ? null : q.replace(/[\\%_]/g, "\\$&"),
        code_type: query.code_type ?? null,
        cms70_only: query.cms70_only,
        limit: query.limit,
      }),
      await rows(conn, PAYERS_SQL),
      await rows(conn, MEASURES_SQL),
    ] as const;
  });

  return CatalogResultSchema.parse({
    snapshot_id: snapshot.snapshot_id,
    is_synthetic_demo: snapshot.is_synthetic_demo,
    procedures: procedures.map(({ available_relaxed_drug_billing, ...procedure }) =>
      available_relaxed_drug_billing === null
        ? procedure
        : { ...procedure, available_relaxed_drug_billing },
    ),
    payers,
    measures,
  });
}
