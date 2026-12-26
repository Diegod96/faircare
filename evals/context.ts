import "../src/server/env-guard.js"; // MUST stay first: disables LangSmith tracing.
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { DuckDBInstance } from "@duckdb/node-api";
import { loadShoppableCms70Config } from "../src/server/app.js";
import { createDb, validateSnapshotParquet } from "../src/server/db.js";
import { loadManifest, type Snapshot } from "../src/server/manifest.js";
import type { ShoppableCms70Config } from "../src/shared/schemas.js";

export const REPO_ROOT = fileURLToPath(new URL("../", import.meta.url));

export type EvalContext = {
  db: DuckDBInstance;
  snapshot: Snapshot;
  cms70: ShoppableCms70Config;
};

/** Opens the snapshot in FAIRCARE_DATA_DIR, running the same checks as server startup. */
export async function openContext(env: NodeJS.ProcessEnv = process.env): Promise<EvalContext> {
  const dataDir = env.FAIRCARE_DATA_DIR?.trim();
  if (!dataDir) {
    throw new Error("Set FAIRCARE_DATA_DIR to the data directory the evals should search.");
  }
  const dir = resolve(REPO_ROOT, dataDir);
  const db = await createDb();
  try {
    const snapshot = loadManifest(dir);
    await validateSnapshotParquet(db, snapshot);
    const cms70 = loadShoppableCms70Config(resolve(REPO_ROOT, "config/shoppable-cms70.json"));
    return { db, snapshot, cms70 };
  } catch (cause) {
    db.closeSync();
    const reason = cause instanceof Error ? cause.message : String(cause);
    throw new Error(`Cannot run evals on FAIRCARE_DATA_DIR (${dir}): ${reason}`, { cause });
  }
}

export function closeContext(ctx: EvalContext): void {
  ctx.db.closeSync();
}
