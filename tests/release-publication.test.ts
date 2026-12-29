/**
 * Publishing, retrying and rolling back through `admitRelease`, on the stand-in catalog and, when
 * FAIRCARE_PARITY_PG names a disposable container, on Postgres.
 */
import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { inspect } from "node:util";
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from "vitest";
import {
  activateRelease,
  type CatalogClient,
  candidateReader,
  loadRelease,
} from "../src/server/release-candidate.js";
import { ReleaseUnavailableError, sha256Hex } from "../src/server/release-format.js";
import { answerCase } from "./parity/fixture.js";
import { admitRelease } from "./parity/pipeline.js";
import {
  derive,
  memoryCatalog,
  nextRelease,
  recorded,
  releaseRoot,
  UNAVAILABLE,
  DIGEST as V1,
} from "./release-candidate-fixture.js";
import { createTestDatabase, PG_CONTAINER, type TestDatabase } from "./release-candidate-pg.js";

const TIMEOUT = 60_000;
const worked = recorded("compare: worked example");
const MOVED = "changed meanwhile";
const REUSED = "used for another change";
const INVALID = "Invalid publication ID";

const isLoad = (sql: string) => sql.includes("INSERT INTO releases");
const isPublish = (sql: string) => sql.includes("INSERT INTO publications");

