import type { DuckDBConnection, DuckDBInstance } from "@duckdb/node-api";
import type {
  ProvenanceQuery,
  ProvenanceResult,
  VerifiedFinancialAidEntry,
} from "../shared/schemas.js";
import {
  createSnapshotViews,
  loadFinancialAidInputs,
  type PolicyFiles,
  rows,
  type SnapshotIdentity,
} from "./compare.js";
import { withConnection } from "./db.js";
import type { Snapshot } from "./manifest.js";
import { type ProvenanceRows, renderProvenance } from "./render.js";

export { type ProvenanceRows, renderProvenance } from "./render.js";

const UNFILTERED_CODE_CAP = 100;

// MRFs in scope: every optional filter narrows the set (AND).
const SCOPE_SQL = `
CREATE OR REPLACE TEMP TABLE scope AS
SELECT s.mrf_id FROM mrf_sources s
WHERE ($mrf_id::VARCHAR IS NULL OR s.mrf_id = $mrf_id)
  AND ($ccn::VARCHAR IS NULL OR s.mrf_id IN (SELECT mrf_id FROM mrf_to_ccn WHERE ccn = $ccn))
  AND (($code_type::VARCHAR IS NULL AND $billing_code::VARCHAR IS NULL) OR s.mrf_id IN (
    SELECT i.mrf_id FROM items i JOIN item_codes c USING (item_id)
    WHERE ($code_type::VARCHAR IS NULL OR c.code_type = $code_type)
      AND ($billing_code::VARCHAR IS NULL OR c.billing_code = $billing_code)))`;

// Phase 1 snapshots lack most of these columns (backfilled NULL by the views): coalesce to safe values.
const SOURCES_SQL = (normalizerVersion: string) => `
SELECT s.mrf_id, s.source_url,
  coalesce(s.mrf_content_hash, '') AS mrf_content_hash,
  coalesce(s.normalizer_version, '${normalizerVersion.replaceAll("'", "''")}') AS normalizer_version,
  coalesce(s.schema_version, 'unknown') AS schema_version,
  s.last_updated_on,
  coalesce(s.hospital_name, s.reported_hospital_name, s.mrf_id) AS hospital_name,
  coalesce(s.location_names, []) AS location_names,
  coalesce(s.type_2_npis, []) AS type_2_npis,
  coalesce(s.dropped_unmapped_code_rows, 0)::BIGINT AS dropped_unmapped_code_rows,
  coalesce(s.parse_warnings, []) AS parse_warnings
FROM mrf_sources s JOIN scope USING (mrf_id)
ORDER BY s.mrf_id`;

const MAPPINGS_SQL = `
SELECT m.mrf_id, m.ccn, h.hospital_name, h.health_system, m.campus_name,
  coalesce(m.mapping_source, 'unknown') AS mapping_source
FROM mrf_to_ccn m JOIN scope USING (mrf_id) LEFT JOIN hospitals h USING (ccn)
ORDER BY m.mrf_id, m.ccn, m.campus_name`;

const CODES_SQL = (capped: boolean) => `
SELECT DISTINCT c.code_type, c.billing_code,
  coalesce(c.code_system, c.code_type) AS code_system,
  c.source_release,
  coalesce(c.license_rights, 'unknown') AS license_rights
FROM item_codes c JOIN items i USING (item_id) JOIN scope USING (mrf_id)
WHERE ($code_type::VARCHAR IS NULL OR c.code_type = $code_type)
  AND ($billing_code::VARCHAR IS NULL OR c.billing_code = $billing_code)
ORDER BY ALL NULLS FIRST
${capped ? `LIMIT ${UNFILTERED_CODE_CAP}` : ""}`;

/** Reads provenance through the snapshot views already on `conn`. */
export async function readProvenanceRows(
  conn: DuckDBConnection,
  snapshot: PolicyFiles & Pick<SnapshotIdentity, "normalizer_version">,
  query: ProvenanceQuery,
): Promise<ProvenanceRows> {
  const params = {
    mrf_id: query.mrf_id ?? null,
    ccn: query.ccn ?? null,
    code_type: query.code_type ?? null,
    billing_code: query.billing_code ?? null,
  };
  const codeFiltered = params.code_type !== null || params.billing_code !== null;
  await rows(conn, SCOPE_SQL, params);
  return {
    sources: await rows(conn, SOURCES_SQL(snapshot.normalizer_version)),
    mappings: await rows(conn, MAPPINGS_SQL),
    codes: await rows(conn, CODES_SQL(!codeFiltered), params),
    aidInputs: await loadFinancialAidInputs(conn, snapshot),
  };
}

/** Where every number came from: MRF sources, CCN mappings, code rights, and gated aid links. */
export async function runProvenanceQuery(
  db: DuckDBInstance,
  snapshot: Snapshot,
  query: ProvenanceQuery,
  verifiedFinancialAid: readonly VerifiedFinancialAidEntry[],
  allowedPolicyHosts: readonly string[],
  allowedHostsByCcn?: ReadonlyMap<string, readonly string[]>,
): Promise<ProvenanceResult> {
  const read = await withConnection(db, async (conn) => {
    await createSnapshotViews(conn, snapshot);
    return readProvenanceRows(conn, snapshot, query);
  });
  return renderProvenance(
    snapshot,
    query,
    read,
    verifiedFinancialAid,
    allowedPolicyHosts,
    allowedHostsByCcn,
  );
}
