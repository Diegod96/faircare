import type { DuckDBInstance } from "@duckdb/node-api";
import { createSnapshotViews, rows } from "../server/compare.js";
import { withConnection } from "../server/db.js";
import type { Snapshot } from "../server/manifest.js";
import type { HospitalEntryConfig } from "../shared/ingest-schemas.js";
import { COMPARABILITY_POLICY_V1 } from "../shared/schemas.js";

type HospitalCoverage = {
  ccn: string;
  health_system: string;
  prices: boolean;
  cms_quality: boolean;
  financial_aid: boolean;
};

export async function readRefreshCoverage(db: DuckDBInstance, snapshot: Snapshot) {
  return withConnection(db, async (conn) => {
    await createSnapshotViews(conn, snapshot);
    const hospitals = await rows<HospitalCoverage>(
      conn,
      `WITH priced_mrfs AS (
        SELECT DISTINCT i.mrf_id
        FROM rates r JOIN items i USING (item_id) JOIN mrf_sources s USING (mrf_id)
        WHERE r.amount_usd IS NOT NULL
          AND r.amount_usd <> ${COMPARABILITY_POLICY_V1.sentinel_amount_usd}
          AND NOT coalesce(r.sentinel_excluded, false)
          AND NOT coalesce(r.low_volume, false)
          AND NOT coalesce(i.is_package, false)
      )
      SELECT h.ccn, h.health_system,
        EXISTS (SELECT 1 FROM mrf_to_ccn m JOIN priced_mrfs p USING (mrf_id)
                WHERE m.ccn = h.ccn) AS prices,
        (coalesce(h.overall_rating BETWEEN 1 AND 5, false)
          OR EXISTS (SELECT 1 FROM quality_measures q
                     WHERE q.facility_id = h.ccn AND q.score_numeric IS NOT NULL)) AS cms_quality,
        EXISTS (SELECT 1 FROM financial_aid_policies f
                WHERE f.ccn = h.ccn AND nullif(trim(f.policy_url), '') IS NOT NULL) AS financial_aid
      FROM hospitals h ORDER BY h.ccn`,
    );
    const mrfDates = await rows<{ mrf_id: string; last_updated_on: string | null }>(
      conn,
      "SELECT mrf_id, last_updated_on FROM mrf_sources ORDER BY mrf_id",
    );
    return { hospitals, mrf_source_dates: mrfDates };
  });
}

export function coverageFailures(
  config: HospitalEntryConfig[],
  candidate: HospitalCoverage[],
  previous: HospitalCoverage[],
): string[] {
  const byCcn = new Map(candidate.map((hospital) => [hospital.ccn, hospital]));
  const problems: string[] = [];
  for (const hospital of config) {
    const found = byCcn.get(hospital.ccn);
    if (!found?.prices || found.health_system !== hospital.health_system) {
      problems.push(`${hospital.ccn}: missing price coverage for ${hospital.health_system}`);
    }
  }
  for (const hospital of previous) {
    const found = byCcn.get(hospital.ccn);
    for (const field of ["prices", "cms_quality", "financial_aid"] as const) {
      if (hospital[field] && !found?.[field]) {
        problems.push(`${hospital.ccn}: lost ${field} coverage from the active snapshot`);
      }
    }
  }
  return problems;
}
