import type { DuckDBConnection, DuckDBInstance } from "@duckdb/node-api";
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
// A mean can only reach FUZZY_MIN if one of its words does. The margin absorbs rounding in the mean.
const FUZZY_WORD_MIN = FUZZY_MIN - 0.01;
const WORD_INDEX_MIN_PROCEDURES = 1_000;

/** Lowercased alphanumeric tokens of a SQL expression. */
const tokens = (expr: string) =>
  `list_filter(regexp_split_to_array(lower(coalesce(${expr}, '')), '[^a-z0-9]+'), lambda t: t <> '')`;

/** Mean over query tokens of the best Jaro-Winkler match among the field's tokens (typo-tolerant). */
const tokenSimilarity = (expr: string) =>
  `coalesce(list_avg(list_transform(qt, lambda t: coalesce(list_max(list_transform(${tokens(expr)}, lambda w: jaro_winkler_similarity(t, w))), 0))), 0)`;

const like = (expr: string, pattern: string) => `${expr} ILIKE ${pattern} ESCAPE '\\'`;

const AVAILABLE_RATE = "NOT coalesce(r.sentinel_excluded, false) AND r.amount_usd IS NOT NULL";
const SELECTABLE_PAYER = `
  r.payer_canonical IS NOT NULL AND r.line_of_business IS NOT NULL
  AND NOT starts_with(r.payer_canonical, 'unmapped:')`;

// Ranking needs only the existence of an eligible rate per item, not every payer row.
const PROCEDURE_INDEX_SQL = `
SELECT *, dense_rank() OVER (ORDER BY description)::INTEGER AS description_id
FROM (
  SELECT c.code_type, c.billing_code, min(nullif(i.description, '')) AS description,
    count(DISTINCT i.mrf_id)::INTEGER AS available_mrf_count
  FROM item_codes c JOIN items i USING (item_id)
  JOIN (SELECT DISTINCT item_id FROM rates r WHERE ${AVAILABLE_RATE}) USING (item_id)
  GROUP BY c.code_type, c.billing_code
)`;

// Inverted index: descriptions share few distinct words, so typo matching starts from the words.
const WORD_INDEX_SQL = `
SELECT word, list(description_id) AS description_ids
FROM (
  SELECT description_id, unnest(list_distinct(${tokens("description")})) AS word
  FROM (SELECT DISTINCT description_id, description FROM catalog_procedures)
)
GROUP BY word`;

// Rank with DuckDB core string functions, then collect drug billing options for the hits.
// Fuzzy scores never exceed 0.8, so they are only computed when direct matches (0.85 and up)
// cannot fill the limit, and only for descriptions containing a word close to a query word.
// Narrow filters leave few procedures, which are cheaper to score directly than to look up.
const SELECTED_SQL = `
CREATE OR REPLACE TEMP TABLE selected AS
WITH enriched AS (
  SELECT p.*, m.consumer_label, m.category AS cms70_category, m.billing_code IS NOT NULL AS is_cms70
  FROM catalog_procedures p LEFT JOIN cms70 m USING (code_type, billing_code)
  WHERE ($code_type::VARCHAR IS NULL OR p.code_type = $code_type)
    AND (NOT $cms70_only OR m.billing_code IS NOT NULL)
),
direct AS MATERIALIZED (
  SELECT *,
    CASE
      WHEN $q::VARCHAR IS NULL THEN 0.0
      WHEN lower(billing_code) = $q THEN 1.0
      WHEN ${like("billing_code", "$like || '%'")} THEN 0.95
      WHEN ${like("consumer_label", "'%' || $like || '%'")} THEN 0.9
      WHEN ${like("billing_code", "'%' || $like || '%'")}
        OR ${like("description", "'%' || $like || '%'")} THEN 0.85
    END::DOUBLE AS direct_score
  FROM enriched
),
unmatched AS MATERIALIZED (
  SELECT * FROM direct
  WHERE direct_score IS NULL AND (SELECT count(direct_score) FROM direct) < $limit
),
query_tokens AS (SELECT ${tokens("$q::VARCHAR")} AS qt),
word_index AS (SELECT count(*) > ${WORD_INDEX_MIN_PROCEDURES} AS worthwhile FROM unmatched),
similar_descriptions AS (
  SELECT description_id, ${tokenSimilarity("description")} AS similarity
  FROM (
    SELECT DISTINCT description_id, description
    FROM unmatched, word_index
    WHERE NOT worthwhile OR description_id IN (
      SELECT unnest(description_ids)
      FROM catalog_words, query_tokens, word_index
      WHERE CASE WHEN worthwhile THEN
        list_max(list_transform(qt, lambda t: jaro_winkler_similarity(t, word))) >= ${FUZZY_WORD_MIN} END
    )
  ), query_tokens
),
fuzzy AS (
  SELECT u.*, greatest(
    jaro_winkler_similarity($q, lower(u.billing_code)),
    CASE WHEN u.consumer_label IS NOT NULL THEN ${tokenSimilarity("u.consumer_label")} END,
    d.similarity) AS fuzzy
  FROM unmatched u LEFT JOIN similar_descriptions d USING (description_id), query_tokens
),
scored AS (
  SELECT *, direct_score AS match_score FROM direct WHERE direct_score IS NOT NULL
  UNION ALL
  SELECT * EXCLUDE (fuzzy), fuzzy * 0.8 AS match_score FROM fuzzy WHERE fuzzy >= ${FUZZY_MIN}
)
SELECT code_type, billing_code, consumer_label, description, is_cms70, cms70_category,
  available_mrf_count, match_score
FROM scored
ORDER BY match_score DESC, is_cms70 DESC, available_mrf_count DESC, billing_code, code_type
LIMIT $limit`;

