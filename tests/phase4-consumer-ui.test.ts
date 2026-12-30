// Phase 4: consumer UI. 100% offline: static React renders (react-dom/server) and a mocked
// `fetch` routed into the in-process Hono app. Synthetic data only; no proprietary code text.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DuckDBInstance } from "@duckdb/node-api";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp, loadFinancialAidConfig } from "../src/server/app.js";
import { createDb } from "../src/server/db.js";
import { loadManifest } from "../src/server/manifest.js";
import { computeParetoFrontier } from "../src/shared/pareto.js";
import {
  CatalogQuerySchema,
  type CatalogResult,
  type ComparisonResult,
  type FinancialAidExposure,
  type HospitalResult,
  type QualityMeasure,
} from "../src/shared/schemas.js";
import { App, ComparisonView, PayerSwitchBanner } from "../src/web/App.js";
import {
  ApiError,
  buildCompareUrl,
  type CompareParams,
  compareQueryKey,
  fetchCatalog,
  fetchComparison,
  friendlyError,
  interpretQueryApi,
  SNAPSHOT_UPDATED_MESSAGE,
} from "../src/web/api.js";
import { PrintDetails } from "../src/web/components/ComparisonActions.js";
import { DiagnosticsDrawer } from "../src/web/components/DiagnosticsDrawer.js";
import { FinancialAidGate, HospitalList } from "../src/web/components/HospitalList.js";
import { HospitalMap } from "../src/web/components/HospitalMap.js";
import {
  chartHits,
  logTicks,
  ParetoChart,
  shortHospitalLabels,
} from "../src/web/components/ParetoChart.js";
import { SearchControls } from "../src/web/components/SearchControls.js";
import {
  deriveInitialParams,
  drugBillingOptions,
  formatDay,
  formatPayer,
  formatQualityScore,
  formatReportingPeriod,
  formatUsdAxis,
  isPayerOffered,
  isReadyToCompare,
  type PagePick,
  picksAfter,
  priceRankText,
  publishedAmount,
  rankTied,
  type SearchParams,
  settleChoices,
  syncParamsForAmountBasis,
  syncParamsForDrugBilling,
  syncParamsForPayer,
  syncParamsForProcedure,
} from "../src/web/format.js";
import { buildWorkedFixture, CPT_00100_QUERY } from "./fixtures/worked-comparison/build-fixture.js";

const PERIOD = "2023-07-01/2025-06-30";
const SNAP = "synthetic-ui-snap-42";
const POLICY_URL = "https://policies.synthetic-health.example/aid.pdf";
const noop = () => {};

const html = (el: ReactElement) =>
  renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client: new QueryClient({ defaultOptions: { queries: { retry: false } } }) },
      el,
    ),
  );
/** Visible text only (tags stripped), for assertions about what a patient reads. */
const text = (markup: string) =>
  markup
    .replace(/<[^>]*>/g, " ")
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ");
const count = (s: string, needle: string) => s.split(needle).length - 1;

const quality = (score: number, lo: number | null, hi: number | null): QualityMeasure => ({
  facility_id: "x",
  measure_id: "PSI_90",
  measure_label: "Synthetic patient safety composite",
  score_raw: String(score),
  score_numeric: score,
  score_unit: "ratio",
  scope: "hospital_wide",
  direction: "lower_is_better",
  reporting_period: PERIOD,
  compared_to_national: null,
  lower_estimate: lo,
  higher_estimate: hi,
  denominator: null,
  footnote: null,
});

const hospital = (ccn: string, median: number, over: Partial<HospitalResult> = {}) =>
  ({
    ccn,
    hospital_name: `Synthetic Hospital ${ccn}`,
    health_system: "Synthetic Health",
    mrf_id: `M${ccn}`,
    campus_names: [`Synthetic Campus ${ccn}`],
    shared_mrf_sibling: false,
    mrf_median_usd: median,
    mrf_min_usd: median - 100,
    mrf_max_usd: median + 100,
    eligible_row_count: 2,
    price_percentile_rank: null,
    quality: null,
    pareto_nondominated: null,
    quality_note: null,
    financial_aid: null,
    relaxed_badges: [],
    latitude: null,
    longitude: null,
    ...over,
  }) satisfies HospitalResult;

const comparison = (over: Partial<ComparisonResult> = {}): ComparisonResult => ({
  snapshot_id: SNAP,
  is_synthetic_demo: true,
  policy_version: "v1",
  policy_tier: "strict",
  relaxed_dimensions: [],
  price_cohort_n: 0,
  rated_ccn_count: 0,
  rated_distinct_mrf_count: 0,
  cohort_p25: null,
  cohort_p50: null,
  cohort_p75: null,
  quality_distinguishable: true,
  hospitals: [],
  unrated_hospitals: [],
  excluded_counts: [],
  ...over,
});

/** Rated cohort with the real CI-aware frontier; `overlap` makes A and B's intervals overlap. */
function ratedComparison(overlap: boolean, over: Partial<ComparisonResult> = {}) {
  const rated = [
    hospital("990101", 1000, { quality: quality(0.8, 0.7, 0.9), price_percentile_rank: 0 }),
    hospital("990102", 1500, {
      quality: overlap ? quality(0.85, 0.75, 0.95) : quality(0.5, 0.4, 0.6),
      price_percentile_rank: 0.5,
    }),
    hospital("990103", 2000, { quality: quality(1.0, 0.95, 1.05), price_percentile_rank: 1 }),
  ];
  computeParetoFrontier(rated);
  return comparison({
    price_cohort_n: 3,
    rated_ccn_count: 3,
    rated_distinct_mrf_count: 3,
    cohort_p50: 1500,
    quality_distinguishable: rated.every((h) => h.quality_note === null),
    hospitals: rated,
    ...over,
  });
}

const IBX: CompareParams = {
  ...CPT_00100_QUERY,
  payer_canonical: "independence_blue_cross",
  line_of_business: "commercial",
  methodology: "fee schedule",
};
const SELF_PAY: CompareParams = {
  ...IBX,
  payer_canonical: "self_pay",
  line_of_business: "self_pay",
  amount_basis: "discounted_cash",
  methodology: null,
};

// ---------------------------------------------------------------------------------------------
// Worked fixture over the in-process API (fetch is mocked into Hono's app.request)
// ---------------------------------------------------------------------------------------------

let dir: string;
let db: DuckDBInstance;
let app: ReturnType<typeof createApp>;
const appFetch = (input: RequestInfo | URL, init?: RequestInit) =>
  Promise.resolve(app.request(String(input), init));

beforeAll(async () => {
  dir = await buildWorkedFixture(mkdtempSync(join(tmpdir(), "faircare-ui-")));
  db = await createDb();
  app = createApp({
    db,
    snapshot: loadManifest(dir),
    financialAid: loadFinancialAidConfig(
      new URL("../config/financial-aid-verified.json", import.meta.url),
    ),
  });
});
afterAll(() => {
  vi.unstubAllGlobals();
  db?.closeSync();
  rmSync(dir, { recursive: true, force: true });
});

describe("catalog available_methodologies + derived worked query", () => {
  it("GET /api/catalog returns available_methodologies on the worked fixture", async () => {
    vi.stubGlobal("fetch", vi.fn(appFetch));
    const { data } = await fetchCatalog({ q: "00100", cms70_only: false });
    expect(data.procedures[0]).toMatchObject({
      code_type: "CPT",
      billing_code: "00100",
      available_methodologies: ["fee_schedule"],
    });
  });

  it("derives the worked Strict query from the synthetic catalog and it compares end to end", async () => {
    vi.stubGlobal("fetch", vi.fn(appFetch));
    const { data: catalog } = await fetchCatalog({ q: "", cms70_only: false });
    const params = deriveInitialParams(catalog);
    expect(params).toEqual(CPT_00100_QUERY);
    const res = await fetchComparison(params as CompareParams, undefined, catalog.snapshot_id);
    expect(res.data).toMatchObject({ price_cohort_n: 5, rated_ccn_count: 5, cohort_p50: 1100 });
    expect(res.query).toBe(params);
  });

  it("compares each published NDC pair in its own strict cohort", async () => {
    vi.stubGlobal("fetch", vi.fn(appFetch));
    const { data: catalog } = await fetchCatalog({ q: "00002-0800-01", cms70_only: false });
    const proc = catalog.procedures.find((p) => p.code_type === "NDC");
    if (!proc) throw new Error("Missing worked NDC procedure");
    const pending = syncParamsForProcedure(CPT_00100_QUERY, proc, catalog);
    expect(isReadyToCompare(pending)).toBe(false);
    const pairs = drugBillingOptions(proc, pending).map(({ drug_unit, drug_type }) => ({
      drug_unit,
      drug_type,
    }));
    expect(pairs).toEqual([
      { drug_unit: "1", drug_type: "ML" },
      { drug_unit: "10", drug_type: "ML" },
    ]);
    for (const [index, pair] of pairs.entries()) {
      const params = { ...pending, ...pair };
      const request = new URL(buildCompareUrl(params), "http://localhost").searchParams;
      expect(request.get("drug_unit")).toBe(pair.drug_unit);
      expect(request.get("drug_type")).toBe(pair.drug_type);
      const res = await fetchComparison(params, undefined, catalog.snapshot_id);
      expect(res.data).toMatchObject({ policy_tier: "strict", price_cohort_n: 1 });
      expect(res.data.hospitals.map((h) => h.mrf_median_usd)).toEqual([index === 0 ? 50 : 45]);
      expect(res.data.excluded_counts).toEqual([{ reason: "drug_unit_mismatch", count: 1 }]);
    }
  });
});

// ---------------------------------------------------------------------------------------------
// api.ts
// ---------------------------------------------------------------------------------------------

