import { mkdtempSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DuckDBConnection, DuckDBInstance } from "@duckdb/node-api";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { runCatalogQuery } from "../src/server/catalog.js";
import { rows } from "../src/server/compare.js";
import { createDb, sqlString, withConnection } from "../src/server/db.js";
import { loadManifest, type Snapshot } from "../src/server/manifest.js";
import { buildWorkedFixture } from "./fixtures/worked-comparison/build-fixture.js";

const ITEMS = 20_000;
const RATES = 400_000;

const dir = mkdtempSync(join(tmpdir(), "faircare-catalog-concurrency-"));
let db: DuckDBInstance;
let connect: () => Promise<DuckDBConnection>;
let snapshot: Snapshot;

beforeAll(async () => {
  await buildWorkedFixture(dir, { snapshotId: "synthetic-catalog-concurrency" });
  snapshot = loadManifest(dir);
  db = await createDb();
  connect = db.connect.bind(db);
  await withConnection(db, async (conn) => {
    const replace = (table: "items" | "item_codes" | "rates", sql: string) =>
      conn.run(`COPY (${sql}) TO ${sqlString(snapshot.files[table])} (FORMAT parquet)`);
    // Code 0250 is on almost every item, each with its own code set, and has about 20,000
    // distinct billing contexts but no drug options. NDC 9999 is on the last two items.
    const code = (ndc: string, rc: string) =>
      `CASE WHEN n >= ${ITEMS - 2} THEN ${ndc} ELSE ${rc} END`;
    await replace(
      "items",
      `SELECT 'I' || n AS item_id, 'M1' AS mrf_id, 'Synthetic item' AS description,
        'outpatient' AS setting, false AS is_package,
        ${code("'NDC:9999'", "'RC:0250|CPT:' || n")} AS code_set_signature,
        ${code("'10'", "NULL")} AS drug_unit, ${code("'ML'", "NULL")} AS drug_type
      FROM range(${ITEMS}) t(n)`,
    );
    await replace(
      "item_codes",
      `SELECT 'I' || n AS item_id, ${code("'NDC'", "'RC'")} AS code_type,
        ${code("'9999'", "'0250'")} AS billing_code, 'synthetic' AS code_system,
        NULL::VARCHAR AS source_release, 'synthetic' AS license_rights
      FROM range(${ITEMS}) t(n)`,
    );
    await replace(
      "rates",
      `SELECT 'R' || n AS rate_id, 'I' || (n % ${ITEMS}) AS item_id, 'facility' AS billing_class,
        'negotiated_dollar' AS amount_basis, 'fee_schedule' AS methodology,
        CASE WHEN n % 7 = 0 AND n % ${ITEMS} < ${ITEMS - 2} THEN 'M' || (n % 140000) END AS modifiers,
        CASE WHEN n % 7 = 0 THEN 'synthetic_payer_a' ELSE 'unmapped:plan ' || (n % 90) END AS payer_canonical,
        'commercial' AS line_of_business, 100::DECIMAL(14,2) AS amount_usd,
        NULL::VARCHAR AS allowed_count_raw, NULL::BOOLEAN AS low_volume,
        false AS sentinel_excluded
      FROM range(${RATES}) t(n)`,
    );
    await conn.run("SET GLOBAL threads = 1");
    await conn.run("SET GLOBAL memory_limit = '80MB'");
    await conn.run("SET GLOBAL max_temp_directory_size = '20MB'");
    await conn.run(`SET GLOBAL temp_directory = ${sqlString(join(dir, "spill"))}`);
  });
  await runCatalogQuery(db, snapshot, { q: "9999", limit: 1 });
}, 30_000);

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(() => {
  db?.closeSync();
  rmSync(dir, { recursive: true, force: true });
});

const search = (q: string) => runCatalogQuery(db, snapshot, { q });

/** Runs `hook` on the next connection once its billing contexts are loaded, before the lists. */
async function afterContextsLoad(hook: () => Promise<void> | void) {
  const conn = await connect();
  const run = conn.run.bind(conn);
  let loaded = 0;
  vi.spyOn(conn, "run").mockImplementation(async (sql, ...rest) => {
    const result = await run(sql, ...rest);
    if (sql.includes("TEMP TABLE selected_rates")) {
      loaded += 1;
      await hook();
    }
    return result;
  });
  vi.spyOn(db, "connect").mockResolvedValueOnce(conn);
  return () => loaded;
}

const tableBytes = () =>
  withConnection(db, async (conn) => {
    const [row] = await rows<{ bytes: bigint }>(
      conn,
      "SELECT memory_usage_bytes AS bytes FROM duckdb_memory() WHERE tag = 'IN_MEMORY_TABLE'",
    );
    return Number(row?.bytes);
  });

describe("overlapping catalog searches", () => {
  it("answers several very broad searches within a small memory and disk limit", async () => {
    const alone = await search("0250");
    expect(alone.procedures[0]).toMatchObject({
      billing_code: "0250",
      available_methodologies: ["fee_schedule"],
    });
    const together = await Promise.all(Array.from({ length: 4 }, () => search("0250")));
    for (const result of together) expect(result).toEqual(alone);
  }, 30_000);

  it("keeps the rows of different searches apart", async () => {
    const alone = [await search("0250"), await search("9999")];
    expect(alone[1]?.procedures[0]?.available_drug_billing).toHaveLength(1);
    // Hold each search until both have loaded their own rows.
    let waiting = 0;
    let release = () => {};
    const both = new Promise<void>((resolve) => {
      release = resolve;
    });
    const hold = () => {
      waiting += 1;
      if (waiting === 2) release();
      return both;
    };
    await afterContextsLoad(hold);
    await afterContextsLoad(hold);
    expect(await Promise.all([search("0250"), search("9999")])).toEqual(alone);
    expect(waiting).toBe(2);
  });

  it("drops a failed search's rows and answers the next one correctly", async () => {
    const expected = await search("9999");
    const before = await tableBytes();
    let during = 0;
    await afterContextsLoad(async () => {
      during = await tableBytes();
      throw new Error("failed between statements");
    });
    await expect(search("9999")).rejects.toThrow("failed between statements");
    expect(during).toBeGreaterThan(before);
    expect(await tableBytes()).toBe(before);
    expect(await search("9999")).toEqual(expected);
  });

  it("needs no snapshot files once billing contexts are loaded", async () => {
    const expected = await search("9999");
    const files = [snapshot.files.items, snapshot.files.item_codes, snapshot.files.rates];
    const loaded = await afterContextsLoad(() => {
      for (const file of files) renameSync(file, `${file}.moved`);
    });
    try {
      expect(await search("9999")).toEqual(expected);
      expect(loaded()).toBe(1);
    } finally {
      if (loaded()) for (const file of files) renameSync(`${file}.moved`, file);
    }
  });
});