let scratch: string;
let root: string;
let V2: string;
let V3: string;
beforeAll(() => {
  ({ scratch, root } = releaseRoot());
  V2 = nextRelease(root, "synthetic-parity-v2");
  V3 = nextRelease(root, "synthetic-parity-v3");
});
/** A release that only one test damages. */
const disposable = () => nextRelease(root, `synthetic-parity-${randomUUID()}`);
const opened: TestDatabase[] = [];
afterAll(async () => {
  try {
    await Promise.all(opened.map((db) => db.drop()));
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}, TIMEOUT);

async function database() {
  const db = await createTestDatabase(String(PG_CONTAINER));
  opened.push(db);
  return db;
}

/** By publication ID, as their order means nothing. */
type Receipts = Record<string, { digest: string; replaced: string | null }>;
type Catalog = CatalogClient & {
  /** The whole pointer and every receipt. */
  published(): Promise<{ pointer: Record<string, unknown>[]; receipts: Receipts }>;
};
const standIn = async (): Promise<Catalog> => {
  const { query, state } = memoryCatalog();
  return {
    query,
    published: async () => ({
      pointer: state.active ? [{ digest: state.active, publication_id: state.publication }] : [],
      receipts: Object.fromEntries(state.publications),
    }),
  };
};
const receiptsOf = async (db: TestDatabase): Promise<Receipts> => {
  const { rows } = await db.query("SELECT publication_id, digest, replaced FROM publications");
  return Object.fromEntries(
    rows.map(({ publication_id, ...receipt }) => [publication_id, receipt]),
  );
};
const postgres = async (): Promise<Catalog> => {
  const db = await database();
  return {
    query: db.query,
    published: async () => ({
      pointer: (await db.query("SELECT digest, publication_id FROM active_release")).rows,
      receipts: await receiptsOf(db),
    }),
  };
};

/** Fails the first matching statement, before it is sent or after it is committed. */
function failing(client: CatalogClient, target: (sql: string) => boolean, committed: boolean) {
  const seen = { sent: 0 };
  const query: CatalogClient["query"] = async (sql, params) => {
    if (!target(sql) || ++seen.sent > 1) return client.query(sql, params);
    if (committed) await client.query(sql, params);
    throw new Error("canary: connection lost at postgres://");
  };
  return { query, seen };
}

function counting(client: CatalogClient) {
  const seen = { queries: 0 };
  const query: CatalogClient["query"] = (sql, params) => {
    seen.queries++;
    return client.query(sql, params);
  };
  return { query, seen };
}

/** The error is the one fixed kind that means "unknown, ask again" and carries no detail. */
async function expectUnknown(work: Promise<unknown>) {
  const error = await work.catch((e: unknown) => e);
  expect(error).toBeInstanceOf(ReleaseUnavailableError);
  expect(inspect(error)).not.toMatch(/canary|postgres:|INSERT/);
}

describe.each([
  { name: "stand-in catalog", open: standIn, skip: false },
  { name: "Postgres", open: postgres, skip: !PG_CONTAINER },
])("$name", ({ open, skip }) => {
  describe.skipIf(skip)("publication", () => {
    /** V1 is active. */
    async function active() {
      const catalog = await open();
      await admitRelease(catalog, root, V1, null);
      return catalog;
    }

    it.each([
      ["load", isLoad, true],
      ["load", isLoad, false],
      ["publication", isPublish, true],
      ["publication", isPublish, false],
    ] as const)(
      "admits once after losing the connection during %s (%#)",
      async (_, target, committed) => {
        const catalog = await active();
        const before = await catalog.published();
        const client = failing(catalog, target, committed);
        await expectUnknown(admitRelease(client, root, V2, V1));
        // Nothing resent it: the caller decides.
        expect(client.seen.sent).toBe(1);
        const landed = target === isPublish && committed;
        const after = {
          pointer: [{ digest: V2, publication_id: V2 }],
          receipts: { ...before.receipts, [V2]: { digest: V2, replaced: V1 } },
        };
        expect(await catalog.published()).toEqual(landed ? after : before);
        await admitRelease(client, root, V2, V1);
        expect(await catalog.published()).toEqual(after);
        // A committed publication is found by its receipt, not sent again.
        if (target === isPublish) expect(client.seen.sent).toBe(landed ? 1 : 2);
      },
      TIMEOUT,
    );

    it(
      "confirms a lost publication without undoing newer ones, even back on the same release",
      async () => {
        const catalog = await active();
        await expectUnknown(admitRelease(failing(catalog, isPublish, true), root, V2, V1));
        await admitRelease(catalog, root, V3, V2);
        const newer = await catalog.published();
        await admitRelease(catalog, root, V2, V1);
        expect(await catalog.published()).toEqual(newer);

        // Back to V1, which is what the first attempt replaced.
        await admitRelease(catalog, root, V1, V3, "rollback");
        const back = await catalog.published();
        await admitRelease(catalog, root, V2, V1);
        expect(await catalog.published()).toEqual(back);
        expect(back.pointer).toEqual([{ digest: V1, publication_id: "rollback" }]);
        expect(Object.keys(back.receipts)).toHaveLength(4);
      },
      TIMEOUT,
    );

    it(
      "confirms a lost publication after its files are gone, and publishes nothing without them",
      async () => {
        const catalog = await active();
        const [recorded, unrecorded] = [disposable(), disposable()];
        await expectUnknown(admitRelease(failing(catalog, isPublish, true), root, recorded, V1));
        // This one is loaded and expects what is active next, so only its files keep it out.
        const unsent = failing(catalog, isPublish, false);
        await expectUnknown(admitRelease(unsent, root, unrecorded, recorded));
        const publishable = await catalog.published();
        expect(publishable.pointer).toEqual([{ digest: recorded, publication_id: recorded }]);
        rmSync(join(root, unrecorded), { recursive: true });
        await expect(admitRelease(catalog, root, unrecorded, recorded)).rejects.toThrow("ENOENT");
        expect(await catalog.published()).toEqual(publishable);

        const counted = counting(catalog);
        // Receipt, load, readback, publish, receipt.
        await admitRelease(counted, root, V2, recorded);
        expect(counted.seen.queries).toBe(5);
        const newer = await catalog.published();
        rmSync(join(root, recorded), { recursive: true });
        // Only the receipt.
        await admitRelease(counted, root, recorded, V1);
        expect(counted.seen.queries).toBe(6);
        for (const [digest, expected] of [
          [recorded, V2],
          [unrecorded, V1],
        ] as const) {
          const work = admitRelease(catalog, root, digest, expected, recorded);
          await expect(work).rejects.toThrow(REUSED);
        }
        // The receipt does not make the lost files a rollback target.
        const rollback = admitRelease(catalog, root, recorded, V2, "rollback");
        await expect(rollback).rejects.toThrow("ENOENT");
        expect(await catalog.published()).toEqual(newer);
      },
      TIMEOUT,
    );

    it(
      "refuses an ID that Postgres would change or reject before sending anything",
      async () => {
        const catalog = await active();
        const before = await catalog.published();
        const counted = counting(catalog);
        for (const id of ["a\ud800", "\udc00a", "a\0b", "a\r\nb", "", "x".repeat(201)]) {
          for (const publish of [
            (...ids: [string, string]) => admitRelease(counted, root, V2, ...ids),
            (...ids: [string, string]) => activateRelease(counted, V2, ...ids),
          ]) {
            await expect(publish(V1, id), JSON.stringify(id)).rejects.toThrow(INVALID);
            await expect(publish(id, "change"), JSON.stringify(id)).rejects.toThrow(INVALID);
          }
        }
        expect(counted.seen.queries).toBe(0);
        expect(await catalog.published()).toEqual(before);

        // Anything else is stored as it is, both as a new ID and as the expected one.
        const awkward = `a'b''c\\n\\ "d" :x $1 \u00e9 e\u0301 \ufffd \\g ; --`;
        const longest = "\u{1f3e5}".repeat(200);
        await admitRelease(catalog, root, V2, V1, awkward);
        await admitRelease(catalog, root, V3, awkward, longest);
        const after = await catalog.published();
        expect(after).toEqual({
          pointer: [{ digest: V3, publication_id: longest }],
          receipts: {
            ...before.receipts,
            [awkward]: { digest: V2, replaced: V1 },
            [longest]: { digest: V3, replaced: awkward },
          },
        });
        await admitRelease(catalog, root, V2, V1, awkward);
        await admitRelease(catalog, root, V3, awkward, longest);
        expect(await catalog.published()).toEqual(after);
      },
      TIMEOUT,
    );

    it(
      "refuses an ID that is not a string, even one that reads the same as the active one",
      async () => {
        const catalog = await open();
        await admitRelease(catalog, root, V1, null, "1");
        const before = await catalog.published();
        const counted = counting(catalog);
        const text = { toString: () => "1" };
        for (const publish of [
          (...ids: unknown[]) => admitRelease(counted, root, V2, ...(ids as [string, string])),
          (...ids: unknown[]) => activateRelease(counted, V2, ...(ids as [string, string])),
        ]) {
          for (const id of [1, true, ["1"], text]) {
            await expect(publish("1", id), `ID ${id}`).rejects.toThrow(INVALID);
            await expect(publish(id, "2"), `expected ${id}`).rejects.toThrow(INVALID);
          }
          // Only the expected ID can be null, and only the new one can be left out.
          await expect(publish("1", null)).rejects.toThrow(INVALID);
          await expect(publish(undefined, "2")).rejects.toThrow(INVALID);
        }
        expect(counted.seen.queries).toBe(0);
        expect(await catalog.published()).toEqual(before);
        await admitRelease(catalog, root, V2, "1");
        expect((await catalog.published()).pointer).toEqual([{ digest: V2, publication_id: V2 }]);
      },
      TIMEOUT,
    );

    it(
      "refuses a writer that expects an earlier activation of the same release",
      async () => {
        const catalog = await active();
        await admitRelease(catalog, root, V2, V1);
        await admitRelease(catalog, root, V1, V2, "rollback");
        const before = await catalog.published();
        for (const stale of [null, V1, V2, "never-published"]) {
          await expect(admitRelease(catalog, root, V3, stale)).rejects.toThrow(MOVED);
        }
        expect(await catalog.published()).toEqual(before);
        // The loser stays loaded and can still be published over what it now expects.
        await admitRelease(catalog, root, V3, "rollback");
        expect((await catalog.published()).pointer).toEqual([{ digest: V3, publication_id: V3 }]);
      },
      TIMEOUT,
    );

    it(
      "refuses a publication ID that belongs to another change",
      async () => {
        const catalog = await active();
        await admitRelease(catalog, root, V2, V1, "change-2");
        const before = await catalog.published();
        for (const [digest, expected] of [
          [V3, V1], // Another release.
          [V3, "change-2"],
          [V2, null], // Another expectation.
          [V2, "change-2"],
        ] as const) {
          const work = admitRelease(catalog, root, digest, expected, "change-2");
          await expect(work).rejects.toThrow(REUSED);
        }
        expect(await catalog.published()).toEqual(before);
      },
      TIMEOUT,
    );

    it(
      "moves nothing when the receipt cannot be written",
      async () => {
        const catalog = await active();
        await admitRelease(catalog, root, V3, V1, "change-3");
        // Another writer takes the ID after this one looked it up, and becomes what it expects.
        const racing: CatalogClient = {
          async query(sql, params) {
            if (isPublish(sql)) await activateRelease(catalog, V1, "change-3", "taken");
            return catalog.query(sql, params);
          },
        };
        await expectUnknown(admitRelease(racing, root, V2, "taken", "taken"));
        const { pointer, receipts } = await catalog.published();
        expect(pointer).toEqual([{ digest: V1, publication_id: "taken" }]);
        expect(Object.keys(receipts)).toHaveLength(3);
        await expect(admitRelease(catalog, root, V2, "taken", "taken")).rejects.toThrow(REUSED);
      },
      TIMEOUT,
    );

    it(
      "refuses unusable releases and leaves the old one complete, with no receipt",
      async () => {
        const catalog = await active();
        const before = await catalog.published();
        const changed = derive(root, (manifest) => {
          manifest.snapshot.normalizer_version = randomUUID();
        });
        const damaged = disposable();
        const prices = join(root, damaged, "prices.ndjson");
        writeFileSync(prices, readFileSync(prices, "utf8").replace(",100000,", ",100001,"));
        const missing = disposable();
        rmSync(join(root, missing, "rights.ndjson"));
        // Intact, but packed under a policy this code does not apply.
        const staged = disposable();
        const manifest = readFileSync(join(root, staged, "manifest.json"), "utf8").replace(
          /"policy_version": "[^"]+"/,
          '"policy_version": "retired"',
        );
        writeFileSync(join(root, staged, "manifest.json"), manifest);
        const retired = sha256Hex(manifest);
        renameSync(join(root, staged), join(root, retired));

        for (const [digest, message] of [
          [changed, "The release catalog rejected"], // Other bytes under V1's snapshot ID.
          [damaged, "is damaged"],
          [missing, "Missing release files"],
          [retired, "Unsupported release manifest"],
          ["0".repeat(64), "ENOENT"],
        ] as const) {
          await expect(admitRelease(catalog, root, digest, V1)).rejects.toThrow(message);
          await expect(activateRelease(catalog, digest, V1)).rejects.toThrow("no such release");
        }
        expect(await catalog.published()).toEqual(before);
        const reader = candidateReader(catalog, root);
        expect(await answerCase({ reader }, worked.request)).toEqual(worked.response);
      },
      TIMEOUT,
    );

    it.each([
      ["missing", (dir: string) => rmSync(dir, { recursive: true })],
      [
        "damaged",
        (dir: string) => {
          const path = join(dir, "prices.ndjson");
          writeFileSync(path, readFileSync(path, "utf8").replace(",100000,", ",100001,"));
        },
      ],
    ])(
      "fails cold and warm readers on a %s release until it is rolled back",
      async (_, damage) => {
        const catalog = await active();
        const bad = disposable();
        const older = disposable();
        await admitRelease(catalog, root, older, V1);
        await admitRelease(catalog, root, bad, older);
        const warm = candidateReader(catalog, root);
        expect(await answerCase({ reader: warm }, worked.request)).toMatchObject({ status: 200 });
        const readers = () => [warm, candidateReader(catalog, root)];

        damage(join(root, bad));
        damage(join(root, older));
        const before = await catalog.published();
        // A rollback target must verify too.
        await expect(admitRelease(catalog, root, older, bad, "rollback")).rejects.toThrow();
        expect(await catalog.published()).toEqual(before);
        for (const reader of readers()) {
          expect(await answerCase({ reader }, worked.request)).toMatchObject(UNAVAILABLE);
        }

        // The rollback commits, but its acknowledgement is lost. Repeating it only confirms it.
        const client = failing(catalog, isPublish, true);
        await expectUnknown(admitRelease(client, root, V1, bad, "rollback"));
        const rolledBack = await catalog.published();
        expect(rolledBack.pointer).toEqual([{ digest: V1, publication_id: "rollback" }]);
        await admitRelease(client, root, V1, bad, "rollback");
        expect(client.seen.sent).toBe(1);
        expect(await catalog.published()).toEqual(rolledBack);
        for (const reader of readers()) {
          expect(await answerCase({ reader }, worked.request)).toEqual(worked.response);
        }
      },
      TIMEOUT,
    );
  });
});

