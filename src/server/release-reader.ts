import type { DuckDBInstance } from "@duckdb/node-api";
import type {
  CatalogQuery,
  CompareQuery,
  ProvenanceQuery,
  ShoppableCms70Config,
} from "../shared/schemas.js";
import { type CatalogRows, readCatalogRows } from "./catalog.js";
import { CatalogListsError } from "./catalog-lists.js";
import {
  type ComparisonRows,
  createSnapshotViews,
  readComparisonRows,
  rows,
  type SnapshotIdentity,
} from "./compare.js";
import { withConnection } from "./db.js";
import type { Snapshot } from "./manifest.js";
import { type ProvenanceRows, readProvenanceRows } from "./provenance.js";
import { ReleaseUnavailableError } from "./release-format.js";

/**
 * One immutable generation. A request resolves it once and makes every read through it, so an
 * answer can never mix generations. Readers return rows only: the snapshot identity, policy
 * review and response shape are applied by the shared render functions.
 */
export type Release = {
  readonly snapshot: SnapshotIdentity;
  /**
   * SHA-256 of the release manifest every read is checked against, or null for the bundled DuckDB
   * snapshot, whose files are checked at startup and bound to one in-process Snapshot object.
   */
  readonly digest: string | null;
  catalog(query: CatalogQuery, cms70?: ShoppableCms70Config): Promise<CatalogRows>;
  comparison(query: CompareQuery): Promise<ComparisonRows>;
  provenance(query: ProvenanceQuery): Promise<ProvenanceRows>;
  /** The date each file reported, by mrf_id, for the brief. Null when it reported none. */
  sourceDates(): Promise<ReadonlyMap<string, string | null>>;
};

/**
 * Resolves the active generation. Called once per valid request, with that request's signal. A
 * reader may ignore it, as DuckDB's does, or stop between steps with a `ReleaseUnavailableError`.
 */
export type ReleaseReader = (signal?: AbortSignal) => Promise<Release>;

export { ReleaseUnavailableError };

/**
 * What a missing or damaged file produces. DuckDB's errors carry only text, and its Parquet
 * decoder's are untyped ("Invalid Error"). SQL mistakes read "Binder Error", "Parser Error",
 * "Conversion Error" or another "Invalid Input Error", and stay bugs.
 */
const FILE_ERROR =
  /^(IO Error|Data Corruption Error|Invalid Error|Not a Parquet file|Invalid Input Error: (File '|Failed to read file|No magic bytes|Invalid unicode))/;

const isFileFailure = (error: unknown) =>
  error instanceof Error &&
  (error instanceof CatalogListsError || "syscall" in error || FILE_ERROR.test(error.message));

/** The authoritative default: the snapshot's Parquet files through DuckDB. */
export function duckDbRelease(db: DuckDBInstance, snapshot: Snapshot): Release {
  const guard = async <T>(work: Promise<T>) => {
    try {
      return await work;
    } catch (error) {
      // No message or cause: DuckDB's text can hold paths, SQL and values.
      if (isFileFailure(error)) throw new ReleaseUnavailableError("Cannot read a snapshot file");
      throw error;
    }
  };
  const read = <T>(fn: Parameters<typeof withConnection<T>>[1]) =>
    guard(
      withConnection(db, async (conn) => {
        await createSnapshotViews(conn, snapshot);
        return fn(conn);
      }),
    );
  return {
    snapshot,
    digest: null,
    catalog: (query, cms70) => guard(readCatalogRows(db, snapshot, query, cms70)),
    comparison: (query) => read((conn) => readComparisonRows(conn, snapshot, query)),
    provenance: (query) => read((conn) => readProvenanceRows(conn, snapshot, query)),
    sourceDates: () =>
      read(async (conn) => {
        const dates = await rows<{ mrf_id: string; last_updated_on: string | null }>(
          conn,
          "SELECT mrf_id, last_updated_on::VARCHAR AS last_updated_on FROM mrf_sources",
        );
        return new Map(dates.map((r) => [r.mrf_id, r.last_updated_on]));
      }),
  };
}

export function duckDbReader(db: DuckDBInstance, snapshot: Snapshot): ReleaseReader {
  const release = duckDbRelease(db, snapshot);
  return async () => release;
}
