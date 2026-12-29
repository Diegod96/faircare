/** Compares the candidate's rows with live DuckDB beyond the recorded corpus. */
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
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
import { answerCase, CPT_00200, CPT_00300, J0001, SNAPSHOT_DIR } from "./parity/fixture.js";
import {
  DIGEST,
  derive,
  memoryCatalog,
  recorded,
  releaseRoot,
} from "./release-candidate-fixture.js";

const { scratch, root } = releaseRoot();
const catalog = memoryCatalog();
/** What `reader` asks. A catalog holds a snapshot ID once, so other copies of it need their own. */
let serving = catalog;
const INTACT = loadManifest(SNAPSHOT_DIR);
let db: DuckDBInstance;
let reference: Release;
let reader: ReleaseReader;
let candidate: Release;

beforeAll(async () => {
  // Hundreds of tiny queries: more threads only add overhead.
  vi.stubEnv("FAIRCARE_DUCKDB_THREADS", "1");
  db = await createDb();
  reference = duckDbRelease(db, INTACT);
  await loadRelease(catalog, root, DIGEST);
  await activateRelease(catalog, DIGEST, null);
  reader = candidateReader({ query: (sql, params) => serving.query(sql, params) }, root);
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

/** Replaces copies with `SELECT <columns>` of themselves, and opens the result with both readers. */
async function withCopies(columns: Partial<Record<keyof typeof INTACT.files, string>>) {
  const dir = mkdtempSync(join(scratch, "copies-"));
  const tables = Object.keys(columns) as "hospitals"[];
  const files = Object.fromEntries(tables.map((t) => [t, join(dir, `${t}.parquet`)]));
  await withConnection(db, async (conn) => {
    for (const t of tables) {
      await conn.run(`COPY (SELECT ${columns[t]} FROM read_parquet(${sqlString(INTACT.files[t])}))
        TO ${sqlString(files[t] ?? "")} (FORMAT parquet)`);
    }
  });
  // DuckDB's reader looks for the lookups beside the policies.
  const lookups = "financial-aid-lookups.json";
  copyFileSync(join(root, DIGEST, lookups), join(dir, lookups));
  const digest = derive(root, (manifest, release) => {
    for (const t of tables) {
      const data = readFileSync(files[t] ?? "");
      copyFileSync(files[t] ?? "", join(release, `${t}.parquet`));
      manifest.copies[`${t}.parquet`] = { bytes: data.length, sha256: sha256Hex(data) };
    }
  });
  serving = memoryCatalog();
  await loadRelease(serving, root, digest);
  await activateRelease(serving, digest, null);
  const expected = duckDbRelease(db, { ...INTACT, files: { ...INTACT.files, ...files } });
  return { actual: await reader(), expected };
}

/** What each reader hands to the shared rendering, before it drops anything. */
const everyRow = async (release: Release) => ({
  dates: await release.sourceDates(),
  comparison: await release.comparison(CPT_00200),
  provenance: await release.provenance({ snapshot_id: INTACT.snapshot_id }),
  measures: (await release.catalog({ cms70_only: false, limit: 20 })).measures,
});

it("fills columns that older copies lack, apart from another generation read with it", async () => {
  const { actual, expected } = await withCopies({
    mrf_sources: "* EXCLUDE (last_updated_on)",
    mrf_to_ccn: "* EXCLUDE (campus_name)",
    hospitals: "* EXCLUDE (health_system)",
    quality_measures: "* EXCLUDE (footnote)",
    financial_aid_policies: "* EXCLUDE (doc_type)",
  });
  const [found, foundOther, wanted, wantedOther] = await Promise.all(
    [actual, candidate, expected, reference].map(everyRow),
  );
  expect(found).toEqual(wanted);
  expect(foundOther).toEqual(wantedOther);
  expect(foundOther).not.toEqual(found);
});

// A cast here is not harmless: it can match a reviewed policy or drop a hospital's rating.
it.each([
  [
    "a policy's CCN is a number",
    { financial_aid_policies: "* REPLACE (ccn::INTEGER AS ccn)" },
    "provenance: whole snapshot",
  ],
  [
    "a facility is a number and its CCN has leading zeros",
    {
      quality_measures:
        "* REPLACE (if(facility_id = '990001', 1234, facility_id::INTEGER) AS facility_id)",
      mrf_to_ccn: "* REPLACE (if(ccn = '990001', '001234', ccn) AS ccn)",
    },
    "compare: worked example",
  ],
  [
    "a numeric CCN comes with a missing column, in another order",
    {
      financial_aid_policies:
        "page_number::BIGINT AS page_number, ccn::INTEGER AS ccn, * EXCLUDE (ccn, page_number, ocr_fpl_free_care_max_pct)",
    },
    "provenance: whole snapshot",
  ],
  [
    "a column's name has other letter case",
    { financial_aid_policies: "* RENAME (ccn AS CCN)" },
    "provenance: whole snapshot",
  ],
])("answers like DuckDB's reader when %s", async (_, columns, changed) => {
  const { actual, expected } = await withCopies(columns);
  expect(await everyRow(actual)).toEqual(await everyRow(expected));
  for (const name of ["catalog: blank", "compare: worked example", "provenance: whole snapshot"]) {
    const answer = (release: Release) =>
      answerCase({ reader: async () => release }, recorded(name).request);
    const wanted = await answer(expected);
    expect(await answer(actual), name).toEqual(wanted);
    // Otherwise this would pass without the changed column mattering.
    if (name === changed) expect(wanted.body, name).not.toEqual(recorded(name).response.body);
  }
});
