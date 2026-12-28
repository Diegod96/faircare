import type { DuckDBConnection, DuckDBInstance } from "@duckdb/node-api";
import { compareText } from "../shared/compare-text.js";
import {
  type ProvenanceQuery,
  type ProvenanceResult,
  ProvenanceResultSchema,
  parseAllowedPolicyUrl,
  type VerifiedFinancialAidEntry,
} from "../shared/schemas.js";
import {
  createFinancialAidResolver,
  createSnapshotViews,
  type FinancialAidInputs,
  loadFinancialAidInputs,
  type PolicyFiles,
  rejectOtherSnapshot,
  rows,
  type SnapshotIdentity,
} from "./compare.js";
import { toSafeNumber, withConnection } from "./db.js";
import type { Snapshot } from "./manifest.js";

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

type SourceRow = Omit<
  ProvenanceResult["mrf_sources"][number],
  "ccn_mappings" | "financial_aid_policy_url"
> & {
  dropped_unmapped_code_rows: bigint;
};
type MappingRow = ProvenanceResult["mrf_sources"][number]["ccn_mappings"][number] & {
  mrf_id: string;
};

/** Everything provenance reads from one release, each list in its query's order. */
export type ProvenanceRows = {
  sources: SourceRow[];
  mappings: MappingRow[];
  codes: unknown[];
  aidInputs: FinancialAidInputs;
};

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

/** Turns one release's rows into the response. Every reader shares this step. */
export function renderProvenance(
  snapshot: SnapshotIdentity,
  query: ProvenanceQuery,
  read: ProvenanceRows,
  verifiedFinancialAid: readonly VerifiedFinancialAidEntry[],
  allowedPolicyHosts: readonly string[],
  allowedHostsByCcn?: ReadonlyMap<string, readonly string[]>,
): ProvenanceResult {
  rejectOtherSnapshot(snapshot, read);
  const { sources, mappings, codes, aidInputs } = read;
  const resolveAid = createFinancialAidResolver(
    aidInputs,
    verifiedFinancialAid,
    allowedPolicyHosts,
    allowedHostsByCcn,
  );
  const mrfsByCcn = new Map<string, string[]>();
  if (query.ccn !== undefined) mrfsByCcn.set(query.ccn, []);
  for (const m of mappings) {
    const ids = mrfsByCcn.get(m.ccn) ?? [];
    if (!ids.includes(m.mrf_id)) ids.push(m.mrf_id);
    mrfsByCcn.set(m.ccn, ids);
  }

  // The raw field belongs to the entire file. A shared file must be safe for
  // every mapped hospital, including mappings outside a scoped request.
  const sourcePolicyUrl = (mrfId: string) => {
    const url = aidInputs.mrfPolicyUrls.get(mrfId);
    if (!url) return null;
    const mapped = mappings.filter((m) => m.mrf_id === mrfId);
    return mapped.length &&
      mapped.every(
        ({ ccn }) =>
          parseAllowedPolicyUrl(url, allowedHostsByCcn?.get(ccn) ?? allowedPolicyHosts) !== null,
      )
      ? url
      : null;
  };

  return ProvenanceResultSchema.parse({
    snapshot_id: snapshot.snapshot_id,
    is_synthetic_demo: snapshot.is_synthetic_demo,
    normalizer_version: snapshot.normalizer_version,
    created_at: snapshot.created_at,
    mrf_sources: sources.map((s) => ({
      ...s,
      financial_aid_policy_url: sourcePolicyUrl(s.mrf_id),
      dropped_unmapped_code_rows: toSafeNumber(s.dropped_unmapped_code_rows),
      ccn_mappings: mappings.filter((m) => m.mrf_id === s.mrf_id).map(({ mrf_id: _, ...m }) => m),
    })),
    code_provenance: codes,
    financial_aid: [...mrfsByCcn]
      .sort(([a], [b]) => compareText(a, b))
      .map(([ccn, mrfIds]) => ({ ccn, exposure: resolveAid(ccn, mrfIds) })),
  });
}
