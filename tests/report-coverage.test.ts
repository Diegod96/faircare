import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DuckDBInstance } from "@duckdb/node-api";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { evaluateCoverage, formatCoverage } from "../src/cli/report-coverage.js";
import { createDb } from "../src/server/db.js";
import { loadManifest, type Snapshot } from "../src/server/manifest.js";
import type { HospitalsConfig } from "../src/shared/ingest-schemas.js";
import { buildWorkedFixture, TABLES } from "./fixtures/worked-comparison/build-fixture.js";

const dataDir = mkdtempSync(join(tmpdir(), "faircare-coverage-"));
const config: HospitalsConfig = {
  region: "Synthetic coverage region",
  verified_on: "2026-11-01",
  hospitals: ["990001", "990002", "990003", "990005", "990006", "990007", "993301"].map((ccn) => ({
    ccn,
    hospital_name: `Synthetic Hospital ${ccn}`,
    health_system: ccn === "990003" ? "Synthetic System 990002" : `Synthetic System ${ccn}`,
    is_unrated_specialty: ccn === "993301",
    campus_names: ["Synthetic Campus"],
    address: "1 Synthetic Way",
    city: "Synthetic City",
    state: "PA",
    zip_code: "19000",
    lat: 40,
    lon: -75,
    coordinates_source: "synthetic",
    cms_hpt_url: "https://hospital.example/cms-hpt.txt",
    mrf_url: "https://hospital.example/standardcharges.csv",
    mrf_url_source: "live_cms_hpt",
    type_2_npis: ["1000000000"],
    allowed_policy_hosts: ["hospital.example"],
    policy_url_hint: null,
  })),
};

let db: DuckDBInstance;
let snapshot: Snapshot;

beforeAll(async () => {
  const excludedRates = [null, "999999999.00", "20.00", "30.00"].map((amount, index) => [
    `excluded-${index}`,
    "I5",
    "facility",
    "negotiated_dollar",
    null,
    null,
    "synthetic_payer_a",
    "commercial",
    amount,
    null,
    index === 2,
    index === 3,
  ]);
  const quality = TABLES.quality_measures;
  await buildWorkedFixture(dataDir, {
    tableOverrides: {
      rates: {
        ...TABLES.rates,
        rows: [
          ...TABLES.rates.rows.filter((r) => r[1] !== "I5" && r[1] !== "I9"),
          ...excludedRates,
        ],
      },
      hospitals: {
        ...TABLES.hospitals,
        rows: [
          ...TABLES.hospitals.rows,
          ["990007", "Synthetic Fallback Hospital", "unknown", "Synthetic System 990007", 40, -75],
        ],
      },
      mrf_to_ccn: {
        ...TABLES.mrf_to_ccn,
        rows: [
          ...TABLES.mrf_to_ccn.rows,
          ["M2", "990002", "Another Valley Campus", "pecos_verified"],
          ["M1", "990006", "Missing Hospital", "config_hospitals_phl"],
          ["missing-mrf", "990007", "Synthetic Fallback Campus", "pecos_verified"],
        ],
      },
      quality_measures: {
        ...quality,
        rows: quality.rows.map((r) => {
          if (r[0] !== "990003") return r;
          const copy = [...r];
          copy[3] = "Not Available";
          copy[4] = null;
          return copy;
        }),
      },
    },
  });
  snapshot = loadManifest(dataDir);
  db = await createDb();
});

afterAll(() => {
  db?.closeSync();
  rmSync(dataDir, { recursive: true, force: true });
});

describe("snapshot coverage", () => {
  it("counts CCNs, systems, shared MRFs, and numeric quality independently", async () => {
    const report = await evaluateCoverage(db, snapshot, config);
    expect(report).toMatchObject({
      is_synthetic_demo: true,
      passed: false,
      unexpected_ccns: ["990004"],
      quality_gap_ccns: ["990003", "990007"],
      summary: {
        configured_ccns: 7,
        present_ccns: 6,
        missing_ccns: 1,
        mapped_ccns: 5,
        unpriced_ccns: 2,
        priced_ccns: 4,
        cms_matched_ccns: 5,
        quality_ccns: 4,
        rated_ccns: 3,
        overall_rated_ccns: 0,
        pecos_verified_ccns: 1,
        priced_and_rated_ccns: 2,
        distinct_mrfs: 4,
        distinct_priced_mrfs: 3,
        configured_systems: 6,
        present_systems: 5,
        priced_systems: 3,
        rated_systems: 3,
      },
      hospitals: [
        { ccn: "990001", status: "priced", mrf_ids: ["M1"], numeric_quality_rows: 1 },
        { ccn: "990002", status: "priced", mrf_ids: ["M2"], pecos_verified: true },
        {
          ccn: "990003",
          status: "priced",
          mrf_ids: ["M2"],
          quality_rows: 1,
          numeric_quality_rows: 0,
        },
        { ccn: "990005", status: "unpriced", mrf_ids: ["M4"], priced_mrf_ids: [] },
        { ccn: "990006", status: "missing" },
        {
          ccn: "990007",
          status: "unpriced",
          mrf_ids: [],
          cms_matched: false,
          pecos_verified: false,
        },
        { ccn: "993301", status: "priced", is_unrated_specialty: true, quality_rows: 0 },
      ],
    });
    expect(formatCoverage(report)).toContain("synthetic demo");
    expect(formatCoverage(report)).toContain("990007 Synthetic Hospital 990007");
  });

  it("only gates on numeric quality when requested and honors the specialty exemption", async () => {
    const priced = {
      ...config,
      hospitals: config.hospitals.filter((h) =>
        ["990001", "990002", "990003", "993301"].includes(h.ccn),
      ),
    };
    expect((await evaluateCoverage(db, snapshot, priced)).passed).toBe(true);
    const requireQuality = { requireQuality: true };
    expect(await evaluateCoverage(db, snapshot, priced, requireQuality)).toMatchObject({
      passed: false,
      quality_gap_ccns: ["990003"],
    });
    const rated = { ...priced, hospitals: priced.hospitals.filter((h) => h.ccn !== "990003") };
    expect((await evaluateCoverage(db, snapshot, rated, requireQuality)).passed).toBe(true);
  });

  it("returns gap and error exit codes via the CLI", () => {
    const path = join(dataDir, "config.json");
    writeFileSync(path, JSON.stringify(config));
    const cli = ["--import", "tsx", "src/cli/report-coverage.ts", "--config", path];
    const gaps = spawnSync(process.execPath, [...cli, "--data-dir", dataDir, "--json"], {
      encoding: "utf8",
    });
    expect(gaps.stderr).toBe("");
    expect(gaps.status).toBe(1);
    expect(JSON.parse(gaps.stdout)).toMatchObject({ passed: false, summary: { missing_ccns: 1 } });
    const missing = spawnSync(process.execPath, [...cli, "--data-dir", join(dataDir, "missing")], {
      encoding: "utf8",
    });
    expect(missing.status).toBe(2);
    expect(missing.stderr).toContain("manifest.json");
  });
});
