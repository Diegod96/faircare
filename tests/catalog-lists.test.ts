import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { buildCatalogLists, ensureCatalogLists } from "../src/cli/catalog-lists.js";
import { publishSnapshotFromStaging } from "../src/cli/snapshot.js";
import { SnapshotWriterLock } from "../src/cli/snapshot-writer-lock.js";
import { runCatalogQuery } from "../src/server/catalog.js";
import {
  CATALOG_LISTS_FILENAME,
  CATALOG_LISTS_RECEIPT_FILENAME,
  verifyCatalogLists,
} from "../src/server/catalog-lists.js";
import { rows } from "../src/server/compare.js";
import { createDb, sqlString, validateSnapshotParquet, withConnection } from "../src/server/db.js";
import { loadManifest, type Snapshot } from "../src/server/manifest.js";
import {
  buildWorkedFixture,
  ensureWorkedFixture,
} from "./fixtures/worked-comparison/build-fixture.js";

let dir: string;
let snapshot: Snapshot;
let lists: string;
let receipt: string;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "faircare-catalog-lists-"));
  snapshot = loadManifest(await buildWorkedFixture(dir));
  lists = join(dirname(snapshot.files.rates), CATALOG_LISTS_FILENAME);
  receipt = join(dirname(snapshot.files.rates), CATALOG_LISTS_RECEIPT_FILENAME);
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

async function withDb<T>(fn: (db: Awaited<ReturnType<typeof createDb>>) => Promise<T>) {
  const db = await createDb();
  try {
    return await fn(db);
  } finally {
    db.closeSync();
  }
}

const readLists = (path: string) =>
  withDb((db) =>
    withConnection(db, (conn) => rows(conn, `SELECT * FROM read_parquet(${sqlString(path)})`)),
  );

/** Rewrites rates with the same columns and one changed price. */
const changeRates = () =>
  withDb((db) =>
    withConnection(db, async (conn) => {
      const changed = join(dir, "changed.parquet");
      await conn.run(
        `COPY (SELECT * REPLACE (amount_usd + 1 AS amount_usd) FROM read_parquet(${sqlString(snapshot.files.rates)}))
         TO ${sqlString(changed)} (FORMAT parquet, COMPRESSION zstd)`,
      );
      copyFileSync(changed, snapshot.files.rates);
      rmSync(changed);
    }),
  );

const edit = (change: (value: Record<string, unknown>) => void) => {
  const value = JSON.parse(readFileSync(receipt, "utf8"));
  change(value);
  writeFileSync(receipt, JSON.stringify(value));
};

it.each<[string, RegExp, () => unknown]>([
  ["missing lists", /are missing/, () => rmSync(lists)],
  ["a missing receipt", /are missing/, () => rmSync(receipt)],
  ["an unreadable receipt", /unreadable receipt/, () => writeFileSync(receipt, "{")],
  ["another version", /different FairCare version/, () => edit((r) => (r.version = 0))],
  [
    "damaged lists",
    /are damaged/,
    () => {
      const bytes = readFileSync(lists);
      const middle = bytes.length >> 1;
      bytes[middle] = (bytes[middle] ?? 0) ^ 1;
      writeFileSync(lists, bytes);
    },
  ],
  ["changed prices", /were built from a different rates file/, changeRates],
])("refuses to start or search with %s, and names the fix", async (_, problem, spoil) => {
  await spoil();
  await withDb(async (db) => {
    await expect(validateSnapshotParquet(db, loadManifest(dir))).rejects.toThrow(problem);
    await expect(runCatalogQuery(db, loadManifest(dir), {})).rejects.toThrow(
      /pnpm catalog:lists --data-dir/,
    );
  });

  // The command that the error names repairs every case.
  const reloaded = loadManifest(dir);
  expect(await ensureCatalogLists(reloaded)).toBe(true);
  expect(await ensureCatalogLists(reloaded)).toBe(false);
  await withDb(async (db) => {
    await validateSnapshotParquet(db, reloaded);
    expect((await runCatalogQuery(db, reloaded, {})).procedures.length).toBeGreaterThan(0);
  });
});

