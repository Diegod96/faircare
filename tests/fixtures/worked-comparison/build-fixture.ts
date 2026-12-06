/**
 * Frozen, 100% synthetic worked-comparison fixture (no real hospital names, no AMA/ADA/APR-DRG
 * text). Writes typed NDJSON -> sorted ZSTD Parquet with an explicit DuckDB column schema so
 * leading-zero codes stay VARCHAR and money stays DECIMAL(14,2), plus manifest.json.
 *
 * Usage: pnpm fixture:build <target-dir>
 */
import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createDb, sqlString, withConnection } from "../../../src/server/db.js";
import {
  assertSafeSnapshotsRoot,
  assertValidSnapshotId,
  loadManifest,
  publishManifest,
  type Snapshot,
} from "../../../src/server/manifest.js";
import type { CompareQuery, Manifest } from "../../../src/shared/schemas.js";

type Value = string | number | boolean | null;
type Table = { columns: Record<string, string>; rows: Value[][] };

const HOST = "https://policies.synthetic-health.example";
const SHA = {
  riverside: "ed489492e3ac6b2e37e1b7abc706f77e9440584c1676b4abc42bce9912f06ddf",
  valleyReplaced: "70dc9c6ca96b1b9165e3516d78f0e6746b53b28171d6cb8622ac8a60a155ef8e",
  summit: "f62bb84f408e572172e0f36f8c3596b5d51f9e03f3b26b67b58e93f9da35704e",
  mirror: "adc023b59c82d7a2f211f43f951a44ac5765467e124ad50424073cfc7bf89fde",
};
const PERIOD = "2023-07-01/2025-06-30";
// Shared strict-key columns for the CPT 00100 outpatient facility contract rows.
const FAC = [
  "facility",
  "negotiated_dollar",
  "fee_schedule",
  null,
  "synthetic_payer_a",
  "commercial",
];