describe("compareQueryKey / buildCompareUrl", () => {
  it("includes every comparison context dimension and changes with each one", () => {
    const key = compareQueryKey(IBX);
    for (const v of [
      "CPT",
      "00100",
      "outpatient",
      "facility",
      "negotiated_dollar",
      "fee schedule",
      "independence_blue_cross",
      "commercial",
      "PSI_90",
      PERIOD,
      "strict",
    ]) {
      expect(key).toContain(v);
    }
    const variants: Partial<CompareParams>[] = [
      { tier: "relaxed", relaxed_dimensions: ["methodology"] },
      { payer_canonical: "self_pay" },
      { measure_id: "COMP_HIP_KNEE" },
      { methodology: null },
      { methodology: "case rate" },
      { setting: "inpatient" },
      { billing_class: "professional" },
      { amount_basis: "discounted_cash" },
      { modifiers: "26" },
      { drug_unit: "1" },
      { drug_type: "ML" },
      { line_of_business: "medicare_advantage" },
      { reporting_period: "2022-07-01/2024-06-30" },
      { billing_code: "45378" },
      { code_type: "HCPCS" },
    ];
    const base = JSON.stringify(key);
    for (const v of variants) {
      expect(JSON.stringify(compareQueryKey({ ...IBX, ...v }))).not.toBe(base);
    }
    const relaxed = { ...IBX, tier: "relaxed" as const };
    expect(
      JSON.stringify(compareQueryKey({ ...relaxed, relaxed_dimensions: ["methodology"] })),
    ).not.toBe(
      JSON.stringify(
        compareQueryKey({ ...relaxed, relaxed_dimensions: ["methodology", "setting"] }),
      ),
    );
  });

  it("encodes null fields as empty strings and repeats relaxed_dimensions", () => {
    const url = new URL(
      buildCompareUrl({
        ...SELF_PAY,
        tier: "relaxed",
        relaxed_dimensions: ["setting", "modifiers"],
      }),
      "http://x",
    );
    expect(url.searchParams.get("methodology")).toBe("");
    expect(url.searchParams.get("drug_type")).toBe("");
    expect(url.searchParams.getAll("relaxed_dimensions")).toEqual(["setting", "modifiers"]);
    expect(new URL(buildCompareUrl(IBX), "http://x").searchParams.has("relaxed_dimensions")).toBe(
      false,
    );
  });
});

describe("fetchComparison", () => {
  it("forwards the AbortSignal and pairs the requested query with its response", async () => {
    const body = ratedComparison(false);
    const mock = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) => Response.json(body));
    vi.stubGlobal("fetch", mock);
    const controller = new AbortController();
    const res = await fetchComparison(IBX, controller.signal);
    expect(mock.mock.calls[0]?.[1]?.signal).toBe(controller.signal);
    expect(String(mock.mock.calls[0]?.[0])).toBe(buildCompareUrl(IBX));
    expect(res.query).toBe(IBX);
    expect(res.data).toEqual(body);
    expect(res.elapsedMs).toBeGreaterThanOrEqual(0);

    // State 4: while Self-Pay loads, the stale result is still labeled with ITS query (IBX).
    const banner = text(
      html(
        createElement(PayerSwitchBanner, { displayedQuery: res.query, requestedQuery: SELF_PAY }),
      ),
    );
    expect(banner).toContain(
      "Showing previous results for Independence Blue Cross (Commercial) while loading Self-Pay / Uninsured…",
    );
  });

  it("tells someone who hit the request limit to wait", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ error: "limited" }, { status: 429 })),
    );
    const error = await interpretQueryApi({ query: "mri" }).catch((e) => e);
    expect(friendlyError(error)).toBe(
      "Too many requests right now. Please wait a minute and try again.",
    );
  });

  it("maps 409 to the snapshot-refresh message and never leaks internals", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ error: "Snapshot gone" }, { status: 409 })),
    );
    await expect(fetchComparison(IBX)).rejects.toThrow(SNAPSHOT_UPDATED_MESSAGE);
    expect(friendlyError(new ApiError(409, SNAPSHOT_UPDATED_MESSAGE))).toBe(
      SNAPSHOT_UPDATED_MESSAGE,
    );
    for (const leak of [
      "Fiber #12 died",
      "AsyncResult.Failure",
      "TaggedError: Boom",
      "missing claim:price_low",
      "Error\n    at foo (bar.ts:1:2)",
    ]) {
      expect(friendlyError(new Error(leak))).not.toMatch(
        /Fiber|AsyncResult|TaggedError|claim:|at foo/,
      );
    }
  });
});

// ---------------------------------------------------------------------------------------------
// deriveInitialParams / sync helpers
// ---------------------------------------------------------------------------------------------

const phlProcedure = (
  billing_code: string,
  over: Partial<CatalogResult["procedures"][number]> = {},
) => ({
  code_type: "CPT",
  billing_code,
  consumer_label: `Synthetic service ${billing_code}`,
  description: null,
  is_cms70: true,
  cms70_category: "radiology",
  available_mrf_count: 4,
  available_amount_bases: ["discounted_cash", "gross_charge", "negotiated_dollar"],
  available_settings: ["inpatient", "outpatient"],
  available_billing_classes: ["facility", "professional"],
  available_methodologies: [null, "case rate", "fee schedule"],
  available_drug_billing: [],
  match_score: 0,
  ...over,
});

const phlCatalog = (over: Partial<CatalogResult> = {}): CatalogResult => ({
  snapshot_id: "phl-like-v1",
  is_synthetic_demo: false,
  procedures: [
    phlProcedure("99001", { is_cms70: false, available_mrf_count: 9 }),
    phlProcedure("99002", { available_mrf_count: 4 }),
    phlProcedure("99003", { available_mrf_count: 7 }),
    phlProcedure("99004", { available_mrf_count: 7 }),
  ],
  payers: [
    { payer_canonical: "hospital_standard", line_of_business: "other", mrf_count: 9 },
    { payer_canonical: "self_pay", line_of_business: "self_pay", mrf_count: 9 },
    { payer_canonical: "aetna", line_of_business: "medicare_advantage", mrf_count: 6 },
    { payer_canonical: "independence_blue_cross", line_of_business: "commercial", mrf_count: 5 },
  ],
  measures: [measure("H_STAR_RATING", 5), measure("COMP_HIP_KNEE", 7), measure("PSI_90", 7)],
  ...over,
});
function measure(measure_id: string, n: number): CatalogResult["measures"][number] {
  return {
    measure_id,
    measure_label: `Synthetic ${measure_id}`,
    reporting_period: PERIOD,
    scope: "hospital_wide",
    direction: "lower_is_better",
    score_unit: "ratio",
    rated_ccn_count: n,
    rated_distinct_mrf_count: n,
  };
}

describe("deriveInitialParams", () => {
  it("PHL-like: first CMS-70 procedure with most MRFs, commercial payer, fee schedule, PSI_90", () => {
    expect(deriveInitialParams(phlCatalog())).toEqual({
      code_type: "CPT",
      billing_code: "99003",
      setting: "outpatient",
      billing_class: "facility",
      amount_basis: "negotiated_dollar",
      methodology: "fee schedule",
      modifiers: null,
      drug_unit: null,
      drug_type: null,
      payer_canonical: "independence_blue_cross",
      line_of_business: "commercial",
      measure_id: "PSI_90",
      reporting_period: PERIOD,
      tier: "strict",
      relaxed_dimensions: [],
    });
  });

  it("PHL-like without a commercial payer falls back to discounted cash with methodology null", () => {
    const catalog = phlCatalog({
      payers: phlCatalog().payers.filter((p) => p.line_of_business !== "commercial"),
    });
    expect(deriveInitialParams(catalog)).toMatchObject({
      amount_basis: "discounted_cash",
      payer_canonical: "self_pay",
      line_of_business: "self_pay",
      methodology: null,
      tier: "strict",
      relaxed_dimensions: [],
    });
  });

  it("returns null for an empty catalog", () => {
    expect(deriveInitialParams(phlCatalog({ procedures: [] }))).toBeNull();
  });

  it("payer and procedure switches stay valid under Strict", () => {
    const catalog = phlCatalog();
    const start = deriveInitialParams(catalog) as CompareParams;
    const proc = catalog.procedures[2] as CatalogResult["procedures"][number];
    const selfPay = syncParamsForPayer(start, catalog.payers[1] as never, proc);
    expect(selfPay).toMatchObject({ amount_basis: "discounted_cash", methodology: null });
    const back = syncParamsForPayer(selfPay, catalog.payers[3] as never, proc);
    expect(back).toMatchObject({ amount_basis: "negotiated_dollar", methodology: "fee schedule" });

    const inpatientOnly = phlProcedure("99009", {
      available_settings: ["inpatient"],
      available_amount_bases: ["gross_charge"],
      available_methodologies: [null],
    });
    expect(syncParamsForProcedure(start, inpatientOnly, catalog)).toMatchObject({
      billing_code: "99009",
      setting: "inpatient",
      payer_canonical: start.payer_canonical,
      methodology: null,
      tier: "strict",
    });
  });

  it("keeps who pays when the next procedure has no such price", () => {
    const catalog = phlCatalog();
    const both = catalog.procedures[2] as CatalogResult["procedures"][number];
    const insured = deriveInitialParams(catalog) as CompareParams;
    const selfPay = syncParamsForPayer(insured, catalog.payers[1] as never, both);
    const insurersOnly = phlProcedure("99010", {
      available_amount_bases: ["negotiated_dollar"],
      available_methodologies: ["fee schedule"],
    });
    const cashOnly = phlProcedure("99011", {
      available_amount_bases: ["discounted_cash", "gross_charge"],
      available_methodologies: [null],
    });
    const cash = { payer_canonical: "self_pay", amount_basis: "discounted_cash" };
    const plan = { payer_canonical: "independence_blue_cross", amount_basis: "negotiated_dollar" };
    expect(syncParamsForProcedure(selfPay, insurersOnly, catalog)).toMatchObject(cash);
    expect(syncParamsForProcedure(insured, cashOnly, catalog)).toMatchObject(plan);
    expect(syncParamsForProcedure(insured, insurersOnly, catalog)).toMatchObject(plan);
    // Another price for the same payer is still a like answer, so that one is picked.
    const allowed = phlProcedure("99012", { available_amount_bases: ["v3_allowed_median"] });
    expect(syncParamsForProcedure(insured, allowed, catalog)).toMatchObject({
      payer_canonical: "independence_blue_cross",
      amount_basis: "v3_allowed_median",
    });
    // Nobody has chosen yet on a first visit, so it opens on a price that exists.
    expect(deriveInitialParams({ ...catalog, procedures: [cashOnly] })).toMatchObject(cash);
  });

  it("picks the price type again in new data only if the page had picked it", () => {
    const catalog = phlCatalog();
    const only = phlProcedure("99012", { available_amount_bases: ["v3_allowed_median"] });
    const both = phlProcedure("99012", {
      available_amount_bases: ["v3_allowed_median", "negotiated_dollar"],
    });
    const insured = deriveInitialParams(catalog) as SearchParams;
    const params = syncParamsForProcedure(insured, only, catalog);
    const basis = (picked: PagePick[]) =>
      settleChoices({ snapshot_id: "before", params, picked }, both, catalog)?.params.amount_basis;
    expect(params.amount_basis).toBe("v3_allowed_median");
    expect(basis(["billing"])).toBe("v3_allowed_median");
    expect(basis(["price", "billing"])).toBe("negotiated_dollar");
  });

  it.each([
    ["an insurance", "independence_blue_cross", "Independence Blue Cross (Commercial)"],
    ["self-pay", "self_pay", "Self-Pay / Uninsured"],
  ])("keeps %s that the updated data no longer has, and asks for another", (_, gone, name) => {
    const before = phlCatalog();
    const proc = before.procedures[2] as CatalogResult["procedures"][number];
    const payer = before.payers.find((p) => p.payer_canonical === gone);
    const chosen = {
      ...syncParamsForPayer(deriveInitialParams(before) as CompareParams, payer as never, proc),
      measure_id: "COMP_HIP_KNEE",
    };
    const after = phlCatalog({ payers: before.payers.filter((p) => p !== payer) });
    const settle = (picked: PagePick[]) =>
      settleChoices({ snapshot_id: "before", params: chosen, picked }, proc, after);
    expect(settle(["billing"])?.params).toEqual(chosen);
    // One the page had picked is picked again, by the rule for a first visit.
    const { payer_canonical, line_of_business, amount_basis } = deriveInitialParams(
      after,
    ) as CompareParams;
    expect(settle(["insurance", "price", "billing"])).toMatchObject({
      params: { payer_canonical, line_of_business, amount_basis },
      picked: ["insurance", "price", "billing"],
    });
    expect(isPayerOffered({ payer_canonical, line_of_business }, after.payers)).toBe(true);
    expect(isPayerOffered(chosen, before.payers)).toBe(true);
    expect(isPayerOffered(chosen, after.payers)).toBe(false);

    // Other choices don't pick an insurance either.
    const other = before.procedures[1] as CatalogResult["procedures"][number];
    const insurance = {
      payer_canonical: chosen.payer_canonical,
      line_of_business: chosen.line_of_business,
    };
    expect(syncParamsForProcedure(chosen, other, after)).toMatchObject(insurance);
    expect(syncParamsForAmountBasis(chosen, "v3_allowed_median", proc, after.payers)).toMatchObject(
      insurance,
    );

    const controls = (catalog: CatalogResult) =>
      html(
        createElement(SearchControls, {
          search: "",
          onSearch: noop,
          cms70Only: false,
          onCms70Only: noop,
          procedures: catalog.procedures,
          searching: false,
          catalog,
          selectedProc: proc,
          onSelectProc: noop,
          params: chosen,
          onChange: noop,
        }),
      );
    const asked = `The updated data has no prices for ${name}. Choose another option to see prices.`;
    expect(text(controls(after))).toContain(asked);
    expect(controls(after)).toContain('<option value="" disabled="" selected="">Choose your');
    expect(text(controls(before))).not.toMatch(/no prices for|Choose your insurance/);
  });
});

