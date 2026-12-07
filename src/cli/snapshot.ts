/**
 * NDJSON -> ZSTD Parquet builder, content-addressed per-MRF cache, atomic snapshot publisher and
 * snapshot GC. Column types always come from PARQUET_TABLE_COLUMNS, never from DuckDB inference.
 */
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { join, resolve } from "node:path";
import type { DuckDBConnection } from "@duckdb/node-api";
import { sqlString } from "../server/db.js";
import {
  assertSafeSnapshotsRoot,
  assertValidSnapshotId,
  publishManifest,
  type Snapshot,
} from "../server/manifest.js";
import { PARQUET_TABLE_COLUMNS } from "../shared/ingest-schemas.js";
import { type Manifest, ManifestSchema } from "../shared/schemas.js";

type Table = keyof Manifest["files"];

const ROW_GROUP_SIZE = 122_880;
const RATES_SORT = "_sort_ct, _sort_bc, _sort_setting, amount_basis, payer_canonical";
const CACHED_MRF_FILES = [
  "mrf_sources.parquet",
  "items.parquet",
  "item_codes.parquet",
  "rates.parquet",
] as const;

const SORT_CODE_KEY = "(code_type IN ('CDM', 'LOCAL', 'RC'), code_type, billing_code)";

const ident = (name: string) => `"${name.replaceAll('"', '""')}"`;
const copyOptions = `(FORMAT parquet, COMPRESSION zstd, ROW_GROUP_SIZE ${ROW_GROUP_SIZE})`;

function columnList(table: Table, alias?: string): string {
  const prefix = alias ? `${alias}.` : "";
  return Object.keys(PARQUET_TABLE_COLUMNS[table])
    .map((c) => `${prefix}${ident(c)}`)
    .join(", ");
}

/** A zero-row relation with the table's exact column types. */
function emptyTypedSelect(table: Table): string {
  const cols = Object.entries(PARQUET_TABLE_COLUMNS[table])
    .map(([name, type]) => `CAST(NULL AS ${type}) AS ${ident(name)}`)
    .join(", ");
  return `(SELECT ${cols} WHERE false)`;
}

function hasRows(path: string): boolean {
  return existsSync(path) && statSync(path).size > 0;
}

/** NDJSON source with explicit column types, or a typed empty relation when the file is empty. */
function ndjsonSource(table: Table, ndjsonPath: string): string {
  if (!hasRows(ndjsonPath)) return emptyTypedSelect(table);
  const columns = Object.entries(PARQUET_TABLE_COLUMNS[table])
    .map(([name, type]) => `${sqlString(name)}: ${sqlString(type)}`)
    .join(", ");
  return `read_json(${sqlString(ndjsonPath)}, format = 'newline_delimited', columns = {${columns}})`;
}

function parquetListSql(paths: string[]): string {
  return `[${paths.map(sqlString).join(", ")}]`;
}

/**
 * Rates joined to their item's setting and smallest (code_type, billing_code) for physical sort,
 * preferring clinical billing codes over hospital-internal CDM / LOCAL / RC codes.
 * Hospital CSVs repeat identical rows, so exactly one row per rate_id is kept (deterministically).
 */
function sortedRatesSelect(ratesSource: string, itemsParquet: string, itemCodesParquet: string) {
  return `SELECT ${columnList("rates", "r")}
    FROM ${ratesSource} r
    LEFT JOIN (SELECT item_id, any_value(setting) AS _sort_setting
               FROM read_parquet(${sqlString(itemsParquet)}) GROUP BY item_id) i
      ON i.item_id = r.item_id
    LEFT JOIN (SELECT item_id,
                      arg_min(code_type, ${SORT_CODE_KEY}) AS _sort_ct,
                      arg_min(billing_code, ${SORT_CODE_KEY}) AS _sort_bc
               FROM read_parquet(${sqlString(itemCodesParquet)}) GROUP BY item_id) c
      ON c.item_id = r.item_id
    QUALIFY row_number() OVER (
      PARTITION BY r.rate_id
      ORDER BY r.amount_usd NULLS LAST, r.count_raw NULLS LAST, r.payer_canonical
    ) = 1
    ORDER BY ${RATES_SORT}, r.rate_id`;
}