describe.skipIf(!PG_CONTAINER)("Postgres publication under way", () => {
  /** Holds a publication between its receipt and its commit, for `seconds`. */
  const pause = (db: TestDatabase, seconds: number) =>
    db.script(`CREATE FUNCTION pause() RETURNS trigger LANGUAGE plpgsql AS
      $$ BEGIN PERFORM pg_sleep(${seconds}); RETURN NULL; END $$;
      CREATE TRIGGER pause AFTER INSERT ON publications FOR EACH ROW EXECUTE FUNCTION pause();`);
  /** The backend of a publication in the given state. */
  async function backend(db: TestDatabase, waiting: string) {
    for (const end = Date.now() + 20_000; Date.now() < end; ) {
      const pid = await db.script(`SELECT pid FROM pg_stat_activity
        WHERE datname = current_database() AND ${waiting} AND query LIKE 'WITH moved%' LIMIT 1`);
      if (pid.trim()) return pid.trim();
    }
    throw new Error("Timed out waiting for a publication");
  }
  const pointer = async (db: TestDatabase) =>
    (await db.query("SELECT digest, previous_digest, publication_id FROM active_release")).rows;

  it(
    "commits the pointer, the previous release and the receipt together or not at all",
    async () => {
      const db = await database();
      await admitRelease(db, root, V1, null);
      const before = [{ digest: V1, previous_digest: null, publication_id: V1 }];
      await pause(db, 30);
      const cut = admitRelease(db, root, V2, V1).catch((e: unknown) => e);
      const pid = await backend(db, "wait_event = 'PgSleep'");
      const receipts = { [V1]: { digest: V1, replaced: null } };
      expect(await pointer(db)).toEqual(before);
      expect(await receiptsOf(db)).toEqual(receipts);
      expect((await db.script(`SELECT pg_terminate_backend(${pid})`)).trim()).toBe("t");
      expect(await cut).toBeInstanceOf(ReleaseUnavailableError);
      expect(await pointer(db)).toEqual(before);
      expect(await receiptsOf(db)).toEqual(receipts);

      await db.script("DROP TRIGGER pause ON publications");
      await admitRelease(db, root, V2, V1);
      expect(await pointer(db)).toEqual([{ digest: V2, previous_digest: V1, publication_id: V2 }]);
      expect(await receiptsOf(db)).toEqual({ ...receipts, [V2]: { digest: V2, replaced: V1 } });
    },
    TIMEOUT,
  );

  it.concurrent.each([
    ["the same change", "the first release", null, false],
    ["the same change", "a later release", "V1", false],
    ["another change under the same ID", "a later release", "V1", true],
  ] as const)(
    "settles %s sent while %s is being published",
    async (_, __, from, conflicting) => {
      const db = await database();
      const expected = from && V1;
      if (expected) await admitRelease(db, root, V1, null);
      await pause(db, 2);
      const first = admitRelease(db, root, V2, expected, "change");
      await backend(db, "wait_event = 'PgSleep'");
      const second = admitRelease(db, root, conflicting ? V3 : V2, expected, "change");
      const settled = Promise.allSettled([first, second]);
      // The second found no receipt and is now at the pointer.
      await backend(db, "wait_event_type = 'Lock'");
      const [one, two] = await settled;
      expect(one.status).toBe("fulfilled");
      if (conflicting)
        expect(two).toMatchObject({
          reason: new Error("The publication ID was used for another change"),
        });
      else expect(two.status).toBe("fulfilled");
      expect(await pointer(db)).toEqual([
        { digest: V2, previous_digest: expected, publication_id: "change" },
      ]);
      expect((await receiptsOf(db)).change).toEqual({ digest: V2, replaced: expected });
    },
    TIMEOUT,
  );

  // Without that column, an unqualified `digest` would mean the release's, and match every row.
  it.each([
    ["the first release", "blocks", null],
    ["the first release", "codes", null],
    ["a later release", "blocks", V1],
    ["a later release", "codes", V1],
  ] as const)(
    "refuses %s when its %s become another release's and lose their digest column",
    async (_, kind, expected) => {
      const db = await database();
      onTestFinished(() => db.drop());
      if (expected) await admitRelease(db, root, V1, null);
      else await loadRelease(db, root, V1);
      const before = { pointer: await pointer(db), receipts: await receiptsOf(db) };
      const damaging: CatalogClient = {
        async query(sql, params) {
          if (isPublish(sql))
            await db.script(`DELETE FROM ${kind} WHERE digest = '${V2}';
              ALTER TABLE ${kind} DROP COLUMN digest`);
          return db.query(sql, params);
        },
      };
      const work = admitRelease(damaging, root, V2, expected);
      await work.catch(() => {});
      expect.soft(await pointer(db)).toEqual(before.pointer);
      expect.soft(await receiptsOf(db)).toEqual(before.receipts);
      await expectUnknown(work);
      // Every row left is V1's, and identical to the one V2 lost.
      const left = await db.query(`SELECT to_jsonb(t) AS row FROM ${kind} t`);
      const packed = readFileSync(join(root, V2, `${kind}.ndjson`), "utf8")
        .trimEnd()
        .split("\n");
      expect(left.rows).toHaveLength(packed.length);
      expect(left.rows).toEqual(
        expect.arrayContaining(packed.map((row) => ({ row: JSON.parse(row) }))),
      );
    },
    TIMEOUT,
  );
});
