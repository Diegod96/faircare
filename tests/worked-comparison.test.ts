import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DuckDBInstance } from "@duckdb/node-api";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runComparison } from "../src/server/compare.js";
import { createDb, sqlString, withConnection } from "../src/server/db.js";
import { loadManifest, type Snapshot } from "../src/server/manifest.js";
import { buildBriefClaims } from "../src/shared/brief-claims.js";
import {
  type CompareQuery,
  type ComparisonResult,
  FinancialAidConfigSchema,
  type HospitalResult,
} from "../src/shared/schemas.js";
import {
  buildWorkedFixture,
  CPT_00100_QUERY,
  ensureWorkedFixture,
  TABLES,
} from "./fixtures/worked-comparison/build-fixture.js";

const config = FinancialAidConfigSchema.parse(
  JSON.parse(
    readFileSync(new URL("../config/financial-aid-verified.json", import.meta.url), "utf8"),
  ),
);

let dir: string;
let db: DuckDBInstance;
let snapshot: Snapshot;
let result: ComparisonResult;
const compare = (query: CompareQuery, entries = config.entries) =>
  runComparison(db, snapshot, query, entries, config.allowed_policy_hosts);
/** Why CPT 00100 leaves out one fixture rate, compared from a snapshot holding only that rate. */
async function excludedAlone(rateId: string) {
  const rates = { ...TABLES.rates, rows: TABLES.rates.rows.filter(([id]) => id === rateId) };
  expect(rates.rows).toHaveLength(1);
  const alone = await buildWorkedFixture(join(dir, "alone", rateId), { tableOverrides: { rates } });
  const r = await runComparison(db, loadManifest(alone), CPT_00100_QUERY, [], []);
  expect(r.price_cohort_n).toBe(0);
  return r.excluded_counts;
}
const byCcn = (ccn: string, r = result) =>
  [...r.hospitals, ...r.unrated_hospitals].find((h) => h.ccn === ccn) as HospitalResult;

beforeAll(async () => {
  dir = await buildWorkedFixture(mkdtempSync(join(tmpdir(), "faircare-worked-")));
  db = await createDb();
  snapshot = loadManifest(dir);
  result = await compare(CPT_00100_QUERY);
});
afterAll(() => {
  db?.closeSync();
  rmSync(dir, { recursive: true, force: true });
});