export async function writeTableParquet(
  conn: DuckDBConnection,
  table: Table,
  ndjsonPath: string,
  parquetPath: string,
  opts: { sortSql?: string; rowGroupSize?: number } = {},
): Promise<void> {
  const order = opts.sortSql ? ` ORDER BY ${opts.sortSql}` : "";
  const rowGroupSize = opts.rowGroupSize ?? ROW_GROUP_SIZE;
  await conn.run(
    `COPY (SELECT ${columnList(table)} FROM ${ndjsonSource(table, ndjsonPath)}${order})
     TO ${sqlString(parquetPath)} (FORMAT parquet, COMPRESSION zstd, ROW_GROUP_SIZE ${rowGroupSize})`,
  );
}

/** Writes rates physically sorted by (code_type, billing_code, setting, amount_basis, payer). */
export async function writeRatesParquetSorted(
  conn: DuckDBConnection,
  ratesNdjsonPath: string,
  itemsParquetPath: string,
  itemCodesParquetPath: string,
  ratesParquetPath: string,
): Promise<void> {
  const select = sortedRatesSelect(
    ndjsonSource("rates", ratesNdjsonPath),
    itemsParquetPath,
    itemCodesParquetPath,
  );
  await conn.run(`COPY (${select}) TO ${sqlString(ratesParquetPath)} ${copyOptions}`);
}

function assertSafeSegment(value: string, label: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value) || value.includes("..")) {
    throw new Error(`Invalid ${label}: ${value}`);
  }
}

export function mrfCacheDir(
  dataDir: string,
  mrfContentHash: string,
  normalizerVersion: string,
): string {
  assertSafeSegment(mrfContentHash, "mrf_content_hash");
  assertSafeSegment(normalizerVersion, "normalizer_version");
  return join(resolve(dataDir), "mrf-cache", `${mrfContentHash}_${normalizerVersion}`);
}

export function hasCachedMrf(
  dataDir: string,
  mrfContentHash: string,
  normalizerVersion: string,
): boolean {
  const dir = mrfCacheDir(dataDir, mrfContentHash, normalizerVersion);
  return CACHED_MRF_FILES.every((file) => {
    const path = join(dir, file);
    return existsSync(path) && statSync(path).isFile();
  });
}

/** Concatenates per-MRF Parquet files into one snapshot file (typed empty file when no inputs). */
export async function mergeParquetFiles(
  conn: DuckDBConnection,
  table: Table,
  inputParquetPaths: string[],
  outputParquetPath: string,
  opts: {
    orderBySql?: string;
    sortRates?: { itemsParquet: string; itemCodesParquet: string };
  } = {},
): Promise<void> {
  const source =
    inputParquetPaths.length === 0
      ? emptyTypedSelect(table)
      : `read_parquet(${parquetListSql(inputParquetPaths)})`;
  let select: string;
  if (table === "rates" && opts.sortRates) {
    select = sortedRatesSelect(
      source,
      opts.sortRates.itemsParquet,
      opts.sortRates.itemCodesParquet,
    );
  } else {
    const order = opts.orderBySql ? ` ORDER BY ${opts.orderBySql}` : "";
    select = `SELECT ${columnList(table)} FROM ${source}${order}`;
  }
  await conn.run(`COPY (${select}) TO ${sqlString(outputParquetPath)} ${copyOptions}`);
}

