/**
 * Publishing, retrying and rolling back when connections are lost, IDs are unusable or releases
 * are damaged. Runs on a stand-in catalog, and on Postgres when FAIRCARE_PARITY_PG names a
 * disposable container.
 */
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { activateNative, admitNative, loadNative } from "../src/cli/native-release.js";
import { loadManifest } from "../src/server/manifest.js";
import { nativeReader } from "../src/server/native-reader.js";
import type { CatalogClient } from "../src/server/release-files.js";
import { ReleaseUnavailableError, sha256Hex } from "../src/server/release-format.js";
import { memoryCatalog, postgresCatalog, type TestCatalog } from "./native-catalog.js";
import { deriveNative, packSmall } from "./native-fixture.js";
import { answerCase, SNAPSHOT_DIR } from "./parity/fixture.js";
import { PG_CONTAINER } from "./postgres.js";
import { recorded, UNAVAILABLE } from "./recorded.js";

const TIMEOUT = 60_000;
const worked = recorded("compare: worked example");
const MOVED = "the pointer moved";
const REUSED = "used for another change";
const INVALID = "Invalid publication ID";
const isLoad = (sql: string) => sql.includes("INSERT INTO native_releases");
const isPublish = (sql: string) => sql.includes("INSERT INTO native_publications");

let root: string;
let V1: string;
let V2: string;
let V3: string;
/** The same data under another snapshot ID. */
const next = (snapshot_id = `synthetic-parity-${randomUUID()}`) =>
  deriveNative(root, V1, (_, manifest) => {
    manifest.snapshot.snapshot_id = snapshot_id;
  });
beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "faircare-native-publication-"));
  V1 = await packSmall(loadManifest(SNAPSHOT_DIR), root);
  V2 = next("synthetic-parity-v2");
  V3 = next("synthetic-parity-v3");
}, TIMEOUT);
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** Every byte of the prices wrong, at the same size. */
function damage(digest: string) {
  const path = join(root, digest, "prices.ndjson");
  writeFileSync(path, Buffer.from(readFileSync(path).map((byte) => byte ^ 1)));
}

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
  { name: "stand-in catalog", open: async () => memoryCatalog(), skip: false },
  { name: "Postgres", open: () => postgresCatalog(String(PG_CONTAINER)), skip: !PG_CONTAINER },
])("$name", ({ open, skip }) => {
  describe.skipIf(skip)("publication", () => {
    const opened: TestCatalog[] = [];
    afterAll(async () => void (await Promise.all(opened.map((c) => c.close()))), TIMEOUT);
    /** V1 is active. */
    async function active(publication = V1) {
      const catalog = await open();
      opened.push(catalog);
      await admitNative(catalog, root, V1, null, publication);
      return catalog;
    }

    it.each([
      ["before", false],
      ["after", true],
    ])(
      "admits once after losing the connection %s a load is committed",
      async (_, committed) => {
        const catalog = await active();
        const before = await catalog.published();
        const client = failing(catalog, isLoad, committed);
        await expectUnknown(admitNative(client, root, V2, V1));
        // Nothing resent it: the caller decides.
        expect(client.seen.sent).toBe(1);
        expect(await catalog.published()).toEqual(before);
        await admitNative(client, root, V2, V1);
        expect(await catalog.published()).toEqual({
          active: V2,
          receipts: { ...before.receipts, [V2]: { digest: V2, replaced: V1 } },
        });
      },
      TIMEOUT,
    );

    it(
      "confirms a lost publication without undoing newer ones, even back on the same release",
      async () => {
        const catalog = await active();
        await expectUnknown(admitNative(failing(catalog, isPublish, true), root, V2, V1));
        await admitNative(catalog, root, V3, V2);
        const newer = await catalog.published();
        await admitNative(catalog, root, V2, V1);
        expect(await catalog.published()).toEqual(newer);

        // Back to V1, which is what the first attempt replaced.
        await admitNative(catalog, root, V1, V3, "rollback");
        const back = await catalog.published();
        await admitNative(catalog, root, V2, V1);
        expect(await catalog.published()).toEqual(back);
        expect(back.active).toBe("rollback");
        expect(Object.keys(back.receipts)).toHaveLength(4);
      },
      TIMEOUT,
    );

    it(
      "confirms a lost publication after its files are gone, and publishes nothing without them",
      async () => {
        const catalog = await active();
        const [recorded, unrecorded] = [next(), next()];
        await expectUnknown(admitNative(failing(catalog, isPublish, true), root, recorded, V1));
        // This one is loaded and expects what is active next, so only its files keep it out.
        const unsent = failing(catalog, isPublish, false);
        await expectUnknown(admitNative(unsent, root, unrecorded, recorded));
        const publishable = await catalog.published();
        expect(publishable.active).toBe(recorded);
        rmSync(join(root, unrecorded), { recursive: true });
        await expect(admitNative(catalog, root, unrecorded, recorded)).rejects.toThrow("ENOENT");
        expect(await catalog.published()).toEqual(publishable);

        const counted = counting(catalog);
        // Receipt, load, readback, publish, receipt.
        await admitNative(counted, root, V2, recorded);
        expect(counted.seen.queries).toBe(5);
        const newer = await catalog.published();
        rmSync(join(root, recorded), { recursive: true });
        // Only the receipt.
        await admitNative(counted, root, recorded, V1);
        expect(counted.seen.queries).toBe(6);
        // The receipt does not make the lost files a rollback target.
        const rollback = admitNative(catalog, root, recorded, V2, "rollback");
        await expect(rollback).rejects.toThrow("ENOENT");
        expect(await catalog.published()).toEqual(newer);
      },
      TIMEOUT,
    );

    it(
      "refuses an ID that Postgres would change or reject before sending anything",
      async () => {
        const catalog = await active("1");
        const before = await catalog.published();
        const counted = counting(catalog);
        const unusable = [
          ...["a\ud800", "\udc00a", "a\0b", "a\r\nb", "", "x".repeat(201)],
          // Not text, though each reads the same as the active ID.
          ...[1, true, ["1"], { toString: () => "1" }],
        ];
        for (const publish of [
          (...ids: unknown[]) => admitNative(counted, root, V2, ...(ids as [string, string])),
          (...ids: unknown[]) => activateNative(counted, V2, ...(ids as [string, string])),
        ]) {
          for (const id of unusable) {
            await expect(publish("1", id), inspect(id)).rejects.toThrow(INVALID);
            await expect(publish(id, "2"), inspect(id)).rejects.toThrow(INVALID);
          }
          // Only the expected ID can be null, and only the new one can be left out.
          await expect(publish("1", null)).rejects.toThrow(INVALID);
          await expect(publish(undefined, "2")).rejects.toThrow(INVALID);
        }
        expect(counted.seen.queries).toBe(0);
        expect(await catalog.published()).toEqual(before);

        // Anything else is stored as it is, both as a new ID and as the expected one.
        const awkward = `a'b''c\\n\\ "d" :x $1 \u00e9 e\u0301 \ufffd \\g ; --`;
        const longest = "\u{1f3e5}".repeat(200);
        await admitNative(catalog, root, V2, "1", awkward);
        await admitNative(catalog, root, V3, awkward, longest);
        const after = await catalog.published();
        expect(after).toEqual({
          active: longest,
          receipts: {
            ...before.receipts,
            [awkward]: { digest: V2, replaced: "1" },
            [longest]: { digest: V3, replaced: awkward },
          },
        });
        await admitNative(catalog, root, V2, "1", awkward);
        await admitNative(catalog, root, V3, awkward, longest);
        expect(await catalog.published()).toEqual(after);
      },
      TIMEOUT,
    );

    it(
      "refuses a writer that expects an earlier activation of the same release",
      async () => {
        const catalog = await active();
        await admitNative(catalog, root, V2, V1);
        await admitNative(catalog, root, V1, V2, "rollback");
        const before = await catalog.published();
        for (const stale of [null, V1, V2, "never-published"]) {
          await expect(admitNative(catalog, root, V3, stale)).rejects.toThrow(MOVED);
        }
        expect(await catalog.published()).toEqual(before);
        // The loser stays loaded and can still be published over what it now expects.
        await admitNative(catalog, root, V3, "rollback");
        expect((await catalog.published()).active).toBe(V3);
      },
      TIMEOUT,
    );

    it(
      "keeps the release to go back to, however often the active one is repaired",
      async () => {
        const catalog = await active();
        await admitNative(catalog, root, V2, V1);
        let expected = V2;
        for (const repair of ["repair-1", "repair-2"]) {
          await catalog.misdirectPointer(V1);
          await admitNative(catalog, root, V2, expected, repair);
          expect(await catalog.pointer()).toEqual([{ digest: V2, previous_digest: V1 }]);
          expected = repair;
        }
        await admitNative(catalog, root, V1, expected, "rollback");
        expect(await catalog.pointer()).toEqual([{ digest: V1, previous_digest: V2 }]);
      },
      TIMEOUT,
    );

    it(
      "names no release to go back to after repairing the only one published",
      async () => {
        const catalog = await active();
        await loadNative(catalog, root, V2);
        await catalog.misdirectPointer(V2);
        await admitNative(catalog, root, V1, V1, "repair");
        expect(await catalog.pointer()).toEqual([{ digest: V1, previous_digest: null }]);
      },
      TIMEOUT,
    );

    it(
      "refuses a publication ID that belongs to another change",
      async () => {
        const catalog = await active();
        await admitNative(catalog, root, V2, V1, "change-2");
        const before = await catalog.published();
        for (const [digest, expected] of [
          [V3, V1], // Another release.
          [V3, "change-2"],
          [V2, null], // Another expectation.
          [V2, "change-2"],
        ] as const) {
          const work = admitNative(catalog, root, digest, expected, "change-2");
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
        await admitNative(catalog, root, V3, V1, "change-3");
        // Another writer takes the ID after this one looked it up, and becomes what it expects.
        const racing: CatalogClient = {
          async query(sql, params) {
            if (isPublish(sql)) await activateNative(catalog, V1, "change-3", "taken");
            return catalog.query(sql, params);
          },
        };
        await expectUnknown(admitNative(racing, root, V2, "taken", "taken"));
        const { active: pointer, receipts } = await catalog.published();
        expect([pointer, receipts.taken]).toEqual(["taken", { digest: V1, replaced: "change-3" }]);
        expect(Object.keys(receipts)).toHaveLength(3);
        expect(await catalog.pointer()).toMatchObject([{ digest: V1 }]);
        await expect(admitNative(catalog, root, V2, "taken", "taken")).rejects.toThrow(REUSED);
      },
      TIMEOUT,
    );

    it(
      "refuses unusable releases and leaves the old one complete, with no receipt",
      async () => {
        const catalog = await active();
        const before = await catalog.published();
        const damaged = next();
        damage(damaged);
        const missing = next();
        rmSync(join(root, missing, "rights.ndjson"));
        // Intact, but packed under a policy this code does not apply.
        const staged = next();
        const manifest = readFileSync(join(root, staged, "manifest.json"), "utf8").replace(
          /"policy_version": "[^"]+"/,
          '"policy_version": "retired"',
        );
        writeFileSync(join(root, staged, "manifest.json"), manifest);
        const retired = sha256Hex(manifest);
        renameSync(join(root, staged), join(root, retired));

        for (const [digest, message] of [
          [damaged, "prices.ndjson does not match its digest"],
          [missing, "unexpected or missing files"],
          [retired, "Unsupported release manifest"],
          ["0".repeat(64), "ENOENT"],
        ] as const) {
          await expect(admitNative(catalog, root, digest, V1)).rejects.toThrow(message);
          // None was loaded either.
          await expect(activateNative(catalog, digest, V1)).rejects.toThrow("no such release");
        }
        expect(await catalog.published()).toEqual(before);
        const reader = nativeReader(catalog, root);
        expect(await answerCase({ reader }, worked.request)).toEqual(worked.response);
      },
      TIMEOUT,
    );

    it.each([
      ["missing", (digest: string) => rmSync(join(root, digest), { recursive: true })],
      ["damaged", damage],
    ])(
      "fails cold and warm readers on a %s release until it is rolled back",
      async (_, damage) => {
        const catalog = await active();
        const [older, bad] = [next(), next()];
        await admitNative(catalog, root, older, V1);
        await admitNative(catalog, root, bad, older);
        const warm = nativeReader(catalog, root);
        expect(await answerCase({ reader: warm }, worked.request)).toMatchObject({ status: 200 });
        const readers = () => [warm, nativeReader(catalog, root)];

        damage(bad);
        damage(older);
        const before = await catalog.published();
        // A rollback target must verify too.
        await expect(admitNative(catalog, root, older, bad, "rollback")).rejects.toThrow();
        expect(await catalog.published()).toEqual(before);
        for (const reader of readers()) {
          expect(await answerCase({ reader }, worked.request)).toMatchObject(UNAVAILABLE);
        }

        // The rollback commits, but its acknowledgement is lost. Repeating it only confirms it.
        const client = failing(catalog, isPublish, true);
        await expectUnknown(admitNative(client, root, V1, bad, "rollback"));
        const rolledBack = await catalog.published();
        expect(rolledBack.active).toBe("rollback");
        await admitNative(client, root, V1, bad, "rollback");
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
