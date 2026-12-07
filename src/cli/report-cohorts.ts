/**
 * `pnpm report:cohorts`: the executable Strict-Tier CMS-70 cohort gate. Evaluates every CMS-70
 * shoppable service in the loaded snapshot under exact COMPARABILITY_POLICY_V1 strict matching and
 * exits 0 only when enough services have a comparable, quality-overlapping cohort across distinct
 * health systems. Every count comes from deterministic DuckDB queries.
 */
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import type { DuckDBConnection, DuckDBInstance } from "@duckdb/node-api";
import { createSnapshotViews } from "../server/compare.js";
import { createDb, sqlString, toSafeNumber, withConnection } from "../server/db.js";
import { loadManifest, type Snapshot } from "../server/manifest.js";
import {
  COMPARABILITY_POLICY_V1 as POLICY,
  type ShoppableCms70Config,
  ShoppableCms70ConfigSchema,
} from "../shared/schemas.js";

export type CohortGateThresholds = {
  minMrfs: number;
  minHealthSystems: number;
  minRatedCcns: number;
  minRatedDistinctMrfs: number;
  minServices: number;
  minCommercialServices: number;
  minCashServices: number;
};
export type CohortGateOptions = Partial<CohortGateThresholds>;

export const DEFAULT_COHORT_GATE_THRESHOLDS: CohortGateThresholds = {
  minMrfs: 3,
  minHealthSystems: 3,
  minRatedCcns: 2,
  minRatedDistinctMrfs: 2,
  minServices: 3,
  minCommercialServices: 1,
  minCashServices: 1,
};

export type CohortKind = "commercial" | "discounted_cash";

export type Cms70Cohort = {
  service_id: string;
  consumer_label: string;
  category: string;
  code_type: string;
  billing_code: string;
  cohort_kind: CohortKind;
  payer_canonical: string;
  line_of_business: string;
  amount_basis: string;
  setting: string | null;
  billing_class: string | null;
  methodology: string | null;
  modifiers: string | null;
  drug_unit: string | null;
  drug_type: string | null;
  price_cohort_n: number;
  distinct_health_system_count: number;
  health_systems: string[];
  rated_ccn_count: number;
  rated_distinct_mrf_count: number;
  best_measure_id: string | null;
  best_reporting_period: string | null;
  min_mrf_median_usd: number;
  max_mrf_median_usd: number;
};

export type Cms70CohortGateReport = {
  snapshot_id: string;
  is_synthetic_demo: boolean;
  policy_version: typeof POLICY.version;
  policy_tier: typeof POLICY.tier;
  cms70_version: string;
  passed: boolean;
  thresholds: CohortGateThresholds;
  summary: {
    evaluated_service_count: number;
    candidate_cohort_count: number;
    passing_service_count: number;
    passing_commercial_service_count: number;
    passing_cash_service_count: number;
    total_passing_cohorts: number;
  };
  failure_reasons: string[];
  passing_cohorts: Cms70Cohort[];
  /** Cohorts that met the MRF and health-system floors but failed quality overlap. */
  near_misses: Cms70Cohort[];
};

// Strict Tier: exact match on all 12 strict_match_fields. code_set_signature must equal the single
// code being shopped; NULL sentinel/low_volume/is_package flags mean "not excluded" (as compare.ts).
const ELIGIBLE_SQL = `
eligible AS (
  SELECT s.service_id, c.code_type, c.billing_code, i.setting, r.billing_class, r.amount_basis,
    r.methodology, r.modifiers, i.drug_unit, i.drug_type, r.payer_canonical, r.line_of_business,
    i.mrf_id, r.amount_usd
  FROM rates r JOIN items i USING (item_id) JOIN item_codes c USING (item_id)
  JOIN svc s ON s.code_type = c.code_type AND s.billing_code = c.billing_code
  WHERE r.sentinel_excluded IS NOT TRUE
    AND r.amount_usd IS NOT NULL
    AND r.amount_usd <> ${POLICY.sentinel_amount_usd}
    AND r.low_volume IS NOT TRUE
    AND i.is_package IS NOT TRUE
    AND i.code_set_signature = c.code_type || ':' || c.billing_code
    AND (
      (r.amount_basis = 'negotiated_dollar' AND r.line_of_business = 'commercial'
        AND r.payer_canonical NOT LIKE 'unmapped:%')
      OR (r.amount_basis = 'discounted_cash' AND r.payer_canonical = 'self_pay'
        AND r.line_of_business = 'self_pay' AND r.methodology IS NULL)
    )
)`;

