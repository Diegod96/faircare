/** What only a real Postgres can show about the native catalog. Skipped unless FAIRCARE_PARITY_PG names one. */
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { activateNative, admitNative, loadNative } from "../src/cli/native-release.js";
import { loadManifest } from "../src/server/manifest.js";
import { FIND_CODES_SQL, NATIVE_CATALOG_DDL } from "../src/server/native-format.js";
import { nativeReader } from "../src/server/native-reader.js";
import { activateRelease, candidateReader, loadRelease } from "../src/server/release-candidate.js";
import { deriveNative, packSmall } from "./native-fixture.js";
import { answerCase, RELEASES_DIR, SNAPSHOT_DIR } from "./parity/fixture.js";
import { recorded, DIGEST as V1_DIGEST } from "./release-candidate-fixture.js";
import { createTestDatabase, PG_CONTAINER, type TestDatabase } from "./release-candidate-pg.js";

const TIMEOUT = 60_000;

describe.skipIf(!PG_CONTAINER)("native catalog on Postgres", () => {
  let root: string;
  let digest: string;
  let db: TestDatabase;
  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), "faircare-native-postgres-"));
    digest = await packSmall(loadManifest(SNAPSHOT_DIR), root);
    db = await createTestDatabase(String(PG_CONTAINER));
    await db.script(NATIVE_CATALOG_DDL);
  }, TIMEOUT);
  afterAll(async () => {
    await db?.drop();
    rmSync(root, { recursive: true, force: true });
  }, TIMEOUT);
  const derived = (snapshot_id: string) =>
    deriveNative(root, digest, (_, manifest) => {
      manifest.snapshot.snapshot_id = snapshot_id;
    });
  const stored = async (of: string) =>
    (
      await db.query(
        `SELECT (SELECT count(*) FROM native_releases WHERE digest = $1) AS releases,
          (SELECT count(*) FROM native_nodes WHERE digest = $1) AS nodes`,
        [of],
      )
    ).rows[0];

  it(
    "stores a release completely or not at all",
    async () => {
      const failed = derived("synthetic-failed-load");
      const failing = {
        query: (sql: string, params: unknown[] = []) => {
          // The last row repeats the first one's key.
          const nodes = JSON.parse(String(params[3]));
          return db.query(sql, params.with(3, JSON.stringify([...nodes, nodes[0]])));
        },
      };
      await expect(loadNative(failing, root, failed)).rejects.toThrow("rejected a statement");
      expect(await stored(failed)).toEqual({ releases: 0, nodes: 0 });
      await loadNative(db, root, failed);
      const complete = await stored(failed);
      expect(complete).toMatchObject({ releases: 1 });
      await loadNative(db, root, failed);
      expect(await stored(failed)).toEqual(complete);
    },
    TIMEOUT,
  );

  it(
    "lets one of two racing publications win",
    async () => {
      await admitNative(db, root, digest, null, "first");
      const rivals = [derived("synthetic-rival-a"), derived("synthetic-rival-b")];
      for (const rival of rivals) await loadNative(db, root, rival);
      const results = await Promise.allSettled(rivals.map((r) => activateNative(db, r, "first")));
      expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
      const winner = rivals[results.findIndex((r) => r.status === "fulfilled")];
      const { rows } = await db.query("SELECT digest, previous_digest FROM native_active_release");
      expect(rows).toEqual([{ digest: winner, previous_digest: digest }]);
    },
    TIMEOUT,
  );

  it(
    "finds a code through the index in a large catalog",
    async () => {
      // 200,000 more nodes in one release: far more than a national file needs.
      const large = "f".repeat(64);
      await db.script(`INSERT INTO native_releases VALUES ('${large}', 'synthetic-large', '{}');
INSERT INTO native_nodes SELECT '${large}', 0, 'CPT', lpad(n::text, 8, '0'), repeat('x', 200)
FROM generate_series(1, 200000) n;
ANALYZE native_nodes;`);
      const keys = '[{"code_type":"CPT","billing_code":"00150000x"}]';
      const sql = FIND_CODES_SQL.replace("$1", `'${large}'`)
        .replace("$2", `'${keys}'`)
        .replace("$3", "3");
      const plan = await db.script(`EXPLAIN (ANALYZE, BUFFERS, COSTS OFF, TIMING OFF) ${sql};`);
      expect(plan).toContain("Index Scan Backward using native_nodes_pkey");
      expect(plan).not.toContain("Seq Scan");
      // Three levels, a handful of pages each, out of thousands.
      const [, pages = "0"] = /Buffers: shared hit=(\d+)/.exec(plan) ?? [];
      expect(Number(pages)).toBeGreaterThan(0);
      expect(Number(pages)).toBeLessThan(30);
    },
    TIMEOUT,
  );

  it(
    "withholds rows that are too large together, and says so",
    async () => {
      const padded = derived("synthetic-padded");
      await loadNative(db, root, padded);
      await db.script(`UPDATE native_nodes SET body = body || repeat(' ', 240000)
WHERE digest = '${padded}';`);
      const { rows: leaves } = await db.query(
        `SELECT code_type, billing_code FROM native_nodes WHERE digest = $1 AND level = 0`,
        [padded],
      );
      expect(leaves.length).toBeGreaterThanOrEqual(4);
      const bodies = async (keys: unknown[]) => {
        const params = [padded, JSON.stringify(keys), 2];
        return (await db.query(FIND_CODES_SQL, params)).rows.map(({ body }) => body);
      };
      // The root and three leaves are under 1 MiB. One leaf more is not, and hides them all.
      expect((await bodies(leaves.slice(0, 3))).map((body) => typeof body)).toEqual(
        Array(4).fill("string"),
      );
      expect(await bodies(leaves.slice(0, 4))).toEqual(Array(5).fill(null));
    },
    TIMEOUT,
  );

  it(
    "shares a database with release format v1 without touching it",
    async () => {
      const old = join(root, "v1");
      cpSync(RELEASES_DIR, old, { recursive: true });
      await loadRelease(db, old, V1_DIGEST);
      await activateRelease(db, V1_DIGEST, null);
      const { request, response } = recorded("compare: worked example");
      expect(await answerCase({ reader: candidateReader(db, old) }, request)).toEqual(response);
      const { status } = await answerCase({ reader: nativeReader(db, root) }, request);
      expect(status).toBe(200);
    },
    TIMEOUT,
  );
});
