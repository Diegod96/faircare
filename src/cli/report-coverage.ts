import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import type { DuckDBInstance } from "@duckdb/node-api";
import { createSnapshotViews } from "../server/compare.js";
import { createDb, sqlString, toSafeNumber, withConnection } from "../server/db.js";
import { loadManifest, type Snapshot } from "../server/manifest.js";
import { type HospitalsConfig, HospitalsConfigSchema } from "../shared/ingest-schemas.js";
import { COMPARABILITY_POLICY_V1 } from "../shared/schemas.js";

const COVERAGE_SQL = `
WITH snapshot_hospitals AS (
  SELECT ccn,
    coalesce(bool_or(hospital_type <> 'unknown' OR cms_last_updated IS NOT NULL), false) AS cms_matched,
    bool_or(overall_rating IS NOT NULL) AS has_overall_rating
  FROM hospitals GROUP BY ccn
),
mapped AS (
  SELECT DISTINCT ccn, mrf_id, mapping_source
  FROM mrf_to_ccn JOIN (SELECT DISTINCT mrf_id FROM mrf_sources) USING (mrf_id)
  JOIN configured USING (ccn)
),
priced AS (
  SELECT DISTINCT i.mrf_id
  FROM rates r JOIN items i USING (item_id)
  JOIN (SELECT DISTINCT mrf_id FROM mapped) USING (mrf_id)
  WHERE r.amount_usd IS NOT NULL
    AND r.amount_usd <> ${COMPARABILITY_POLICY_V1.sentinel_amount_usd}
    AND r.sentinel_excluded IS NOT TRUE
    AND r.low_volume IS NOT TRUE
),
mapped_coverage AS (
  SELECT ccn, list(DISTINCT mrf_id ORDER BY mrf_id) AS mrf_ids,
    list(DISTINCT mrf_id ORDER BY mrf_id) FILTER (WHERE priced.mrf_id IS NOT NULL) AS priced_mrf_ids,
    list(DISTINCT mapping_source ORDER BY mapping_source) FILTER (WHERE mapping_source IS NOT NULL) AS mapping_sources
  FROM mapped LEFT JOIN priced USING (mrf_id) GROUP BY ccn
),
quality AS (
  SELECT facility_id, count(*) AS quality_rows, count(score_numeric) AS numeric_quality_rows
  FROM quality_measures GROUP BY facility_id
)
SELECT c.*, s.ccn IS NOT NULL AS present,
  coalesce(s.cms_matched, false) AS cms_matched,
  coalesce(s.has_overall_rating, false) AS has_overall_rating,
  coalesce(m.mrf_ids, []::VARCHAR[]) AS mrf_ids,
  coalesce(m.priced_mrf_ids, []::VARCHAR[]) AS priced_mrf_ids,
  coalesce(m.mapping_sources, []::VARCHAR[]) AS mapping_sources,
  coalesce(q.quality_rows, 0) AS quality_rows,
  coalesce(q.numeric_quality_rows, 0) AS numeric_quality_rows
FROM configured c
LEFT JOIN snapshot_hospitals s USING (ccn)
LEFT JOIN mapped_coverage m USING (ccn)
LEFT JOIN quality q ON q.facility_id = c.ccn
ORDER BY c.ccn
`;

type CoverageRow = {
  ccn: string;
  hospital_name: string;
  health_system: string;
  is_unrated_specialty: boolean;
  present: boolean;
  cms_matched: boolean;
  has_overall_rating: boolean;
  mrf_ids: string[];
  priced_mrf_ids: string[];
  mapping_sources: string[];
  quality_rows: bigint;
  numeric_quality_rows: bigint;
};