describe("who chose", () => {
  const plan = { payer_canonical: "a", line_of_business: "commercial" };
  const cash = { payer_canonical: "self_pay", line_of_business: "self_pay" };
  const all = ["insurance", "price", "billing"] as const;
  const next = (payer: typeof plan, amount_basis: string) =>
    ({ ...payer, amount_basis }) as SearchParams;
  it.each([
    ["an insurance", "insurance", next(cash, "discounted_cash"), ["price", "billing"]],
    ["a price type that says who pays", "price", next(cash, "discounted_cash"), ["billing"]],
    ["another price type", "price", next(plan, "v3_allowed_median"), ["insurance", "billing"]],
    ["a drug quantity", "billing", next(plan, "negotiated_dollar"), ["insurance", "price"]],
    ["a measure", "measure", next(plan, "negotiated_dollar"), [...all]],
    ["anything else", undefined, next(plan, "negotiated_dollar"), [...all]],
  ] as const)("takes %s as the person's own", (_, field, after, picked) => {
    expect(picksAfter(all, field, plan, after)).toEqual(picked);
  });

  it("has the page pick the insurance when the person leaves cash by the price type", () => {
    const back = next(plan, "negotiated_dollar");
    expect(picksAfter([], "price", cash, back)).toEqual(["insurance", "billing"]);
    expect(picksAfter([], "price", plan, back)).toEqual(["billing"]);
    expect(picksAfter([], "measure", plan, back)).toEqual([]);
  });
});

describe("drug billing selection", () => {
  it("uses the exact context and clears choices when the context changes", () => {
    const catalog = phlCatalog();
    const context = {
      payer_canonical: "independence_blue_cross",
      line_of_business: "commercial",
      billing_class: "facility",
      amount_basis: "negotiated_dollar",
      setting: "outpatient",
      methodology: "fee schedule",
      modifiers: null,
    };
    const proc = phlProcedure("00002-0800-01", {
      code_type: "NDC",
      available_drug_billing: [
        { ...context, drug_unit: "1", drug_type: "ML" },
        { ...context, drug_unit: null, drug_type: null },
        { ...context, line_of_business: "exchange", drug_unit: "10", drug_type: "UN" },
        { ...context, setting: "inpatient", drug_unit: "5", drug_type: "ML" },
        {
          ...context,
          payer_canonical: "self_pay",
          line_of_business: "self_pay",
          amount_basis: "discounted_cash",
          methodology: null,
          drug_unit: "2",
          drug_type: "GR",
        },
      ],
    });
    const initial = deriveInitialParams(catalog);
    if (!initial) throw new Error("Missing initial comparison");
    const pending = syncParamsForProcedure(initial, proc, catalog);
    expect(isReadyToCompare(pending)).toBe(false);
    const options = drugBillingOptions(proc, pending);
    expect(options.map(({ drug_unit, drug_type }) => [drug_unit, drug_type])).toEqual([
      ["1", "ML"],
      [null, null],
    ]);
    const shown = html(
      createElement(SearchControls, {
        search: "",
        onSearch: noop,
        cms70Only: false,
        onCms70Only: noop,
        procedures: [proc],
        searching: false,
        catalog,
        selectedProc: proc,
        onSelectProc: noop,
        params: pending,
        onChange: noop,
      }),
    );
    expect(text(shown)).toContain("Choose the billing unit and type to compare prices");
    expect(shown).toContain("Unit and type not reported");
    const selected = { ...pending, drug_unit: "1", drug_type: "ML" };
    expect(isReadyToCompare({ ...pending, drug_unit: null, drug_type: null })).toBe(true);
    const exchange = syncParamsForPayer(
      selected,
      { ...context, line_of_business: "exchange", mrf_count: 1 },
      proc,
    );
    expect(exchange).toMatchObject({ drug_unit: "10", drug_type: "UN" });
    const cash = syncParamsForAmountBasis(exchange, "discounted_cash", proc, catalog.payers);
    expect(cash).toMatchObject({ drug_unit: "2", drug_type: "GR" });
    expect(syncParamsForDrugBilling({ ...selected, setting: "inpatient" }, proc)).toMatchObject({
      drug_unit: "5",
      drug_type: "ML",
    });
    const other = phlProcedure("00100");
    expect(syncParamsForProcedure(selected, other, catalog)).toMatchObject({
      code_type: "CPT",
      billing_code: "00100",
      drug_unit: null,
      drug_type: null,
      tier: "strict",
      relaxed_dimensions: [],
    });
    expect(
      syncParamsForPayer(selected, { ...context, payer_canonical: "aetna", mrf_count: 1 }, proc),
    ).toMatchObject({ drug_unit: null, drug_type: null });
  });

  it("releases only opted-in drug billing filters and deduplicates equivalent choices", () => {
    const catalog = phlCatalog();
    const context = {
      payer_canonical: "independence_blue_cross",
      line_of_business: "commercial",
      billing_class: "facility",
      amount_basis: "negotiated_dollar",
      setting: "outpatient",
      methodology: "fee schedule",
      modifiers: "JW",
      drug_unit: "1",
      drug_type: "ML",
    };
    const proc = {
      ...phlProcedure("00002-0800-01", {
        code_type: "NDC",
        available_drug_billing: [
          context,
          { ...context, setting: "inpatient", drug_unit: "2" },
          { ...context, billing_class: "professional", drug_unit: "3" },
          { ...context, methodology: "case rate", drug_unit: "4" },
          { ...context, modifiers: "JZ" },
          { ...context, payer_canonical: "aetna", drug_unit: "9" },
          { ...context, line_of_business: "exchange", drug_unit: "9" },
          { ...context, amount_basis: "v3_allowed_median", drug_unit: "9" },
        ],
      }),
      available_relaxed_drug_billing: [{ ...context, drug_unit: null, drug_type: null }],
    };
    const initial = deriveInitialParams(catalog);
    if (!initial) throw new Error("Missing initial comparison");
    const strict = syncParamsForProcedure(initial, proc, catalog);
    expect(strict).toMatchObject({ modifiers: "JW", drug_unit: "1", drug_type: "ML" });
    const relaxed = {
      ...strict,
      tier: "relaxed",
      relaxed_dimensions: [
        "setting",
        "billing_class",
        "methodology",
        "modifiers",
        "code_set_signature",
      ],
    } satisfies SearchParams;
    expect(drugBillingOptions(proc, relaxed)).toEqual([
      { drug_unit: "1", drug_type: "ML" },
      { drug_unit: "2", drug_type: "ML" },
      { drug_unit: "3", drug_type: "ML" },
      { drug_unit: "4", drug_type: "ML" },
      { drug_unit: null, drug_type: null },
    ]);
    expect(isReadyToCompare(syncParamsForDrugBilling(relaxed, proc))).toBe(false);
    const byType = {
      ...relaxed,
      relaxed_dimensions: [...relaxed.relaxed_dimensions, "drug_unit"],
    } satisfies SearchParams;
    expect(drugBillingOptions(proc, byType)).toEqual([
      { drug_unit: null, drug_type: "ML" },
      { drug_unit: null, drug_type: null },
    ]);
    expect(
      syncParamsForDrugBilling({ ...byType, tier: "strict", relaxed_dimensions: [] }, proc),
    ).toMatchObject({ modifiers: "JW", drug_unit: "1", drug_type: "ML" });
  });
});