describe("worked comparison (hand-verified)", () => {
  // Eligible per-MRF medians: M5 800, M2 900, M1 1100 (1000,1200), M3 1600 (1500,1700), M4 1600.
  it("cohort statistics over distinct eligible MRFs", () => {
    expect(result.price_cohort_n).toBe(5);
    expect(result.rated_ccn_count).toBe(5);
    expect([result.cohort_p25, result.cohort_p50, result.cohort_p75]).toEqual([900, 1100, 1600]);
    expect(result.snapshot_id).toBe("synthetic-worked-v1");
    expect(result.is_synthetic_demo).toBe(true);
  });

  it("1. four campus aliases sharing one MRF and one CCN count once", () => {
    const rows = result.hospitals.filter((h) => h.mrf_id === "M1");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      ccn: "990001",
      campus_names: [
        "Riverside East Outpatient",
        "Riverside Main Campus",
        "Riverside North Pavilion",
        "Riverside West Surgery",
      ],
      shared_mrf_sibling: false,
      mrf_median_usd: 1100,
      mrf_min_usd: 1000,
      mrf_max_usd: 1200,
      eligible_row_count: 2,
      price_percentile_rank: 0.5,
    });
  });

  it("2. one MRF mapped to two rated CCNs counts once in the cohort but plots two sibling rows", () => {
    const siblings = result.hospitals.filter((h) => h.mrf_id === "M2");
    expect(siblings.map((h) => h.ccn)).toEqual(["990002", "990003"]);
    for (const h of siblings) {
      expect(h).toMatchObject({
        shared_mrf_sibling: true,
        mrf_median_usd: 900,
        price_percentile_rank: 0.25,
      });
    }
    expect(
      new Set([...result.hospitals, ...result.unrated_hospitals].map((h) => h.mrf_id)).size,
    ).toBe(result.price_cohort_n);
  });

  it("3. tied MRF medians share the exact min-rank percent_rank", () => {
    // rank among 5 MRFs: (rank - 1) / (n - 1); M3 and M4 tie at rank 4 -> 3/4.
    expect(byCcn("990004").price_percentile_rank).toBe(0.75);
    expect(byCcn("990005").price_percentile_rank).toBe(0.75);
    expect(byCcn("990004").mrf_median_usd).toBe(byCcn("990005").mrf_median_usd);
  });

  it("4. unrated specialty hospital is in the price cohort, not the rated count", () => {
    expect(result.unrated_hospitals).toHaveLength(1);
    expect(result.unrated_hospitals[0]).toMatchObject({
      ccn: "993301",
      hospital_name: "Synthetic Orthopedic Specialty Hospital",
      mrf_median_usd: 800,
      price_percentile_rank: 0,
      quality: null,
      pareto_nondominated: null,
    });
    expect(result.hospitals.map((h) => h.ccn)).not.toContain("993301");
  });

  it("5. overlapping PSI-90 CIs are flagged and both stay nondominated", () => {
    const note = "insufficient evidence to distinguish under this policy";
    expect(byCcn("990002")).toMatchObject({ quality_note: note, pareto_nondominated: true });
    expect(byCcn("990003")).toMatchObject({ quality_note: note, pareto_nondominated: true });
    expect(result.quality_distinguishable).toBe(false);
    // Non-overlapping CIs do decide: 990005 [1.06,1.14] at $1600 is beaten by 990001 [0.85,1.05] at $1100.
    expect(byCcn("990001")).toMatchObject({ quality_note: null, pareto_nondominated: true });
    expect(byCcn("990004")).toMatchObject({ quality_note: null, pareto_nondominated: true });
    expect(byCcn("990005")).toMatchObject({ quality_note: null, pareto_nondominated: false });
  });

  it("6. leading-zero codes survive NDJSON -> Parquet as exact VARCHAR", async () => {
    const codes = await withConnection(db, async (conn) =>
      (
        await conn.runAndReadAll(
          `SELECT code_type, billing_code, typeof(billing_code) AS t FROM read_parquet(${sqlString(snapshot.files.item_codes)})
           WHERE billing_code IN ('00100', '001', '0360') ORDER BY code_type`,
        )
      ).getRowObjectsJS(),
    );
    expect(new Set(codes.map((c) => `${c.code_type}:${c.billing_code}:${c.t}`))).toEqual(
      new Set(["CPT:00100:VARCHAR", "MS-DRG:001:VARCHAR", "RC:0360:VARCHAR"]),
    );
  });

  it("7. multi-code package item is excluded from single-code ranking", async () => {
    expect(await excludedAlone("R06")).toEqual([{ reason: "package_item", count: 1 }]);
  });

  it("8. identical NDC rows differing only in drug_unit never rank together", async () => {
    const drug = await compare({
      ...CPT_00100_QUERY,
      code_type: "NDC",
      billing_code: "00002-0800-01",
      drug_unit: "1",
      drug_type: "ML",
    });
    expect(drug.price_cohort_n).toBe(1);
    expect(drug.hospitals.map((h) => [h.ccn, h.mrf_median_usd, h.price_percentile_rank])).toEqual([
      ["990004", 50, null],
    ]);
    expect(drug.excluded_counts).toEqual([{ reason: "drug_unit_mismatch", count: 1 }]);
  });

  it.each([
    ["HCPCS", "J0171", null, null, false],
    ["HCPCS", "J0171", null, "ML", false],
    ["HCPCS", "J0171", "1", null, false],
    ["HCPCS", "J0171", "1", "ML", true],
    ["HCPCS", "Q1234", null, null, false],
    ["HCPCS", "C1234", null, null, false],
    ["HCPCS", "G0202", null, null, true],
    ["CPT", "45378", null, null, true],
    ["NDC", "00002-0800-01", null, null, false],
  ] as const)(
    "strict %s %s quantity %s type %s",
    async (code_type, billing_code, drug_unit, drug_type, ranked) => {
      const query = { ...CPT_00100_QUERY, code_type, billing_code, drug_unit, drug_type };
      const items = {
        ...TABLES.items,
        rows: TABLES.items.rows.map((row) =>
          row[0] === "I8" || row[0] === "I9"
            ? [...row.slice(0, 5), `${code_type}:${billing_code}`, drug_unit, drug_type]
            : row,
        ),
      };
      const item_codes = {
        ...TABLES.item_codes,
        rows: TABLES.item_codes.rows.map((row) =>
          row[0] === "I8" || row[0] === "I9" ? [row[0], code_type, billing_code] : row,
        ),
      };
      const path = await buildWorkedFixture(mkdtempSync(join(dir, "strict-")), {
        tableOverrides: { items, item_codes },
      });
      const r = await runComparison(db, loadManifest(path), query, [], []);
      expect(r.price_cohort_n).toBe(2);
      expect(r.hospitals.map((h) => h.mrf_median_usd).sort()).toEqual([45, 50]);
      expect([r.cohort_p25, r.cohort_p50, r.cohort_p75]).toEqual(
        ranked ? [46.25, 47.5, 48.75] : [null, null, null],
      );
      expect(r.hospitals.map((h) => h.price_percentile_rank)).toEqual(
        ranked ? [0, 1] : [null, null],
      );
      if (!ranked) expect(r.hospitals.every((h) => h.pareto_nondominated === null)).toBe(true);
      const claims = buildBriefClaims(r, query);
      expect(claims.some((c) => c.kind === "price_low" || c.kind === "price_high")).toBe(ranked);
      expect(claims.some((c) => c.pinned && c.text.includes("No unit conversion"))).toBe(!ranked);
    },
  );

  it.each([
    ["different quantities", "10", "ML", "M4", false],
    ["different types", "1", "GR", "M4", false],
    ["missing type", "1", null, "M4", false],
    ["strict missing type", "1", null, "M4", false],
    ["mixed file", "10", "ML", "M3", false],
    ["same pair", "1", "ML", "M4", true],
  ] as const)("drug billing evidence: %s", async (name, unit, type, file, comparable) => {
    const items = {
      columns: TABLES.items.columns,
      rows: TABLES.items.rows.map((row) => {
        if (name === "strict missing type" && row[0] === "I8") return [...row.slice(0, 7), null];
        return row[0] === "I9" ? ["I9", file, ...row.slice(2, 6), unit, type] : row;
      }),
    };
    const path = await buildWorkedFixture(join(dir, name), { tableOverrides: { items } });
    const query: CompareQuery = {
      ...CPT_00100_QUERY,
      code_type: "NDC",
      billing_code: "00002-0800-01",
      tier: "relaxed",
      relaxed_dimensions: ["drug_unit", "drug_type"],
    };
    if (name === "strict missing type") {
      query.drug_unit = "1";
      query.tier = "strict";
      query.relaxed_dimensions = [];
    }
    if (name === "different quantities") {
      query.drug_type = "ML";
      query.relaxed_dimensions = ["drug_unit"];
    }
    if (name === "different types") {
      query.drug_unit = "1";
      query.relaxed_dimensions = ["drug_type"];
    }
    const r = await runComparison(db, loadManifest(path), query, [], []);
    const claims = buildBriefClaims(r, query);
    expect(r.price_cohort_n).toBe(file === "M3" ? 1 : 2);
    expect(r.hospitals.reduce((n, h) => n + h.eligible_row_count, 0)).toBe(2);
    if (comparable) {
      const strict = await runComparison(
        db,
        loadManifest(path),
        {
          ...query,
          tier: "strict",
          relaxed_dimensions: [],
          drug_unit: "1",
          drug_type: "ML",
        },
        [],
        [],
      );
      expect(strict.cohort_p50).toBe(47.5);
      expect(strict.hospitals.map((h) => h.price_percentile_rank)).toEqual([0, 1]);
      expect(r.cohort_p50).toBe(47.5);
      expect(r.hospitals.map((h) => h.price_percentile_rank)).toEqual([0, 1]);
      expect(claims.some((c) => c.kind === "price_low")).toBe(true);
      return;
    }
    expect([r.cohort_p25, r.cohort_p50, r.cohort_p75]).toEqual([null, null, null]);
    for (const h of r.hospitals) {
      expect(h.price_percentile_rank).toBeNull();
      expect(h.pareto_nondominated).toBeNull();
    }
    expect(claims.some((c) => c.pinned && c.text.includes("No unit conversion"))).toBe(true);
    expect(claims.map((c) => c.text).join(" ")).not.toMatch(
      /lowest|highest|spread|frontier|percentile|comparable price|best |weakest /i,
    );
    expect(claims.flatMap((c) => c.requires).every((id) => claims.some((c) => c.id === id))).toBe(
      true,
    );
    if (file === "M3") {
      expect(claims.find((c) => c.kind === "hospital_summary")?.text).not.toContain("$47.50");
    }
  });

  it("keeps both general and specialty prices when the selected period has no scores", async () => {
    const query = { ...CPT_00100_QUERY, reporting_period: "missing" };
    const r = await compare(query);
    expect(r.price_cohort_n).toBe(5);
    expect(r.hospitals).toEqual([]);
    const claims = buildBriefClaims(r, query);
    for (const ccn of ["990001", "993301"]) {
      const text = claims.find((c) => c.id === `claim:hospital:${ccn}`)?.text;
      expect(text).toContain("missing");
      expect(text).toContain("PSI_90");
    }
  });

  it("9. professional-only, 999999999 sentinel and '1 through 10' allowed-amount rows are excluded; NULL low_volume contract rates kept", async () => {
    expect(result.excluded_counts).toEqual([
      { reason: "billing_class_mismatch", count: 1 },
      { reason: "low_volume_allowed_amount", count: 1 },
      { reason: "package_item", count: 1 },
      { reason: "sentinel_amount", count: 1 },
    ]);
    // Alone in the price file, each rate shows its own reason.
    for (const [id, reason] of [
      ["R03", "billing_class_mismatch"],
      ["R04", "sentinel_amount"],
      ["R05", "low_volume_allowed_amount"],
    ] as const) {
      expect(await excludedAlone(id), id).toEqual([{ reason, count: 1 }]);
    }
    // R01 ($1000) and R02 ($1200) have low_volume = NULL and are the two eligible M1 rows.
    expect(byCcn("990001")).toMatchObject({ eligible_row_count: 2, mrf_min_usd: 1000 });
  });

  describe("10. financial aid verification gate", () => {
    it("(a) verified (ccn, pdf_sha256, page_number) exposes the verified excerpt and FPL fields", () => {
      expect(byCcn("990001").financial_aid).toEqual({
        status: "verified",
        policy_url: "https://policies.synthetic-health.example/riverside-aid.pdf",
        page_number: 2,
        verified_excerpt:
          "Patients with household income at or below 250% of the Federal Poverty Level qualify for free care.",
        fpl_free_care_max_pct: 250,
        fpl_discount_max_pct: 400,
      });
    });

    it("(b) unverified row exposes ONLY policy_url, no OCR text or FPL fields", () => {
      const aid = byCcn("990004").financial_aid;
      expect(aid).toEqual({
        status: "unverified_draft",
        policy_url: "https://policies.synthetic-health.example/summit-aid.pdf",
      });
      expect(JSON.stringify(result)).not.toContain("OCR DRAFT");
    });

    it("(c) replacing the PDF at the same URL (new sha256) reverts to link-only", async () => {
      expect(byCcn("990002").financial_aid).toEqual({
        status: "unverified_draft",
        policy_url: "https://policies.synthetic-health.example/valley-aid.pdf",
      });
      // Re-verifying the replacement PDF's hash restores the verified view.
      const reverified = config.entries.map((e) =>
        e.ccn === "990002"
          ? { ...e, pdf_sha256: "70dc9c6ca96b1b9165e3516d78f0e6746b53b28171d6cb8622ac8a60a155ef8e" }
          : e,
      );
      expect(
        byCcn("990002", await compare(CPT_00100_QUERY, reverified)).financial_aid,
      ).toMatchObject({
        status: "verified",
        policy_url: "https://policies.synthetic-health.example/valley-aid.pdf",
      });
    });

    it("(d) disallowed host returns null (no link rendered)", () => {
      expect(byCcn("990005").financial_aid).toBeNull();
    });
  });

  describe("sol-loop regression checks", () => {
    it("S1: exact DECIMAL median preserves ties between $100.02 and median($100.01, $100.03)", async () => {
      const tmp = mkdtempSync(join(tmpdir(), "faircare-s1-"));
      try {
        await buildWorkedFixture(tmp, {
          snapshotId: "s1-decimal-tie",
          tableOverrides: {
            rates: {
              columns: TABLES.rates.columns,
              rows: [
                [
                  "T1",
                  "I1",
                  "facility",
                  "negotiated_dollar",
                  "fee_schedule",
                  null,
                  "synthetic_payer_a",
                  "commercial",
                  "100.01",
                  null,
                  null,
                  false,
                ],
                [
                  "T2",
                  "I1",
                  "facility",
                  "negotiated_dollar",
                  "fee_schedule",
                  null,
                  "synthetic_payer_a",
                  "commercial",
                  "100.03",
                  null,
                  null,
                  false,
                ],
                [
                  "T3",
                  "I4",
                  "facility",
                  "negotiated_dollar",
                  "fee_schedule",
                  null,
                  "synthetic_payer_a",
                  "commercial",
                  "100.02",
                  null,
                  null,
                  false,
                ],
              ],
            },
          },
        });
        const snap = loadManifest(tmp);
        const r = await runComparison(
          db,
          snap,
          CPT_00100_QUERY,
          config.entries,
          config.allowed_policy_hosts,
        );
        expect(r.hospitals.map((h) => [h.ccn, h.mrf_median_usd, h.price_percentile_rank])).toEqual([
          ["990001", 100.02, 0],
          ["990004", 100.02, 0],
        ]);
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    });

    it("S2: publishing a new snapshot leaves a previously loaded snapshot immutable and rejects mutable root paths", async () => {
      const tmp = mkdtempSync(join(tmpdir(), "faircare-s2-"));
      try {
        await buildWorkedFixture(tmp, { snapshotId: "snap-v1" });
        const snap1 = loadManifest(tmp);
        const r1Before = await runComparison(
          db,
          snap1,
          CPT_00100_QUERY,
          config.entries,
          config.allowed_policy_hosts,
        );
        // Publish a second snapshot with doubled rates under a new immutable directory.
        await buildWorkedFixture(tmp, {
          snapshotId: "snap-v2",
          tableOverrides: {
            rates: {
              columns: TABLES.rates.columns,
              rows: TABLES.rates.rows.map((row) => [
                ...row.slice(0, 8),
                row[11] ? (row[8] ?? null) : String(Number(row[8]) * 2),
                ...row.slice(9),
              ]),
            },
          },
        });
        const snap2 = loadManifest(tmp);
        expect(snap2.snapshot_id).toBe("snap-v2");
        const r1After = await runComparison(
          db,
          snap1,
          CPT_00100_QUERY,
          config.entries,
          config.allowed_policy_hosts,
        );
        const r2 = await runComparison(
          db,
          snap2,
          CPT_00100_QUERY,
          config.entries,
          config.allowed_policy_hosts,
        );
        expect(r1After.cohort_p50).toBe(r1Before.cohort_p50);
        expect(r2.cohort_p50).toBe(2200);

        const rawManifest2 = JSON.parse(readFileSync(join(tmp, "manifest.json"), "utf8"));

        // Mutable path outside snapshots/<snapshot_id>/ is rejected.
        writeFileSync(
          join(tmp, "manifest.json"),
          JSON.stringify({
            ...rawManifest2,
            files: { ...rawManifest2.files, rates: "rates.parquet" },
          }),
        );
        expect(() => loadManifest(tmp)).toThrow(/must live under snapshots\/snap-v2\//);

        // S8: symlink inside snapshots/<snapshot_id>/ pointing outside is rejected via canonical path.
        const escapedTarget = join(tmp, "outside.parquet");
        writeFileSync(escapedTarget, "not-a-snapshot-file");
        const symlinkPath = join(tmp, "snapshots", "snap-v2", "escaped-rates.parquet");
        symlinkSync(escapedTarget, symlinkPath);
        writeFileSync(
          join(tmp, "manifest.json"),
          JSON.stringify({
            ...rawManifest2,
            files: { ...rawManifest2.files, rates: "snapshots/snap-v2/escaped-rates.parquet" },
          }),
        );
        expect(() => loadManifest(tmp)).toThrow(/canonical path escapes snapshots\/snap-v2\//);

        // S8 (directory symlink): snapshot dir symlink pointing to a sibling snapshot is rejected.
        symlinkSync(join(tmp, "snapshots", "snap-v1"), join(tmp, "snapshots", "snap-alias"));
        writeFileSync(
          join(tmp, "manifest.json"),
          JSON.stringify({
            ...rawManifest2,
            snapshot_id: "snap-alias",
            files: Object.fromEntries(
              Object.keys(TABLES).map((t) => [t, `snapshots/snap-alias/${t}.parquet`]),
            ),
          }),
        );
        expect(() => loadManifest(tmp)).toThrow(
          /Snapshot directory must be a real directory: snapshots\/snap-alias/,
        );

        // S2 (manifest mismatch): valid active manifest pointing to snap-v2 must not be overwritten by ensureWorkedFixture (existing or absent dir).
        writeFileSync(join(tmp, "manifest.json"), JSON.stringify(rawManifest2));
        await expect(ensureWorkedFixture(tmp, "snap-v1")).rejects.toThrow(
          /refusing to overwrite active snapshot/,
        );
        await expect(ensureWorkedFixture(tmp, "snap-fresh")).rejects.toThrow(
          /refusing to overwrite active snapshot/,
        );
        expect(existsSync(join(tmp, "snapshots", "snap-fresh"))).toBe(false);
        expect(loadManifest(tmp).snapshot_id).toBe("snap-v2");

        // S2 (manifest recovery): if manifest.json is missing after snapshot dir exists, ensureWorkedFixture recovers publication.
        rmSync(join(tmp, "manifest.json"));
        const recovered = await ensureWorkedFixture(tmp, "snap-v1");
        expect(recovered.reused).toBe(true);
        expect(loadManifest(tmp).snapshot_id).toBe("snap-v1");

        // Regular-file check: recovery and loadManifest reject a directory standing in for a Parquet file.
        rmSync(join(tmp, "manifest.json"));
        const ratesPath = join(tmp, "snapshots", "snap-v1", "rates.parquet");
        rmSync(ratesPath);
        mkdirSync(ratesPath);
        await expect(ensureWorkedFixture(tmp, "snap-v1")).rejects.toThrow(
          /rates path must be a regular file/,
        );
        expect(existsSync(join(tmp, "manifest.json"))).toBe(false);

        // S8 (write path): symlinked snapshots root is rejected before any Parquet files are written.
        const symDataDir = mkdtempSync(join(tmpdir(), "faircare-symroot-"));
        const externalTarget = mkdtempSync(join(tmpdir(), "faircare-symtarget-"));
        try {
          symlinkSync(externalTarget, join(symDataDir, "snapshots"));
          await expect(
            buildWorkedFixture(symDataDir, { snapshotId: "snap-fresh" }),
          ).rejects.toThrow(/Snapshots path must be a real directory/);
          expect(readdirSync(externalTarget)).toEqual([]);
        } finally {
          rmSync(symDataDir, { recursive: true, force: true });
          rmSync(externalTarget, { recursive: true, force: true });
        }

        // S9: invalid snapshot_id is rejected before any directory is created.
        await expect(buildWorkedFixture(tmp, { snapshotId: "draft..v2" })).rejects.toThrow(
          /Invalid snapshot_id/,
        );
        expect(existsSync(join(tmp, "snapshots", "draft..v2"))).toBe(false);
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    });

    it("S3: rated_ccn_count counts distinct CCNs when one CCN is linked to two MRFs", async () => {
      const tmp = mkdtempSync(join(tmpdir(), "faircare-s3-"));
      try {
        await buildWorkedFixture(tmp, {
          snapshotId: "s3-dup-ccn",
          tableOverrides: {
            mrf_to_ccn: {
              columns: TABLES.mrf_to_ccn.columns,
              rows: [...TABLES.mrf_to_ccn.rows, ["M4", "990001", "Riverside Harbor Wing"]],
            },
          },
        });
        const r = await runComparison(
          db,
          loadManifest(tmp),
          CPT_00100_QUERY,
          config.entries,
          config.allowed_policy_hosts,
        );
        expect(r.hospitals).toHaveLength(6);
        expect(r.rated_ccn_count).toBe(5);
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    });

    it("S4: strictly cheaper hospital dominates an equal point score when neither has a CI", async () => {
      const tmp = mkdtempSync(join(tmpdir(), "faircare-s4-"));
      try {
        const starRows = ["990001", "990004"].map((ccn) => [
          ccn,
          "STARS",
          "Synthetic hospital-wide stars",
          "4",
          4,
          "stars_1_to_5",
          "hospital_wide",
          "higher_is_better",
          "2026-Q3",
          null,
          null,
          null,
          null,
          null,
        ]);
        await buildWorkedFixture(tmp, {
          snapshotId: "s4-point-pareto",
          tableOverrides: {
            quality_measures: { columns: TABLES.quality_measures.columns, rows: starRows },
          },
        });
        const r = await runComparison(
          db,
          loadManifest(tmp),
          { ...CPT_00100_QUERY, measure_id: "STARS", reporting_period: "2026-Q3" },
          config.entries,
          config.allowed_policy_hosts,
        );
        const claims = buildBriefClaims(r, {
          ...CPT_00100_QUERY,
          measure_id: "STARS",
          reporting_period: "2026-Q3",
        });
        expect(claims.find((c) => c.kind === "quality_indistinguishable")?.text).toContain(
          "4 of 5 stars",
        );
        expect(claims.find((c) => c.id === "claim:hospital:990004")?.text).toContain(
          "lower price for the same rating",
        );
        expect(r.hospitals.map((h) => [h.ccn, h.mrf_median_usd, h.pareto_nondominated])).toEqual([
          ["990001", 1100, true],
          ["990004", 1600, false],
        ]);
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    });
  });
});