// One code can match millions of rates that repeat a few billing contexts, so keep each context once
// and drop billing details from rates that cannot be a drug billing option.
// Keep this join in its own statement. Measured with the lists below in the same statement,
// overlapping broad searches buffered the scanned rates until memory and disk ran out.
const SELECTED_RATES_SQL = `
CREATE OR REPLACE TEMP TABLE selected_rates AS
SELECT DISTINCT code_type, billing_code, amount_basis, setting, billing_class, methodology,
  selectable, CASE WHEN selectable THEN strict_signature END AS strict_signature,
  CASE WHEN selectable THEN payer_canonical END AS payer_canonical,
  CASE WHEN selectable THEN line_of_business END AS line_of_business,
  CASE WHEN selectable THEN modifiers END AS modifiers,
  CASE WHEN selectable THEN drug_unit END AS drug_unit,
  CASE WHEN selectable THEN drug_type END AS drug_type
FROM (
  SELECT p.code_type, p.billing_code, i.setting, i.drug_unit, i.drug_type, r.amount_basis,
    r.billing_class, r.methodology, r.modifiers, r.payer_canonical, r.line_of_business,
    i.code_set_signature IS NOT DISTINCT FROM (p.code_type || ':' || p.billing_code) AS strict_signature,
    ${SELECTABLE_PAYER}
      AND NOT coalesce(i.is_package, false) AND NOT coalesce(r.low_volume, false)
      AND r.amount_usd <> ${COMPARABILITY_POLICY_V1.sentinel_amount_usd}
      AND r.amount_basis IS NOT NULL AND i.setting IS NOT NULL AND r.billing_class IS NOT NULL
      AND i.drug_unit IS DISTINCT FROM '' AND i.drug_type IS DISTINCT FROM '' AS selectable
  FROM selected p JOIN item_codes c USING (code_type, billing_code)
  JOIN items i USING (item_id) JOIN rates r USING (item_id)
  WHERE ${AVAILABLE_RATE}
)`;

