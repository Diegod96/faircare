import type { DuckDBConnection, DuckDBInstance } from "@duckdb/node-api";
import type { z } from "zod";
import {
  type CatalogQuery,
  CatalogQuerySchema,
  type CatalogResult,
  CatalogResultSchema,
  type ShoppableCms70Config,
} from "../shared/schemas.js";
import { catalogListsPath } from "./catalog-lists.js";
import {
  createSnapshotViews,
  rejectOtherSnapshot,
  rows,
  type SnapshotIdentity,
} from "./compare.js";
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

export const AVAILABLE_RATE =
  "NOT coalesce(r.sentinel_excluded, false) AND r.amount_usd IS NOT NULL";
export const SELECTABLE_PAYER = `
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
export const WORD_INDEX_SQL = `
SELECT word, list(description_id) AS description_ids
FROM (
  SELECT description_id, unnest(list_distinct(${tokens("description")})) AS word
  FROM (SELECT DISTINCT description_id, description FROM catalog_procedures)
)
GROUP BY word`;

// Rank with DuckDB core string functions, then add each hit's prebuilt billing options.
// Fuzzy scores never exceed 0.8, so they are only computed when direct matches (0.85 and up)
// cannot fill the limit, and only for descriptions containing a word close to a query word.
// Narrow filters leave few procedures, which are cheaper to score directly than to look up.
const PROCEDURES_SQL = `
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
),
selected AS (
  SELECT code_type, billing_code, consumer_label, description, is_cms70, cms70_category,
    available_mrf_count, match_score
  FROM scored
  ORDER BY match_score DESC, is_cms70 DESC, available_mrf_count DESC, billing_code, code_type
  LIMIT $limit
)
SELECT p.*, l.available_amount_bases, l.available_settings, l.available_billing_classes,
  l.available_methodologies, coalesce(l.strict_drug_billing, []) AS available_drug_billing,
  l.relaxed_drug_billing AS available_relaxed_drug_billing
FROM selected p LEFT JOIN catalog_lists l USING (code_type, billing_code)
ORDER BY p.match_score DESC, p.is_cms70 DESC, p.available_mrf_count DESC, p.billing_code, p.code_type`;

const PAYERS_SQL = `
SELECT r.payer_canonical, r.line_of_business, count(DISTINCT i.mrf_id)::INTEGER AS mrf_count
FROM rates r JOIN items i USING (item_id)
WHERE ${AVAILABLE_RATE} AND ${SELECTABLE_PAYER}
GROUP BY ALL
ORDER BY mrf_count DESC, r.payer_canonical, r.line_of_business`;

export const MEASURES_SQL = `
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

/** Everything the catalog reads from one release, each list in its query's order. */
export type CatalogRows = { procedures: unknown[]; payers: unknown[]; measures: unknown[] };

/**
 * Ranks procedures through `catalog_procedures` and `catalog_words` tables and a `catalog_lists`
 * view already on `conn`. The current CMS-70 labels are applied per request.
 */
export async function searchProcedures(
  conn: DuckDBConnection,
  query: CatalogQuery,
  cms70?: ShoppableCms70Config,
): Promise<unknown[]> {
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
  await conn.run(
    "CREATE OR REPLACE TEMP TABLE cms70 (code_type VARCHAR, billing_code VARCHAR, category VARCHAR, consumer_label VARCHAR)",
  );
  if (cms70Rows.size) {
    await conn.run(
      `INSERT INTO cms70 VALUES ${[...cms70Rows.values()].map((r) => `(${r})`).join(", ")}`,
    );
  }
  const procedures = await rows<{ available_relaxed_drug_billing: unknown }>(conn, PROCEDURES_SQL, {
    q,
    like: q === null ? null : q.replace(/[\\%_]/g, "\\$&"),
    code_type: query.code_type ?? null,
    cms70_only: query.cms70_only,
    limit: query.limit,
  });
  return procedures.map(({ available_relaxed_drug_billing, ...procedure }) =>
    available_relaxed_drug_billing === null
      ? procedure
      : { ...procedure, available_relaxed_drug_billing },
  );
}

/** Reads the catalog from a snapshot's Parquet files. */
export async function readCatalogRows(
  db: DuckDBInstance,
  snapshot: Snapshot,
  query: CatalogQuery,
  cms70?: ShoppableCms70Config,
): Promise<CatalogRows> {
  const lists = catalogListsPath(snapshot);
  const shared = await sharedCatalog(db, snapshot);
  return withConnection(db, async (conn) => {
    if (!shared) await createSnapshotViews(conn, snapshot);
    await conn.run(
      `CREATE OR REPLACE TEMP VIEW catalog_lists AS SELECT * FROM read_parquet(${sqlString(lists)})`,
    );
    const pickers = shared ?? (await buildCatalog(conn, true));
    return { procedures: await searchProcedures(conn, query, cms70), ...pickers };
  });
}

/** Turns one release's rows into the response. Every reader shares this step. */
export function renderCatalog(snapshot: SnapshotIdentity, read: CatalogRows): CatalogResult {
  rejectOtherSnapshot(snapshot, read);
  const { procedures, payers, measures } = read;
  return CatalogResultSchema.parse({
    snapshot_id: snapshot.snapshot_id,
    is_synthetic_demo: snapshot.is_synthetic_demo,
    procedures,
    payers,
    measures,
  });
}

/** Procedure/payer/measure pickers for the compare form, scored deterministically in DuckDB. */
export async function runCatalogQuery(
  db: DuckDBInstance,
  snapshot: Snapshot,
  queryInput: CatalogQueryInput,
  cms70?: ShoppableCms70Config,
): Promise<CatalogResult> {
  const query = CatalogQuerySchema.parse(queryInput);
  return renderCatalog(snapshot, await readCatalogRows(db, snapshot, query, cms70));
}
