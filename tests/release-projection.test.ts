/** What the candidate reader fetches from a real Postgres that holds two releases. */
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { activateRelease, candidateReader, loadRelease } from "../src/server/release-candidate.js";
import { ReleaseUnavailableError } from "../src/server/release-format.js";
import { DIGEST, nextRelease, releaseRoot } from "./release-candidate-fixture.js";
import { createTestDatabase, PG_CONTAINER, type TestDatabase } from "./release-candidate-pg.js";

describe.skipIf(!PG_CONTAINER)("the catalog read", () => {
  let scratch: string;
  let root: string;
  let other: string;
  let db: TestDatabase;
  const opened: TestDatabase[] = [];
  const packed = (kind: string) =>
    readFileSync(join(root, DIGEST, `${kind}.ndjson`), "utf8")
      .trimEnd()
      .split("\n");
  beforeAll(() => {
    ({ scratch, root } = releaseRoot());
    other = nextRelease(root, "synthetic-parity-v2");
  });
  afterAll(async () => {
    try {
      await Promise.all(opened.map((database) => database.drop()));
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }, 60_000);
  beforeEach(async () => {
    db = await createTestDatabase(String(PG_CONTAINER));
    opened.push(db); // First, so a failed setup is dropped too.
    await loadRelease(db, root, DIGEST);
    await loadRelease(db, root, other);
    await activateRelease(db, DIGEST, null);
  }, 60_000);

  it("fetches the active release's rows exactly as packed, and its digest once", async () => {
    const fetched: Record<string, unknown>[] = [];
    const recording = {
      async query(sql: string, params?: unknown[]) {
        const found = await db.query(sql, params);
        fetched.push(...found.rows);
        return found;
      },
    };
    await candidateReader(recording, root)();
    expect(fetched).toHaveLength(1);
    const [{ blocks, codes } = {}] = fetched;
    for (const [kind, found] of Object.entries({ blocks, codes })) {
      const rows = (found as unknown[]).map((row) => JSON.stringify(row));
      expect.soft(rows.sort(), kind).toEqual(packed(kind).sort());
    }
    // A digest on every row was over a third of a large catalog's bytes.
    expect(JSON.stringify(fetched).split(DIGEST)).toHaveLength(2);
  }, 60_000);

  const FIRST = "(code_type, billing_code) = (SELECT code_type, billing_code FROM codes LIMIT 1)";
  it.each([
    ["a missing row", () => `DELETE FROM codes WHERE digest = '${DIGEST}' AND ${FIRST}`],
    [
      "an edited row",
      () => `UPDATE codes SET rights_blocks = '{}' WHERE digest = '${DIGEST}' AND ${FIRST}`,
    ],
    [
      "a row that belongs to the other release",
      () => `DELETE FROM codes WHERE digest = '${other}' AND ${FIRST};
        UPDATE codes SET digest = '${other}' WHERE digest = '${DIGEST}' AND ${FIRST}`,
    ],
    [
      "an extra row from the other release",
      () => `UPDATE blocks SET digest = '${DIGEST}', block_id = 9999
        WHERE digest = '${other}' AND block_id = 0`,
    ],
  ])(
    "refuses %s",
    async (_, fault) => {
      const read = candidateReader(db, root);
      await read();
      await db.script(fault());
      await expect(read()).rejects.toBeInstanceOf(ReleaseUnavailableError);
    },
    60_000,
  );

  // Without that column, an unqualified `digest` would mean the parent's, and match every row.
  it.each(["blocks", "codes"])(
    "never reads the other release's %s once their digest column is gone",
    async (kind) => {
      const read = candidateReader(db, root);
      await read();
      await db.script(`DELETE FROM ${kind} WHERE digest = '${DIGEST}';
      ALTER TABLE ${kind} RENAME COLUMN digest TO generation`);
      // Every row left is the other release's, and identical to one that was removed.
      const left = await db.query(
        `SELECT generation, to_jsonb(t) - 'generation' AS row FROM ${kind} t`,
      );
      const expected = packed(kind).map((row) => ({ generation: other, row: JSON.parse(row) }));
      expect(left.rows).toHaveLength(expected.length);
      expect(left.rows).toEqual(expect.arrayContaining(expected));
      await expect(read()).rejects.toBeInstanceOf(ReleaseUnavailableError);
    },
    60_000,
  );
});