// ---------------------------------------------------------------------------------------------
// The five frozen consumer states
// ---------------------------------------------------------------------------------------------

/** What the widest match answers when it does find a price. */
const wider = () => comparison({ price_cohort_n: 1, hospitals: [hospital("990101", 1000)] });
const view = (c: ComparisonResult, query: CompareParams = IBX, extra = {}) =>
  html(
    createElement(ComparisonView, {
      comparison: c,
      query,
      selectedKey: null,
      onSelect: noop,
      onReset: noop,
      onTryRelaxed: noop,
      widest: wider(),
      ...extra,
    }),
  );

describe("frozen consumer states", () => {
  it("State 1: zero results offers reset and relaxed exploration", () => {
    const out = view(comparison({ excluded_counts: [{ reason: "setting_mismatch", count: 1 }] }));
    expect(out).toContain('data-state="zero-results"');
    expect(text(out)).toContain("No comparable prices found");
    expect(text(out)).toContain("Include prices that don't match exactly");
    expect(text(out)).toContain("Reset search");
    expect(text(out)).not.toContain("Median N/A");
    expect(text(out)).not.toContain("0 price files");
  });

  it("State 1: tells excluded rates from rates nobody published", () => {
    const empty = (excluded_counts: ComparisonResult["excluded_counts"]) =>
      text(view(comparison({ price_cohort_n: 0, excluded_counts })));
    const none = "No hospital price file published a rate";
    const widen = "Include prices that don't match exactly";

    expect(empty([])).toContain(none);

    const excluded = empty([
      { reason: "package_item", count: 1 },
      { reason: "setting_mismatch", count: 2 },
    ]);
    expect(excluded).toContain("No published rates met the comparison rules");
    expect(excluded).toContain(widen);
    expect(excluded).not.toContain(none);

    // Nothing the wider match lets differ can bring a package price in.
    const packaged = empty([{ reason: "package_item", count: 1 }]);
    expect(packaged).toContain("only as part of a package");
    expect(packaged).toContain("Reset search");
    expect(packaged).not.toContain(none);
    expect(packaged).not.toMatch(/widen the match|don't match exactly/);
  });

  it("State 1: offers to widen only when that can still help", () => {
    const without = (...reasons: string[]) =>
      comparison({ excluded_counts: reasons.map((reason) => ({ reason, count: 1 })) });
    const empty = without("payer_canonical_mismatch", "methodology_mismatch", "setting_mismatch");
    expect(text(view(empty))).toContain("Try another option, or widen the match.");
    for (const c of [without(), without("billing_code_mismatch", "sentinel_amount")]) {
      expect(text(view(c))).toContain("Try another option.");
      expect(text(view(c))).not.toMatch(/widen the match|don't match exactly/);
    }

    // The match never widens to another price type.
    const missing = text(view(empty, SELF_PAY, { missingPriceType: "Discounted cash price" }));
    expect(missing).toContain(
      "No hospital price file has this price type for this procedure: Discounted cash price. Change the insurance or price type to see the prices there are.",
    );
    expect(missing).not.toMatch(/widen the match|don't match exactly/);

    const relaxed = (relaxed_dimensions: ComparisonResult["relaxed_dimensions"]) =>
      text(view({ ...empty, policy_tier: "relaxed", relaxed_dimensions }));
    expect(relaxed(["methodology"])).toContain("or also tick under Price matching: Care setting.");
    expect(relaxed(["methodology"])).not.toContain("widen the match");
    // Everything that left a rate out may already differ, though other things may not yet.
    expect(relaxed(["methodology", "setting"])).toContain("Try another option.");
  });

  it("State 1: promises nothing until a wider match is known to have a price", () => {
    const without = (...reasons: string[]) =>
      comparison({ excluded_counts: reasons.map((reason) => ({ reason, count: 1 })) });
    const payer = "payer_canonical_mismatch";
    const c = without("billing_class_mismatch", payer);
    const said = (widest?: ComparisonResult) => text(view(c, IBX, { widest }));
    const offer = /widen the match|don't match exactly/;
    expect(said(wider())).toMatch(offer);
    expect(said()).toContain("No published rates met the comparison rules");
    expect(said()).not.toMatch(offer);
    // Rates that also belong to another insurance count under the first rule they fail.
    const none = said(without(payer));
    expect(none).toContain("Try another insurance.");
    expect(none).not.toMatch(offer);
    // A file that belongs to no hospital has no price to show either.
    expect(said({ ...without(payer), price_cohort_n: 1 })).not.toMatch(offer);
  });

  it("State 1: names the insurance when that alone left every rate out", () => {
    const said = (...reasons: string[]) =>
      text(view(comparison({ excluded_counts: reasons.map((reason) => ({ reason, count: 2 })) })));
    const payer = "payer_canonical_mismatch";
    const plan = "line_of_business_mismatch";
    const none =
      "No hospital price file has a price for this insurance and this procedure. Try another insurance.";
    for (const out of [said(payer), said(plan), said(payer, plan)]) {
      expect(out).toContain(none);
      expect(out).not.toMatch(/widen the match|don't match exactly/);
    }
    // Rates of another price type can still be from this insurance.
    expect(said(payer, "amount_basis_mismatch")).toContain(
      "No hospital price file has a price of this type for this insurance and this procedure. Try another insurance or price type.",
    );
    for (const out of [said(payer, "setting_mismatch"), said("amount_basis_mismatch")])
      expect(out).toContain("No published rates met the comparison rules");
  });

  it.each([
    [1, "1 hospital price file matched, but it isn't linked to a hospital"],
    [3, "3 hospital price files matched, but none is linked to a hospital"],
  ])("State 1: says so when none of %i matched price files belongs to a hospital", (n, said) => {
    const c = comparison({ price_cohort_n: n, cohort_p25: 75, cohort_p50: 75, cohort_p75: 75 });
    const out = view(c);
    expect(text(out)).toContain(said);
    expect(out.match(/role="status"/g)).toHaveLength(1);
    // Nothing empty, and no price that belongs to nobody shown.
    expect(out).not.toMatch(/hospitals-heading|chart-heading|map-heading|Comparison summary/);
    expect(text(out)).not.toMatch(/No comparable prices found|\$75|Only one hospital price file/);
    const paper = createElement(PrintDetails, { comparison: c, query: IBX });
    expect(text(html(paper))).not.toContain("Price sources");
  });

  it("State 2: a single price source has percentile N/A and no comparative price claims", () => {
    const c = comparison({
      price_cohort_n: 1,
      cohort_p50: 900,
      unrated_hospitals: [hospital("993301", 900)],
    });
    const out = text(view(c));
    expect(out).toContain("Only one hospital price file matched");
    expect(out).not.toMatch(/N\/A|price files\)?<\/p>|Lowest of/);
    expect(out).not.toMatch(/Lowest median|Highest median/);
  });

  it("State 3: one rated hospital makes Pareto N/A while price percentiles still show", () => {
    const c = comparison({
      price_cohort_n: 3,
      rated_ccn_count: 1,
      rated_distinct_mrf_count: 1,
      cohort_p50: 1500,
      hospitals: [
        hospital("990101", 1000, { quality: quality(0.8, 0.7, 0.9), price_percentile_rank: 0 }),
      ],
      unrated_hospitals: [
        hospital("993301", 1500, { price_percentile_rank: 0.5 }),
        hospital("993302", 2000, { price_percentile_rank: 1 }),
      ],
    });
    const out = view(c);
    expect(out).toContain('data-state="single-rated-hospital"');
    expect(text(out)).toContain("Price–quality chart N/A");
    expect(out).not.toContain("<svg");
    expect(text(out)).toContain("2nd lowest of 3 price files");
    expect(text(out)).toContain("Highest of 3 price files");
  });

  it("State 4: payer switch banner and chips keep the previous payer label", () => {
    const banner = text(
      html(createElement(PayerSwitchBanner, { displayedQuery: IBX, requestedQuery: SELF_PAY })),
    );
    expect(banner).toContain("Showing previous results for Independence Blue Cross (Commercial)");
    expect(banner).toContain("while loading Self-Pay / Uninsured");
    const chips = text(view(ratedComparison(false), IBX)).split("Rated hospitals")[0] ?? "";
    expect(chips).toContain(
      "Insurance: Independence Blue Cross (Commercial) Price type: Negotiated rate",
    );
    expect(chips).not.toContain("Self-Pay");
  });

  it("State 5: the offline map has an isolated Retry while results stay visible", () => {
    const out = view(ratedComparison(false), IBX, { mapInitialStatus: "offline" });
    expect(out).toContain('data-map-status="offline"');
    expect(text(out)).toContain("Retry map");
    expect(text(out)).toMatch(/hospital list/i);
    expect(text(out)).not.toContain("scripts still work");
    expect(out).toContain("<svg");
    expect(text(out)).toContain("Median (middle) of 2 published rates");
    expect(text(out)).toContain("Questions to ask when you call");
  });
});

// ---------------------------------------------------------------------------------------------
// Pareto chart, unrated lane, charity-care gate, tiers, and patient-clean output
// ---------------------------------------------------------------------------------------------

describe("Hospital evidence", () => {
  const list = (
    comparison: ComparisonResult,
    billingClass: CompareParams["billing_class"] = "facility",
  ) =>
    text(
      html(
        createElement(HospitalList, {
          comparison,
          billingClass,
          selectedKey: null,
          onSelect: noop,
          onViewSource: noop,
        }),
      ),
    );

  it("does not assume a facility fee for unknown or relaxed billing", () => {
    expect(list(ratedComparison(false), "unknown")).toContain("billing class is unspecified");
    expect(list(ratedComparison(false, { relaxed_dimensions: ["billing_class"] }))).toContain(
      "Billing classes may vary",
    );
    expect(list(ratedComparison(false), "both")).toContain("facility and professional services");
  });

  it("withholds price comparisons across unverified quantities while retaining published evidence", () => {
    const c = ratedComparison(false, { relaxed_dimensions: ["drug_unit"], cohort_p50: null });
    const rows = list(c);
    expect(rows).toContain("$900.00–$1,100.00");
    expect(rows).not.toContain("$1,000.00");
    expect(rows).not.toMatch(/lowest|On frontier|Higher cost|low to high/);
    expect(
      html(createElement(ParetoChart, { comparison: c, selectedKey: null, onSelect: noop })),
    ).not.toContain("<svg");
  });

  it("keeps missing units unranked on the map and preserves a valid relaxed control", () => {
    const renderMap = (comparison: ComparisonResult) =>
      text(
        html(
          createElement(HospitalMap, {
            comparison,
            selectedKey: "M990101:990101",
            initialStatus: "offline",
            onSelect: noop,
          }),
        ),
      );
    const incomplete = renderMap(ratedComparison(false, { cohort_p50: null }));
    expect(incomplete).toContain("$900.00–$1,100.00");
    expect(incomplete).not.toMatch(/Median published rate|On frontier|specialty/i);
    expect(incomplete).toContain("Synthetic patient safety composite, from CMS");
    const control = ratedComparison(false, { relaxed_dimensions: ["drug_type"] });
    expect(renderMap(control)).toContain("Median published rate: $1,000.00");
    expect(list(control)).toContain("Lowest of 3 price files");
  });

  it("never says a measure of one kind of care is about the chosen procedure", () => {
    const base = ratedComparison(false);
    const c = {
      ...base,
      hospitals: base.hospitals.map((h) => ({
        ...h,
        quality: h.quality && { ...h.quality, scope: "procedure_specific" as const },
      })),
    };
    const key = "M990101:990101";
    const map = createElement(HospitalMap, {
      comparison: c,
      selectedKey: key,
      initialStatus: "offline",
      onSelect: noop,
    });
    const chart = createElement(ParetoChart, { comparison: c, selectedKey: key, onSelect: noop });
    for (const out of [list(c), text(html(map)), text(html(chart))]) {
      expect(out).toContain("one kind of care, which may not be the procedure you chose");
      expect(out).not.toContain("this procedure only");
    }
  });

  it("explains unranked prices without claiming that only the units differ", () => {
    // The server also leaves prices unranked when one code covers different drugs.
    const c = ratedComparison(false, { cohort_p50: null });
    const reason = "Drugs, drug quantities or unit types differ or are missing.";
    expect(publishedAmount(hospital("990101", 1000), c)).toBe(
      `Published amounts: $900.00–$1,100.00. ${reason} No unit conversion was made.`,
    );
    const chart = createElement(ParetoChart, { comparison: c, selectedKey: null, onSelect: noop });
    expect(text(html(chart))).toContain(reason);

    // Accepting any code set can mix drugs without any unit being relaxed.
    const note = `${reason} Prices are shown as published, without converting them`;
    const relaxed = { ...c, policy_tier: "relaxed", relaxed_dimensions: ["code_set_signature"] };
    expect(text(view(relaxed as ComparisonResult))).toContain(note);
    expect(text(view({ ...relaxed, cohort_p50: 1500 } as ComparisonResult))).not.toContain(note);
  });

  it("shows quality units once, plus scope and period in printable rows", () => {
    const q = quality(4, 3, 5);
    for (const [score_unit, expected] of [
      ["percent", "4%"],
      ["ratio", "4"],
      ["rate_per_1000", "4 per 1,000"],
      ["linear_mean_0_100", "4 of 100"],
      ["stars_1_to_5", "4 of 5 stars"],
    ] as const) {
      expect(formatQualityScore({ ...q, score_unit, score_raw: expected })).toBe(expected);
    }
    const rows = list(
      ratedComparison(false, {
        hospitals: [hospital("990001", 500, { quality: { ...q, score_unit: "rate_per_1000" } })],
      }),
    );
    expect(rows).toContain("Likely range: 3 to 5 per 1,000");
    expect(rows).toContain("whole hospital");
    expect(rows).toContain(text(formatReportingPeriod(PERIOD)));
  });
});

describe("ParetoChart", () => {
  const chart = (c: ComparisonResult, selectedKey: string | null = null) =>
    html(createElement(ParetoChart, { comparison: c, selectedKey, onSelect: noop }));

  it("offers both named targets at either overlapping center and keeps single hits direct", () => {
    const points = [
      { cx: 106, cy: 452, name: "General" },
      { cx: 106, cy: 448, name: "Community" },
      { cx: 219, cy: 448, name: "Riverside" },
    ];
    for (const y of [452, 448])
      expect(chartHits(points, 106, y).map((p) => p.name)).toEqual(["General", "Community"]);
    expect(chartHits(points, 219, 448)).toEqual([points[2]]);
  });

  it("draws price whiskers, CI whiskers, discrete frontier points, and a dashed diagonal frontier line", () => {
    const c = ratedComparison(false);
    expect(c.hospitals.map((h) => h.pareto_nondominated)).toEqual([true, true, false]);
    const out = chart(c);
    expect(count(out, 'data-whisker="price"')).toBe(3);
    expect(count(out, 'data-whisker="quality-ci"')).toBe(3);
    expect(count(out, 'data-frontier="true"')).toBe(2);
    expect(count(out, 'data-frontier="false"')).toBe(1);
    expect(count(out, 'role="button"')).toBe(3);
    expect(out).toMatch(/aria-label="Synthetic Hospital 990101: median [^"]*lower is better"/);
    expect(count(out, 'tabindex="0"')).toBe(3);
    expect(out).toMatch(/data-guide="frontier-line" d="M[\d.]+,[\d.]+L[\d.]+,[\d.]+"/);
    expect(out).not.toContain("frontier-step");
    expect(out).toMatch(/data-guide="frontier-line"[^>]*stroke-dasharray="6 4"/);
    expect(count(out, 'r="13" fill="transparent"')).toBe(3);
  });

  it("renders Pareto line and Ranges toggles and a Linear | Log switch under Chart options", () => {
    const out = chart(ratedComparison(false));
    expect(out).toMatch(/<summary[^>]*>Chart options<\/summary>/);
    for (const label of ["Line: not beaten on both price and quality", "Ranges"]) {
      expect(out).toMatch(
        new RegExp(`<input type="checkbox"[^>]*checked=""[^>]*/>${label}</label>`),
      );
    }
    expect(out).toContain('role="group" aria-label="Price axis scale"');
    expect(out).toMatch(/aria-pressed="true"[^>]*>Linear<\/button>/);
    expect(out).toMatch(/aria-pressed="false"(?![^>]*disabled="")[^>]*>Log<\/button>/);
    expect(out).not.toMatch(/(NaN|Infinity)/);

    // A $0 median or min price can't sit on a log axis: Log is disabled and the axis stays linear.
    const zero = ratedComparison(false);
    (zero.hospitals[0] as HospitalResult).mrf_min_usd = 0;
    const zeroOut = chart(zero);
    expect(zeroOut).toMatch(/disabled=""[^>]*>Log<\/button>/);
    expect(zeroOut).toMatch(/aria-pressed="true"[^>]*>Linear<\/button>/);
    expect(zeroOut).not.toMatch(/(NaN|Infinity)/);

    const zeroMed = ratedComparison(false);
    (zeroMed.hospitals[0] as HospitalResult).mrf_median_usd = 0;
    expect(chart(zeroMed)).toMatch(/disabled=""[^>]*>Log<\/button>/);

    // With overlapping CIs there is no frontier, so there is no Pareto line toggle either.
    const overlapOut = chart(ratedComparison(true));
    expect(text(overlapOut)).not.toContain("Line: not beaten");
    expect(text(overlapOut)).toContain("Ranges");
  });

  it("shortens CMS hospital names into unique direct labels", () => {
    expect(
      shortHospitalLabels([
        "TEMPLE UNIVERSITY HOSPITAL",
        "MAIN LINE HOSPITAL LANKENAU",
        "PENNSYLVANIA HOSPITAL",
        "THOMAS JEFFERSON UNIVERSITY HOSPITAL",
        "COOPER UNIVERSITY HOSPITAL",
      ]),
    ).toEqual(["Temple", "Lankenau", "Penn Hosp.", "Jefferson", "Cooper"]);
    const synthetic = shortHospitalLabels([
      "Synthetic Hospital 990101",
      "Synthetic Hospital 990102",
      "Same Name",
      "Same Name",
    ]);
    expect(synthetic).toEqual([
      "Synthetic 990101",
      "Synthetic 990102",
      "Same Name",
      "Same Name (2)",
    ]);
    expect(new Set(synthetic).size).toBe(synthetic.length);
    expect(
      shortHospitalLabels(["TEMPLE UNIVERSITY HOSPITAL", "TEMPLE UNIVERSITY HOSPITAL"]),
    ).toEqual(["Temple", "Temple (2)"]);
  });

  it("keeps identifying words when hospitals share a prefix or use a separator", () => {
    const labels = shortHospitalLabels([
      "Synthetic Valley General Hospital",
      "Synthetic Valley Community Hospital",
      "TEMPLE UNIVERSITY HOSPITAL",
      "Temple Health - Chestnut Hill Hospital",
      "THOMAS JEFFERSON UNIVERSITY HOSPITAL",
      "Jefferson Health - Northeast",
    ]);
    expect(labels).toEqual([
      expect.stringContaining("General"),
      expect.stringContaining("Community"),
      "Temple",
      expect.stringContaining("Chestnut"),
      "Jefferson",
      expect.stringContaining("Northeast"),
    ]);
  });

  it("computes unique, in-bounds logTicks across narrow, equal, normal, and wide spreads", () => {
    const cases: [number, number][] = [
      [Math.log10(200) - 0.1, Math.log10(4000) + 0.1],
      [Math.log10(996.9), Math.log10(1043.3)],
      [Math.log10(1046.9), Math.log10(1093.3)],
      [3 - 0.024, 3 + 0.024],
      [0, 9.5],
      [Math.log10(9.99) - 0.00004, 1 + 0.00004],
    ];
    for (const [lo, hi] of cases) {
      const ts = logTicks(lo, hi);
      expect(ts.length).toBeGreaterThanOrEqual(2);
      expect(ts.length).toBeLessThanOrEqual(8);
      expect(new Set(ts).size).toBe(ts.length);
      expect(ts).toEqual([...ts].sort((a, b) => a - b));
      for (const t of ts) {
        expect(Number.isFinite(t) && t > 0).toBe(true);
        expect(Math.log10(t)).toBeGreaterThanOrEqual(lo - 1e-6);
        expect(Math.log10(t)).toBeLessThanOrEqual(hi + 1e-6);
      }
    }
  });

  it.each([
    ["short when that is exact", [20_000, 30_000, 40_000], ["$20K", "$30K", "$40K"]],
    ["one decimal", [10_000, 10_500, 11_000], ["$10K", "$10.5K", "$11K"]],
    ["never rounder than the mark", [1e6, 1.5e6, 3e6], ["$1M", "$1.5M", "$3M"]],
    ["in full when no shorter", [10_000, 10_005, 10_010], ["$10,000", "$10,005", "$10,010"]],
    ["in full for millions", [1e6, 1_000_020], ["$1,000,000", "$1,000,020"]],
    ["across $10,000", [9_500, 10_000, 10_500], ["$9,500", "$10K", "$10.5K"]],
    ["cents", [0.5, 1, 1.5], ["$0.50", "$1", "$1.50"]],
    ["parts of a cent", [10, 10.002, 10.004], ["$10", "$10.002", "$10.004"]],
  ])("writes price axis labels %s", (_, ticks, labels) => {
    expect(formatUsdAxis(ticks)).toEqual(labels);
  });

  it("gives every tick on both axes its own label when prices and scores are close", () => {
    const close = (price: number, step: number) =>
      ratedComparison(false, {
        hospitals: [0, 1, 2].map((i) =>
          hospital(`99010${i}`, price + i * step, {
            mrf_min_usd: price + i * step,
            mrf_max_usd: price + i * step,
            quality: quality(1.001 + i * 0.0015, null, null),
          }),
        ),
      });
    for (const c of [close(10_000, 5), close(1_000_000, 5), close(12, 0.005), close(20_000, 9e3)]) {
      const labels = Array.from(
        chart(c).matchAll(/class="fill-current text-xs">([^<]+)</g),
        (match) => match[1] as string,
      );
      const prices = labels.filter((label) => label.startsWith("$"));
      const scores = labels.filter((label) => !label.startsWith("$"));
      for (const axis of [prices, scores]) {
        expect(axis.length, axis.join()).toBeGreaterThan(1);
        expect(new Set(axis).size, axis.join()).toBe(axis.length);
      }
    }
  });

  it("labels frontier hospitals directly and leaves the full list to the hospital list", () => {
    const out = chart(ratedComparison(false));
    expect(count(out, "data-label=")).toBe(2);
    expect(out).toMatch(/data-label="M990101:990101"[^>]*>Synthetic 990101<\/text>/);
    expect(out).not.toContain('data-label="M990103:990103"');
    expect(out).not.toContain("Hospitals in chart");

    // Selecting a dominated hospital labels it too and presses its pill.
    const sel = html(
      createElement(ParetoChart, {
        comparison: ratedComparison(false),
        selectedKey: "M990103:990103",
        onSelect: noop,
      }),
    );
    expect(count(sel, "data-label=")).toBe(3);
    expect(sel).toMatch(/aria-live="polite"[^>]*>Synthetic Hospital 990103: median published rate/);

    // Without a frontier each of these three labels fits and nothing claims a frontier spot.
    const overlap = chart(ratedComparison(true));
    expect(count(overlap, "data-label=")).toBe(3);
    expect(overlap).not.toContain('data-frontier="true"');
  });

  it("uses the available label space for the active hospital and keeps every crowded hospital discoverable", () => {
    // Place thirteen markers together at the lower-left edge, with one isolated higher up.
    const hospitals = Array.from({ length: 13 }, (_, index) =>
      hospital(String(990201 + index), 0, {
        hospital_name: `Synthetic Jefferson Health Medical Center at Campus ${index + 1}`,
        mrf_min_usd: 0,
        quality: quality(2, null, null),
      }),
    );
    hospitals.push(hospital("990214", 1800, { quality: quality(0.5, null, null) }));
    const c = comparison({
      hospitals,
      price_cohort_n: 14,
      cohort_p50: 0,
      rated_ccn_count: 14,
      rated_distinct_mrf_count: 14,
      quality_distinguishable: false,
    });
    const initial = chart(c);
    const selected = chart(c, "M990213:990213");
    const labelKeys = (markup: string) =>
      Array.from(markup.matchAll(/data-label="([^"]+)"/g), (match) => match[1]);
    // Points drawn on top of one another share one name; the selected one keeps its own.
    expect(labelKeys(initial)).toEqual(["M990201:990201", "M990214:990214"]);
    // The selected name takes the room the crowd's shared name would use.
    expect(labelKeys(selected)).toEqual(["M990213:990213", "M990214:990214"]);
    expect(initial).toContain(">13 hospitals at $0.00</text>");

    for (const out of [initial, selected]) {
      expect(count(out, 'role="button" tabindex="0"')).toBe(1);
      for (const { hospital_name: name } of hospitals) {
        expect(out).toContain(`aria-label="${name}: median`);
      }
    }
  });

  it("counts hospitals, not price files, and tells one hospital's points apart", () => {
    const main = quality(0.8, null, null);
    const point = (mrf_id: string, campus_names: string[], median = 1000) =>
      hospital("990101", median, { mrf_id, campus_names, quality: main });
    const c = comparison({
      hospitals: [
        point("A", ["North", "South"]),
        point("B", ["East"]),
        point("C", ["East"]),
        hospital("990102", 1000, { quality: main }),
        hospital("990103", 5000, { quality: quality(0.2, null, null) }),
      ],
      price_cohort_n: 5,
      cohort_p50: 1000,
      rated_ccn_count: 3,
      rated_distinct_mrf_count: 5,
      quality_distinguishable: false,
    });
    const out = chart(c);
    expect(out).toContain("for 3 rated hospitals</title>");
    expect(out).toContain(">2 hospitals at $1,000.00</text>");
    const names = Array.from(out.matchAll(/aria-label="([^"]+): median/g), (match) => match[1]);
    expect(names.sort()).toEqual([
      "Synthetic Hospital 990101 (East)",
      "Synthetic Hospital 990101 (East), price file 2",
      "Synthetic Hospital 990101 (North, South)",
      "Synthetic Hospital 990102",
      "Synthetic Hospital 990103",
    ]);
    // The details say it too, and the keys stay as they are.
    expect(text(chart(c, "B:990101"))).toContain(
      "Synthetic Hospital 990101 (East): median published rate $1,000.00",
    );
    // All the points of one hospital on one another are one hospital.
    const alone = { ...c, hospitals: c.hospitals.filter((h) => h.ccn !== "990102") };
    expect(chart({ ...alone, rated_ccn_count: 2 })).toContain(">1 hospital at $1,000.00</text>");
  });

  it("dims dominated hospitals only when quality is distinguishable", () => {
    const out = chart(ratedComparison(false));
    expect(count(out, 'r="6" opacity="1"')).toBe(2);
    expect(count(out, 'r="4.5" opacity="0.28"')).toBe(1);

    // Selecting a dominated point keeps focusable marker DOM order stable while painting its
    // active overlay above all markers and softening the frontier line and remaining points.
    const sel = html(
      createElement(ParetoChart, {
        comparison: ratedComparison(false),
        selectedKey: "M990103:990103",
        onSelect: noop,
      }),
    );
    expect(count(sel, 'r="6.5" opacity="1"')).toBe(1);
    expect(count(sel, 'r="6" opacity="0.7"')).toBe(2);
    expect(sel).toMatch(/data-guide="frontier-line"[^>]*opacity="0\.5"/);
    expect(sel.indexOf('data-frontier="false"')).toBeLessThan(sel.indexOf('data-frontier="true"'));
    expect(sel.indexOf('data-active-overlay="M990103:990103"')).toBeGreaterThan(
      sel.lastIndexOf('data-frontier="true"'),
    );

    // Single-hospital frontier: no Pareto line toggle is shown, so nothing is silently dimmed.
    const singleFrontier = ratedComparison(false, {
      hospitals: [
        hospital("990101", 900, { quality: quality(0.6, 0.55, 0.65) }),
        hospital("990102", 1800, { quality: quality(1.2, 1.15, 1.25) }),
      ],
    });
    const singleOut = chart(singleFrontier);
    expect(text(singleOut)).not.toContain("Line: not beaten");
    expect(singleOut).not.toContain("data-guide");
    expect(singleOut).not.toMatch(/opacity="0\.(28|22|7)"/);
    expect(count(singleOut, 'r="5.5" opacity="1"')).toBe(2);

    // Overlapping CIs: no ranking, so nothing is dimmed.
    const overlap = chart(ratedComparison(true));
    expect(overlap).not.toMatch(/opacity="0\.(28|22|7)"/);
    expect(count(overlap, 'r="5.5" opacity="1"')).toBe(3);
    expect(count(overlap, 'data-whisker="price"')).toBe(3);
    expect(count(overlap, 'data-whisker="quality-ci"')).toBe(3);
  });

  it("overlapping CIs show the exact policy phrase and crown no winner", () => {
    const c = ratedComparison(true);
    expect(c.quality_distinguishable).toBe(false);
    const out = chart(c);
    expect(text(out)).toContain("Some quality scores are too close to tell apart");
    expect(out).not.toContain("data-guide");
    expect(out).not.toContain('data-frontier="true"');
    const list = text(
      html(
        createElement(HospitalList, {
          comparison: c,
          selectedKey: null,
          onSelect: noop,
          onViewSource: noop,
        }),
      ),
    );
    expect(list).not.toContain("Not beaten on both");
    expect(list).not.toContain("N/A");
    expect(list).toMatch(/0\.8\s+lower is better/i);
    expect(list).toContain("Likely range: 0.7 to 0.9");
  });
});

describe("HospitalList", () => {
  it("sorts each group stably without toSorted or mutating the comparison", () => {
    const c = ratedComparison(false);
    const [first, second, third] = c.hospitals;
    if (!first || !second || !third) throw new Error("Missing rated fixture rows");
    const tied = hospital(second.ccn, first.mrf_median_usd, { quality: second.quality });
    c.hospitals = [third, tied, first];
    c.unrated_hospitals = [
      hospital("993301", second.mrf_median_usd),
      hospital("993302", first.mrf_median_usd),
    ];
    Object.freeze(c.hospitals);
    Object.freeze(c.unrated_hospitals);
    const original = Object.getOwnPropertyDescriptor(Array.prototype, "toSorted");
    let out: string;
    try {
      Reflect.deleteProperty(Array.prototype, "toSorted");
      out = html(
        createElement(HospitalList, {
          comparison: c,
          selectedKey: null,
          onSelect: noop,
          onViewSource: noop,
        }),
      );
    } finally {
      if (original) Object.defineProperty(Array.prototype, "toSorted", original);
    }
    expect(text(out).match(/Synthetic Hospital \d+/g)).toEqual([
      tied.hospital_name,
      first.hospital_name,
      third.hospital_name,
      "Synthetic Hospital 993302",
      "Synthetic Hospital 993301",
    ]);
  });

  it("associates the expanded hospital button with the inline source panel", () => {
    const rated = hospital("990101", 800, { quality: quality(1, null, null) });
    const unrated = hospital("993301", 800, { mrf_id: rated.mrf_id });
    const cohort = ratedComparison(false, { hospitals: [rated], unrated_hospitals: [unrated] });
    const props = { comparison: cohort, query: IBX, selectedKey: null, onSelect: noop };
    const sourceLabel = (h: HospitalResult) =>
      `aria-label="Where this price comes from: ${h.hospital_name}"`;

    for (const [sourceFor, sibling] of [
      [rated, unrated],
      [unrated, rated],
    ] as const) {
      const out = html(createElement(ComparisonView, { ...props, sourceFor }));
      const panelId = out.match(/<section id="([^"]+)" aria-label="Price source"/)?.[1];
      expect(panelId).toBeTruthy();
      expect(out).toContain(
        `${sourceLabel(sourceFor)} aria-expanded="true" aria-controls="${panelId}">Where this price comes from`,
      );
      expect(count(out, 'aria-expanded="true"')).toBe(1);
      expect(out).toContain(
        `${sourceLabel(sibling)} aria-expanded="false">Where this price comes from`,
      );
      expect(text(out)).toContain(`Source for ${sourceFor.hospital_name}`);
      expect(out).toContain('id="hospitals-heading" tabindex="-1"');
      expect(out).not.toContain('role="dialog"');
    }

    const collapsed = html(createElement(ComparisonView, props));
    expect(count(collapsed, 'aria-expanded="false">Where this price comes from')).toBe(2);
    expect(collapsed).not.toContain('aria-label="Price source"');
  });

  it("renders the missing-rating lane separately with its cohort explanation", () => {
    const c = ratedComparison(false, {
      price_cohort_n: 4,
      unrated_hospitals: [hospital("993301", 800, { price_percentile_rank: 0 })],
    });
    const out = html(
      createElement(HospitalList, {
        comparison: c,
        selectedKey: null,
        onSelect: noop,
        onViewSource: noop,
      }),
    );
    expect(out).toContain('data-lane="unrated"');
    expect(text(out)).toContain("No rating for this measure");
    expect(text(out)).toContain("4 price files");
    expect(out).not.toMatch(/specialty|pediatric/i);
    expect(count(out, 'role="radiogroup"')).toBe(2);
    expect(count(out, 'role="radio"')).toBe(4);
    expect(count(text(out), "Where this price comes from")).toBe(4);
    expect(count(text(out), "No verified financial assistance link on file")).toBe(4);
    expect(text(out)).toContain("Not beaten on both price and quality");
  });

  it("shows two medians half a cent apart as different prices, everywhere", () => {
    const c = ratedComparison(false);
    for (const [i, median] of [100.005, 100.01, 200.005].entries()) {
      Object.assign(c.hospitals[i] as HospitalResult, {
        mrf_median_usd: median,
        mrf_min_usd: median,
        mrf_max_usd: median,
        eligible_row_count: 2,
      });
    }
    const props = { comparison: c, selectedKey: null, onSelect: noop, onViewSource: noop };
    for (const out of [
      html(createElement(HospitalList, props)),
      html(createElement(ParetoChart, props)),
      c.hospitals.map((h) => publishedAmount(h, c)).join(),
    ]) {
      expect(out).toContain("$100.005");
      expect(out).toContain("$100.010");
      // A half cent that nothing else could be mistaken for stays rounded.
      expect(out).toContain("$200.01");
      expect(out).not.toContain("$200.005");
    }
  });

  it("explains price positions that count files missing from the list", () => {
    const listed = (over: Partial<ComparisonResult>) =>
      text(
        html(
          createElement(HospitalList, {
            comparison: ratedComparison(false, over),
            selectedKey: null,
            onSelect: noop,
            onViewSource: noop,
          }),
        ),
      );
    expect(listed({ price_cohort_n: 4 })).toContain(
      "Price ranks and the median include all 4 comparable price files. We can show hospitals for 3 of them. One file has no hospital match.",
    );
    expect(listed({ price_cohort_n: 5 })).toContain(
      "We can show hospitals for 3 of them. 2 files have no hospital match.",
    );
    expect(listed({})).not.toContain("Price ranks and the median");
    // Without a ranking there are no positions to explain.
    expect(listed({ price_cohort_n: 4, cohort_p50: null })).not.toContain(
      "Price ranks and the median",
    );
  });

  it("counts hospitals, not rows, and says one as one", () => {
    const [first, ...rest] = ratedComparison(false).hospitals;
    if (!first) throw new Error("Missing rated fixture row");
    const out = text(
      html(
        createElement(HospitalList, {
          comparison: ratedComparison(false, {
            price_cohort_n: 1,
            hospitals: [first, { ...first, mrf_id: "M-second-campus" }, ...rest],
            unrated_hospitals: [hospital("993301", 800), hospital("993301", 900, { mrf_id: "M2" })],
          }),
          selectedKey: null,
          onSelect: noop,
          onViewSource: noop,
        }),
      ),
    );
    expect(out).toContain("Rated hospitals (3)");
    expect(out).toContain("No rating for this measure (1)");
    expect(out).toContain("This hospital is included in the published prices (1 price file).");
  });

  it("Charity-Care gate: drafts link only, verified adds excerpt + FPL, null renders no link", () => {
    const draft: FinancialAidExposure = { status: "unverified_draft", policy_url: POLICY_URL };
    const draftOut = html(createElement(FinancialAidGate, { aid: draft }));
    expect(count(draftOut, "<a ")).toBe(1);
    expect(draftOut).toContain(`href="${POLICY_URL}"`);
    expect(draftOut).toContain('rel="noopener noreferrer"');
    expect(text(draftOut).trim()).toBe("Official financial assistance policy");

    const verified: FinancialAidExposure = {
      status: "verified",
      policy_url: POLICY_URL,
      page_number: 3,
      verified_excerpt: "Free care is available up to 200% of the Federal Poverty Level.",
      fpl_free_care_max_pct: 200,
      fpl_discount_max_pct: 300,
    };
    const verifiedOut = text(html(createElement(FinancialAidGate, { aid: verified })));
    expect(verifiedOut).toContain("Official financial assistance policy");
    expect(verifiedOut).toContain("Free care is available up to 200%");
    expect(verifiedOut).toContain("(page 3)");
    expect(verifiedOut).toContain("Discounted care up to 300% of the Federal Poverty Level");

    const none = html(createElement(FinancialAidGate, { aid: null }));
    expect(none).not.toContain("<a");
    expect(text(none)).toContain("No verified financial assistance link on file");
  });
});

