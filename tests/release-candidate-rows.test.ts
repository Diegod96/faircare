/** Compares the candidate's rows with live DuckDB beyond the recorded corpus. */
import { copyFileSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { DuckDBInstance } from "@duckdb/node-api";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { createDb, sqlString, withConnection } from "../src/server/db.js";
import { loadManifest } from "../src/server/manifest.js";
import { activateRelease, candidateReader, loadRelease } from "../src/server/release-candidate.js";
import { type CodeRow, sha256Hex } from "../src/server/release-format.js";
import { duckDbRelease, type Release, type ReleaseReader } from "../src/server/release-reader.js";
import { COMPARABILITY_POLICY_V1 as POLICY } from "../src/shared/policy.js";
import type { CompareQuery } from "../src/shared/schemas.js";
import { CPT_00200, CPT_00300, J0001, SNAPSHOT_DIR } from "./parity/fixture.js";
import { DIGEST, derive, memoryCatalog, releaseRoot } from "./release-candidate-fixture.js";

const { scratch, root } = releaseRoot();
const catalog = memoryCatalog();
let db: DuckDBInstance;
let reference: Release;
let reader: ReleaseReader;
let candidate: Release;

beforeAll(async () => {
  // Hundreds of tiny queries: more threads only add overhead.
  vi.stubEnv("FAIRCARE_DUCKDB_THREADS", "1");
  db = await createDb();
  reference = duckDbRelease(db, loadManifest(SNAPSHOT_DIR));
  await loadRelease(catalog, root, DIGEST);
  await activateRelease(catalog, DIGEST, null);
  reader = candidateReader(catalog, root);
  candidate = await reader();
});
afterAll(() => {
  db?.closeSync();
  vi.unstubAllEnvs();
  rmSync(scratch, { recursive: true, force: true });
});

async function inBatches<T>(items: readonly T[], check: (item: T) => Promise<void>) {
  for (let i = 0; i < items.length; i += 8) await Promise.all(items.slice(i, i + 8).map(check));
}

async function compare(query: CompareQuery) {
  const read = async (release: Release) => {
    const found = await release.comparison(query);
    const badges = found.badges.map((b) => JSON.stringify([b.mrf_id, b.dim, b.value])).sort();
    return { ...found, badges };
  };
  const [actual, expected] = await Promise.all([read(candidate), read(reference)]);
  expect(actual, JSON.stringify(query)).toEqual(expected);
}

it.each([
  ["CPT 00300", CPT_00300],
  ["HCPCS J0001", J0001],
])(
  "matches strict and all 127 relaxation subsets of %s",
  async (_, base) => {
    const fields = POLICY.relaxable_fields;
    const subsets = Array.from({ length: 127 }, (_, n) =>
      fields.filter((_, i) => (n + 1) & (1 << i)),
    );
    expect(new Set(subsets.map(String)).size).toBe(127);
    await compare(base);
    await inBatches(subsets, (relaxed_dimensions) =>
      compare({ ...base, tier: "relaxed", relaxed_dimensions }),
    );
  },
  60_000,
);

it("matches every code's comparison and provenance", async () => {
  const { codes } = catalog.state.releases.get(DIGEST) as { codes: CodeRow[] };
  expect(codes).toHaveLength(120);
  await inBatches(codes, async ({ code_type, billing_code }) => {
    await compare({ ...CPT_00200, code_type, billing_code } as CompareQuery);
    const query = { snapshot_id: "synthetic-parity-v1", code_type, billing_code } as never;
    expect(await candidate.provenance(query)).toEqual(await reference.provenance(query));
  });
}, 60_000);

it("fills columns that older copies lack, apart from another generation read with it", async () => {
  const snapshot = loadManifest(SNAPSHOT_DIR);
  const lacks = {
    mrf_sources: "last_updated_on",
    mrf_to_ccn: "campus_name",
    hospitals: "health_system",
    quality_measures: "footnote",
    financial_aid_policies: "doc_type",
  } as const;
  const tables = Object.keys(lacks) as (keyof typeof lacks)[];
  const older = (table: string) => join(scratch, `${table}.parquet`);
  await withConnection(db, async (conn) => {
    for (const table of tables) {
      await conn.run(`COPY (SELECT * EXCLUDE (${lacks[table]}) FROM read_parquet(${sqlString(snapshot.files[table])}))
        TO ${sqlString(older(table))} (FORMAT parquet)`);
    }
  });
  // DuckDB's reader looks for it beside the policies.
  copyFileSync(
    join(root, DIGEST, "financial-aid-lookups.json"),
    join(scratch, "financial-aid-lookups.json"),
  );
  const digest = derive(root, (manifest, dir) => {
    for (const table of tables) {
      const data = readFileSync(older(table));
      copyFileSync(older(table), join(dir, `${table}.parquet`));
      manifest.copies[`${table}.parquet`] = { bytes: data.length, sha256: sha256Hex(data) };
    }
  });
  await loadRelease(catalog, root, digest);
  await activateRelease(catalog, digest, DIGEST);
  const actual = await reader();
  const files = { ...snapshot.files, ...Object.fromEntries(tables.map((t) => [t, older(t)])) };
  const expected = duckDbRelease(db, { ...snapshot, files });
  const { snapshot_id } = snapshot;
  const read = async (release: Release) => ({
    dates: await release.sourceDates(),
    comparison: await release.comparison(CPT_00200),
    provenance: await release.provenance({ snapshot_id }),
    measures: (await release.catalog({ cms70_only: false, limit: 20 })).measures,
  });
  const [found, foundOther, wanted, wantedOther] = await Promise.all(
    [actual, candidate, expected, reference].map(read),
  );
  expect(found).toEqual(wanted);
  expect(foundOther).toEqual(wantedOther);
  expect(foundOther).not.toEqual(found);
});