// Keep signature mismatches (including legacy NULLs) in a separate list for opt-in relaxation.
const PROCEDURES_SQL = `
WITH facets AS (
  SELECT code_type, billing_code,
    coalesce(list(DISTINCT amount_basis ORDER BY amount_basis) FILTER (WHERE amount_basis IS NOT NULL), []) AS available_amount_bases,
    coalesce(list(DISTINCT setting ORDER BY setting) FILTER (WHERE setting IS NOT NULL), []) AS available_settings,
    coalesce(list(DISTINCT billing_class ORDER BY billing_class) FILTER (WHERE billing_class IS NOT NULL), []) AS available_billing_classes,
    coalesce(list(DISTINCT methodology ORDER BY methodology NULLS FIRST), []) AS available_methodologies
  FROM selected_rates
  GROUP BY code_type, billing_code
),
drug_codes AS (
  SELECT code_type, billing_code
  FROM selected_rates WHERE selectable
  GROUP BY code_type, billing_code
  HAVING code_type = 'NDC' OR bool_or(drug_unit IS NOT NULL OR drug_type IS NOT NULL)
),
drug_options AS (
  SELECT code_type, billing_code, strict_signature,
    struct_pack(payer_canonical := payer_canonical, line_of_business := line_of_business,
      amount_basis := amount_basis, setting := setting, billing_class := billing_class,
      methodology := methodology, modifiers := modifiers,
      drug_unit := drug_unit, drug_type := drug_type) AS billing
  FROM selected_rates JOIN drug_codes USING (code_type, billing_code)
  WHERE selectable
),
drug_billing AS (
  SELECT code_type, billing_code,
    list(DISTINCT billing ORDER BY billing) FILTER (WHERE strict_signature) AS strict_options,
    list(DISTINCT billing ORDER BY billing) FILTER (WHERE NOT strict_signature) AS relaxed_options
  FROM drug_options
  GROUP BY code_type, billing_code
)
SELECT p.*, f.available_amount_bases, f.available_settings, f.available_billing_classes,
  f.available_methodologies, coalesce(d.strict_options, []) AS available_drug_billing,
  d.relaxed_options AS available_relaxed_drug_billing
FROM selected p LEFT JOIN facets f USING (code_type, billing_code)
LEFT JOIN drug_billing d USING (code_type, billing_code)
ORDER BY p.match_score DESC, p.is_cms70 DESC, p.available_mrf_count DESC, p.billing_code, p.code_type`;

const PAYERS_SQL = `
SELECT r.payer_canonical, r.line_of_business, count(DISTINCT i.mrf_id)::INTEGER AS mrf_count
FROM rates r JOIN items i USING (item_id)
WHERE ${AVAILABLE_RATE} AND ${SELECTABLE_PAYER}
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

async function buildCatalog(conn: DuckDBConnection, temporary: boolean) {
  const payers = await rows(conn, PAYERS_SQL);
  const measures = await rows(conn, MEASURES_SQL);
  // Replace leftovers so a build that failed partway can be retried.
  const create = `CREATE OR REPLACE ${temporary ? "TEMP " : ""}TABLE`;
  await conn.run(`${create} catalog_procedures AS ${PROCEDURE_INDEX_SQL}`);
  await conn.run(`${create} catalog_words AS ${WORD_INDEX_SQL}`);
  return { payers, measures };
}

type CatalogEntry = { snapshot: Snapshot; ready: ReturnType<typeof buildCatalog> };
const catalogs = new WeakMap<DuckDBInstance, CatalogEntry>();

function sharedCatalog(db: DuckDBInstance, snapshot: Snapshot) {
  // One immutable serving snapshot per DB. Other snapshots use a connection-local
  // table that shadows the shared table and disappears when the connection closes.
  const entry = catalogs.get(db);
  if (entry) return entry.snapshot === snapshot ? entry.ready : undefined;

  const ready = withConnection(db, async (conn) => {
    await createSnapshotViews(conn, snapshot);
    return buildCatalog(conn, false);
  }).catch((error) => {
    catalogs.delete(db);
    throw error;
  });
  catalogs.set(db, { snapshot, ready });
  return ready;
}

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

  const shared = await sharedCatalog(db, snapshot);
  const { procedures, payers, measures } = await withConnection(db, async (conn) => {
    await createSnapshotViews(conn, snapshot);
    const pickers = shared ?? (await buildCatalog(conn, true));
    await conn.run(
      "CREATE OR REPLACE TEMP TABLE cms70 (code_type VARCHAR, billing_code VARCHAR, category VARCHAR, consumer_label VARCHAR)",
    );
    if (cms70Rows.size) {
      await conn.run(
        `INSERT INTO cms70 VALUES ${[...cms70Rows.values()].map((r) => `(${r})`).join(", ")}`,
      );
    }
    await rows(conn, SELECTED_SQL, {
      q,
      like: q === null ? null : q.replace(/[\\%_]/g, "\\$&"),
      code_type: query.code_type ?? null,
      cms70_only: query.cms70_only,
      limit: query.limit,
    });
    await conn.run(SELECTED_RATES_SQL);
    const procedures = await rows<{ available_relaxed_drug_billing: unknown }>(
      conn,
      PROCEDURES_SQL,
    );
    return { procedures, ...pickers };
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