export const TABLES = {
  mrf_sources: {
    columns: { mrf_id: "VARCHAR", source_url: "VARCHAR", reported_hospital_name: "VARCHAR" },
    rows: [
      ["M1", "https://mrf.synthetic-health.example/riverside.json", "Synthetic Riverside Health"],
      ["M2", "https://mrf.synthetic-health.example/valley.json", "Synthetic Valley Health System"],
      ["M3", "https://mrf.synthetic-health.example/summit.json", "Synthetic Summit Regional"],
      ["M4", "https://mrf.synthetic-health.example/harbor.json", "Synthetic Harbor Medical"],
      ["M5", "https://mrf.synthetic-health.example/ortho.json", "Synthetic Orthopedic Specialty"],
    ],
  },
  items: {
    columns: {
      item_id: "VARCHAR",
      mrf_id: "VARCHAR",
      description: "VARCHAR",
      setting: "VARCHAR",
      is_package: "BOOLEAN",
      code_set_signature: "VARCHAR",
      drug_unit: "VARCHAR",
      drug_type: "VARCHAR",
    },
    rows: [
      ["I1", "M1", "Synthetic anesthesia service A", "outpatient", false, "CPT:00100", null, null],
      [
        "I2",
        "M1",
        "Synthetic multi-CPT package: service A + add-on B + recovery room",
        "outpatient",
        true,
        "CPT:00100|CPT:00102|RC:0360",
        null,
        null,
      ],
      ["I3", "M2", "Synthetic anesthesia service A", "outpatient", false, "CPT:00100", null, null],
      ["I4", "M3", "Synthetic anesthesia service A", "outpatient", false, "CPT:00100", null, null],
      ["I5", "M4", "Synthetic anesthesia service A", "outpatient", false, "CPT:00100", null, null],
      ["I6", "M5", "Synthetic anesthesia service A", "outpatient", false, "CPT:00100", null, null],
      ["I7", "M3", "Synthetic inpatient stay group", "inpatient", false, "MS-DRG:001", null, null],
      [
        "I8",
        "M3",
        "Synthetic injectable drug X",
        "outpatient",
        false,
        "NDC:00002-0800-01",
        "1",
        "ML",
      ],
      [
        "I9",
        "M4",
        "Synthetic injectable drug X",
        "outpatient",
        false,
        "NDC:00002-0800-01",
        "10",
        "ML",
      ],
    ],
  },
  item_codes: {
    columns: { item_id: "VARCHAR", code_type: "VARCHAR", billing_code: "VARCHAR" },
    rows: [
      ["I1", "CPT", "00100"],
      ["I2", "CPT", "00100"],
      ["I2", "CPT", "00102"],
      ["I2", "RC", "0360"],
      ["I3", "CPT", "00100"],
      ["I4", "CPT", "00100"],
      ["I5", "CPT", "00100"],
      ["I6", "CPT", "00100"],
      ["I7", "MS-DRG", "001"],
      ["I8", "NDC", "00002-0800-01"],
      ["I9", "NDC", "00002-0800-01"],
    ],
  },
  rates: {
    columns: {
      rate_id: "VARCHAR",
      item_id: "VARCHAR",
      billing_class: "VARCHAR",
      amount_basis: "VARCHAR",
      methodology: "VARCHAR",
      modifiers: "VARCHAR",
      payer_canonical: "VARCHAR",
      line_of_business: "VARCHAR",
      amount_usd: "DECIMAL(14,2)",
      allowed_count_raw: "VARCHAR",
      low_volume: "BOOLEAN",
      sentinel_excluded: "BOOLEAN",
    },
    rows: [
      ["R01", "I1", ...FAC, "1000.00", null, null, false],
      ["R02", "I1", ...FAC, "1200.00", null, null, false],
      ["R03", "I1", "professional", ...FAC.slice(1), "300.00", null, null, false],
      ["R04", "I1", ...FAC, "999999999.00", null, null, true],
      [
        "R05",
        "I1",
        "facility",
        "allowed_amount",
        ...FAC.slice(2),
        "250.00",
        "1 through 10",
        true,
        false,
      ],
      ["R06", "I2", ...FAC, "500.00", null, null, false],
      ["R07", "I3", ...FAC, "900.00", null, null, false],
      ["R08", "I4", ...FAC, "1500.00", null, null, false],
      ["R09", "I4", ...FAC, "1700.00", null, null, false],
      ["R10", "I5", ...FAC, "1600.00", null, null, false],
      ["R11", "I6", ...FAC, "800.00", null, null, false],
      [
        "R12",
        "I7",
        "facility",
        "negotiated_dollar",
        "case_rate",
        ...FAC.slice(3),
        "75000.00",
        null,
        null,
        false,
      ],
      ["R13", "I8", ...FAC, "50.00", null, null, false],
      ["R14", "I9", ...FAC, "45.00", null, null, false],
    ],
  },
  mrf_to_ccn: {
    columns: { mrf_id: "VARCHAR", ccn: "VARCHAR", campus_name: "VARCHAR" },
    rows: [
      ["M1", "990001", "Riverside East Outpatient"],
      ["M1", "990001", "Riverside Main Campus"],
      ["M1", "990001", "Riverside North Pavilion"],
      ["M1", "990001", "Riverside West Surgery"],
      ["M2", "990002", "Valley General"],
      ["M2", "990003", "Valley Community"],
      ["M3", "990004", "Summit Regional"],
      ["M4", "990005", "Harbor Medical"],
      ["M5", "993301", "Orthopedic Specialty"],
    ],
  },
  hospitals: {
    columns: { ccn: "VARCHAR", hospital_name: "VARCHAR", hospital_type: "VARCHAR" },
    rows: [
      ["990001", "Synthetic Riverside Medical Center", "Acute Care Hospitals"],
      ["990002", "Synthetic Valley General Hospital", "Acute Care Hospitals"],
      ["990003", "Synthetic Valley Community Hospital", "Acute Care Hospitals"],
      ["990004", "Synthetic Summit Regional Hospital", "Acute Care Hospitals"],
      ["990005", "Synthetic Harbor Medical Center", "Acute Care Hospitals"],
      ["993301", "Synthetic Orthopedic Specialty Hospital", "Specialty Hospital"],
    ],
  },
  quality_measures: {
    columns: {
      facility_id: "VARCHAR",
      measure_id: "VARCHAR",
      measure_label: "VARCHAR",
      score_raw: "VARCHAR",
      score_numeric: "DOUBLE",
      score_unit: "VARCHAR",
      scope: "VARCHAR",
      direction: "VARCHAR",
      reporting_period: "VARCHAR",
      compared_to_national: "VARCHAR",
      lower_estimate: "DOUBLE",
      higher_estimate: "DOUBLE",
      denominator: "INTEGER",
      footnote: "VARCHAR",
    },
    rows: [
      ["990001", 0.95, 0.85, 1.05],
      ["990002", 1.4, 1.3, 1.5],
      ["990003", 1.38, 1.28, 1.48],
      ["990004", 0.7, 0.6, 0.8],
      ["990005", 1.1, 1.06, 1.14],
    ].map(([ccn, score, lo, hi]) => [
      ccn as string,
      "PSI_90",
      "Synthetic patient safety composite",
      String(score),
      score as number,
      "ratio",
      "hospital_wide",
      "lower_is_better",
      PERIOD,
      "No Different Than the National Rate",
      lo as number,
      hi as number,
      null,
      null,
    ]),
  },
  financial_aid_policies: {
    columns: {
      ccn: "VARCHAR",
      policy_url: "VARCHAR",
      pdf_sha256: "VARCHAR",
      page_number: "INTEGER",
      ocr_excerpt: "VARCHAR",
      ocr_fpl_free_care_max_pct: "DOUBLE",
      ocr_fpl_discount_max_pct: "DOUBLE",
    },
    rows: [
      [
        "990001",
        `${HOST}/riverside-aid.pdf`,
        SHA.riverside,
        2,
        "OCR DRAFT riverside free care 250% FPL",
        250,
        400,
      ],
      // Same URL as the verified entry, but the PDF was replaced (new sha256) -> link only.
      [
        "990002",
        `${HOST}/valley-aid.pdf`,
        SHA.valleyReplaced,
        1,
        "OCR DRAFT valley replaced text",
        150,
        250,
      ],
      [
        "990004",
        `${HOST}/summit-aid.pdf`,
        SHA.summit,
        3,
        "OCR DRAFT summit unverified text",
        300,
        500,
      ],
      [
        "990005",
        "https://mirror.untrusted.example/harbor-aid.pdf",
        SHA.mirror,
        1,
        "OCR DRAFT mirror",
        100,
        200,
      ],
    ],
  },
} satisfies Record<keyof Manifest["files"], Table>;

