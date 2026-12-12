import type { DuckDBInstance } from "@duckdb/node-api";
import {
  createFinancialAidResolver,
  createSnapshotViews,
  loadFinancialAidInputs,
  rows,
} from "../server/compare.js";
import { withConnection } from "../server/db.js";
import type { Snapshot } from "../server/manifest.js";
import type { HospitalEntryConfig, HospitalsConfig } from "../shared/ingest-schemas.js";
import {
  COMPARABILITY_POLICY_V1,
  type FinancialAidConfigSchema,
  FinancialAidPolicySchema,
} from "../shared/schemas.js";

type HospitalCoverage = {
  ccn: string;
  health_system: string | null;
  prices: boolean;
  cms_quality: boolean;
  financial_aid: boolean;
  financial_aid_verified: boolean;
};

type HospitalCoverageRow = Omit<HospitalCoverage, "financial_aid" | "financial_aid_verified"> & {
  mrf_ids: string[];
};

export async function readRefreshCoverage(
  db: DuckDBInstance,
  snapshot: Snapshot,
  config: HospitalsConfig,
  financialAid: ReturnType<typeof FinancialAidConfigSchema.parse>,
) {
  return withConnection(db, async (conn) => {
    await createSnapshotViews(conn, snapshot);
    const hospitalRows = await rows<HospitalCoverageRow>(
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
        ARRAY(SELECT DISTINCT mrf_id FROM mrf_to_ccn m
              WHERE m.ccn = h.ccn ORDER BY mrf_id) AS mrf_ids
      FROM hospitals h ORDER BY h.ccn`,
    );
    const mrfDates = await rows<{ mrf_id: string; last_updated_on: string | null }>(
      conn,
      "SELECT mrf_id, last_updated_on FROM mrf_sources ORDER BY mrf_id",
    );
    const policyInputs = await loadFinancialAidInputs(conn);
    const resolvePolicy = createFinancialAidResolver(
      policyInputs,
      financialAid.entries,
      financialAid.allowed_policy_hosts,
      new Map(config.hospitals.map((hospital) => [hospital.ccn, hospital.allowed_policy_hosts])),
    );
    const byCcn = new Map(hospitalRows.map((hospital) => [hospital.ccn, hospital]));
    const addPolicyOnlyCcn = (ccn: string, mrf_ids: string[]) => {
      if (byCcn.has(ccn)) return;
      byCcn.set(ccn, { ccn, health_system: null, prices: false, cms_quality: false, mrf_ids });
    };
    // Provenance also exposes policy rows and MRF links for CCNs outside the hospital inventory.
    const mappedCcns = await rows<{ ccn: string; mrf_ids: string[] }>(
      conn,
      `SELECT m.ccn, list(DISTINCT m.mrf_id ORDER BY m.mrf_id) AS mrf_ids
       FROM mrf_to_ccn m JOIN mrf_sources s USING (mrf_id)
       WHERE m.ccn IS NOT NULL AND s.financial_aid_policy_url IS NOT NULL GROUP BY m.ccn`,
    );
    for (const { ccn, mrf_ids } of mappedCcns) addPolicyOnlyCcn(ccn, mrf_ids);
    const reviewOnlyCcns = new Set<string>();
    const pdfPageCcns = new Set<string>();
    for (const raw of policyInputs.policies) {
      const { data: policy } = FinancialAidPolicySchema.safeParse(raw);
      if (!policy) continue;
      addPolicyOnlyCcn(policy.ccn, []);
      if (policy.doc_type === "html_link") continue;
      pdfPageCcns.add(policy.ccn);
      // The importer synthesizes this exact shape from review config when OCR supplied no page.
      if (
        policy.doc_type === "pdf" &&
        policy.parser_version === null &&
        policy.ocr_excerpt === null &&
        policy.ocr_fpl_free_care_max_pct === null &&
        policy.ocr_fpl_discount_max_pct === null
      ) {
        reviewOnlyCcns.add(policy.ccn);
      }
    }
    const hospitals = [...byCcn.values()]
      .sort((a, b) => a.ccn.localeCompare(b.ccn))
      .map(({ mrf_ids, ...hospital }) => {
        const policy = resolvePolicy(hospital.ccn, mrf_ids);
        return {
          ...hospital,
          financial_aid: policy !== null,
          financial_aid_verified: policy?.status === "verified",
        };
      });
    const priced = hospitals.filter((hospital) => hospital.prices);
    const counts = {
      hospitals: hospitalRows.length,
      hospitals_with_prices: priced.length,
      health_systems_with_prices: new Set(
        priced.flatMap(({ health_system }) => (health_system ? [health_system] : [])),
      ).size,
      hospitals_with_cms_quality: hospitals.filter((hospital) => hospital.cms_quality).length,
      hospitals_with_policy_links: hospitals.filter((hospital) => hospital.financial_aid).length,
      hospitals_with_verified_policies: hospitals.filter(
        (hospital) => hospital.financial_aid_verified,
      ).length,
    };
    return {
      hospitals,
      counts,
      mrf_source_dates: mrfDates,
      review_only_ccns: [...reviewOnlyCcns].sort(),
      pdf_page_ccns: [...pdfPageCcns].sort(),
    };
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
