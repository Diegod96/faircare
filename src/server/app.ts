import type { DuckDBInstance } from "@duckdb/node-api";
import type { Snapshot } from "./manifest.js";
import { duckDbReader, type ReleaseReader } from "./release-reader.js";
import { createReaderApp, type RouteOptions } from "./routes.js";

export {
  buildAllowedHostsByCcn,
  loadFinancialAidConfig,
  loadHospitalsConfig,
  loadShoppableCms70Config,
} from "./routes.js";

/** DuckDB unless a reader is passed in. No setting selects one, so only tests do. */
type ReleaseSource =
  | { db: DuckDBInstance; snapshot: Snapshot; reader?: never }
  | { reader: ReleaseReader; db?: never; snapshot?: never };

export const createApp = (opts: RouteOptions & ReleaseSource) =>
  createReaderApp({ ...opts, reader: opts.reader ?? duckDbReader(opts.db, opts.snapshot) });