const COHORT_FIELDS = [
  "service_id",
  "code_type",
  "billing_code",
  "setting",
  "billing_class",
  "amount_basis",
  "methodology",
  "modifiers",
  "drug_unit",
  "drug_type",
  "payer_canonical",
  "line_of_business",
] as const;
const COHORT_COLS = COHORT_FIELDS.join(", ");

// Per-MRF median in exact DECIMAL(18,3), identical to compare.ts. GROUP BY treats NULL = NULL, so
// each group is one exact Strict-Tier tuple; dense_rank gives it a NULL-safe cohort_id.
const PER_MRF_SQL = `${ELIGIBLE_SQL},
per_mrf AS (
  SELECT ${COHORT_COLS}, mrf_id,
    ((quantile_disc(amount_usd, 0.5 ORDER BY amount_usd ASC)::DECIMAL(18,3)
      + quantile_disc(amount_usd, 0.5 ORDER BY amount_usd DESC)::DECIMAL(18,3)) / 2)::DECIMAL(18,3) AS mrf_median_usd
  FROM eligible GROUP BY ALL
),
keyed AS (
  SELECT *, dense_rank() OVER (ORDER BY ${COHORT_COLS}) AS cohort_id FROM per_mrf
)`;

const COHORTS_SQL = `${PER_MRF_SQL},
systems AS (
  SELECT DISTINCT k.cohort_id, h.health_system
  FROM keyed k JOIN mrf_to_ccn m USING (mrf_id) JOIN hospitals h USING (ccn)
  WHERE h.health_system IS NOT NULL
),
cohorts AS (
  SELECT cohort_id, ${COHORT_COLS},
    count(DISTINCT mrf_id) AS price_cohort_n,
    min(mrf_median_usd)::DOUBLE AS min_mrf_median_usd,
    max(mrf_median_usd)::DOUBLE AS max_mrf_median_usd
  FROM keyed GROUP BY ALL
)
SELECT c.*,
  coalesce(list(s.health_system ORDER BY s.health_system) FILTER (WHERE s.health_system IS NOT NULL), []::VARCHAR[]) AS health_systems
FROM cohorts c LEFT JOIN systems s USING (cohort_id)
GROUP BY ALL ORDER BY c.cohort_id`;

const QUALITY_SQL = `${PER_MRF_SQL}
SELECT k.cohort_id, q.measure_id, q.reporting_period,
  count(DISTINCT q.facility_id) AS rated_ccn_count,
  count(DISTINCT k.mrf_id) AS rated_distinct_mrf_count
FROM keyed k JOIN mrf_to_ccn m USING (mrf_id)
JOIN quality_measures q ON q.facility_id = m.ccn
WHERE q.score_numeric IS NOT NULL
GROUP BY ALL`;

type CohortRow = {
  cohort_id: bigint;
  service_id: string;
  code_type: string;
  billing_code: string;
  setting: string | null;
  billing_class: string | null;
  amount_basis: string;
  methodology: string | null;
  modifiers: string | null;
  drug_unit: string | null;
  drug_type: string | null;
  payer_canonical: string;
  line_of_business: string;
  price_cohort_n: bigint;
  min_mrf_median_usd: number;
  max_mrf_median_usd: number;
  health_systems: string[];
};

type QualityRow = {
  cohort_id: bigint;
  measure_id: string;
  reporting_period: string;
  rated_ccn_count: bigint;
  rated_distinct_mrf_count: bigint;
};

