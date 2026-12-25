import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DuckDBInstance } from "@duckdb/node-api";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { runCatalogQuery } from "../src/server/catalog.js";
import { runComparison } from "../src/server/compare.js";
import { createDb } from "../src/server/db.js";
import { loadManifest, type Snapshot } from "../src/server/manifest.js";
import { type CatalogResult, CompareQuerySchema } from "../src/shared/schemas.js";
import {
  buildWorkedFixture,
  CPT_00100_QUERY,
  TABLES,
} from "./fixtures/worked-comparison/build-fixture.js";

const DRUG = "00002-0800-01";
const UNMAPPED_ONLY_DRUG = "00002-0800-02";
const MANY_MAPPED_DRUG = "00002-0800-03";
const RELAXED_DRUG = "00002-0800-04";
const PACKAGE_DRUG = "00002-0800-05";
const CROSS_CODE = "00000";
const UNMAPPED_COUNT = 2_048;
const MAPPED_CONTEXTS = Array.from({ length: 512 }, (_, n) => ({
  payer_canonical: `mapped_${n % 8}`,
  line_of_business: n % 16 < 8 ? "commercial" : "medicare_advantage",
  drug_unit: String(1 + Math.floor(n / 16)),
}));
const STRICT_CASES = [
  { id: "volume", unit: "10", type: "ML", amount: 30, median: 40, count: 2 },
  { id: "each", unit: "10", type: "UN", amount: 90, median: 90, count: 1 },
  { id: "unit-only", unit: "10", type: null, amount: 60, median: 60, count: 1 },
  { id: "type-only", unit: null, type: "ML", amount: 70, median: 70, count: 1 },
  { id: "unreported", unit: null, type: null, amount: 80, median: 80, count: 1 },
];

function item(
  id: string,
  code: string,
  unit: string | null,
  type: string | null,
  options: { signature?: string | null; isPackage?: boolean; mrf?: string } = {},
) {
  const { signature = `NDC:${code}`, isPackage = false, mrf = "M3" } = options;
  return {
    id,
    code,
    row: [id, mrf, "Synthetic catalog drug", "outpatient", isPackage, signature, unit, type],
  };
}

function rate(
  id: string,
  itemId: string,
  amount: number | null,
  options: {
    payer?: string | null;
    lineOfBusiness?: string | null;
    basis?: string;
    methodology?: string | null;
    modifiers?: string | null;
    lowVolume?: boolean;
    sentinelExcluded?: boolean;
  } = {},
) {
  const {
    payer = CPT_00100_QUERY.payer_canonical,
    lineOfBusiness = CPT_00100_QUERY.line_of_business,
    basis = "negotiated_dollar",
    methodology = "fee_schedule",
    modifiers = null,
    lowVolume = null,
    sentinelExcluded = false,
  } = options;
  return [
    id,
    itemId,
    "facility",
    basis,
    methodology,
    modifiers,
    payer,
    lineOfBusiness,
    amount,
    null,
    lowVolume,
    sentinelExcluded,
  ];
}

function itemCode(id: string, codeType: string, code: string) {
  return [id, codeType, code, codeType, null, "public_hospital_mrf_code_only"];
}

const dir = mkdtempSync(join(tmpdir(), "faircare-drug-catalog-"));
let db: DuckDBInstance;
let snapshot: Snapshot;
let drugTables: NonNullable<Parameters<typeof buildWorkedFixture>[1]>["tableOverrides"];

