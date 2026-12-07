import { type DuckDBConnection, DuckDBInstance } from "@duckdb/node-api";

export function createDb(): Promise<DuckDBInstance> {
  return DuckDBInstance.create(":memory:", {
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

/** BIGINT -> number, throwing instead of silently losing precision. */
export function toSafeNumber(value: bigint | number): number {
  if (typeof value === "number") return value;
  if (value > BigInt(Number.MAX_SAFE_INTEGER) || value < BigInt(Number.MIN_SAFE_INTEGER)) {
    throw new RangeError(`BigInt ${value} is outside the safe integer range`);
  }
  return Number(value);
}

export const sqlString = (value: string) => `'${value.replaceAll("'", "''")}'`;