async function rows<T>(conn: DuckDBConnection, sql: string): Promise<T[]> {
  return (await conn.runAndReadAll(sql)).getRowObjectsJS() as T[];
}

const cohortLabel = (c: Cms70Cohort) =>
  `${c.service_id} ${c.code_type} ${c.billing_code} ${c.payer_canonical}/${c.line_of_business} (${c.setting ?? "-"}, ${c.billing_class ?? "-"})`;

const tupleKey = (c: Cms70Cohort) =>
  JSON.stringify(COHORT_FIELDS.map((f) => c[f]).concat(c.cohort_kind));

/** Cash cohorts first, then the strongest cohorts, then a total order on the strict tuple. */
function compareCohorts(a: Cms70Cohort, b: Cms70Cohort): number {
  return (
    (a.cohort_kind === b.cohort_kind ? 0 : a.cohort_kind === "discounted_cash" ? -1 : 1) ||
    b.rated_distinct_mrf_count - a.rated_distinct_mrf_count ||
    b.price_cohort_n - a.price_cohort_n ||
    b.distinct_health_system_count - a.distinct_health_system_count ||
    b.rated_ccn_count - a.rated_ccn_count ||
    (tupleKey(a) < tupleKey(b) ? -1 : tupleKey(a) > tupleKey(b) ? 1 : 0)
  );
}