beforeAll(async () => {
  const hcpcs = ["J0001", "J0002"].flatMap((code, n) =>
    [true, false].map((exact) => {
      const reported = exact === (n === 0);
      return item(`${code}${exact}`, code, reported ? "10" : null, reported ? "ML" : null, {
        signature: exact ? `HCPCS:${code}` : null,
      });
    }),
  );
  // Selectable rates without units, and rates with units that cannot be selected.
  const withoutUnits = ["J0003", "J0004"].flatMap((code) => [
    item(`${code}-mapped`, code, null, null, { signature: `HCPCS:${code}` }),
    item(`${code}-unselectable`, code, code === "J0003" ? "10" : "", "ML", {
      signature: `HCPCS:${code}`,
    }),
  ]);
  hcpcs.push(...withoutUnits);
  const items = [
    ...STRICT_CASES.map(({ id, unit, type }) => item(id, DRUG, unit, type)),
    item("unmapped-only", UNMAPPED_ONLY_DRUG, "20", "ML"),
    ...Array.from({ length: 32 }, (_, n) =>
      item(`quantity-${n + 1}`, MANY_MAPPED_DRUG, String(n + 1), "ML"),
    ),
    item("exact-signature", RELAXED_DRUG, "10", "ML"),
    item("legacy-null", RELAXED_DRUG, null, "ML", { signature: null }),
    item("legacy-duplicate", RELAXED_DRUG, "10", "ML", { signature: null, mrf: "M4" }),
    item("different-signature", RELAXED_DRUG, "10", "UN", {
      signature: `CPT:${CROSS_CODE}|NDC:${RELAXED_DRUG}`,
    }),
    item("package", RELAXED_DRUG, "99", "ML", {
      isPackage: true,
      signature: `NDC:${RELAXED_DRUG}|NDC:${PACKAGE_DRUG}`,
    }),
  ];
  const rates = [
    ...hcpcs.map(({ id }) =>
      rate(id, id, 30, id === "J0003-unselectable" ? { payer: "unmapped:synthetic" } : {}),
    ),
    ...STRICT_CASES.map(({ id, amount }) => rate(id, id, amount)),
    rate("volume-duplicate", "volume", 50),
    rate("cash", "volume", 20, {
      payer: "self_pay",
      lineOfBusiness: "self_pay",
      basis: "discounted_cash",
      methodology: null,
    }),
    rate("missing-payer", "volume", 1, { payer: null, methodology: "other" }),
    rate("missing-business", "volume", 1, { lineOfBusiness: null }),
    rate("missing-amount", "volume", null, { modifiers: "JZ" }),
    rate("sentinel", "volume", 999_999_999, { modifiers: "JZ" }),
    rate("flagged-sentinel", "volume", 1, { sentinelExcluded: true, modifiers: "JZ" }),
    rate("low-volume", "volume", 1, { lowVolume: true, modifiers: "JZ" }),
    ...Array.from({ length: UNMAPPED_COUNT }, (_, n) => n).flatMap((n) => [
      rate(`unmapped-${n}`, "volume", 5, {
        payer: `unmapped:synthetic_${n}`,
        lineOfBusiness: "other",
      }),
      rate(`unmapped-only-${n}`, "unmapped-only", 5, {
        payer: `unmapped:synthetic_${n}`,
        lineOfBusiness: "other",
      }),
    ]),
    ...MAPPED_CONTEXTS.flatMap(({ payer_canonical, line_of_business, drug_unit }, n) => {
      const key = { payer: payer_canonical, lineOfBusiness: line_of_business };
      return [
        rate(`mapped-${n}`, `quantity-${drug_unit}`, 100, key),
        rate(`mapped-duplicate-${n}`, `quantity-${drug_unit}`, 200, key),
      ];
    }),
    rate("exact-signature", "exact-signature", 100),
    rate("legacy-null", "legacy-null", 110),
    rate("legacy-duplicate", "legacy-duplicate", 120),
    rate("different-signature", "different-signature", 130, { modifiers: "JW" }),
    rate("package", "package", 140),
    rate("unmapped-relaxed", "legacy-null", 150, { payer: "unmapped:relaxed" }),
  ];
  drugTables = {
    items: { columns: TABLES.items.columns, rows: [...items, ...hcpcs].map(({ row }) => row) },
    item_codes: {
      columns: TABLES.item_codes.columns,
      rows: [
        ...hcpcs.map(({ id, code }) => itemCode(id, "HCPCS", code)),
        ...items.map(({ id, code }) => itemCode(id, "NDC", code)),
        itemCode("different-signature", "CPT", CROSS_CODE),
        itemCode("package", "NDC", PACKAGE_DRUG),
      ],
    },
  };
  await buildWorkedFixture(dir, {
    snapshotId: "synthetic-drug-catalog",
    tableOverrides: {
      ...drugTables,
      rates: { columns: TABLES.rates.columns, rows: rates },
    },
  });
  db = await createDb();
  snapshot = loadManifest(dir);
});

afterAll(() => {
  db?.closeSync();
  rmSync(dir, { recursive: true, force: true });
});

async function catalogFor(code: string) {
  const catalog = await runCatalogQuery(db, snapshot, { q: code, code_type: "NDC", limit: 1 });
  const [procedure] = catalog.procedures;
  if (procedure?.billing_code !== code) throw new Error(`Catalog did not return ${code}`);
  return { catalog, procedure };
}

type BillingOption = CatalogResult["procedures"][number]["available_drug_billing"][number];

function compareDrug(
  code: string,
  option: BillingOption | undefined,
  relaxSignature = false,
  from = snapshot,
) {
  if (!option) throw new Error(`Missing drug billing option for ${code}`);
  const query = CompareQuerySchema.parse({
    ...CPT_00100_QUERY,
    code_type: "NDC",
    billing_code: code,
    ...option,
    ...(relaxSignature ? { tier: "relaxed", relaxed_dimensions: ["code_set_signature"] } : {}),
  });
  return runComparison(db, from, query, [], []);
}