describe("Strict vs Relaxed tier badging", () => {
  it("badges every relaxed dimension in chips and hospital rows", () => {
    const base = ratedComparison(false);
    const c = {
      ...base,
      policy_tier: "relaxed" as const,
      relaxed_dimensions: ["methodology" as const, "setting" as const],
      hospitals: base.hospitals.map((h, i) =>
        i === 0 ? { ...h, relaxed_badges: ["methodology: case rate (requested fee schedule)"] } : h,
      ),
    };
    const out = text(
      view(c, { ...IBX, tier: "relaxed", relaxed_dimensions: ["methodology", "setting"] }),
    );
    expect(out).toContain("Includes prices that don't match exactly");
    expect(out).toContain("May differ: how the rate was set");
    expect(out).toContain("May differ: care setting");
    expect(out).toContain(
      "May differ in how the rate was set: case rate (you asked for fee schedule)",
    );
    expect(text(view(ratedComparison(false)))).toContain("Like-for-like prices only");
  });
});

describe("patient-clean output", () => {
  it("cards carry no internals, snapshot_id stays in diagnostics, caveat sits beside prices", () => {
    const c = ratedComparison(false, {
      unrated_hospitals: [
        hospital("993301", 800, {
          financial_aid: { status: "unverified_draft", policy_url: POLICY_URL },
        }),
      ],
      excluded_counts: [{ reason: "sentinel_amount", count: 2 }],
    });
    const out = view(c);
    expect(out).not.toMatch(/Fiber|AsyncResult|TaggedError|claim:/);
    expect(out).not.toContain(SNAP);
    expect(text(out)).toContain("hospital-published facility rates");
    expect(text(out)).toContain("radiologist reading, anesthesiologist");

    const drawer = html(
      createElement(DiagnosticsDrawer, {
        comparison: c,
        catalogSnapshotId: SNAP,
        timings: { catalogMs: 12, compareMs: 34 },
      }),
    );
    expect(drawer).toMatch(/^<details/);
    expect(drawer).not.toContain("<details open");
    expect(text(drawer)).toContain(SNAP);
    expect(text(drawer)).toContain("sentinel_amount: 2");
    expect(text(drawer)).toContain("34 ms");
  });

  it("App shows the synthetic demo banner only for synthetic snapshots", () => {
    for (const synthetic of [true, false]) {
      const catalog = { ...phlCatalog(), is_synthetic_demo: synthetic };
      const params = deriveInitialParams(catalog) as CompareParams;
      const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
      client.setQueryData(["catalog", "", false], { data: catalog, elapsedMs: 5 });
      client.setQueryData(compareQueryKey(params, catalog.snapshot_id), {
        data: ratedComparison(false, {
          is_synthetic_demo: synthetic,
          snapshot_id: catalog.snapshot_id,
        }),
        query: params,
        elapsedMs: 7,
      });
      const out = renderToStaticMarkup(
        createElement(QueryClientProvider, { client }, createElement(App)),
      );
      expect(text(out).includes("Synthetic Demo Data")).toBe(synthetic);
      expect(out).toContain("FairCare");
      expect(out).not.toMatch(/Fiber|AsyncResult|TaggedError|claim:/);
      // snapshot_id appears only inside the collapsed diagnostics drawer.
      const [beforeDrawer] = out.split('data-testid="diagnostics"');
      expect(beforeDrawer).not.toContain(catalog.snapshot_id);
    }
  });

  it("says how many procedures match, up to what one catalog answer holds", () => {
    const catalog = phlCatalog();
    const status = (n: number) =>
      text(
        html(
          createElement(SearchControls, {
            search: "",
            onSearch: noop,
            cms70Only: true,
            onCms70Only: noop,
            procedures: Array.from({ length: n }, (_, i) => phlProcedure(String(i))),
            searching: false,
            catalog,
            selectedProc: catalog.procedures[0],
            onSelectProc: noop,
            params: deriveInitialParams(catalog) as CompareParams,
            onChange: noop,
          }),
        ),
      );
    expect(status(1)).toContain(" 1 match. ");
    expect(status(3)).toContain(" 3 matches. ");
    expect(status(4)).toContain(" 4 matches. See more in the Procedure menu.");
    const page = CatalogQuerySchema.parse({}).limit;
    expect(status(page - 1)).toContain(` ${page - 1} matches.`);
    expect(status(page)).toContain(` ${page} or more matches.`);
  });

  it("handles review edge cases: empty search notice, non-negative chart axis, billing caveat, SyntaxError", () => {
    // S3: SearchControls surfaces an explicit message when search matches 0 procedures.
    const catalog = phlCatalog();
    const params = deriveInitialParams(catalog) as CompareParams;
    const controls = text(
      html(
        createElement(SearchControls, {
          search: "",
          onSearch: noop,
          cms70Only: true,
          onCms70Only: noop,
          procedures: [],
          searching: false,
          catalog,
          selectedProc: catalog.procedures[0],
          onSelectProc: noop,
          params,
          onChange: noop,
        }),
      ),
    );
    // A typed query shows its matches only while the box has focus; the browser test covers that.
    expect(controls).toContain("No match. Your procedure hasn't changed.");

    // S5: Wide price spread (>12.5x) clamps the X axis to >= $0 (no negative dollar ticks).
    const wide = ratedComparison(false, {
      hospitals: [
        hospital("990101", 200, {
          mrf_min_usd: 200,
          mrf_max_usd: 200,
          quality: quality(0.7, 0.6, 0.8),
        }),
        hospital("990102", 4000, {
          mrf_min_usd: 4000,
          mrf_max_usd: 4000,
          quality: quality(1.2, 1.0, 1.4),
        }),
      ],
    });
    const chart = html(
      createElement(ParetoChart, { comparison: wide, selectedKey: null, onSelect: noop }),
    );
    expect(chart).not.toMatch(/-\$[0-9]/);

    // S6: Professional billing class adjusts the caveat away from facility-only phrasing.
    const prof = text(
      html(
        createElement(HospitalList, {
          comparison: wide,
          billingClass: "professional",
          selectedKey: null,
          onSelect: noop,
          onViewSource: noop,
        }),
      ),
    );
    expect(prof).toContain("Facility fees may be billed separately");

    // S7: SyntaxError from non-JSON response never leaks parser internals.
    const syntax = friendlyError(
      new SyntaxError("Unexpected token '<', \"<html>\" is not valid JSON"),
    );
    expect(syntax).not.toContain("Unexpected token");
    expect(syntax).toContain("This information didn't load");
  });

  it("formats PHL payer acronyms, deduplicated LOBs, and double-dot reporting periods", () => {
    expect(formatPayer("bcbs", "commercial")).toBe("BCBS (Commercial)");
    expect(formatPayer("upmc", "medicaid")).toBe("UPMC (Medicaid)");
    expect(formatPayer("unitedhealthcare", "medicare_advantage")).toBe(
      "UnitedHealthcare (Medicare Advantage)",
    );
    expect(formatPayer("pa_health_and_wellness", "medicaid")).toBe(
      "PA Health & Wellness (Medicaid)",
    );
    expect(formatPayer("tricare", "tricare")).toBe("TRICARE");
    expect(formatPayer("medicaid_ffs", "medicaid_ffs")).toBe("Medicaid FFS");
    expect(formatPayer("medicare_ffs", "medicare_ffs")).toBe("Medicare FFS");
    expect(formatReportingPeriod("2023-07-01..2025-06-30")).toBe(
      "July\u00a02023 to June\u00a02025",
    );
    expect(formatReportingPeriod("2023-07-01/2025-06-30")).toBe("July\u00a02023 to June\u00a02025");
  });

  it("renders h1 landmark, integer star-rating Y-axis ticks, and aria-expanded on View source", () => {
    const starQuality = (stars: number): QualityMeasure => ({
      ...quality(stars, null, null),
      measure_id: "HOSPITAL_OVERALL_RATING",
      measure_label: "Hospital overall star rating",
      score_unit: "stars_1_to_5",
      direction: "higher_is_better",
    });
    const starCohort = ratedComparison(false, {
      hospitals: [
        hospital("990101", 1000, { quality: starQuality(3), pareto_nondominated: true }),
        hospital("990102", 2000, { quality: starQuality(4), pareto_nondominated: true }),
      ],
    });
    const chartOut = html(
      createElement(ParetoChart, { comparison: starCohort, selectedKey: null, onSelect: noop }),
    );
    expect(chartOut).not.toMatch(/>2\.92</);
    expect(chartOut).toContain(">3<");
    expect(chartOut).toContain(">4<");
    expect(chartOut).toMatch(
      /aria-label="Synthetic Hospital 990101: median [^"]*higher is better"/,
    );

    const tiedStarCohort = ratedComparison(false, {
      hospitals: [
        hospital("990101", 1000, { quality: starQuality(3), pareto_nondominated: true }),
        hospital("990102", 2000, { quality: starQuality(3), pareto_nondominated: false }),
      ],
    });
    const tiedChartOut = html(
      createElement(ParetoChart, { comparison: tiedStarCohort, selectedKey: null, onSelect: noop }),
    );
    expect(tiedChartOut).toContain(">3<");
    expect(tiedChartOut).not.toMatch(/>2\.9[0-9]</);
    expect(tiedChartOut).not.toMatch(/>3\.0[0-9]</);

    const listOut = html(
      createElement(HospitalList, {
        comparison: starCohort,
        selectedKey: null,
        sourceKey: "M990101:990101",
        onSelect: noop,
        onViewSource: noop,
      }),
    );
    expect(count(listOut, 'aria-expanded="true"')).toBe(1);
    expect(text(listOut)).toMatch(/3 of 5 stars\s+higher is better/i);
    expect(count(listOut, 'aria-expanded="false"')).toBe(1);

    const catalog = phlCatalog();
    const params = deriveInitialParams(catalog) as CompareParams;
    const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
    client.setQueryData(["catalog", "", false], { data: catalog, elapsedMs: 5 });
    client.setQueryData(compareQueryKey(params, catalog.snapshot_id), {
      data: starCohort,
      query: params,
      elapsedMs: 7,
    });
    const appOut = renderToStaticMarkup(
      createElement(QueryClientProvider, { client }, createElement(App)),
    );
    expect(appOut).toMatch(/<h1[^>]*>FairCare<\/h1>/);
  });
});

