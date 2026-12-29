/**
 * Pack, verify, load, activate and serve, then compare both live readers on every recorded and
 * hand-worked answer. Runs on a stand-in catalog, and on Postgres when FAIRCARE_PARITY_PG names a
 * disposable container.
 */
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { DuckDBInstance } from "@duckdb/node-api";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { verifyRelease } from "../../src/cli/release-packer.js";
import { createDb, validateSnapshotParquet } from "../../src/server/db.js";
import { loadManifest, type Snapshot } from "../../src/server/manifest.js";
import { POLICY_LOOKUPS_FILENAME } from "../../src/server/policy-lookups.js";
import {
  activateRelease,
  type CatalogClient,
  candidateReader,
  loadRelease,
} from "../../src/server/release-candidate.js";
import { duckDbReader, type ReleaseReader } from "../../src/server/release-reader.js";
import type { CatalogResult, ComparisonResult } from "../../src/shared/schemas.js";
import { buildWorkedFixture } from "../fixtures/worked-comparison/build-fixture.js";
import {
  CORPUS,
  DIGEST,
  memoryCatalog,
  recorded,
  UNAVAILABLE,
} from "../release-candidate-fixture.js";
import { createTestDatabase, PG_CONTAINER } from "../release-candidate-pg.js";
import {
  answerCase,
  PARITY_LOOKUP_FAILURES,
  PARITY_TABLES,
  type ParityCase,
  SNAPSHOT_DIR,
} from "./fixture.js";
import { admitRelease, packSnapshot } from "./pipeline.js";
import { J0001_CATALOG_CASE, REFERENCE_CASES } from "./reference.js";

const TIMEOUT = 60_000;
const worked = recorded("compare: worked example").request;
const NEXT = "synthetic-parity-v2";

type Pointer = { digest: string | null; previous_digest: string | null };
type Catalog = CatalogClient & { pointer(): Promise<Pointer>; close(): Promise<void> };

/** The stand-in keeps no previous digest, so tests read that on Postgres only. */
async function standIn(): Promise<Catalog> {
  const memory = memoryCatalog();
  let open = true;
  return {
    query: (sql, params) =>
      open ? memory.query(sql, params) : Promise.reject(new Error("closed stand-in")),
    pointer: async () => ({ digest: memory.state.active, previous_digest: null }),
    close: async () => {
      open = false;
    },
  };
}
async function postgres(): Promise<Catalog> {
  const db = await createTestDatabase(String(PG_CONTAINER));
  let closed: Promise<void> | undefined;
  return {
    query: db.query,
    pointer: async () =>
      (await db.query("SELECT digest, previous_digest FROM active_release")).rows[0] as Pointer,
    close: () => {
      closed ??= db.drop();
      return closed;
    },
  };
}

/** The frozen snapshot with one price ten dollars higher and one drug choice withdrawn. */
async function buildNext(dir: string) {
  const { columns, rows } = PARITY_TABLES.rates;
  const amount = Object.keys(columns).indexOf("amount_usd");
  await buildWorkedFixture(dir, {
    snapshotId: NEXT,
    tableOverrides: {
      ...PARITY_TABLES,
      rates: {
        columns,
        rows: rows
          .filter((r) => r[0] !== "D2-0")
          .map((r) => (r[0] === "R01" ? r.with(amount, "1010.00") : r)),
      },
    },
  });
  const snapshot = loadManifest(dir);
  writeFileSync(
    join(dirname(snapshot.files.rates), POLICY_LOOKUPS_FILENAME),
    JSON.stringify(PARITY_LOOKUP_FAILURES),
  );
  return snapshot;
}

/** Changes one digit inside a price block without changing any size. */
function damagePrices(root: string, digest: string, from: string) {
  const path = join(root, digest, "prices.ndjson");
  const intact = readFileSync(path, "utf8");
  const to = from.replace(/\d(?=,$)/, (d) => String((Number(d) + 1) % 10));
  expect(intact.split(from)).toHaveLength(2);
  writeFileSync(path, intact.replace(from, to));
}