export async function evaluateCms70CohortGate(
  db: DuckDBInstance,
  snapshot: Snapshot,
  cms70: ShoppableCms70Config,
  options: CohortGateOptions = {},
): Promise<Cms70CohortGateReport> {
  const t: CohortGateThresholds = { ...DEFAULT_COHORT_GATE_THRESHOLDS, ...options };
  const services = new Map(cms70.services.map((s) => [s.service_id, s]));
  const svcValues = cms70.services.flatMap((s) =>
    s.billing_codes.map(
      (code) => `(${sqlString(s.service_id)}, ${sqlString(s.code_type)}, ${sqlString(code)})`,
    ),
  );

  const [cohortRows, qualityRows] =
    svcValues.length === 0
      ? [[], []]
      : await withConnection(db, async (conn) => {
          await createSnapshotViews(conn, snapshot);
          await conn.run(
            `CREATE TEMP VIEW svc AS SELECT * FROM (VALUES ${svcValues.join(", ")}) AS t(service_id, code_type, billing_code)`,
          );
          return [
            await rows<CohortRow>(conn, `WITH ${COHORTS_SQL}`),
            await rows<QualityRow>(conn, `WITH ${QUALITY_SQL}`),
          ] as const;
        });

  const measuresByCohort = new Map<bigint, QualityRow[]>();
  for (const q of qualityRows) {
    measuresByCohort.set(q.cohort_id, [...(measuresByCohort.get(q.cohort_id) ?? []), q]);
  }
  const measurePasses = (q: QualityRow) =>
    toSafeNumber(q.rated_ccn_count) >= t.minRatedCcns &&
    toSafeNumber(q.rated_distinct_mrf_count) >= t.minRatedDistinctMrfs;

  const passing: Cms70Cohort[] = [];
  const nearMisses: Cms70Cohort[] = [];
  for (const r of cohortRows) {
    // Best measure: any passing one first, then most distinct rated MRFs, then most rated CCNs.
    const best = [...(measuresByCohort.get(r.cohort_id) ?? [])].sort(
      (a, b) =>
        Number(measurePasses(b)) - Number(measurePasses(a)) ||
        Number(b.rated_distinct_mrf_count - a.rated_distinct_mrf_count) ||
        Number(b.rated_ccn_count - a.rated_ccn_count) ||
        a.measure_id.localeCompare(b.measure_id) ||
        a.reporting_period.localeCompare(b.reporting_period),
    )[0];
    const service = services.get(r.service_id);
    const cohort: Cms70Cohort = {
      service_id: r.service_id,
      consumer_label: service?.consumer_label ?? r.service_id,
      category: service?.category ?? "unknown",
      code_type: r.code_type,
      billing_code: r.billing_code,
      cohort_kind: r.amount_basis === "discounted_cash" ? "discounted_cash" : "commercial",
      payer_canonical: r.payer_canonical,
      line_of_business: r.line_of_business,
      amount_basis: r.amount_basis,
      setting: r.setting,
      billing_class: r.billing_class,
      methodology: r.methodology,
      modifiers: r.modifiers,
      drug_unit: r.drug_unit,
      drug_type: r.drug_type,
      price_cohort_n: toSafeNumber(r.price_cohort_n),
      distinct_health_system_count: r.health_systems.length,
      health_systems: r.health_systems,
      rated_ccn_count: best ? toSafeNumber(best.rated_ccn_count) : 0,
      rated_distinct_mrf_count: best ? toSafeNumber(best.rated_distinct_mrf_count) : 0,
      best_measure_id: best?.measure_id ?? null,
      best_reporting_period: best?.reporting_period ?? null,
      min_mrf_median_usd: r.min_mrf_median_usd,
      max_mrf_median_usd: r.max_mrf_median_usd,
    };
    if (
      cohort.price_cohort_n < t.minMrfs ||
      cohort.distinct_health_system_count < t.minHealthSystems
    ) {
      continue;
    }
    (best && measurePasses(best) ? passing : nearMisses).push(cohort);
  }
  passing.sort(compareCohorts);
  nearMisses.sort(compareCohorts);

  const servicesOf = (kind?: CohortKind) =>
    new Set(passing.filter((c) => !kind || c.cohort_kind === kind).map((c) => c.service_id)).size;
  const summary = {
    evaluated_service_count: cms70.services.length,
    candidate_cohort_count: cohortRows.length,
    passing_service_count: servicesOf(),
    passing_commercial_service_count: servicesOf("commercial"),
    passing_cash_service_count: servicesOf("discounted_cash"),
    total_passing_cohorts: passing.length,
  };

  const failure_reasons: string[] = [];
  if (summary.passing_service_count < t.minServices) {
    failure_reasons.push(
      `Only ${summary.passing_service_count} distinct CMS-70 service(s) have a passing Strict-Tier cohort; need >= ${t.minServices}.`,
    );
  }
  if (summary.passing_commercial_service_count < t.minCommercialServices) {
    failure_reasons.push(
      `Only ${summary.passing_commercial_service_count} CMS-70 service(s) have a passing commercial negotiated_dollar cohort; need >= ${t.minCommercialServices}.`,
    );
  }
  if (summary.passing_cash_service_count < t.minCashServices) {
    failure_reasons.push(
      `Only ${summary.passing_cash_service_count} CMS-70 service(s) have a passing self_pay discounted_cash cohort; need >= ${t.minCashServices}.`,
    );
  }
  if (failure_reasons.length > 0) {
    if (cohortRows.length === 0) {
      failure_reasons.push(
        "No eligible Strict-Tier commercial or discounted_cash rates were found for any CMS-70 billing code in this snapshot.",
      );
    }
    const blockedByMrfs = nearMisses.filter(
      (c) =>
        c.rated_ccn_count >= t.minRatedCcns && c.rated_distinct_mrf_count < t.minRatedDistinctMrfs,
    );
    if (blockedByMrfs.length > 0) {
      const ex = blockedByMrfs[0] as Cms70Cohort;
      failure_reasons.push(
        `${blockedByMrfs.length} cohort(s) met the MRF and health-system floors with >= ${t.minRatedCcns} rated CCNs, but those CCNs share too few MRFs (rated_distinct_mrf_count < ${t.minRatedDistinctMrfs}), e.g. ${cohortLabel(ex)}: ${ex.best_measure_id} ${ex.best_reporting_period} rated ${ex.rated_ccn_count} CCN(s) across ${ex.rated_distinct_mrf_count} MRF(s).`,
      );
    }
    const otherQuality = nearMisses.length - blockedByMrfs.length;
    if (otherQuality > 0) {
      failure_reasons.push(
        `${otherQuality} cohort(s) met the MRF and health-system floors but no quality measure rated >= ${t.minRatedCcns} CCNs across >= ${t.minRatedDistinctMrfs} distinct MRFs.`,
      );
    }
  }

  return {
    snapshot_id: snapshot.snapshot_id,
    is_synthetic_demo: snapshot.is_synthetic_demo,
    policy_version: POLICY.version,
    policy_tier: POLICY.tier,
    cms70_version: cms70.version,
    passed: failure_reasons.length === 0,
    thresholds: t,
    summary,
    failure_reasons,
    passing_cohorts: passing,
    near_misses: nearMisses,
  };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

const USAGE = `Usage: pnpm report:cohorts [options]
  --data-dir <path>   data root with manifest.json (default data/raw/phl)
  --cms70 <path>      CMS-70 shoppable services config (default config/shoppable-cms70.json)
  --json              print the full JSON report
  -h, --help          show this help
Exit code: 0 when the CMS-70 cohort gate passes, 1 when it fails, 2 on error.`;

const usd = (n: number) => `$${n.toFixed(2)}`;

function formatCohort(c: Cms70Cohort): string {
  return `  - ${cohortLabel(c)} "${c.consumer_label}": ${c.price_cohort_n} MRFs, ${c.distinct_health_system_count} systems, ${c.best_measure_id ?? "no measure"} rated ${c.rated_ccn_count} CCNs / ${c.rated_distinct_mrf_count} MRFs, medians ${usd(c.min_mrf_median_usd)}-${usd(c.max_mrf_median_usd)}`;
}

export function formatCohortGateReport(report: Cms70CohortGateReport, top = 5): string {
  const s = report.summary;
  const section = (title: string, list: Cms70Cohort[]) =>
    list.length === 0
      ? []
      : [
          `${title} (${list.length}, top ${Math.min(top, list.length)}):`,
          ...list.slice(0, top).map(formatCohort),
        ];
  return [
    `CMS-70 Strict-Tier cohort gate: ${report.passed ? "PASS" : "FAIL"} (snapshot ${report.snapshot_id}${report.is_synthetic_demo ? ", synthetic demo" : ""})`,
    `Passing services: ${s.passing_service_count}/${report.thresholds.minServices} | commercial ${s.passing_commercial_service_count}/${report.thresholds.minCommercialServices} | cash ${s.passing_cash_service_count}/${report.thresholds.minCashServices} | passing cohorts ${s.total_passing_cohorts} of ${s.candidate_cohort_count} candidates`,
    ...section(
      "Discounted cash cohorts",
      report.passing_cohorts.filter((c) => c.cohort_kind === "discounted_cash"),
    ),
    ...section(
      "Commercial cohorts",
      report.passing_cohorts.filter((c) => c.cohort_kind === "commercial"),
    ),
    ...section("Near misses (quality overlap)", report.near_misses),
    ...(report.failure_reasons.length > 0
      ? ["Failure reasons:", ...report.failure_reasons.map((r) => `  - ${r}`)]
      : []),
  ].join("\n");
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    const args = process.argv.slice(2);
    const { values } = parseArgs({
      args: args[0] === "--" ? args.slice(1) : args,
      strict: true,
      allowPositionals: false,
      options: {
        "data-dir": { type: "string", default: "data/raw/phl" },
        cms70: { type: "string", default: "config/shoppable-cms70.json" },
        json: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
    });
    if (values.help) {
      console.log(USAGE);
    } else {
      const snapshot = loadManifest(values["data-dir"]);
      const cms70 = ShoppableCms70ConfigSchema.parse(
        JSON.parse(readFileSync(values.cms70, "utf8")),
      );
      const db = await createDb();
      try {
        const report = await evaluateCms70CohortGate(db, snapshot, cms70);
        console.log(values.json ? JSON.stringify(report, null, 2) : formatCohortGateReport(report));
        process.exitCode = report.passed ? 0 : 1;
      } finally {
        db.closeSync();
      }
    }
  } catch (err) {
    console.error(`[ERROR] ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 2;
  }
}