describe("dates", () => {
  const zone = process.env.TZ;
  afterAll(() => {
    if (zone === undefined) delete process.env.TZ;
    else process.env.TZ = zone;
  });

  it.each(["America/New_York", "Asia/Tokyo"])("never move the day in %s", (tz) => {
    process.env.TZ = tz;
    expect(formatDay("2026-11-01").replaceAll("\u00a0", " ")).toBe("Nov 1, 2026");
    expect(formatDay("2026-11-01T00:00:00Z").replaceAll("\u00a0", " ")).toBe("Nov 1, 2026");
    expect(formatReportingPeriod("2023-07-01/2025-06-30").replaceAll("\u00a0", " ")).toBe(
      "July 2023 to June 2025",
    );
  });
});

describe("price position", () => {
  it.each([
    [0, false, "Lowest of 5 price files"],
    [0.25, false, "2nd lowest of 5 price files"],
    [0.5, false, "3rd lowest of 5 price files"],
    [1, false, "Highest of 5 price files"],
    [0, true, "Lowest of 5 price files (tied)"],
    [0.75, true, "4th lowest of 5 price files (tied)"],
  ] as const)("words rank %s (tied: %s)", (rank, tied, expected) => {
    expect(priceRankText(rank, 5, tied)).toBe(expected);
  });

  it("says tied only when another price file has the same rank", () => {
    const a = hospital("990101", 900, { price_percentile_rank: 0 });
    const sameFile = { ...a, ccn: "990102" };
    const otherFile = hospital("990103", 900, { price_percentile_rank: 0 });
    expect(rankTied(a, [a, sameFile])).toBe(false);
    expect(rankTied(a, [a, sameFile, otherFile])).toBe(true);
  });
});