describe("drug billing catalog", () => {
  it("shares a failed cold start across searches and retries on the same snapshot", async () => {
    const fresh = await createDb();
    try {
      const failure = new Error("catalog unavailable");
      vi.spyOn(fresh, "connect").mockRejectedValueOnce(failure);
      const search = (q: string) => runCatalogQuery(fresh, snapshot, { q, limit: 1 });
      const results = await Promise.allSettled([search(DRUG), search("J0001")]);
      expect(results).toEqual([
        { status: "rejected", reason: failure },
        { status: "rejected", reason: failure },
      ]);

      const [ndc, hcpcs] = await Promise.all([search(DRUG), search("J0001")]);
      expect(ndc.procedures[0]?.billing_code).toBe(DRUG);
      expect(hcpcs.procedures[0]?.billing_code).toBe("J0001");
      expect(await search(DRUG)).toEqual(ndc);
      expect(await runCatalogQuery(db, snapshot, { q: DRUG, limit: 1 })).toEqual(ndc);
    } finally {
      fresh.closeSync();
    }
  });

  it("isolates different snapshots with the same ID on one database", async () => {
    const alternate = loadManifest(
      await buildWorkedFixture(join(dir, "alternate"), { snapshotId: snapshot.snapshot_id }),
    );
    const query = { code_type: "NDC", q: DRUG, limit: 1 };
    const original = await runCatalogQuery(db, snapshot, query);
    const [other, again] = await Promise.all([
      runCatalogQuery(db, alternate, query),
      runCatalogQuery(db, snapshot, query),
    ]);
    expect(other.procedures[0]).toMatchObject({
      description: "Synthetic injectable drug X",
      available_mrf_count: 2,
    });
    expect(other.payers).not.toEqual(original.payers);
    expect(again).toEqual(original);
    expect(await runCatalogQuery(db, snapshot, query)).toEqual(original);
  });

  it("applies the current CMS labels and filters before limiting each search", async () => {
    const query = { code_type: "HCPCS", cms70_only: true, limit: 1 };
    const result = await runCatalogQuery(db, snapshot, query, {
      version: "test",
      source: "synthetic",
      services: [
        {
          service_id: "test-service",
          category: "medicine_and_surgery",
          code_type: "HCPCS",
          billing_codes: ["J0002"],
          consumer_label: "Synthetic service",
          code_status: "active",
        },
      ],
    });
    expect(result.procedures).toMatchObject([
      { billing_code: "J0002", consumer_label: "Synthetic service" },
    ]);
    expect((await runCatalogQuery(db, snapshot, query)).procedures).toEqual([]);
  });

  it.each(["J0001", "J0002"])(
    "keeps unreported %s billing when only one signature group reports units",
    async (code) => {
      const {
        procedures: [proc],
      } = await runCatalogQuery(db, snapshot, { q: code, code_type: "HCPCS", limit: 1 });
      expect(proc?.billing_code).toBe(code);
      const strict = proc?.available_drug_billing;
      const relaxed = proc?.available_relaxed_drug_billing;
      expect(strict).toHaveLength(1);
      expect(relaxed).toHaveLength(1);
      for (const [exact, option] of [
        [true, strict?.[0]],
        [false, relaxed?.[0]],
      ] as const) {
        const reported = exact === (code === "J0001");
        expect(option).toMatchObject({
          drug_unit: reported ? "10" : null,
          drug_type: reported ? "ML" : null,
        });
        const query = CompareQuerySchema.parse({
          ...CPT_00100_QUERY,
          code_type: "HCPCS",
          billing_code: code,
          ...option,
          tier: "relaxed",
          relaxed_dimensions: ["code_set_signature"],
        });
        expect((await runComparison(db, snapshot, query, [], [])).price_cohort_n).toBe(1);
      }
    },
  );

  it.each(["J0003", "J0004"])(
    "offers no %s billing when only unselectable rates report units",
    async (code) => {
      const {
        procedures: [proc],
      } = await runCatalogQuery(db, snapshot, { q: code, code_type: "HCPCS", limit: 1 });
      expect(proc).toMatchObject({ billing_code: code, available_drug_billing: [] });
      expect(proc).not.toHaveProperty("available_relaxed_drug_billing");
    },
  );

  it("removes high-cardinality unmapped contexts and keeps mapped and cash choices", async () => {
    const { catalog, procedure } = await catalogFor(DRUG);
    expect(procedure.available_methodologies).toEqual([null, "fee_schedule", "other"]);
    const options = procedure.available_drug_billing;
    expect(options).toHaveLength(6);
    expect(options).toContainEqual(
      expect.objectContaining({
        payer_canonical: "self_pay",
        line_of_business: "self_pay",
        amount_basis: "discounted_cash",
        methodology: null,
        drug_unit: "10",
        drug_type: "ML",
      }),
    );
    const payerKey = (row: { payer_canonical: string; line_of_business: string }) =>
      `${row.payer_canonical}/${row.line_of_business}`;
    const selectable = new Set(catalog.payers.map(payerKey));
    expect([...selectable].some((key) => key.startsWith("unmapped:"))).toBe(false);
    expect(options.every((option) => selectable.has(payerKey(option)))).toBe(true);
    expect(procedure).not.toHaveProperty("available_relaxed_drug_billing");

    const unmapped = (await catalogFor(UNMAPPED_ONLY_DRUG)).procedure;
    expect(unmapped.available_drug_billing).toEqual([]);
    expect(unmapped).not.toHaveProperty("available_relaxed_drug_billing");
  });

  it("retains every distinct mapped context even when the procedure limit is one", async () => {
    const { procedure } = await catalogFor(MANY_MAPPED_DRUG);
    const mapped = procedure.available_drug_billing.map(
      ({ payer_canonical, line_of_business, drug_unit }) => ({
        payer_canonical,
        line_of_business,
        drug_unit,
      }),
    );
    expect(mapped).toHaveLength(MAPPED_CONTEXTS.length);
    expect(new Set(mapped.map((option) => JSON.stringify(option)))).toEqual(
      new Set(MAPPED_CONTEXTS.map((option) => JSON.stringify(option))),
    );
  });

  it("round-trips equal quantities with distinct types, partial nulls and duplicate contexts", async () => {
    const { procedure } = await catalogFor(DRUG);
    for (const { id, unit, type, count, median } of STRICT_CASES) {
      const options = procedure.available_drug_billing.filter(
        (option) =>
          option.payer_canonical === CPT_00100_QUERY.payer_canonical &&
          option.drug_unit === unit &&
          option.drug_type === type,
      );
      expect(options, id).toHaveLength(1);
      const result = await compareDrug(DRUG, options[0]);
      expect(result.price_cohort_n, id).toBe(1);
      expect([...result.hospitals, ...result.unrated_hospitals], id).toMatchObject([
        { mrf_id: "M3", eligible_row_count: count, mrf_median_usd: median },
      ]);
    }
  });

  it("separates legacy and mismatched signatures without widening strict eligibility", async () => {
    const { procedure } = await catalogFor(RELAXED_DRUG);
    expect(procedure.available_drug_billing).toMatchObject([
      { drug_unit: "10", drug_type: "ML", modifiers: null },
    ]);
    const relaxed = procedure.available_relaxed_drug_billing ?? [];
    expect(relaxed).toHaveLength(3);
    expect(relaxed).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ drug_unit: null, drug_type: "ML", modifiers: null }),
        expect.objectContaining({ drug_unit: "10", drug_type: "ML", modifiers: null }),
        expect.objectContaining({ drug_unit: "10", drug_type: "UN", modifiers: "JW" }),
      ]),
    );

    for (const option of relaxed) {
      const overlapsStrict = option.drug_unit === "10" && option.drug_type === "ML";
      const strictResult = await compareDrug(RELAXED_DRUG, option);
      expect(strictResult.price_cohort_n).toBe(overlapsStrict ? 1 : 0);
      const relaxedResult = await compareDrug(RELAXED_DRUG, option, true);
      const medians = Object.fromEntries(
        [...relaxedResult.hospitals, ...relaxedResult.unrated_hospitals].map(
          ({ mrf_id, mrf_median_usd }) => [mrf_id, mrf_median_usd],
        ),
      );
      expect(medians).toEqual(
        overlapsStrict ? { M3: 100, M4: 120 } : { M3: option.drug_unit === null ? 110 : 130 },
      );
    }
    // The legacy copy at M4 matches in every other field, so only its signature keeps it out.
    const legacyRates = {
      columns: TABLES.rates.columns,
      rows: [rate("legacy-duplicate", "legacy-duplicate", 120)],
    };
    const legacyOnly = loadManifest(
      await buildWorkedFixture(join(dir, "legacy-only"), {
        tableOverrides: { ...drugTables, rates: legacyRates },
      }),
    );
    const option = procedure.available_drug_billing[0];
    const alone = await compareDrug(RELAXED_DRUG, option, false, legacyOnly);
    expect(alone.price_cohort_n).toBe(0);
    expect(alone.excluded_counts).toEqual([{ reason: "code_set_signature_mismatch", count: 1 }]);

    const { procedures } = await runCatalogQuery(db, snapshot, { q: CROSS_CODE, code_type: "CPT" });
    expect(procedures).toMatchObject([
      {
        billing_code: CROSS_CODE,
        available_drug_billing: [],
        available_relaxed_drug_billing: [{ drug_unit: "10", drug_type: "UN", modifiers: "JW" }],
      },
    ]);
  });
});