export const WORKED_SNAPSHOT_ID = "synthetic-worked-v1";

/** The Strict-tier query every worked assertion is computed against. */
export const CPT_00100_QUERY: CompareQuery = {
  code_type: "CPT",
  billing_code: "00100",
  setting: "outpatient",
  billing_class: "facility",
  amount_basis: "negotiated_dollar",
  methodology: "fee_schedule",
  modifiers: null,
  drug_unit: null,
  drug_type: null,
  payer_canonical: "synthetic_payer_a",
  line_of_business: "commercial",
  measure_id: "PSI_90",
  reporting_period: PERIOD,
};

function makeFixtureManifest(snapshotId: string): Manifest {
  return {
    snapshot_id: snapshotId,
    created_at: "2026-12-01T00:00:00Z",
    normalizer_version: "fixture-1",
    is_synthetic_demo: true,
    files: Object.fromEntries(
      Object.keys(TABLES).map((t) => [t, `snapshots/${snapshotId}/${t}.parquet`]),
    ) as Manifest["files"],
  };
}

export async function buildWorkedFixture(
  targetDir: string,
  options: {
    snapshotId?: string;
    tableOverrides?: Partial<Record<keyof Manifest["files"], Table>>;
  } = {},
): Promise<string> {
  const dir = resolve(targetDir);
  const snapshotId = options.snapshotId ?? WORKED_SNAPSHOT_ID;
  assertValidSnapshotId(snapshotId);
  const snapshotsRoot = assertSafeSnapshotsRoot(dir, { allowMissing: true });
  const finalSnapDir = join(snapshotsRoot, snapshotId);
  if (
    existsSync(finalSnapDir) ||
    (() => {
      try {
        lstatSync(finalSnapDir);
        return true;
      } catch {
        return false;
      }
    })()
  ) {
    throw new Error(`Immutable snapshot directory already exists: ${finalSnapDir}`);
  }
  const tmpSnapDir = join(
    snapshotsRoot,
    `.${snapshotId}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`,
  );
  mkdirSync(tmpSnapDir, { recursive: true });
  const tables: Record<keyof Manifest["files"], Table> = {
    ...TABLES,
    ...options.tableOverrides,
  };
  const db = await createDb();
  try {
    await withConnection(db, async (conn) => {
      for (const [table, { columns, rows }] of Object.entries(tables) as [string, Table][]) {
        const names = Object.keys(columns);
        const ndjson = join(tmpSnapDir, `${table}.ndjson`);
        const lines = rows.map((r) =>
          JSON.stringify(Object.fromEntries(names.map((n, i) => [n, r[i]]))),
        );
        writeFileSync(ndjson, `${lines.join("\n")}\n`);
        const schema = names.map((n) => `${sqlString(n)}: ${sqlString(columns[n] as string)}`);
        await conn.run(
          `COPY (SELECT * FROM read_json(${sqlString(ndjson)}, format = 'newline_delimited', columns = {${schema.join(", ")}}) ORDER BY ALL)
           TO ${sqlString(join(tmpSnapDir, `${table}.parquet`))} (FORMAT parquet, COMPRESSION zstd)`,
        );
        rmSync(ndjson);
      }
    });
    renameSync(tmpSnapDir, finalSnapDir);
  } catch (err) {
    rmSync(tmpSnapDir, { recursive: true, force: true });
    throw err;
  } finally {
    db.closeSync();
  }
  publishManifest(dir, makeFixtureManifest(snapshotId));
  return dir;
}