function tryLstat(path: string) {
  try {
    return lstatSync(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

/**
 * Moves a fully built staging dir to `snapshots/<snapshotId>/` (never overwriting: snapshots are
 * immutable) and atomically publishes manifest.json. Stage under the snapshots root (e.g.
 * `snapshots/.tmp-<id>`) so the rename stays on one filesystem.
 */
export function publishSnapshotFromStaging(
  dataDir: string,
  opts: {
    snapshotId: string;
    stagingDir: string;
    normalizerVersion: string;
    isSyntheticDemo: boolean;
    createdAt?: string;
  },
): Snapshot {
  const { snapshotId } = opts;
  assertValidSnapshotId(snapshotId);
  mkdirSync(assertSafeSnapshotsRoot(dataDir, { allowMissing: true }), { recursive: true });
  const snapshotsRoot = assertSafeSnapshotsRoot(dataDir);

  const staging = resolve(opts.stagingDir);
  const stagingStat = tryLstat(staging);
  if (!stagingStat || stagingStat.isSymbolicLink() || !stagingStat.isDirectory()) {
    throw new Error(`Staging directory must be a real directory: ${staging}`);
  }
  const tables = Object.keys(PARQUET_TABLE_COLUMNS) as Table[];
  for (const table of tables) {
    const file = join(staging, `${table}.parquet`);
    const stat = tryLstat(file);
    if (!stat || stat.isSymbolicLink() || !stat.isFile()) {
      throw new Error(`Staging directory is missing a real ${table}.parquet file: ${staging}`);
    }
  }

  const finalDir = join(snapshotsRoot, snapshotId);
  if (tryLstat(finalDir)) {
    throw new Error(`Immutable snapshot directory already exists: ${finalDir}`);
  }
  renameSync(staging, finalDir);

  const manifest: Manifest = {
    snapshot_id: snapshotId,
    created_at: opts.createdAt ?? new Date().toISOString(),
    normalizer_version: opts.normalizerVersion,
    is_synthetic_demo: opts.isSyntheticDemo,
    files: Object.fromEntries(
      tables.map((t) => [t, `snapshots/${snapshotId}/${t}.parquet`]),
    ) as Manifest["files"],
  };
  return publishManifest(dataDir, manifest);
}

/**
 * Deletes a snapshot dir only when it is (1) not referenced by manifest.json or `activeSnapshotId`,
 * (2) outside the `keepRecentCount` newest, and (3) strictly older than `minAgeMs`.
 */
export function gcSnapshots(
  dataDir: string,
  opts: {
    nowMs?: number;
    activeSnapshotId?: string;
    minAgeMs?: number;
    keepRecentCount?: number;
  } = {},
): { deleted: string[]; kept: string[] } {
  const nowMs = opts.nowMs ?? Date.now();
  const minAgeMs = opts.minAgeMs ?? 24 * 60 * 60 * 1000;
  const keepRecentCount = opts.keepRecentCount ?? 3;

  const snapshotsRoot = assertSafeSnapshotsRoot(dataDir, { allowMissing: true });
  if (!tryLstat(snapshotsRoot)) return { deleted: [], kept: [] };

  const protectedIds = new Set<string>();
  if (opts.activeSnapshotId) protectedIds.add(opts.activeSnapshotId);
  const manifestPath = join(resolve(dataDir), "manifest.json");
  if (existsSync(manifestPath)) {
    // A corrupt manifest throws here, aborting GC rather than guessing what is live.
    const manifest = ManifestSchema.parse(JSON.parse(readFileSync(manifestPath, "utf8")));
    protectedIds.add(manifest.snapshot_id);
  }

  const snapshots = readdirSync(snapshotsRoot, { withFileTypes: true })
    .filter((entry) => !entry.name.startsWith(".") && entry.isDirectory())
    .map((entry) => ({
      name: entry.name,
      mtimeMs: lstatSync(join(snapshotsRoot, entry.name)).mtimeMs,
    }))
    .sort((a, b) => b.mtimeMs - a.mtimeMs || a.name.localeCompare(b.name));

  const deleted: string[] = [];
  const kept: string[] = [];
  snapshots.forEach(({ name, mtimeMs }, index) => {
    const removable =
      !protectedIds.has(name) && index >= keepRecentCount && nowMs - mtimeMs > minAgeMs;
    if (!removable) {
      kept.push(name);
      return;
    }
    const dir = join(snapshotsRoot, name);
    const stat = lstatSync(dir);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      kept.push(name);
      return;
    }
    rmSync(dir, { recursive: true });
    deleted.push(name);
  });
  return { deleted, kept };
}
