/**
 * Builds the billing options the catalog shows for each code, once per snapshot. Collecting them on
 * request joins every price of the matching codes, which ran out of memory for codes like RC 250.
 */
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { AVAILABLE_RATE, SELECTABLE_PAYER } from "../server/catalog.js";
import {
  CATALOG_LISTS_FILENAME,
  CATALOG_LISTS_RECEIPT_FILENAME,
  CatalogListsError,
  type CatalogListsSnapshot,
  catalogListsReceipt,
  verifyCatalogLists,
} from "../server/catalog-lists.js";
import { createSnapshotViews, rows } from "../server/compare.js";
import { createDb, sqlString, withConnection } from "../server/db.js";
import { loadManifest } from "../server/manifest.js";
import { COMPARABILITY_POLICY_V1 } from "../shared/schemas.js";
import { SnapshotWriterLock } from "./snapshot-writer-lock.js";

// Each pass covers a range of codes with about this many item_codes rows, which bounds memory.
const ITEM_CODES_PER_PASS = 200_000;

const SETTINGS = (tempDirectory: string) => [
  "SET memory_limit = '768MB'",
  "SET threads = 2",
  `SET temp_directory = ${sqlString(tempDirectory)}`,
  // DuckDB 2.0.1 can crash on DISTINCT queries over rates when this optimizer is on.
  "SET disabled_optimizers = 'compressed_materialization'",
];

const PASSES_SQL = (itemCodesPerPass: number) => `
CREATE TEMP TABLE passes AS
SELECT code_type, billing_code,
  ((sum(n) OVER (ORDER BY code_type, billing_code) - 1) // ${itemCodesPerPass})::INTEGER AS pass
FROM (
  SELECT code_type, billing_code, count(*) AS n FROM item_codes
  WHERE code_type IS NOT NULL AND billing_code IS NOT NULL
  GROUP BY code_type, billing_code
)`;

const PAYER_FIELDS = ["payer_canonical", "line_of_business", "modifiers", "drug_unit", "drug_type"];

// Prices repeat few distinct billing contexts, so the lists are collected from those. Only options
// a user can select keep their payer and drug fields.
const CONTEXTS_SQL = (pass: number) => `
CREATE OR REPLACE TEMP TABLE contexts AS
SELECT DISTINCT * REPLACE (${PAYER_FIELDS.map((f) => `CASE WHEN selectable THEN ${f} END AS ${f}`).join(", ")})
FROM (
  SELECT p.code_type, p.billing_code, i.setting, i.drug_unit, i.drug_type, r.amount_basis,
    r.billing_class, r.methodology, r.modifiers, r.payer_canonical, r.line_of_business,
    i.code_set_signature IS NOT DISTINCT FROM (p.code_type || ':' || p.billing_code) AS strict_signature,
    coalesce(${SELECTABLE_PAYER}
      AND NOT coalesce(i.is_package, false) AND NOT coalesce(r.low_volume, false)
      AND r.amount_usd <> ${COMPARABILITY_POLICY_V1.sentinel_amount_usd}
      AND r.amount_basis IS NOT NULL AND i.setting IS NOT NULL AND r.billing_class IS NOT NULL
      AND i.drug_unit IS DISTINCT FROM '' AND i.drug_type IS DISTINCT FROM '', false) AS selectable
  FROM passes p JOIN item_codes c USING (code_type, billing_code)
  JOIN items i USING (item_id) JOIN rates r USING (item_id)
  WHERE p.pass = ${pass} AND ${AVAILABLE_RATE}
)`;