/** Ensures `<targetDir>/snapshots/<snapshotId>/` and `manifest.json` are valid and published. */
export async function ensureWorkedFixture(
  targetDir: string,
  snapshotId = WORKED_SNAPSHOT_ID,
): Promise<{ dir: string; reused: boolean }> {
  assertValidSnapshotId(snapshotId);
  const dir = resolve(targetDir);
  const snapshotsRoot = assertSafeSnapshotsRoot(dir, { allowMissing: true });
  let existing: Snapshot | null = null;
  try {
    existing = loadManifest(dir);
  } catch {
    // Missing or unreadable manifest: build or recover publication below.
  }
  if (existing) {
    if (existing.snapshot_id === snapshotId) return { dir, reused: true };
    throw new Error(
      `Active manifest points to "${existing.snapshot_id}", not "${snapshotId}"; refusing to overwrite active snapshot`,
    );
  }
  const finalSnapDir = join(snapshotsRoot, snapshotId);
  if (!existsSync(finalSnapDir)) {
    await buildWorkedFixture(dir, { snapshotId });
    return { dir, reused: false };
  }
  publishManifest(dir, makeFixtureManifest(snapshotId));
  return { dir, reused: true };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const target = process.argv[2];
  const snapshotId = process.argv[3] ?? WORKED_SNAPSHOT_ID;
  if (!target) throw new Error("usage: pnpm fixture:build <target-dir> [snapshot-id]");
  const { dir, reused } = await ensureWorkedFixture(target, snapshotId);
  console.log(
    reused
      ? `worked fixture snapshot ${snapshotId} verified at ${dir} (reused immutable files)`
      : `worked fixture written to ${dir}`,
  );
}
