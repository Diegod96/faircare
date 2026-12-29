import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { DuckDBInstance } from "@duckdb/node-api";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb } from "../../src/server/db.js";
import { loadManifest, type Snapshot } from "../../src/server/manifest.js";
import { POLICY_LOOKUPS_FILENAME } from "../../src/server/policy-lookups.js";
import type { CatalogResult, CompareQuery, ComparisonResult } from "../../src/shared/schemas.js";
import {
  drugBillingOptions,
  drugModifierOptions,
  isReadyToCompare,
  revalidateSearchParams,
  syncParamsForDrugBilling,
} from "../../src/web/format.js";
import { buildWorkedFixture } from "../fixtures/worked-comparison/build-fixture.js";
import {
  answerCase,
  comparePath,
  J0001,
  PARITY_LOOKUP_FAILURES,
  PARITY_SNAPSHOT_ID,
  PARITY_TABLES,
  SNAPSHOT_DIR,
} from "./fixture.js";
import {
  byBytes,
  J0001_CATALOG_CASE,
  REFERENCE_CASES,
  RELAXABLE,
  RELAXATION_CASES,
  type ReferenceCase,
} from "./reference.js";

let db: DuckDBInstance;
let snapshot: Snapshot;
beforeAll(async () => {
  db = await createDb();
  snapshot = loadManifest(SNAPSHOT_DIR);
});
afterAll(() => db?.closeSync());

async function check(source: { db: DuckDBInstance; snapshot: Snapshot }, c: ReferenceCase) {
  const { status, body } = await answerCase(source, c);
  expect({ status, body }).toStrictEqual(c.expected);
  return body;
}

describe("hand-worked answers", () => {
  it.each(REFERENCE_CASES.map((c) => [c.name, c] as const))("%s", async (_, c) => {
    await check({ db, snapshot }, c);
  });

  // Counts the expected answers, which the tests above hold equal to the real ones.
  it("covers strict and 127 distinct subsets, each with its own cohort", () => {
    const answers = RELAXATION_CASES.map((c) => c.expected.body as ComparisonResult);
    const subsets = new Set(answers.map((a) => [...a.relaxed_dimensions].sort(byBytes).join()));
    // The unmapped file M6 has no row, so a second M6 rate shows only in how many of the 17 stay.
    const kept = (a: ComparisonResult) => 17 - a.excluded_counts.reduce((n, e) => n + e.count, 0);
    const cohorts = new Set(
      answers.map((a) =>
        JSON.stringify([
          a.price_cohort_n,
          kept(a),
          [...a.hospitals, ...a.unrated_hospitals]
            .sort((x, y) => byBytes(x.mrf_id, y.mrf_id))
            .map((h) => [h.mrf_id, h.mrf_min_usd, h.mrf_median_usd, h.mrf_max_usd]),
        ]),
      ),
    );
    expect(RELAXABLE).toHaveLength(7);
    expect([subsets.size, subsets.has(""), cohorts.size]).toEqual([128, true, 128]);
    expect(new Set(REFERENCE_CASES.map((c) => c.path)).size).toBe(REFERENCE_CASES.length);
  });
});

