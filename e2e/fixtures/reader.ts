import { existsSync } from "node:fs";
import { cp, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { admitNative } from "../../src/cli/native-release.js";
import { snapshotDir } from "../../src/cli/release-packer.js";
import type { createApp } from "../../src/server/app.js";
import { createDb } from "../../src/server/db.js";
import type { Snapshot } from "../../src/server/manifest.js";
import { NATIVE_CATALOG_DDL } from "../../src/server/native-format.js";
import { nativeReader } from "../../src/server/native-reader.js";
import { POLICY_LOOKUPS_FILENAME } from "../../src/server/policy-lookups.js";
import { candidateReader } from "../../src/server/release-candidate.js";
import { NATIVE } from "../../tests/native-catalog.js";
import { packSmall } from "../../tests/native-fixture.js";
import {
  admitRelease,
  labelledApp,
  packSnapshot,
  READER_HEADER,
} from "../../tests/parity/pipeline.js";
import {
  createTestDatabase,
  PG_CONTAINER,
  type TestDatabase,
} from "../../tests/release-candidate-pg.js";

type Options<T> = T extends unknown ? Omit<T, "db" | "snapshot" | "reader"> : never;
export type AppOptions = Options<Parameters<typeof createApp>[0]>;

/**
 * Opens the reader under test: DuckDB, or the candidate when FAIRCARE_PARITY_PG names a disposable
 * Postgres container, or the native reader when FAIRCARE_PARITY_READER asks for it. The caller's snapshot must be synthetic and is only read: the candidate's
 * release is packed from a copy, which is deleted before the reader opens.
 * An aborted `signal` stops it at the next step.
 */
export async function openReader(snapshot: Snapshot, signal?: AbortSignal) {
  if (!snapshot.is_synthetic_demo) throw new Error("The test readers serve synthetic data only");
  // Before anything is copied by name, which would hide a manifest that points elsewhere.
  const dir = snapshotDir(snapshot);
  if (!PG_CONTAINER) {
    const db = await createDb();
    return { source: { db, snapshot }, label: "duckdb", close: async () => db.closeSync() };
  }
  let db: TestDatabase | undefined;
  const scratch = await mkdtemp(join(tmpdir(), "faircare-browser-release-"));
  const close = async () => {
    try {
      await db?.drop();
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  };
  try {
    db = await createTestDatabase(PG_CONTAINER);
    if (NATIVE) await db.script(NATIVE_CATALOG_DDL);
    signal?.throwIfAborted();
    const copy = join(scratch, "source");
    await cp(dir, copy, { recursive: true });
    // A release needs the lookups file. Without one a snapshot has no recorded failures.
    const lookups = join(copy, POLICY_LOOKUPS_FILENAME);
    // "wx" never follows a copied link back to the caller's files.
    if (!existsSync(lookups)) await writeFile(lookups, "{}\n", { flag: "wx" });
    const files = Object.fromEntries(
      Object.keys(snapshot.files).map((table) => [table, join(copy, `${table}.parquet`)]),
    ) as Snapshot["files"];
    const root = join(scratch, "releases");
    const digest = await (NATIVE ? packSmall : packSnapshot)({ ...snapshot, files }, root);
    signal?.throwIfAborted();
    await (NATIVE ? admitNative : admitRelease)(db, root, digest, null);
    await rm(copy, { recursive: true });
    signal?.throwIfAborted();
    const reader = NATIVE ? nativeReader(db, root) : candidateReader(db, root);
    return { source: { reader }, label: digest, close };
  } catch (error) {
    await close();
    throw error;
  }
}

/** A separate in-process app on the reader under test. Fails if another reader answers. */
export async function openTestApp(snapshot: Snapshot, options: AppOptions) {
  const { source, label, close } = await openReader(snapshot);
  const app = labelledApp({ ...source, ...options } as Parameters<typeof createApp>[0]);
  let answered = 0;
  return {
    async request(url: string, init: RequestInit) {
      const response = await app.fetch(new Request(url, init));
      if (response.status === 200) {
        expect(response.headers.get(READER_HEADER)).toBe(label);
        answered++;
      }
      return response;
    },
    async close() {
      test.info().annotations.push({
        type: "separate app answered by",
        description: `${label} x${answered}`,
      });
      await close();
    },
  };
}