// Signature mismatches (including legacy NULLs) stay in a separate list for opt-in relaxation.
const LISTS_SQL = `
WITH facets AS (
  SELECT code_type, billing_code,
    coalesce(list(DISTINCT amount_basis ORDER BY amount_basis) FILTER (WHERE amount_basis IS NOT NULL), []) AS available_amount_bases,
    coalesce(list(DISTINCT setting ORDER BY setting) FILTER (WHERE setting IS NOT NULL), []) AS available_settings,
    coalesce(list(DISTINCT billing_class ORDER BY billing_class) FILTER (WHERE billing_class IS NOT NULL), []) AS available_billing_classes,
    coalesce(list(DISTINCT methodology ORDER BY methodology NULLS FIRST), []) AS available_methodologies
  FROM contexts
  GROUP BY code_type, billing_code
),
drug_options AS (
  SELECT code_type, billing_code, drug_unit, drug_type, strict_signature,
    struct_pack(payer_canonical := payer_canonical, line_of_business := line_of_business,
      amount_basis := amount_basis, setting := setting, billing_class := billing_class,
      methodology := methodology, modifiers := modifiers,
      drug_unit := drug_unit, drug_type := drug_type) AS billing
  FROM contexts
  WHERE selectable
),
drug_billing AS (
  SELECT code_type, billing_code,
    list(DISTINCT billing ORDER BY billing) FILTER (WHERE strict_signature) AS strict_drug_billing,
    list(DISTINCT billing ORDER BY billing) FILTER (WHERE NOT strict_signature) AS relaxed_drug_billing
  FROM drug_options
  GROUP BY code_type, billing_code
  HAVING code_type = 'NDC' OR bool_or(drug_unit IS NOT NULL OR drug_type IS NOT NULL)
)
SELECT f.*, d.strict_drug_billing, d.relaxed_drug_billing
FROM facets f LEFT JOIN drug_billing d USING (code_type, billing_code)
ORDER BY f.code_type, f.billing_code`;

/** Writes the lists and their receipt next to the snapshot's prices, replacing older ones. */
export async function buildCatalogLists(
  snapshot: CatalogListsSnapshot,
  itemCodesPerPass = ITEM_CODES_PER_PASS,
): Promise<void> {
  const { items, item_codes, rates } = snapshot.files;
  const files = { items, item_codes, rates };
  const dir = dirname(rates);
  const work = mkdtempSync(join(dir, ".catalog-lists-"));
  try {
    const output = join(work, CATALOG_LISTS_FILENAME);
    const db = await createDb();
    try {
      await withConnection(db, async (conn) => {
        for (const setting of SETTINGS(join(work, "spill"))) await conn.run(setting);
        await createSnapshotViews(conn, { files });
        await conn.run(PASSES_SQL(itemCodesPerPass));
        // A code larger than one pass leaves gaps in the numbers. An empty snapshot still gets a file.
        const passes = await rows<{ pass: number }>(
          conn,
          "SELECT DISTINCT pass FROM passes ORDER BY pass",
        );
        const parts: string[] = [];
        for (const { pass } of passes.length > 0 ? passes : [{ pass: 0 }]) {
          const part = sqlString(join(work, `${pass}.parquet`));
          await conn.run(CONTEXTS_SQL(pass));
          await conn.run(`COPY (${LISTS_SQL}) TO ${part} (FORMAT parquet, COMPRESSION zstd)`);
          parts.push(part);
        }
        // Sorted codes in small row groups let a search for a narrow range of codes read less.
        await conn.run(
          `COPY (SELECT * FROM read_parquet([${parts.join(", ")}]) ORDER BY code_type, billing_code)
           TO ${sqlString(output)} (FORMAT parquet, COMPRESSION zstd, ROW_GROUP_SIZE 4096)`,
        );
      });
    } finally {
      db.closeSync();
    }
    const receipt = catalogListsReceipt(files, readFileSync(output));
    writeFileSync(
      join(work, CATALOG_LISTS_RECEIPT_FILENAME),
      `${JSON.stringify(receipt, null, 2)}\n`,
    );
    // An interruption between the two renames leaves a mismatch that verification rejects.
    for (const name of [CATALOG_LISTS_FILENAME, CATALOG_LISTS_RECEIPT_FILENAME]) {
      renameSync(join(work, name), join(dir, name));
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  verifyCatalogLists(snapshot);
}

/** Returns true when the lists had to be built. */
export async function ensureCatalogLists(snapshot: CatalogListsSnapshot): Promise<boolean> {
  try {
    verifyCatalogLists(snapshot);
    return false;
  } catch (error) {
    if (!(error instanceof CatalogListsError)) throw error;
  }
  await buildCatalogLists(snapshot);
  return true;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { values } = parseArgs({
      args: process.argv.slice(2).filter((arg, i) => !(i === 0 && arg === "--")),
      options: { "data-dir": { type: "string", default: "data/raw/phl" } },
    });
    const lock = SnapshotWriterLock.acquire(values["data-dir"]);
    try {
      const snapshot = loadManifest(lock.dataDir);
      const built = await ensureCatalogLists(snapshot);
      console.log(
        `Catalog lists for snapshot ${snapshot.snapshot_id} ${built ? "built" : "already match its prices"}`,
      );
    } finally {
      lock.release();
    }
  } catch (error) {
    console.error(`[ERROR] ${error instanceof Error ? error.message : error}`);
    process.exitCode = 1;
  }
}