describe.each([
  { name: "stand-in catalog", open: standIn, skip: false },
  { name: "Postgres", open: postgres, skip: !PG_CONTAINER },
])("$name", ({ name, open, skip }) => {
  describe.skipIf(skip)("release pipeline", () => {
    let scratch: string;
    let db: DuckDBInstance;
    let reference: Snapshot;
    const catalogs: Catalog[] = [];
    const catalog = async () => {
      const opened = await open();
      catalogs.push(opened);
      return opened;
    };
    beforeAll(async () => {
      scratch = mkdtempSync(join(tmpdir(), "faircare-pipeline-"));
      db = await createDb();
      reference = loadManifest(SNAPSHOT_DIR);
    });
    afterAll(async () => {
      try {
        await Promise.all(catalogs.map((c) => c.close()));
      } finally {
        db?.closeSync();
        rmSync(scratch, { recursive: true, force: true });
      }
    }, TIMEOUT);

    describe("both live readers", () => {
      let queries = 0;
      let candidate: ReleaseReader;
      beforeAll(async () => {
        const source = join(scratch, "source");
        const root = join(scratch, "alone");
        cpSync(SNAPSHOT_DIR, source, { recursive: true });
        const client = await catalog();
        const digest = await packSnapshot(loadManifest(source), root);
        expect(digest).toBe(DIGEST);
        await admitRelease(client, root, digest, null);
        // The candidate has no snapshot, and its catalog can come only from the database.
        rmSync(source, { recursive: true });
        for (const file of ["blocks.ndjson", "codes.ndjson", "manifest.json"]) {
          rmSync(join(root, digest, file));
        }
        const counted: CatalogClient = {
          query: (sql, params) => {
            queries++;
            return client.query(sql, params);
          },
        };
        candidate = candidateReader(counted, root);
      }, TIMEOUT);

      /** Answers through `reader` and records which releases the request resolved. */
      async function answer(reader: ReleaseReader, request: ParityCase) {
        const servedBy: (string | null)[] = [];
        const signals: unknown[] = [];
        const response = await answerCase(
          {
            reader: async (signal) => {
              signals.push(signal);
              const release = await reader(signal);
              servedBy.push(release.digest);
              return release;
            },
          },
          request,
        );
        // Without its request's signal, the candidate would skip its cancellation checks.
        expect(signals).toEqual(signals.map(() => expect.any(AbortSignal)));
        return { response, servedBy };
      }

      const cases = [
        ...CORPUS.map(({ request, response }) => ({ request, response, expected: undefined })),
        ...REFERENCE_CASES.map(({ expected, ...request }) => ({
          request: request as ParityCase,
          response: undefined,
          expected,
        })),
      ];

      it.each(cases.map((c) => [c.request.name, c] as const))(
        "%s",
        async (_, { request, response, expected }) => {
          const before = queries;
          const reference_ = await answer(duckDbReader(db, reference), request);
          expect(queries).toBe(before);
          const actual = await answer(candidate, request);
          const resolved = actual.response.status === 400 ? 0 : 1;
          expect(queries).toBe(before + resolved);
          expect(reference_.servedBy).toEqual(Array(resolved).fill(null));
          expect(actual.servedBy).toEqual(Array(resolved).fill(DIGEST));

          // answerCase keeps a body as parsed JSON only if it re-serializes to the same bytes.
          const bytes = JSON.stringify(actual.response);
          expect(bytes).toBe(JSON.stringify(reference_.response));
          if (response) expect(bytes).toBe(JSON.stringify(response));
          const { status, body } = actual.response;
          if (expected) expect({ status, body }).toStrictEqual(expected);
        },
        TIMEOUT,
      );

      it("covers all recorded and hand-worked answers", () => {
        expect([CORPUS.length, REFERENCE_CASES.length]).toEqual([85, 283]);
      });
    });

    it(
      "keeps a damaged release out, fails closed on an active one, then recovers both ways",
      async ({ annotate }) => {
        const root = join(scratch, "rehearsal");
        const client = await catalog();
        const reader = candidateReader(client, root);
        const ask = (request: ParityCase) => answerCase({ reader }, request);
        const health = recorded("health").request;
        const choices = async (source: Parameters<typeof answerCase>[0]) => {
          const { body } = await answerCase(source, J0001_CATALOG_CASE);
          return (body as CatalogResult).procedures[0]?.available_drug_billing.length;
        };

        const v1 = await packSnapshot(reference, root);
        await admitRelease(client, root, v1, null);
        const next = await buildNext(join(scratch, "next"));
        const v2 = await packSnapshot(next, root);
        await admitRelease(client, root, v2, v1);
        const active = await client.pointer();
        expect(active.digest).toBe(v2);

        // The new release answers as DuckDB does on its snapshot: a new price, one choice fewer.
        const nextDb = { db, snapshot: next };
        const moved = await ask(worked);
        expect(moved).toEqual(await answerCase(nextDb, worked));
        expect((moved.body as ComparisonResult).cohort_p50).toBe(1105);
        const [before, after] = [
          await choices({ db, snapshot: reference }),
          await choices({ reader }),
        ];
        expect(after).toBe(await choices(nextDb));
        expect(after).toBeLessThan(before ?? 0);
        expect(await ask(recorded("compare: pinned").request)).toMatchObject({ status: 409 });

        // A damaged shard fails verification, so nothing is loaded and the pointer stays.
        const staged = join(scratch, "staged");
        const v3 = await packSnapshot(await buildNextAgain(), staged);
        damagePrices(staged, v3, ",101000,");
        cpSync(join(staged, v3), join(root, v3), { recursive: true });
        await expect(admitRelease(client, root, v3, v2)).rejects.toThrow(/prices.* is damaged/);
        await expect(activateRelease(client, v3, v2)).rejects.toThrow("no such release");
        expect(await client.pointer()).toEqual(active);
        expect(await ask(worked)).toEqual(moved);

        // Damage to the active release is an outage, not a quiet return to the previous one.
        damagePrices(root, v2, ",101000,");
        expect(existsSync(join(root, v1))).toBe(true);
        expect(await ask(worked)).toMatchObject(UNAVAILABLE);
        expect(await ask(health)).toMatchObject({ status: 200, body: { snapshot_id: NEXT } });
        await expect(verifyRelease(root, v2)).rejects.toThrow(/prices.* is damaged/);

        const rollback = performance.now();
        await admitRelease(client, root, v1, v2, "rollback");
        expect(await ask(health)).toEqual(recorded("health").response);
        const rolledBack = performance.now() - rollback;
        if (name === "Postgres") {
          expect(await client.pointer()).toEqual({ digest: v1, previous_digest: v2 });
        }
        // Health, stale pins, choices, prices and today's policy, all as first recorded.
        for (const { request, response } of CORPUS) {
          expect(await ask(request), request.name).toEqual(response);
        }
        const stale = { ...worked, path: `${worked.path}&snapshot_id=${NEXT}` };
        expect(await ask(stale)).toMatchObject({ status: 409 });
        expect(await choices({ reader })).toBe(before);

        // DuckDB recovers with no database and no release files.
        await client.close();
        rmSync(root, { recursive: true });
        for (const request of [health, worked, J0001_CATALOG_CASE]) {
          expect(await ask(request)).toMatchObject(UNAVAILABLE);
        }
        const recovery = performance.now();
        const recoveredDb = await createDb();
        try {
          const source = { db: recoveredDb, snapshot: loadManifest(SNAPSHOT_DIR) };
          await validateSnapshotParquet(recoveredDb, source.snapshot);
          expect(await answerCase(source, health)).toEqual(recorded("health").response);
          const recovered = performance.now() - recovery;
          for (const { request, response } of CORPUS) {
            expect(await answerCase(source, request), request.name).toEqual(response);
          }
          expect(await answerCase(source, stale)).toMatchObject({ status: 409 });
          expect(await choices(source)).toBe(before);
          await annotate(
            `${name}: rollback ${rolledBack.toFixed(0)} ms, DuckDB recovery ${recovered.toFixed(0)} ms`,
          );
        } finally {
          recoveredDb.closeSync();
        }

        /** The same data as the active release under a third identity. */
        async function buildNextAgain() {
          const dir = join(scratch, "third");
          cpSync(join(scratch, "next"), dir, { recursive: true });
          const snapshot = loadManifest(dir);
          return { ...snapshot, snapshot_id: "synthetic-parity-v3" };
        }
      },
      TIMEOUT,
    );

    it("leaves nothing loaded when verification fails first", async () => {
      const root = join(scratch, "refused");
      const client = await catalog();
      const digest = await packSnapshot(reference, root);
      damagePrices(root, digest, ",100000,");
      await expect(admitRelease(client, root, digest, null)).rejects.toThrow(/prices.* is damaged/);
      await expect(activateRelease(client, digest, null)).rejects.toThrow("no such release");
      // Loading alone never reads price blocks, which is why verification comes first.
      await loadRelease(client, root, digest);
      expect(readdirSync(root)).toEqual([digest]);
    });
  });
});
