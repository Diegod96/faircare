import { type DuckDBConnection, DuckDBInstance } from "@duckdb/node-api";
import type { Snapshot } from "./manifest.js";

export function createDb({ vercel = false } = {}): Promise<DuckDBInstance> {
  return DuckDBInstance.create(":memory:", {
    ...(vercel && {
      threads: "1",
      memory_limit: "1GB",
      max_temp_directory_size: "384MB",
      temp_directory: `/tmp/faircare-duckdb-${process.pid}`,
    }),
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

/** Open every Parquet file and materialize up to one row before accepting requests. */
export async function validateSnapshotParquet(
  db: DuckDBInstance,
  snapshot: Snapshot,
): Promise<void> {
  await withConnection(db, async (conn) => {
    for (const [table, file] of Object.entries(snapshot.files)) {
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
    }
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
