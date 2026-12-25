// Query-cost guards for /api/compare: exact results, one candidate scan, and cached snapshot views.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DuckDBConnection, type DuckDBInstance } from "@duckdb/node-api";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createSnapshotViews, rows, runComparison } from "../src/server/compare.js";
import { createDb, withConnection } from "../src/server/db.js";
import { loadManifest, type Snapshot } from "../src/server/manifest.js";
import {
  COMPARABILITY_POLICY_V1,
  type CompareQueryInput,
  FinancialAidConfigSchema,
} from "../src/shared/schemas.js";
import {
  buildWorkedFixture,
  CPT_00100_QUERY,
  TABLES,
} from "./fixtures/worked-comparison/build-fixture.js";

const aid = FinancialAidConfigSchema.parse(
  JSON.parse(
    readFileSync(new URL("../config/financial-aid-verified.json", import.meta.url), "utf8"),
  ),
);
const RELAXED: CompareQueryInput = {
  ...CPT_00100_QUERY,
  tier: "relaxed",
  relaxed_dimensions: [...COMPARABILITY_POLICY_V1.relaxable_fields],
};

const root = mkdtempSync(join(tmpdir(), "faircare-compare-perf-"));
let db: DuckDBInstance;
let snapshot: Snapshot;

beforeAll(async () => {
  db = await createDb();
  snapshot = loadManifest(await buildWorkedFixture(join(root, "worked")));
});
afterEach(() => {
  vi.restoreAllMocks();
});
afterAll(() => {
  db?.closeSync();
  rmSync(root, { recursive: true, force: true });
});

const compare = (query: CompareQueryInput) =>
  runComparison(db, snapshot, query, aid.entries, aid.allowed_policy_hosts);

/** Every SQL statement sent through runAndReadAll while `fn` runs. */
async function readSql(fn: () => Promise<unknown>) {
  const spy = vi.spyOn(DuckDBConnection.prototype, "runAndReadAll");
  await fn();
  const sql = spy.mock.calls.map(([statement]) => statement);
  spy.mockRestore();
  return sql;
}
const describes = (sql: string[]) => sql.filter((s) => s.startsWith("DESCRIBE")).length;