export async function evaluateCoverage(
  db: DuckDBInstance,
  snapshot: Snapshot,
  config: HospitalsConfig,
  { requireQuality = false } = {},
) {
  if (new Set(config.hospitals.map((h) => h.ccn)).size !== config.hospitals.length) {
    throw new Error("Hospital configuration contains duplicate CCNs");
  }
  const values = config.hospitals
    .map(
      (h) =>
        `(${sqlString(h.ccn)}, ${sqlString(h.hospital_name)}, ${sqlString(h.health_system)}, ${h.is_unrated_specialty})`,
    )
    .join(", ");
  const [rows, unexpected] = await withConnection(db, async (conn) => {
    await createSnapshotViews(conn, snapshot);
    await conn.run(
      `CREATE TEMP VIEW configured AS SELECT * FROM (VALUES ${values})
       AS t(ccn, hospital_name, health_system, is_unrated_specialty)`,
    );
    const rows = (await conn.runAndReadAll(COVERAGE_SQL)).getRowObjectsJS() as CoverageRow[];
    const unexpected = (
      await conn.runAndReadAll(
        `SELECT DISTINCT ccn FROM hospitals ANTI JOIN configured USING (ccn) ORDER BY ccn`,
      )
    ).getRowObjectsJS() as { ccn: string }[];
    return [rows, unexpected] as const;
  });

  const hospitals = rows.map((row) => {
    const status = !row.present ? "missing" : row.priced_mrf_ids.length ? "priced" : "unpriced";
    return {
      ...row,
      status,
      pecos_verified: row.mapping_sources.includes("pecos_verified"),
      quality_rows: toSafeNumber(row.quality_rows),
      numeric_quality_rows: toSafeNumber(row.numeric_quality_rows),
    };
  });
  const present = hospitals.filter((h) => h.present);
  const priced = present.filter((h) => h.status === "priced");
  const rated = present.filter((h) => h.numeric_quality_rows > 0);
  const systems = (list: typeof hospitals) => new Set(list.map((h) => h.health_system)).size;
  const qualityGaps = present.filter(
    (h) => !h.is_unrated_specialty && h.numeric_quality_rows === 0,
  );
  return {
    snapshot_id: snapshot.snapshot_id,
    is_synthetic_demo: snapshot.is_synthetic_demo,
    passed: priced.length === hospitals.length && (!requireQuality || qualityGaps.length === 0),
    require_quality: requireQuality,
    summary: {
      configured_ccns: hospitals.length,
      present_ccns: present.length,
      missing_ccns: hospitals.length - present.length,
      mapped_ccns: present.filter((h) => h.mrf_ids.length > 0).length,
      unpriced_ccns: present.length - priced.length,
      priced_ccns: priced.length,
      cms_matched_ccns: present.filter((h) => h.cms_matched).length,
      quality_ccns: present.filter((h) => h.quality_rows > 0).length,
      rated_ccns: rated.length,
      overall_rated_ccns: present.filter((h) => h.has_overall_rating).length,
      pecos_verified_ccns: present.filter((h) => h.pecos_verified).length,
      priced_and_rated_ccns: priced.filter((h) => h.numeric_quality_rows > 0).length,
      distinct_mrfs: new Set(present.flatMap((h) => h.mrf_ids)).size,
      distinct_priced_mrfs: new Set(priced.flatMap((h) => h.priced_mrf_ids)).size,
      configured_systems: systems(hospitals),
      present_systems: systems(present),
      priced_systems: systems(priced),
      rated_systems: systems(rated),
    },
    unexpected_ccns: unexpected.map((r) => r.ccn),
    quality_gap_ccns: qualityGaps.map((h) => h.ccn),
    hospitals,
  };
}

export function formatCoverage(report: Awaited<ReturnType<typeof evaluateCoverage>>): string {
  const s = report.summary;
  return [
    `Hospital coverage ${report.passed ? "PASS" : "FAIL"} (${report.snapshot_id}${report.is_synthetic_demo ? ", synthetic demo" : ""})`,
    `CCNs: ${s.configured_ccns} configured, ${s.present_ccns} present, ${s.missing_ccns} missing, ${s.mapped_ccns} mapped, ${s.unpriced_ccns} unpriced, ${s.priced_ccns} priced`,
    `Systems: ${s.configured_systems} configured, ${s.present_systems} present, ${s.priced_systems} priced, ${s.rated_systems} rated | Distinct MRFs: ${s.distinct_mrfs} mapped, ${s.distinct_priced_mrfs} priced`,
    `CMS: ${s.cms_matched_ccns} general-info matches, ${s.quality_ccns} with quality rows, ${s.rated_ccns} numerically rated, ${s.overall_rated_ccns} with an overall rating, ${s.priced_and_rated_ccns} priced and rated | PECOS: ${s.pecos_verified_ccns} verified`,
    ...(report.unexpected_ccns.length
      ? [`Snapshot CCNs outside config: ${report.unexpected_ccns.join(", ")}`]
      : []),
    ...(report.quality_gap_ccns.length
      ? [
          `Present CCNs missing numeric quality (excluding unrated specialties): ${report.quality_gap_ccns.join(", ")}`,
        ]
      : []),
    ...report.hospitals.map(
      (h) =>
        `${h.ccn} ${h.hospital_name} (${h.health_system}) | ${h.status} | ${h.priced_mrf_ids.length}/${h.mrf_ids.length} priced MRFs | CMS ${h.cms_matched ? "matched" : "absent"}, ${h.numeric_quality_rows}/${h.quality_rows} numeric quality rows${h.is_unrated_specialty ? " (unrated specialty)" : ""} | ${h.mapping_sources.join(", ") || "no MRF mapping"}`,
    ),
  ].join("\n");
}

const USAGE = `Usage: pnpm exec tsx src/cli/report-coverage.ts [options]
  --data-dir <path>   data root with manifest.json (default data/raw/phl)
  --config <path>     hospital config (default config/hospitals.phl.json)
  --require-quality   additionally require numeric quality for non-specialty CCNs
  --json              print the full JSON report
  -h, --help          show this help
Exit code: 0 for complete coverage, 1 for gaps, 2 on error.`;

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    const { values } = parseArgs({
      options: {
        "data-dir": { type: "string", default: "data/raw/phl" },
        config: { type: "string", default: "config/hospitals.phl.json" },
        "require-quality": { type: "boolean" },
        json: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
    });
    if (values.help) {
      console.log(USAGE);
    } else {
      const config = HospitalsConfigSchema.parse(JSON.parse(readFileSync(values.config, "utf8")));
      const snapshot = loadManifest(values["data-dir"]);
      const db = await createDb();
      try {
        const report = await evaluateCoverage(db, snapshot, config, {
          requireQuality: values["require-quality"],
        });
        console.log(values.json ? JSON.stringify(report, null, 2) : formatCoverage(report));
        process.exitCode = report.passed ? 0 : 1;
      } finally {
        db.closeSync();
      }
    }
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 2;
  }
}
