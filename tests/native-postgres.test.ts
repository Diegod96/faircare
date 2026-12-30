/** What only a real Postgres can show about the native catalog. Skipped unless FAIRCARE_PARITY_PG names one. */
import { randomUUID } from "node:crypto";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  activateNative,
  admitNative,
  isNativePublished,
  loadNative,
} from "../src/cli/native-release.js";
import { loadManifest } from "../src/server/manifest.js";
import { buildTree, FIND_CODES_SQL, NATIVE_CATALOG_DDL } from "../src/server/native-format.js";
import { nativeReader } from "../src/server/native-reader.js";
import { activateRelease, candidateReader, loadRelease } from "../src/server/release-candidate.js";
import { ReleaseUnavailableError } from "../src/server/release-format.js";
import { deriveNative, packSmall, readEntries } from "./native-fixture.js";
import { answerCase, RELEASES_DIR, SNAPSHOT_DIR } from "./parity/fixture.js";
import { recorded, UNAVAILABLE, DIGEST as V1_DIGEST } from "./release-candidate-fixture.js";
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

  it("passes awkward values through the test client unchanged", async () => {
    const value = `a'b''c\\n\\\\ "d" :x $1 \n\t{"k":"\\u00e9 é \u{1f3e5}"} \\g ;`;
    expect((await db.query("SELECT $1::text AS value", [value])).rows).toEqual([{ value }]);
  });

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

  describe("in a database of its own", () => {
    let own: TestDatabase;
    beforeEach(async () => {
      own = await createTestDatabase(String(PG_CONTAINER));
      await own.script(NATIVE_CATALOG_DDL);
    }, TIMEOUT);
    afterEach(() => own?.drop(), TIMEOUT);
    const { request, response } = recorded("compare: worked example");
    const contents = () =>
      own.script(`TABLE native_active_release; TABLE native_publications;
SELECT digest, count(*) FROM native_releases GROUP BY 1 ORDER BY 1;
SELECT digest, count(*) FROM native_nodes GROUP BY 1 ORDER BY 1;`);

    /** Runs `work` until its statement reaches an insert, and ends its backend there. */
    async function killDuring(insert: string, statement: string, work: () => Promise<void>) {
      await own.script(`CREATE FUNCTION pause() RETURNS trigger LANGUAGE plpgsql AS
$$ BEGIN PERFORM pg_sleep(30); RETURN NEW; END $$;
CREATE TRIGGER pause BEFORE INSERT ON ${insert} EXECUTE FUNCTION pause();`);
      const failed = work().then(
        () => undefined,
        (e: unknown) => e,
      );
      const pid = await vi.waitFor(
        async () => {
          const found = await own.script(`SELECT pid FROM pg_stat_activity
WHERE datname = current_database() AND wait_event = 'PgSleep' AND query LIKE '${statement}%'`);
          expect(found.trim()).toMatch(/^\d+$/);
          return found.trim();
        },
        { timeout: 20_000 },
      );
      expect((await own.script(`SELECT pg_terminate_backend(${pid}, 5000)`)).trim()).toBe("t");
      expect(await failed).toBeInstanceOf(ReleaseUnavailableError);
      await own.script("DROP FUNCTION pause CASCADE;");
    }

    it(
      "leaves nothing of a load whose backend is killed",
      async () => {
        const before = await contents();
        // Only the root is above the leaves, and it is the last row.
        await killDuring("native_nodes FOR EACH ROW WHEN (NEW.level > 0)", "WITH new_release", () =>
          loadNative(own, root, digest),
        );
        expect(await contents()).toBe(before);
        await admitNative(own, root, digest, null);
        expect(await answerCase({ reader: nativeReader(own, root) }, request)).toEqual(response);
      },
      TIMEOUT,
    );

    it(
      "keeps the old pointer and no receipt of a publication whose backend is killed",
      async () => {
        const next = derived("synthetic-killed-publication");
        await admitNative(own, root, digest, null);
        await loadNative(own, root, next);
        const before = await contents();
        // The same statement has moved the pointer by the time it writes the receipt.
        await killDuring("native_publications FOR EACH ROW", "WITH moved", () =>
          activateNative(own, next, digest),
        );
        expect(await contents()).toBe(before);
        expect(await isNativePublished(own, next, digest)).toBe(false);
        expect(await answerCase({ reader: nativeReader(own, root) }, request)).toEqual(response);
        await activateNative(own, next, digest);
        const { rows } = await own.query(
          "SELECT digest, previous_digest FROM native_active_release",
        );
        expect(rows).toEqual([{ digest: next, previous_digest: digest }]);
      },
      TIMEOUT,
    );

    // Without that column, an unqualified `digest` would mean the release's, and match every row.
    it.each([
      ["the first release", false],
      ["a later release", true],
    ])(
      "refuses %s when its catalog rows become another's and lose their digest column",
      async (_, isLater) => {
        const next = derived(`synthetic-lost-column-${isLater}`);
        await loadNative(own, root, digest);
        if (isLater) await activateNative(own, digest, null);
        const published = () =>
          own.script("TABLE native_active_release; TABLE native_publications;");
        const before = await published();
        const damaging = {
          async query(sql: string, params?: unknown[]) {
            if (sql.includes("INSERT INTO native_publications")) {
              await own.script(`DELETE FROM native_nodes WHERE digest = '${next}';
ALTER TABLE native_nodes DROP COLUMN digest;`);
            }
            return own.query(sql, params);
          },
        };
        const work = admitNative(damaging, root, next, isLater ? digest : null);
        await expect(work).rejects.toThrow(ReleaseUnavailableError);
        expect(await published()).toBe(before);
        // Every row left is the other release's, and identical to one that this release lost.
        const { nodes } = buildTree(readEntries(join(root, next)));
        const { rows } = await own.query(
          "SELECT level, code_type, billing_code, body FROM native_nodes",
        );
        expect(rows).toHaveLength(nodes.length);
        expect(rows).toEqual(expect.arrayContaining(nodes));
        expect(await answerCase({ reader: nativeReader(own, root) }, request)).toMatchObject(
          UNAVAILABLE,
        );
      },
      TIMEOUT,
    );

    const pointer = async () => (await own.script("TABLE native_active_release")).trim();
    /** Waits for a backend of this database in the given state. */
    const backend = (state: string) =>
      vi.waitFor(
        async () => {
          const found = await own.script(`SELECT count(*) FROM pg_stat_activity
WHERE datname = current_database() AND ${state}`);
          expect(Number(found)).toBeGreaterThan(0);
        },
        { timeout: 20_000 },
      );
    const STARTS: [string, boolean][] = [
      ["no active release", false],
      ["an active release", true],
    ];

    it.each(STARTS)(
      "never publishes rows that changed after they were verified, from %s",
      async (_, isLater) => {
        if (isLater) await admitNative(own, root, digest, null);
        const before = await pointer();
        for (const [i, change] of [
          "DELETE FROM native_nodes WHERE digest = $D AND level = 1",
          "UPDATE native_nodes SET body = body || ' ' WHERE digest = $D AND level = 0",
          "INSERT INTO native_nodes VALUES ($D, 0, 'CPT', '99999', '[]')",
          "UPDATE native_releases SET manifest = manifest || ' ' WHERE digest = $D",
          "UPDATE native_releases SET snapshot_id = 'synthetic-renamed' WHERE digest = $D",
        ].entries()) {
          const next = derived(`synthetic-changed-${isLater}-${i}`);
          const interrupted = {
            async query(sql: string, params?: unknown[]) {
              if (sql.includes("INSERT INTO native_publications")) {
                await own.script(change.replace("$D", `'${next}'`));
              }
              return own.query(sql, params);
            },
          };
          const work = admitNative(interrupted, root, next, isLater ? digest : null);
          await expect(work, change).rejects.toThrow("its rows are damaged");
          expect(await pointer(), change).toBe(before);
        }
      },
      TIMEOUT,
    );

    it.each(STARTS)(
      "waits for an open transaction that is deleting a verified row, from %s",
      async (_, isLater) => {
        const next = derived(`synthetic-deleted-${isLater}`);
        if (isLater) await admitNative(own, root, digest, null);
        await loadNative(own, root, next);
        const before = await pointer();
        const deleting = own.script(`BEGIN;
DELETE FROM native_nodes WHERE digest = '${next}' AND level = 1;
SELECT pg_sleep(3);
COMMIT;`);
        await backend("wait_event = 'PgSleep'");
        // The deletion is not committed, so the rows still verify.
        const publishing = activateNative(own, next, isLater ? digest : null).catch(
          (e: unknown) => e,
        );
        await backend("wait_event_type = 'Lock' AND query LIKE 'WITH moved%'");
        await deleting;
        expect(String(await publishing)).toContain("its rows are damaged");
        expect(await pointer()).toBe(before);
      },
      TIMEOUT,
    );

    it.each<[string, string, boolean, boolean, string, string | null]>([
      ["the same change", "the first release", false, false, "change", null],
      ["the same change", "a later release", true, false, "change", null],
      ["another release", "the first release", false, true, "other", "the pointer moved"],
      [
        ...(["another release under the same ID", "a later release", true, true] as const),
        ...(["change", "used for another change"] as const),
      ],
    ])(
      "settles %s sent while %s is being published",
      async (_, __, isLater, isOther, publication, error) => {
        const id = `synthetic-under-way-${isLater}-${isOther}`;
        const next = derived(id);
        const rival = isOther ? derived(`${id}-too`) : next;
        const expected = isLater ? digest : null;
        if (isLater) await admitNative(own, root, digest, null);
        // Holds the first between its receipt and its commit.
        await own.script(`CREATE FUNCTION pause() RETURNS trigger LANGUAGE plpgsql AS
$$ BEGIN PERFORM pg_sleep(2); RETURN NULL; END $$;
CREATE TRIGGER pause AFTER INSERT ON native_publications FOR EACH ROW EXECUTE FUNCTION pause();`);
        const first = admitNative(own, root, next, expected, "change");
        await backend("wait_event = 'PgSleep' AND query LIKE 'WITH moved%'");
        const second = admitNative(own, root, rival, expected, publication);
        const settled = Promise.allSettled([first, second]);
        // The second found no receipt and is now at the pointer.
        await backend("wait_event_type = 'Lock' AND query LIKE 'WITH moved%'");
        const [one, two] = await settled;
        expect(one.status).toBe("fulfilled");
        expect(two.status).toBe(error ? "rejected" : "fulfilled");
        if (error) expect(String((two as PromiseRejectedResult).reason)).toContain(error);
        const { rows } = await own.query(
          "SELECT digest, previous_digest, publication_id FROM native_active_release",
        );
        expect(rows).toEqual([
          { digest: next, previous_digest: expected, publication_id: "change" },
        ]);
        expect(await isNativePublished(own, next, expected, "change")).toBe(true);
      },
      TIMEOUT,
    );

    it(
      "answers 503 when the active catalog has other rows, another name, no table or no database",
      async () => {
        const other = derived("synthetic-other-rows");
        await admitNative(own, root, digest, null);
        await loadNative(own, root, other);
        const reader = nativeReader(own, root);
        const absent = recorded("compare: unknown code");
        const known = () => answerCase({ reader }, request);
        const unknown = () => answerCase({ reader }, absent.request);
        const intact = async () => {
          expect(await known()).toEqual(response);
          expect(await unknown()).toEqual(absent.response);
        };
        await intact();
        // A row nearer to the unknown code than the one that proves it absent.
        await own.script(`INSERT INTO native_nodes VALUES ('${digest}', 0, 'CPT', '99998', '[]');`);
        expect(await unknown()).toMatchObject(UNAVAILABLE);
        await own.script("DELETE FROM native_nodes WHERE billing_code = '99998';");
        await intact();
        // Its rows are all there, as another release's.
        const give = (from: string, to: string) =>
          own.script(`UPDATE native_nodes SET digest = '${to}' WHERE digest = '${from}';`);
        await own.script(`DELETE FROM native_nodes WHERE digest = '${other}';`);
        await give(digest, other);
        for (const answer of [known, unknown]) expect(await answer()).toMatchObject(UNAVAILABLE);
        await give(other, digest);
        await intact();
        const rename = (id: string) =>
          own.script(`UPDATE native_releases SET snapshot_id = ${id} WHERE digest = '${digest}';`);
        await rename("'synthetic-parity-v0'");
        for (const answer of [known, unknown]) expect(await answer()).toMatchObject(UNAVAILABLE);
        await rename("manifest::json->'snapshot'->>'snapshot_id'");
        await intact();
        await own.script("DROP TABLE native_nodes;");
        for (const answer of [known, unknown]) expect(await answer()).toMatchObject(UNAVAILABLE);
        await own.drop();
        expect(await known()).toMatchObject(UNAVAILABLE);
      },
      TIMEOUT,
    );

    it(
      "answers for a role that can only read the four tables",
      async () => {
        const tables = NATIVE_CATALOG_DDL.match(/(?<=CREATE TABLE )\w+/g) ?? [];
        expect(tables).toHaveLength(4);
        await admitNative(own, root, digest, null);
        const before = await contents();
        const role = `reader_${randomUUID().replaceAll("-", "")}`;
        await db.script(`CREATE ROLE ${role};`);
        try {
          // From here on every connection to this database has the role's rights.
          await own.script(`GRANT SELECT ON ${tables.join(", ")} TO ${role};
DO $$ BEGIN EXECUTE format('ALTER DATABASE %I SET role = ${role}', current_database()); END $$;`);
          expect((await own.script("SELECT current_user")).trim()).toBe(role);
          const reader = nativeReader(own, root);
          for (const name of [
            "health",
            "compare: worked example",
            "provenance: one code",
            "catalog: typo",
          ]) {
            const { request, response } = recorded(name);
            expect(await answerCase({ reader }, request), name).toEqual(response);
          }
          for (const table of tables) {
            for (const write of [
              `INSERT INTO ${table} SELECT * FROM ${table}`,
              `UPDATE ${table} SET digest = digest`,
              `DELETE FROM ${table}`,
              `TRUNCATE ${table} CASCADE`,
            ]) {
              await expect(own.script(write), write).rejects.toThrow("permission denied");
            }
          }
          expect(await contents()).toBe(before);
        } finally {
          // The role can go once the database with its rights has.
          await own.drop();
          await db.script(`DROP ROLE ${role};`);
        }
      },
      TIMEOUT,
    );
  });
});