describe("comparison results", () => {
  // One JSON line per row keeps every field, value and ordering exact. Recorded before candidates
  // were materialized, so any change in medians, ranks, exclusions, badges or aid fails here.
  const lines = async (query: CompareQueryInput) => {
    const { hospitals, unrated_hospitals, excluded_counts, ...summary } = await compare(query);
    return [
      JSON.stringify(summary),
      ...hospitals.map((h) => `rated ${JSON.stringify(h)}`),
      ...unrated_hospitals.map((h) => `unrated ${JSON.stringify(h)}`),
      ...excluded_counts.map((r) => `excluded ${JSON.stringify(r)}`),
    ];
  };

  it("keeps the strict result exact", async () => {
    expect(await lines(CPT_00100_QUERY)).toMatchInlineSnapshot(`
      [
        "{"snapshot_id":"synthetic-worked-v1","is_synthetic_demo":true,"policy_version":"v1","policy_tier":"strict","relaxed_dimensions":[],"price_cohort_n":5,"rated_ccn_count":5,"rated_distinct_mrf_count":4,"cohort_p25":900,"cohort_p50":1100,"cohort_p75":1600,"quality_distinguishable":false}",
        "rated {"ccn":"990002","hospital_name":"Synthetic Valley General Hospital","health_system":"Synthetic Valley Health System","mrf_id":"M2","campus_names":["Valley General"],"shared_mrf_sibling":true,"mrf_median_usd":900,"mrf_min_usd":900,"mrf_max_usd":900,"eligible_row_count":1,"price_percentile_rank":0.25,"quality":{"facility_id":"990002","measure_id":"PSI_90","measure_label":"Synthetic patient safety composite","score_raw":"1.4","score_numeric":1.4,"score_unit":"ratio","scope":"hospital_wide","direction":"lower_is_better","reporting_period":"2023-07-01/2025-06-30","compared_to_national":"No Different Than the National Rate","lower_estimate":1.3,"higher_estimate":1.5,"denominator":null,"footnote":null},"pareto_nondominated":true,"quality_note":"insufficient evidence to distinguish under this policy","financial_aid":{"status":"unverified_draft","policy_url":"https://policies.synthetic-health.example/valley-aid.pdf"},"relaxed_badges":[],"latitude":40.0379,"longitude":-75.1427}",
        "rated {"ccn":"990003","hospital_name":"Synthetic Valley Community Hospital","health_system":"Synthetic Valley Health System","mrf_id":"M2","campus_names":["Valley Community"],"shared_mrf_sibling":true,"mrf_median_usd":900,"mrf_min_usd":900,"mrf_max_usd":900,"eligible_row_count":1,"price_percentile_rank":0.25,"quality":{"facility_id":"990003","measure_id":"PSI_90","measure_label":"Synthetic patient safety composite","score_raw":"1.38","score_numeric":1.38,"score_unit":"ratio","scope":"hospital_wide","direction":"lower_is_better","reporting_period":"2023-07-01/2025-06-30","compared_to_national":"No Different Than the National Rate","lower_estimate":1.28,"higher_estimate":1.48,"denominator":null,"footnote":null},"pareto_nondominated":true,"quality_note":"insufficient evidence to distinguish under this policy","financial_aid":null,"relaxed_badges":[],"latitude":40.0742,"longitude":-75.2051}",
        "rated {"ccn":"990001","hospital_name":"Synthetic Riverside Medical Center","health_system":"Synthetic Riverside Health","mrf_id":"M1","campus_names":["Riverside East Outpatient","Riverside Main Campus","Riverside North Pavilion","Riverside West Surgery"],"shared_mrf_sibling":false,"mrf_median_usd":1100,"mrf_min_usd":1000,"mrf_max_usd":1200,"eligible_row_count":2,"price_percentile_rank":0.5,"quality":{"facility_id":"990001","measure_id":"PSI_90","measure_label":"Synthetic patient safety composite","score_raw":"0.95","score_numeric":0.95,"score_unit":"ratio","scope":"hospital_wide","direction":"lower_is_better","reporting_period":"2023-07-01/2025-06-30","compared_to_national":"No Different Than the National Rate","lower_estimate":0.85,"higher_estimate":1.05,"denominator":null,"footnote":null},"pareto_nondominated":true,"quality_note":null,"financial_aid":{"status":"verified","policy_url":"https://policies.synthetic-health.example/riverside-aid.pdf","page_number":2,"verified_excerpt":"Patients with household income at or below 250% of the Federal Poverty Level qualify for free care.","fpl_free_care_max_pct":250,"fpl_discount_max_pct":400},"relaxed_badges":[],"latitude":39.9612,"longitude":-75.1983}",
        "rated {"ccn":"990004","hospital_name":"Synthetic Summit Regional Hospital","health_system":"Synthetic Summit Regional","mrf_id":"M3","campus_names":["Summit Regional"],"shared_mrf_sibling":false,"mrf_median_usd":1600,"mrf_min_usd":1500,"mrf_max_usd":1700,"eligible_row_count":2,"price_percentile_rank":0.75,"quality":{"facility_id":"990004","measure_id":"PSI_90","measure_label":"Synthetic patient safety composite","score_raw":"0.7","score_numeric":0.7,"score_unit":"ratio","scope":"hospital_wide","direction":"lower_is_better","reporting_period":"2023-07-01/2025-06-30","compared_to_national":"No Different Than the National Rate","lower_estimate":0.6,"higher_estimate":0.8,"denominator":null,"footnote":null},"pareto_nondominated":true,"quality_note":null,"financial_aid":{"status":"unverified_draft","policy_url":"https://policies.synthetic-health.example/summit-aid.pdf"},"relaxed_badges":[],"latitude":39.9168,"longitude":-75.1714}",
        "rated {"ccn":"990005","hospital_name":"Synthetic Harbor Medical Center","health_system":null,"mrf_id":"M4","campus_names":["Harbor Medical"],"shared_mrf_sibling":false,"mrf_median_usd":1600,"mrf_min_usd":1600,"mrf_max_usd":1600,"eligible_row_count":1,"price_percentile_rank":0.75,"quality":{"facility_id":"990005","measure_id":"PSI_90","measure_label":"Synthetic patient safety composite","score_raw":"1.1","score_numeric":1.1,"score_unit":"ratio","scope":"hospital_wide","direction":"lower_is_better","reporting_period":"2023-07-01/2025-06-30","compared_to_national":"No Different Than the National Rate","lower_estimate":1.06,"higher_estimate":1.14,"denominator":null,"footnote":null},"pareto_nondominated":false,"quality_note":null,"financial_aid":null,"relaxed_badges":[],"latitude":39.9496,"longitude":-75.1456}",
        "unrated {"ccn":"993301","hospital_name":"Synthetic Orthopedic Specialty Hospital","health_system":null,"mrf_id":"M5","campus_names":["Orthopedic Specialty"],"shared_mrf_sibling":false,"mrf_median_usd":800,"mrf_min_usd":800,"mrf_max_usd":800,"eligible_row_count":1,"price_percentile_rank":0,"quality":null,"pareto_nondominated":null,"quality_note":null,"financial_aid":{"status":"unverified_draft","policy_url":"https://policies.synthetic-health.example/ortho-aid.pdf"},"relaxed_badges":[],"latitude":40.0021,"longitude":-75.2187}",
        "excluded {"reason":"billing_class_mismatch","count":1}",
        "excluded {"reason":"low_volume_allowed_amount","count":1}",
        "excluded {"reason":"package_item","count":1}",
        "excluded {"reason":"sentinel_amount","count":1}",
      ]
    `);
  });

  it("keeps the fully relaxed result exact", async () => {
    expect(await lines(RELAXED)).toMatchInlineSnapshot(`
      [
        "{"snapshot_id":"synthetic-worked-v1","is_synthetic_demo":true,"policy_version":"v1","policy_tier":"relaxed","relaxed_dimensions":["setting","billing_class","methodology","modifiers","drug_unit","drug_type","code_set_signature"],"price_cohort_n":5,"rated_ccn_count":5,"rated_distinct_mrf_count":4,"cohort_p25":900,"cohort_p50":1000,"cohort_p75":1600,"quality_distinguishable":false}",
        "rated {"ccn":"990002","hospital_name":"Synthetic Valley General Hospital","health_system":"Synthetic Valley Health System","mrf_id":"M2","campus_names":["Valley General"],"shared_mrf_sibling":true,"mrf_median_usd":900,"mrf_min_usd":900,"mrf_max_usd":900,"eligible_row_count":1,"price_percentile_rank":0.25,"quality":{"facility_id":"990002","measure_id":"PSI_90","measure_label":"Synthetic patient safety composite","score_raw":"1.4","score_numeric":1.4,"score_unit":"ratio","scope":"hospital_wide","direction":"lower_is_better","reporting_period":"2023-07-01/2025-06-30","compared_to_national":"No Different Than the National Rate","lower_estimate":1.3,"higher_estimate":1.5,"denominator":null,"footnote":null},"pareto_nondominated":true,"quality_note":"insufficient evidence to distinguish under this policy","financial_aid":{"status":"unverified_draft","policy_url":"https://policies.synthetic-health.example/valley-aid.pdf"},"relaxed_badges":[],"latitude":40.0379,"longitude":-75.1427}",
        "rated {"ccn":"990003","hospital_name":"Synthetic Valley Community Hospital","health_system":"Synthetic Valley Health System","mrf_id":"M2","campus_names":["Valley Community"],"shared_mrf_sibling":true,"mrf_median_usd":900,"mrf_min_usd":900,"mrf_max_usd":900,"eligible_row_count":1,"price_percentile_rank":0.25,"quality":{"facility_id":"990003","measure_id":"PSI_90","measure_label":"Synthetic patient safety composite","score_raw":"1.38","score_numeric":1.38,"score_unit":"ratio","scope":"hospital_wide","direction":"lower_is_better","reporting_period":"2023-07-01/2025-06-30","compared_to_national":"No Different Than the National Rate","lower_estimate":1.28,"higher_estimate":1.48,"denominator":null,"footnote":null},"pareto_nondominated":true,"quality_note":"insufficient evidence to distinguish under this policy","financial_aid":null,"relaxed_badges":[],"latitude":40.0742,"longitude":-75.2051}",
        "rated {"ccn":"990001","hospital_name":"Synthetic Riverside Medical Center","health_system":"Synthetic Riverside Health","mrf_id":"M1","campus_names":["Riverside East Outpatient","Riverside Main Campus","Riverside North Pavilion","Riverside West Surgery"],"shared_mrf_sibling":false,"mrf_median_usd":1000,"mrf_min_usd":300,"mrf_max_usd":1200,"eligible_row_count":3,"price_percentile_rank":0.5,"quality":{"facility_id":"990001","measure_id":"PSI_90","measure_label":"Synthetic patient safety composite","score_raw":"0.95","score_numeric":0.95,"score_unit":"ratio","scope":"hospital_wide","direction":"lower_is_better","reporting_period":"2023-07-01/2025-06-30","compared_to_national":"No Different Than the National Rate","lower_estimate":0.85,"higher_estimate":1.05,"denominator":null,"footnote":null},"pareto_nondominated":true,"quality_note":null,"financial_aid":{"status":"verified","policy_url":"https://policies.synthetic-health.example/riverside-aid.pdf","page_number":2,"verified_excerpt":"Patients with household income at or below 250% of the Federal Poverty Level qualify for free care.","fpl_free_care_max_pct":250,"fpl_discount_max_pct":400},"relaxed_badges":["billing_class: professional (requested facility)"],"latitude":39.9612,"longitude":-75.1983}",
        "rated {"ccn":"990004","hospital_name":"Synthetic Summit Regional Hospital","health_system":"Synthetic Summit Regional","mrf_id":"M3","campus_names":["Summit Regional"],"shared_mrf_sibling":false,"mrf_median_usd":1600,"mrf_min_usd":1500,"mrf_max_usd":1700,"eligible_row_count":2,"price_percentile_rank":0.75,"quality":{"facility_id":"990004","measure_id":"PSI_90","measure_label":"Synthetic patient safety composite","score_raw":"0.7","score_numeric":0.7,"score_unit":"ratio","scope":"hospital_wide","direction":"lower_is_better","reporting_period":"2023-07-01/2025-06-30","compared_to_national":"No Different Than the National Rate","lower_estimate":0.6,"higher_estimate":0.8,"denominator":null,"footnote":null},"pareto_nondominated":true,"quality_note":null,"financial_aid":{"status":"unverified_draft","policy_url":"https://policies.synthetic-health.example/summit-aid.pdf"},"relaxed_badges":[],"latitude":39.9168,"longitude":-75.1714}",
        "rated {"ccn":"990005","hospital_name":"Synthetic Harbor Medical Center","health_system":null,"mrf_id":"M4","campus_names":["Harbor Medical"],"shared_mrf_sibling":false,"mrf_median_usd":1600,"mrf_min_usd":1600,"mrf_max_usd":1600,"eligible_row_count":1,"price_percentile_rank":0.75,"quality":{"facility_id":"990005","measure_id":"PSI_90","measure_label":"Synthetic patient safety composite","score_raw":"1.1","score_numeric":1.1,"score_unit":"ratio","scope":"hospital_wide","direction":"lower_is_better","reporting_period":"2023-07-01/2025-06-30","compared_to_national":"No Different Than the National Rate","lower_estimate":1.06,"higher_estimate":1.14,"denominator":null,"footnote":null},"pareto_nondominated":false,"quality_note":null,"financial_aid":null,"relaxed_badges":[],"latitude":39.9496,"longitude":-75.1456}",
        "unrated {"ccn":"993301","hospital_name":"Synthetic Orthopedic Specialty Hospital","health_system":null,"mrf_id":"M5","campus_names":["Orthopedic Specialty"],"shared_mrf_sibling":false,"mrf_median_usd":800,"mrf_min_usd":800,"mrf_max_usd":800,"eligible_row_count":1,"price_percentile_rank":0,"quality":null,"pareto_nondominated":null,"quality_note":null,"financial_aid":{"status":"unverified_draft","policy_url":"https://policies.synthetic-health.example/ortho-aid.pdf"},"relaxed_badges":[],"latitude":40.0021,"longitude":-75.2187}",
        "excluded {"reason":"low_volume_allowed_amount","count":1}",
        "excluded {"reason":"package_item","count":1}",
        "excluded {"reason":"sentinel_amount","count":1}",
      ]
    `);
  });

  it("weighs repeated prices by how often each one appears", async () => {
    const { columns, rows: source } = TABLES.rates;
    const names = Object.keys(columns);
    let copies = 0;
    const copy = (id: string, changes: Record<string, string> = {}) => {
      const row = source.find(([rateId]) => rateId === id) ?? [];
      return names.map((name, i) =>
        i === 0 ? `${id}-${copies++}` : (changes[name] ?? row[i] ?? null),
      );
    };
    const rates = [
      // M1: 1000 three times and 1200, plus 300 twice under another billing class.
      ...[copy("R01"), copy("R01"), copy("R01"), copy("R02"), copy("R03"), copy("R03")],
      // M3: 1500 twice and 1700, plus 1600 under another billing class.
      ...[copy("R08"), copy("R08"), copy("R09")],
      copy("R08", { billing_class: "professional", amount_usd: "1600.00" }),
      // M4: the median falls on half a cent.
      ...[copy("R10"), copy("R10", { amount_usd: "1600.01" })],
    ];
    const repeated = loadManifest(
      await buildWorkedFixture(join(root, "repeated"), {
        tableOverrides: { rates: { columns, rows: rates } },
      }),
    );
    const summary = async (query: CompareQueryInput) => {
      const r = await runComparison(db, repeated, query, [], []);
      const hospitals = [...r.hospitals, ...r.unrated_hospitals].map((h) => [
        h.mrf_id,
        h.mrf_median_usd,
        h.mrf_min_usd,
        h.mrf_max_usd,
        h.eligible_row_count,
        h.price_percentile_rank,
        h.relaxed_badges.length,
      ]);
      return { hospitals, excluded: r.excluded_counts };
    };
    expect(await summary(CPT_00100_QUERY)).toEqual({
      hospitals: [
        ["M1", 1000, 1000, 1200, 4, 0, 0],
        ["M3", 1500, 1500, 1700, 3, 0.5, 0],
        ["M4", 1600.005, 1600, 1600.01, 2, 1, 0],
      ],
      excluded: [{ reason: "billing_class_mismatch", count: 3 }],
    });
    expect(await summary(RELAXED)).toEqual({
      hospitals: [
        ["M1", 1000, 300, 1200, 6, 0, 1],
        ["M3", 1550, 1500, 1700, 4, 0.5, 1],
        ["M4", 1600.005, 1600, 1600.01, 2, 1, 0],
      ],
      excluded: [],
    });
  });

  it("orders price files that tie on median and CCN by mrf_id", async () => {
    // Twenty copies of price file M2, all priced the same for one hospital. Without the mrf_id sort
    // key their order changes from run to run.
    const ids = Array.from({ length: 20 }, (_, i) => `T${String(i).padStart(2, "0")}`);
    const copies = (table: "items" | "item_codes" | "rates" | "mrf_to_ccn", key: string) => ({
      columns: TABLES[table].columns,
      rows: ids.map(
        (id) =>
          TABLES[table].rows
            .find((row) => row[0] === key)
            ?.map((v) => (v === "R07" || v === "I3" || v === "M2" ? id : v)) ?? [],
      ),
    });
    const tied = loadManifest(
      await buildWorkedFixture(join(root, "tied"), {
        tableOverrides: {
          items: copies("items", "I3"),
          item_codes: copies("item_codes", "I3"),
          rates: copies("rates", "R07"),
          mrf_to_ccn: copies("mrf_to_ccn", "M2"),
        },
      }),
    );
    const { hospitals } = await runComparison(db, tied, CPT_00100_QUERY, [], []);
    expect(hospitals.map((h) => h.mrf_id)).toEqual(ids);
  });

  it.each([
    ["strict", CPT_00100_QUERY],
    ["relaxed", RELAXED],
  ])("joins rates to codes once for a %s comparison", async (_, query) => {
    const sql = await readSql(() => compare(query));
    const joins = sql.filter((s) => /\brates\b/.test(s) && !s.startsWith("DESCRIBE"));
    expect(joins).toHaveLength(1);
    expect(joins[0]).toContain("CREATE TEMP TABLE candidates");
    expect(joins[0]?.match(/\brates\b/g)).toHaveLength(1);
  });
});