describe("negative control", () => {
  // Rebuilds the snapshot with one price a cent higher and replays every case against it.
  it("one changed price changes exactly one field of one answer", { timeout: 60_000 }, async () => {
    const [id, from, to] = ["V-all-0", "401.00", "401.01"];
    const { columns, rows } = PARITY_TABLES.rates;
    const amount = Object.keys(columns).indexOf("amount_usd");
    expect(rows.filter((r) => r[0] === id).map((r) => r[amount])).toEqual([from]);
    const rates = { columns, rows: rows.map((r) => (r[0] === id ? r.with(amount, to) : r)) };
    // The rate is M4's highest, and only the last subset admits it.
    const everythingRelaxed = RELAXATION_CASES.at(-1) as ReferenceCase;
    const changed = structuredClone(everythingRelaxed);
    const m4 = (changed.expected.body as ComparisonResult).hospitals.filter(
      (h) => h.mrf_id === "M4",
    );
    expect(m4.map((h) => h.mrf_max_usd)).toEqual([401]);
    for (const h of m4) h.mrf_max_usd = 401.01;

    const dir = mkdtempSync(join(tmpdir(), "faircare-reference-"));
    const changedDb = await createDb();
    try {
      await buildWorkedFixture(dir, {
        snapshotId: PARITY_SNAPSHOT_ID,
        tableOverrides: { ...PARITY_TABLES, rates },
      });
      const source = { db: changedDb, snapshot: loadManifest(dir) };
      writeFileSync(
        join(dirname(source.snapshot.files.rates), POLICY_LOOKUPS_FILENAME),
        JSON.stringify(PARITY_LOOKUP_FAILURES),
      );
      for (const c of REFERENCE_CASES) {
        const body = await check(source, c === everythingRelaxed ? changed : c);
        if (c === everythingRelaxed) expect(body).not.toStrictEqual(c.expected.body);
      }
    } finally {
      changedDb.closeSync();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("client billing choices for J0001", () => {
  let catalog: CatalogResult;
  beforeAll(async () => {
    catalog = (await check({ db, snapshot }, J0001_CATALOG_CASE)) as CatalogResult;
  });
  const procedure = (from = catalog) => {
    const [proc] = from.procedures;
    if (!proc) throw new Error("The catalog lost J0001");
    return proc;
  };
  const pending = { drug_unit: undefined, drug_type: undefined };
  /** The catalog after a refresh that dropped every billing option `gone` matches. */
  const without = (gone: (o: { [key: string]: string | null }) => boolean): CatalogResult => ({
    ...catalog,
    procedures: [
      {
        ...procedure(),
        available_drug_billing: procedure().available_drug_billing.filter((o) => !gone(o)),
      },
    ],
  });
  const revalidate = (query: CompareQuery, refreshed: CatalogResult) =>
    revalidateSearchParams(query, true, procedure(refreshed), refreshed);

  it("waits for a choice between incompatible quantities, and can compare each one", () => {
    expect(syncParamsForDrugBilling(J0001, procedure())).toStrictEqual({ ...J0001, ...pending });
    const options = drugBillingOptions(procedure(), J0001);
    expect(options.map((o) => [o.drug_unit, o.drug_type])).toEqual([
      ["1", "ML"],
      ["10", "ML"],
      ["10", "UN"],
      ["10", null],
      [null, "ML"],
      [null, null],
    ]);
    const answered = REFERENCE_CASES.map((c) => c.path);
    for (const option of options) expect(answered).toContain(comparePath({ ...J0001, ...option }));
  });

  it("offers a modifier only with the quantities published for it", () => {
    expect(drugModifierOptions(procedure(), J0001)).toEqual(["JZ", null]);
    const jz = { ...J0001, modifiers: "JZ" };
    expect(
      syncParamsForDrugBilling({ ...jz, drug_unit: "1" } as CompareQuery, procedure()),
    ).toEqual(jz);
    // JW is published only under another signature.
    const jw = { ...J0001, modifiers: "JW" };
    expect(syncParamsForDrugBilling(jw, procedure())).toStrictEqual({ ...J0001, ...pending });
    const anySignature: CompareQuery = {
      ...jw,
      tier: "relaxed",
      relaxed_dimensions: ["code_set_signature"],
    };
    expect(syncParamsForDrugBilling(anySignature, procedure())).toEqual(anySignature);
  });

  it("keeps a choice after a refresh only while it is still published", () => {
    const un = { ...J0001, drug_type: "UN" };
    expect(revalidate(un, catalog)).toEqual({ params: un, explicitBilling: true });
    const dropped = revalidate(
      un,
      without((o) => o.drug_type === "UN"),
    );
    expect(dropped).toStrictEqual({ params: { ...J0001, ...pending }, explicitBilling: false });
    expect(dropped && isReadyToCompare(dropped.params)).toBe(false);

    // The modifier goes, and its quantity must not carry over to the unmodified prices.
    const jz = { ...J0001, modifiers: "JZ" };
    expect(revalidate(jz, catalog)).toEqual({ params: jz, explicitBilling: true });
    expect(
      revalidate(
        jz,
        without((o) => o.modifiers === "JZ"),
      ),
    ).toStrictEqual({
      params: { ...J0001, ...pending },
      explicitBilling: false,
    });

    // One quantity left is selected, but not as the user's own choice.
    expect(
      revalidate(
        un,
        without((o) => o.drug_unit !== "1"),
      ),
    ).toEqual({
      params: { ...J0001, drug_unit: "1" },
      explicitBilling: false,
    });
  });
});
