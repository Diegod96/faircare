import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, it } from "vitest";
import { createDb, sqlString, toSafeNumber, withConnection } from "../src/server/db.js";

const dir = mkdtempSync(join(tmpdir(), "faircare-ext-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

it("parquet, json and core_functions work with extension auto-install/auto-load disabled", async () => {
  const db = await createDb();
  try {
    await withConnection(db, async (conn) => {
      const settings = (
        await conn.runAndReadAll(
          "SELECT current_setting('autoinstall_known_extensions') AS i, current_setting('autoload_known_extensions') AS l",
        )
      ).getRowObjectsJS();
      expect(settings).toEqual([{ i: false, l: false }]);

      const exts = (
        await conn.runAndReadAll(
          "SELECT extension_name, loaded FROM duckdb_extensions() WHERE extension_name IN ('parquet', 'json', 'core_functions') ORDER BY 1",
        )
      ).getRowObjectsJS();
      expect(exts).toEqual([
        { extension_name: "core_functions", loaded: true },
        { extension_name: "json", loaded: true },
        { extension_name: "parquet", loaded: true },
      ]);

      const file = sqlString(join(dir, "t.parquet"));
      await conn.run(
        `COPY (SELECT '00100' AS code, json_extract_string('{"a":"0360"}', '$.a') AS rc) TO ${file} (FORMAT parquet)`,
      );
      const roundtrip = (
        await conn.runAndReadAll(
          `SELECT code, rc, quantile_cont(x, 0.5) AS q FROM read_parquet(${file}), range(3) t(x) GROUP BY ALL`,
        )
      ).getRowObjectsJS();
      expect(roundtrip).toEqual([{ code: "00100", rc: "0360", q: 1 }]);
    });
  } finally {
    db.closeSync();
  }
});

it("toSafeNumber converts safe BigInts and throws on out-of-range ones", () => {
  expect(toSafeNumber(42n)).toBe(42);
  expect(toSafeNumber(7)).toBe(7);
  expect(() => toSafeNumber(BigInt(Number.MAX_SAFE_INTEGER) + 1n)).toThrow(RangeError);
});