describe("snapshot view cache", () => {
  const TABLE_COUNT = Object.keys(TABLES).length;
  const load = () => loadManifest(join(root, "worked"));
  const createViews = (s: Snapshot) =>
    withConnection(db, async (conn) => {
      await createSnapshotViews(conn, s);
      return rows<{ n: bigint }>(conn, "SELECT count(*) AS n FROM rates");
    });

  it("inspects Parquet columns once per Snapshot object, including concurrent first requests", async () => {
    const fresh = load();
    const first = await readSql(() => Promise.all([createViews(fresh), createViews(fresh)]));
    expect(describes(first)).toBe(TABLE_COUNT);
    expect(describes(await readSql(() => createViews(fresh)))).toBe(0);
    expect(await createViews(fresh)).toEqual([{ n: BigInt(TABLES.rates.rows.length) }]);
    // An equal but distinct object is inspected again.
    expect(describes(await readSql(() => createViews(load())))).toBe(TABLE_COUNT);
  });

  it("isolates snapshots that share an ID but have different files and columns", async () => {
    const { financial_aid_policy_url: _, ...columns } = TABLES.mrf_sources.columns;
    const dropped = Object.keys(TABLES.mrf_sources.columns).indexOf("financial_aid_policy_url");
    const older = loadManifest(
      await buildWorkedFixture(join(root, "older"), {
        tableOverrides: {
          mrf_sources: {
            columns,
            rows: TABLES.mrf_sources.rows
              .slice(0, 1)
              .map((row) => row.filter((_, i) => i !== dropped)),
          },
        },
      }),
    );
    expect(older.snapshot_id).toBe(snapshot.snapshot_id);
    const read = (s: Snapshot) =>
      withConnection(db, async (conn) => {
        await createSnapshotViews(conn, s);
        return rows<{ mrf_id: string; financial_aid_policy_url: string | null }>(
          conn,
          "SELECT mrf_id, financial_aid_policy_url FROM mrf_sources",
        );
      });
    for (let i = 0; i < 2; i++) {
      expect(await read(snapshot)).toHaveLength(TABLES.mrf_sources.rows.length);
      expect(await read(older)).toEqual([
        { mrf_id: TABLES.mrf_sources.rows[0]?.[0], financial_aid_policy_url: null },
      ]);
    }
  });

  it("rejects every concurrent caller of a failed inspection, then retries", async () => {
    const fresh = load();
    const failure = new Error("parquet unavailable");
    vi.spyOn(DuckDBConnection.prototype, "runAndReadAll").mockRejectedValueOnce(failure);
    const rejected = { status: "rejected", reason: failure };
    // Both connections are open first, so the second caller joins the first one's inspection.
    await withConnection(db, (a) =>
      withConnection(db, async (b) => {
        const calls = [createSnapshotViews(a, fresh), createSnapshotViews(b, fresh)];
        expect(await Promise.allSettled(calls)).toEqual([rejected, rejected]);
      }),
    );
    vi.restoreAllMocks();
    expect(describes(await readSql(() => createViews(fresh)))).toBe(TABLE_COUNT);
    expect(describes(await readSql(() => createViews(fresh)))).toBe(0);
  });
});