it("notices changed item bytes that leave the size and footer alone", async () => {
  const bytes = readFileSync(snapshot.files.items);
  bytes[8] = (bytes[8] ?? 0) ^ 1;
  writeFileSync(snapshot.files.items, bytes);
  expect(() => verifyCatalogLists(snapshot)).toThrow(/different items file/);
  expect(verifyCatalogLists(snapshot, { footersOnly: true })).toBe(lists);
});

it("rejects lists that DuckDB cannot read before accepting requests", async () => {
  writeFileSync(lists, "not parquet");
  const lists_sha256 = createHash("sha256").update("not parquet").digest("hex");
  edit((r) => (r.lists_sha256 = lists_sha256));
  await withDb((db) =>
    expect(validateSnapshotParquet(db, snapshot)).rejects.toThrow(/Cannot read catalog lists/),
  );
});

it("rejects linked lists and a price file whose footer claims more than its size", () => {
  const elsewhere = join(dir, "elsewhere.parquet");
  renameSync(lists, elsewhere);
  symlinkSync(elsewhere, lists);
  expect(() => verifyCatalogLists(snapshot)).toThrow(/not regular files/);
  rmSync(lists);
  renameSync(elsewhere, lists);
  const alloc = vi.spyOn(Buffer, "alloc");
  writeFileSync(snapshot.files.items, Buffer.from("ffffffff50415231", "hex"));
  expect(() => verifyCatalogLists(snapshot, { footersOnly: true })).toThrow(/Not a Parquet file/);
  expect(alloc.mock.calls.every(([size]) => size <= 8)).toBe(true);
  alloc.mockRestore();
});

it("keeps the old lists and no scratch files when a build fails", async () => {
  const before = readFileSync(lists);
  writeFileSync(snapshot.files.rates, "not parquet");
  await expect(buildCatalogLists(snapshot)).rejects.toThrow();
  expect(readFileSync(lists)).toEqual(before);
  expect(readdirSync(dirname(lists)).filter((name) => name.startsWith("."))).toEqual([]);
});

it("runs from the command line, but not while another writer holds the lock", async () => {
  const run = () =>
    promisify(execFile)(process.execPath, [
      ...["--import", "tsx", "src/cli/catalog-lists.ts", "--data-dir", dir],
    ]);
  rmSync(receipt);
  const lock = SnapshotWriterLock.acquire(dir);
  try {
    await expect(run()).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("lock") });
  } finally {
    lock.release();
  }
  expect(existsSync(receipt)).toBe(false);
  expect((await run()).stdout).toContain(`${snapshot.snapshot_id} built`);
  verifyCatalogLists(snapshot);
}, 30_000);

it("builds the same lists in one pass or one pass per code", async () => {
  const single = await readLists(lists);
  expect(single.length).toBeGreaterThan(1);
  await buildCatalogLists(snapshot, 1);
  expect(await readLists(lists)).toEqual(single);
  // Nothing else may stay behind: the Vercel bundle rejects unexpected files.
  expect(readdirSync(dirname(lists)).filter((name) => name.startsWith("."))).toEqual([]);
});

it("does not publish a snapshot whose lists belong to other prices", async () => {
  const source = dirname(snapshot.files.rates);
  await changeRates();
  expect(() =>
    publishSnapshotFromStaging(dir, {
      snapshotId: "stale-lists",
      stagingDir: source,
      normalizerVersion: snapshot.normalizer_version,
      isSyntheticDemo: true,
    }),
  ).toThrow(/different rates file/);
  expect(loadManifest(dir).snapshot_id).toBe(basename(source));
});

it("adds lists to a demo snapshot built before they existed", async () => {
  rmSync(lists);
  rmSync(receipt);
  expect(await ensureWorkedFixture(dir)).toMatchObject({ reused: true });
  expect(verifyCatalogLists(loadManifest(dir))).toBe(lists);
});
