/** The candidate reader on a real, disposable Postgres. Skipped unless FAIRCARE_PARITY_PG names it. */
import { AsyncLocalStorage } from "node:async_hooks";
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  activateRelease,
  type CatalogClient,
  candidateReader,
  loadRelease,
} from "../src/server/release-candidate.js";
import { ReleaseUnavailableError } from "../src/server/release-format.js";
import type { ReleaseReader } from "../src/server/release-reader.js";
import { answerCase, RELEASES_DIR } from "./parity/fixture.js";
import {
  CORPUS,
  DIGEST,
  nextRelease,
  recorded,
  releaseRoot,
  UNAVAILABLE,
} from "./release-candidate-fixture.js";
import { createTestDatabase, PG_CONTAINER, type TestDatabase } from "./release-candidate-pg.js";

const TIMEOUT = 60_000;
const worked = recorded("compare: worked example").request;
const compareCode = (billing_code: string) => ({
  name: billing_code,
  path: worked.path.replace("billing_code=00100", `billing_code=${billing_code}`),
});

describe.skipIf(!PG_CONTAINER)("Postgres", () => {
  // Hooks don't run when the suite is skipped, so nothing is created before them.
  let scratch: string;
  let root: string;
  let V2: string;
  let V3: string;
  beforeAll(() => {
    ({ scratch, root } = releaseRoot());
    V2 = nextRelease(root, "synthetic-parity-v2");
    V3 = nextRelease(root, "synthetic-parity-v3");
  });
  const opened: TestDatabase[] = [];
  async function database() {
    const db = await createTestDatabase(String(PG_CONTAINER));
    opened.push(db);
    return db;
  }
  async function activeDatabase() {
    const db = await database();
    await loadRelease(db, root, DIGEST);
    await activateRelease(db, DIGEST, null);
    return db;
  }
  const pointer = async (db: TestDatabase) =>
    (await db.query("SELECT digest, previous_digest FROM active_release")).rows;
  const stored = async (db: TestDatabase, digest: string) => {
    const [counts] = (
      await db.query(
        `SELECT (SELECT count(*) FROM releases WHERE digest = $1) AS releases,
          (SELECT count(*) FROM blocks WHERE digest = $1) AS blocks,
          (SELECT count(*) FROM codes WHERE digest = $1) AS codes`,
        [digest],
      )
    ).rows;
    return counts;
  };
  /** Polls until `sql` returns a value, to act while another connection is mid-statement. */
  async function waitFor(db: TestDatabase, sql: string) {
    for (const end = Date.now() + 20_000; Date.now() < end; ) {
      const found = (await db.script(sql)).trim();
      if (found) return found;
    }
    throw new Error("Timed out waiting for another connection");
  }

  afterAll(async () => {
    try {
      await Promise.all(opened.map((db) => db.drop()));
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }, TIMEOUT);

  it("passes awkward values through the test client unchanged", async () => {
    const db = await database();
    const value = `a'b''c\\n\\\\ "d" :x $1 \n\t{"k":"\\u00e9 é \u{1f3e5}"} \\g ;`;
    expect((await db.query("SELECT $1::text AS value", [value])).rows).toEqual([{ value }]);
  });

  describe("isolation", () => {
    let alone: ReturnType<typeof releaseRoot>;
    const request = new AsyncLocalStorage<{ queries: number }>();
    let db: TestDatabase;
    let reader: ReleaseReader;
    beforeAll(async () => {
      alone = releaseRoot();
      db = await database();
      reader = candidateReader(
        {
          query: (sql, params) => {
            const current = request.getStore();
            if (current) current.queries++;
            return db.query(sql, params);
          },
        },
        alone.root,
      );
      await loadRelease(db, alone.root, DIGEST);
      await activateRelease(db, DIGEST, null);
      // From here on the catalog can come only from Postgres.
      for (const name of ["blocks.ndjson", "codes.ndjson", "manifest.json"]) {
        rmSync(join(alone.root, DIGEST, name));
      }
    }, TIMEOUT);
    afterAll(() => rmSync(alone.scratch, { recursive: true, force: true }));

    it.concurrent.each(CORPUS.map((c) => [c.request.name, c] as const))(
      "%s",
      async (_, recordedCase) => {
        const counted = { queries: 0 };
        const { response } = recordedCase;
        const actual = await request.run(counted, () =>
          answerCase({ reader }, recordedCase.request),
        );
        expect(JSON.stringify(actual)).toBe(JSON.stringify(response));
        expect(counted.queries).toBe(response.status === 400 ? 0 : 1);
      },
      TIMEOUT,
    );

    it("answers 503 once a price block is damaged", async () => {
      const path = join(alone.root, DIGEST, "prices.ndjson");
      const intact = readFileSync(path, "utf8");
      writeFileSync(path, intact.replace(",100000,", ",100001,"));
      expect(await answerCase({ reader }, worked)).toMatchObject(UNAVAILABLE);
      writeFileSync(path, intact);
      expect(await answerCase({ reader }, worked)).toMatchObject({ status: 200 });
    });
  });

  describe("catalog corruption", () => {
    const CODE = "code_type = 'CPT' AND billing_code = '00100'";
    it.concurrent.each([
      ["a deleted code", `DELETE FROM codes WHERE ${CODE}`],
      ["a deleted price block", "DELETE FROM blocks WHERE block_id = 3"],
      ["an unrelated deleted block", "DELETE FROM blocks WHERE kind = 'rights' AND block_id = 14"],
      ["an edited rate count", `UPDATE codes SET rate_count = rate_count + 1 WHERE ${CODE}`],
      ["a dropped block reference", `UPDATE codes SET price_blocks = '{}' WHERE ${CODE}`],
      [
        "an added code",
        `INSERT INTO codes SELECT digest, 'CPT', '99999', 0, '{}', '{}', '{}' FROM releases`,
      ],
      ["an edited block hash", "UPDATE blocks SET sha256 = repeat('0', 64) WHERE block_id = 3"],
      ["a block over the limit", "UPDATE blocks SET byte_length = 2000000000 WHERE block_id = 3"],
      ["an edited manifest", "UPDATE releases SET manifest = manifest || ' '"],
      ["a renamed snapshot", "UPDATE releases SET snapshot_id = 'synthetic-parity-v0'"],
      ["a deleted pointer", "DELETE FROM active_release"],
      ["a missing table", "DROP TABLE codes"],
    ])(
      "answers 503 for known and unknown codes after %s",
      async (_, fault) => {
        const db = await activeDatabase();
        const reader = candidateReader(db, root);
        const absent = await answerCase({ reader }, compareCode("99999"));
        expect(absent).toEqual(recorded("compare: unknown code").response);
        expect(absent).toMatchObject({
          status: 200,
          body: { price_cohort_n: 0, excluded_counts: [] },
        });
        await db.script(fault);
        for (const code of ["00100", "99999"]) {
          expect(await answerCase({ reader }, compareCode(code)), code).toMatchObject(UNAVAILABLE);
        }
        // The same damage can never be activated, so it is not a rollback target either.
        if (!fault.includes("active_release")) {
          await expect(activateRelease(db, DIGEST, DIGEST, "again")).rejects.toBeInstanceOf(
            ReleaseUnavailableError,
          );
        }
      },
      TIMEOUT,
    );

    it(
      "answers 503 when the database is unreachable",
      async () => {
        const db = await activeDatabase();
        await db.drop();
        opened.splice(opened.indexOf(db), 1);
        const reader = candidateReader(db, root);
        expect(await answerCase({ reader }, worked)).toMatchObject(UNAVAILABLE);
      },
      TIMEOUT,
    );
  });

  describe("loading", () => {
    const [lastCode = ""] = readFileSync(join(RELEASES_DIR, DIGEST, "codes.ndjson"), "utf8")
      .trimEnd()
      .split("\n")
      .slice(-1);
    const { code_type, billing_code } = JSON.parse(lastCode);
    const isLast = `code_type = '${code_type}' AND billing_code = '${billing_code}'`;
    const NOTHING = { releases: 0, blocks: 0, codes: 0 };

    it(
      "stores every row once, and loading the digest again changes nothing",
      async () => {
        const db = await database();
        await loadRelease(db, root, DIGEST);
        const rows = () =>
          db.script("TABLE releases; TABLE blocks; TABLE codes; TABLE active_release");
        const before = await rows();
        expect(await stored(db, DIGEST)).toEqual({ releases: 1, blocks: 26, codes: 120 });
        await loadRelease(db, root, DIGEST);
        expect(await rows()).toBe(before);
      },
      TIMEOUT,
    );

    it(
      "leaves nothing when its last row fails",
      async () => {
        const db = await database();
        await db.script(`ALTER TABLE codes ADD CONSTRAINT fault CHECK (NOT (${isLast}))`);
        await expect(loadRelease(db, root, DIGEST)).rejects.toBeInstanceOf(ReleaseUnavailableError);
        expect(await stored(db, DIGEST)).toEqual(NOTHING);
        await db.script("ALTER TABLE codes DROP CONSTRAINT fault");
        await loadRelease(db, root, DIGEST);
        expect(await stored(db, DIGEST)).toEqual({ releases: 1, blocks: 26, codes: 120 });
      },
      TIMEOUT,
    );

    it(
      "leaves nothing when its backend is terminated mid-statement",
      async () => {
        const db = await database();
        await db.script(`CREATE FUNCTION pause() RETURNS trigger LANGUAGE plpgsql AS
        $$ BEGIN PERFORM pg_sleep(30); RETURN NEW; END $$;
        CREATE TRIGGER pause BEFORE INSERT ON codes FOR EACH ROW
        WHEN (NEW.code_type = '${code_type}' AND NEW.billing_code = '${billing_code}')
        EXECUTE FUNCTION pause();`);
        const load = loadRelease(db, root, DIGEST).catch((e: unknown) => e);
        const pid = await waitFor(
          db,
          `SELECT pid FROM pg_stat_activity WHERE datname = current_database()
          AND wait_event = 'PgSleep' AND query LIKE 'WITH new_release%'`,
        );
        expect((await db.script(`SELECT pg_terminate_backend(${pid})`)).trim()).toBe("t");
        expect(await load).toBeInstanceOf(ReleaseUnavailableError);
        expect(await stored(db, DIGEST)).toEqual(NOTHING);
      },
      TIMEOUT,
    );
  });

  describe("activation", () => {
    it(
      "refuses a release that is not loaded and a pointer that has moved",
      async () => {
        const db = await activeDatabase();
        const before = [{ digest: DIGEST, previous_digest: null }];
        await expect(activateRelease(db, V2, DIGEST)).rejects.toBeInstanceOf(
          ReleaseUnavailableError,
        );
        await loadRelease(db, root, V2);
        await expect(activateRelease(db, V2, null)).rejects.toThrow("changed meanwhile");
        await expect(activateRelease(db, V2, V3)).rejects.toThrow("changed meanwhile");
        expect(await pointer(db)).toEqual(before);
      },
      TIMEOUT,
    );

    it(
      "moves forward and rolls back, and requests follow the pointer",
      async () => {
        const db = await activeDatabase();
        await loadRelease(db, root, V2);
        const reader = candidateReader(db, root);
        await activateRelease(db, V2, DIGEST);
        expect(await pointer(db)).toEqual([{ digest: V2, previous_digest: DIGEST }]);
        const moved = await answerCase({ reader }, worked);
        expect(moved).toMatchObject({ status: 200, body: { snapshot_id: "synthetic-parity-v2" } });
        await activateRelease(db, DIGEST, V2, "rollback");
        expect(await pointer(db)).toEqual([{ digest: DIGEST, previous_digest: V2 }]);
        expect(await answerCase({ reader }, worked)).toEqual(recorded(worked.name).response);
      },
      TIMEOUT,
    );

    it.each([
      ["no active release", null],
      ["the same active release", DIGEST],
    ])(
      "lets exactly one of two simultaneous activations win from %s",
      async (_, expected) => {
        const db = await database();
        for (const digest of [DIGEST, V2, V3]) await loadRelease(db, root, digest);
        if (expected) await activateRelease(db, expected, null);
        // The winner holds its row lock long enough for the other statement to reach it.
        await db.script(`CREATE FUNCTION pause() RETURNS trigger LANGUAGE plpgsql AS
        $$ BEGIN PERFORM pg_sleep(2); RETURN NULL; END $$;
        CREATE TRIGGER pause AFTER INSERT OR UPDATE ON active_release FOR EACH ROW
        EXECUTE FUNCTION pause();`);
        // Both have verified their rows before either one moves the pointer.
        let arrived = 0;
        let open = () => {};
        const gate = new Promise<void>((resolve) => {
          open = resolve;
        });
        const together: CatalogClient = {
          async query(sql, params) {
            if (sql.includes("active_release")) {
              if (++arrived === 2) open();
              await gate;
            }
            return db.query(sql, params);
          },
        };
        const racing = Promise.allSettled(
          [V2, V3].map((d) => activateRelease(together, d, expected)),
        );
        await waitFor(
          db,
          `SELECT pid FROM pg_stat_activity WHERE datname = current_database()
          AND wait_event_type = 'Lock' AND query LIKE '%active_release%'`,
        );
        const results = await racing;
        expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
        const lost = results.find((r) => r.status === "rejected");
        expect(lost?.reason).toMatchObject({
          message: "The release is already active, or the pointer or its rows changed meanwhile",
        });
        const winner = results[0]?.status === "fulfilled" ? V2 : V3;
        expect(await pointer(db)).toEqual([{ digest: winner, previous_digest: expected }]);
      },
      TIMEOUT,
    );

    it(
      "keeps the release to roll back to when the active one is activated again",
      async () => {
        const db = await activeDatabase();
        await loadRelease(db, root, V2);
        await activateRelease(db, V2, DIGEST);
        await expect(activateRelease(db, V2, V2, "again")).rejects.toThrow("already active");
        expect(await pointer(db)).toEqual([{ digest: V2, previous_digest: DIGEST }]);
        await activateRelease(db, DIGEST, V2, "rollback");
        expect(await pointer(db)).toEqual([{ digest: DIGEST, previous_digest: V2 }]);
      },
      TIMEOUT,
    );

    const CHANGES = [
      "DELETE FROM codes WHERE digest = $D AND billing_code = '00100'",
      "UPDATE codes SET rate_count = rate_count + 1 WHERE digest = $D AND billing_code = '00100'",
      "INSERT INTO codes VALUES ($D, 'CPT', '99999', 0, '{}', '{}', '{}')",
      "DELETE FROM blocks WHERE digest = $D AND block_id = 3",
      "UPDATE releases SET manifest = manifest || ' ' WHERE digest = $D",
    ];
    it.concurrent.each(
      CHANGES.flatMap((sql) => [null, DIGEST].map((from) => [sql, from] as const)),
    )(
      "never activates rows changed after they were verified: %s from %s",
      async (change, expected) => {
        const db = expected ? await activeDatabase() : await database();
        await loadRelease(db, root, V2);
        const before = await pointer(db);
        const interrupted: CatalogClient = {
          async query(sql, params) {
            if (sql.includes("active_release")) await db.script(change.replace("$D", `'${V2}'`));
            return db.query(sql, params);
          },
        };
        await expect(activateRelease(interrupted, V2, expected)).rejects.toThrow(
          "changed meanwhile",
        );
        expect(await pointer(db)).toEqual(before);
      },
      TIMEOUT,
    );

    it.concurrent.each([null, DIGEST])(
      "waits for an open transaction that is deleting a verified row, from %s",
      async (expected) => {
        const db = expected ? await activeDatabase() : await database();
        await loadRelease(db, root, V2);
        const before = await pointer(db);
        const deleting = db.script(`BEGIN;
          DELETE FROM codes WHERE digest = '${V2}' AND billing_code = '00100';
          SELECT pg_sleep(3);
          COMMIT;`);
        await waitFor(
          db,
          `SELECT pid FROM pg_stat_activity WHERE datname = current_database()
          AND wait_event = 'PgSleep'`,
        );
        // The deletion is not committed, so the rows still verify.
        const activating = activateRelease(db, V2, expected).catch((e: unknown) => e);
        await waitFor(
          db,
          `SELECT pid FROM pg_stat_activity WHERE datname = current_database()
          AND wait_event_type = 'Lock' AND query LIKE '%active_release%'`,
        );
        await deleting;
        expect(await activating).toMatchObject({
          message: "The release is already active, or the pointer or its rows changed meanwhile",
        });
        expect(await pointer(db)).toEqual(before);
      },
      TIMEOUT,
    );

    it(
      "finishes a request on the generation it resolved",
      async () => {
        const db = await activeDatabase();
        await loadRelease(db, root, V2);
        let queries = 0;
        const moving: CatalogClient = {
          async query(sql, params) {
            const found = await db.query(sql, params);
            if (++queries === 1) await activateRelease(db, V2, DIGEST);
            return found;
          },
        };
        const brief = recorded("brief: insured");
        const reader = candidateReader(moving, root);
        expect(await answerCase({ reader }, brief.request)).toEqual(brief.response);
        expect(queries).toBe(1);
        expect(await pointer(db)).toEqual([{ digest: V2, previous_digest: DIGEST }]);
        expect(await answerCase({ reader }, brief.request)).toMatchObject({ status: 409 });
      },
      TIMEOUT,
    );

    it(
      "answers 503 when the active release's files are gone, though the previous ones remain",
      async () => {
        const db = await activeDatabase();
        const gone = nextRelease(root, "synthetic-parity-gone");
        await loadRelease(db, root, gone);
        await activateRelease(db, gone, DIGEST);
        rmSync(join(root, gone), { recursive: true });
        expect(readdirSync(root)).toContain(DIGEST);
        const reader = candidateReader(db, root);
        expect(await answerCase({ reader }, worked)).toMatchObject(UNAVAILABLE);
      },
      TIMEOUT,
    );
  });
});
