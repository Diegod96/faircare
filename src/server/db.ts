import { resolve } from "node:path";
import { type DuckDBConnection, DuckDBInstance } from "@duckdb/node-api";
import { verifyCatalogLists } from "./catalog-lists.js";
import type { Snapshot } from "./manifest.js";

// Checked here because DuckDB reads "-1GB" as unlimited and "1.5" threads as 2, and its own errors
// do not name the setting. The digit caps keep every accepted value within what DuckDB can parse.
const SIZE = /^[1-9]\d{0,6} ?[MGT]i?B$/i;
const SIZE_HINT = "a whole number with a unit of MB, GB or TB, such as 1GB or 1536MB";
const ENV_LIMITS = [
  ["FAIRCARE_DUCKDB_MEMORY_LIMIT", "memory_limit", SIZE, SIZE_HINT],
  ["FAIRCARE_DUCKDB_THREADS", "threads", /^[1-9]\d{0,3}$/, "a whole number from 1 to 9999"],
  ["FAIRCARE_DUCKDB_MAX_TEMP_SIZE", "max_temp_directory_size", SIZE, SIZE_HINT],
] as const;

/** Optional DuckDB limits outside Vercel. Unset or blank variables keep DuckDB's defaults. */
function envLimits(): Record<string, string> {
  const limits: Record<string, string> = {};
  // Vercel builds call createDb() without the runtime's fixed limits.
  if (process.env.VERCEL) return limits;
  for (const [name, setting, pattern, hint] of ENV_LIMITS) {
    const value = process.env[name]?.trim();
    if (!value) continue;
    if (!pattern.test(value)) throw new Error(`${name} must be ${hint}; got "${value}"`);
    limits[setting] = value;
  }
  return limits;
}

export async function createDb({ vercel = false } = {}): Promise<DuckDBInstance> {
  return DuckDBInstance.create(":memory:", {
    ...(vercel
      ? {
          threads: "1",
          memory_limit: "1GB",
          max_temp_directory_size: "384MB",
          temp_directory: `/tmp/faircare-duckdb-${process.pid}`,
        }
      : envLimits()),
    autoinstall_known_extensions: "false",
    autoload_known_extensions: "false",
  });
}

export async function withConnection<T>(
  db: DuckDBInstance,
  fn: (conn: DuckDBConnection) => Promise<T>,
): Promise<T> {
  const conn = await db.connect();
  try {
    return await fn(conn);
  } finally {
    conn.closeSync();
  }
}

/** Read a row from every Parquet file and check the catalog lists before accepting requests. */
export async function validateSnapshotParquet(
  db: DuckDBInstance,
  snapshot: Snapshot,
  options?: { footersOnly?: boolean },
): Promise<void> {
  await withConnection(db, async (conn) => {
    const readRow = async (table: string, file: string) => {
      try {
        await conn.runAndReadAll(`SELECT * FROM read_parquet(${sqlString(file)}) LIMIT 1`);
      } catch (cause) {
        throw new Error(
          `Cannot read ${table} Parquet for snapshot "${snapshot.snapshot_id}": ${file}`,
          {
            cause,
          },
        );
      }
    };
    for (const [table, file] of Object.entries(snapshot.files)) await readRow(table, file);
    await readRow("catalog lists", verifyCatalogLists(snapshot, options));
  });
}

/** BIGINT -> number, throwing instead of silently losing precision. */
export function toSafeNumber(value: bigint | number): number {
  if (typeof value === "number") return value;
  if (value > BigInt(Number.MAX_SAFE_INTEGER) || value < BigInt(Number.MIN_SAFE_INTEGER)) {
    throw new RangeError(`BigInt ${value} is outside the safe integer range`);
  }
  return Number(value);
}

export const sqlString = (value: string) => `'${value.replaceAll("'", "''")}'`;

/**
 * The absolute path of a directory whose files DuckDB reads by exactly that name. Even in a quoted
 * path it expands globs and a leading `~`, and a `column=value` folder replaces that column.
 */
export function literalDir(path: string) {
  const dir = resolve(path);
  if (/[*?[=]/.test(dir)) throw new Error(`Unsafe path, it contains *, ?, [ or =: ${dir}`);
  return dir;
}
