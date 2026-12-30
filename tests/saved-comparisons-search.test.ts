import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import {
  type CatalogResult,
  CompareQuerySchema,
  type QueryInterpretResponse,
} from "../src/shared/schemas.js";
import { App } from "../src/web/App.js";
import { ApiError, type CompareParams, compareQueryKey } from "../src/web/api.js";
import { ProvenancePanel } from "../src/web/components/ProvenancePanel.js";
import { SavedComparisons } from "../src/web/components/SavedComparisons.js";
import {
  InterpretConfirmationPanel,
  SearchControls,
} from "../src/web/components/SearchControls.js";
import {
  deriveInitialParams,
  type PagePick,
  type Procedure,
  settleChoices,
  syncParamsForProcedure,
} from "../src/web/format.js";
import { encodeComparison } from "../src/web/saved.js";

const outpatient = {
  code_type: "CPT",
  billing_code: "00100",
  available_settings: ["outpatient"],
  available_amount_bases: ["negotiated_dollar", "allowed_amount", "v3_allowed_median"],
  available_billing_classes: ["facility"],
  available_methodologies: ["fee_schedule"],
  available_drug_billing: [],
  available_mrf_count: 2,
} as unknown as Procedure;
const inpatient = {
  ...outpatient,
  code_type: "MS-DRG",
  billing_code: "001",
  available_settings: ["inpatient"],
  available_amount_bases: ["discounted_cash"],
};
const catalog = {
  snapshot_id: "demo",
  procedures: [outpatient, inpatient],
  payers: [
    { payer_canonical: "plan", line_of_business: "commercial" },
    { payer_canonical: "self_pay", line_of_business: "self_pay" },
  ],
  measures: [{ measure_id: "PSI_90", reporting_period: "2024", rated_distinct_mrf_count: 1 }],
} as unknown as CatalogResult;
const params = deriveInitialParams(catalog) as CompareParams;
const unavailable = {
  ...outpatient,
  billing_code: "99999",
  available_amount_bases: ["allowed_amount"],
} as Procedure;
const controls = (p: CompareParams) =>
  renderToStaticMarkup(
    createElement(SearchControls, {
      catalog,
      params: p,
      selectedProc: outpatient,
      procedures: [...catalog.procedures, unavailable],
      search: "",
      searching: false,
      cms70Only: false,
      onSearch: vi.fn(),
      onCms70Only: vi.fn(),
      onSelectProc: vi.fn(),
      onChange: vi.fn(),
    }),
  );
it("offers only API price types while retaining actual allowed medians", () => {
  const html = controls(params);
  expect(CompareQuerySchema.safeParse({ ...params, amount_basis: "allowed_amount" }).success).toBe(
    false,
  );
  expect(html).toContain('value="negotiated_dollar"');
  expect(html).toContain('value="v3_allowed_median"');
  expect(html).not.toContain('value="allowed_amount"');
  for (const amount_basis of ["negotiated_dollar", "v3_allowed_median"]) {
    expect(CompareQuerySchema.safeParse({ ...params, amount_basis }).success).toBe(true);
  }
});
it("marks an unsupported current price type for correction", () => {
  const html = controls({ ...params, amount_basis: "allowed_amount" } as unknown as CompareParams);
  expect(html).toContain('aria-invalid="true"');
  expect(html).toContain("Choose another price type");
});
it.each([null, "outpatient"] as const)("shows effective care and payer for hint %s", (setting) => {
  const panel = (procedure: Procedure) =>
    renderToStaticMarkup(
      createElement(InterpretConfirmationPanel, {
        result: {
          mode: "ai",
          candidates: { procedures: [procedure], setting, payer: null, amount_basis: null },
        } as QueryInterpretResponse,
        params,
        catalog,
        selectedProc: outpatient,
        onApply: vi.fn(),
        onDismiss: vi.fn(),
      }),
    );
  const html = panel(inpatient);
  expect(html).toContain("Inpatient");
  // This procedure has only a cash price, but the words asked for no change of insurance.
  expect(html).toContain("Plan (Commercial)");
  expect(html).toContain("Negotiated rate");
  expect(html).toContain("CMS");
  expect(panel(outpatient)).toContain("Outpatient");
});
it("distinguishes saved measures, methodologies and matching rules in both actions", () => {
  const items = [
    params,
    {
      ...params,
      measure_id: "OTHER",
      reporting_period: "2023",
      methodology: "case_rate",
      tier: "relaxed" as const,
      relaxed_dimensions: ["setting" as const],
    },
  ].map((p) =>
    JSON.stringify({
      name: "Example",
      saved_at: "2026-12-01T12:00:00Z",
      link: encodeComparison({ snapshot_id: "demo", params: p }),
    }),
  );
  const html = renderToStaticMarkup(
    createElement(SavedComparisons, {
      items,
      snapshotId: "demo",
      onRemove: vi.fn(),
    }),
  );
  for (const tag of ["a", "button"]) {
    const labels = [...html.matchAll(new RegExp(`<${tag} [^>]*aria-label="([^"]+)"`, "g"))].map(
      (m) => m[1],
    );
    expect(labels).toHaveLength(2);
    expect(labels[0]).toContain("PSI_90");
    for (const value of ["OTHER", "2023", "Case Rate", "May differ"])
      expect(labels[1]).toContain(value);
  }
});

it.each([400, 500])("only retries transient failures on remount (HTTP %i)", async (status) => {
  const client = new QueryClient();
  client.setQueryData(["catalog", "", false], { data: catalog });
  await client.prefetchQuery({
    queryKey: compareQueryKey(params, catalog.snapshot_id),
    queryFn: async () => {
      throw new ApiError(status, "Comparison failed");
    },
    retry: false,
  });
  const html = renderToStaticMarkup(
    createElement(QueryClientProvider, { client }, createElement(App)),
  );
  if (status === 400) {
    expect(html).toContain("Comparison failed");
    expect(html).toContain(">Review filters</button>");
    expect(html).not.toContain(">Retry</button>");
  } else expect(html).toContain("Loading hospital prices");
  client.clear();
});

it("offers helper recovery when the health check fails", async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retryOnMount: false } } });
  client.setQueryData(["catalog", "", false], { data: catalog });
  await client.prefetchQuery({
    queryKey: ["health"],
    queryFn: async () => {
      throw new Error("offline");
    },
    retry: false,
  });
  const html = renderToStaticMarkup(
    createElement(QueryClientProvider, { client }, createElement(App)),
  );
  expect(html).toContain("Retry helper");
  expect(html).not.toContain("Checking whether AI assistance is on");
  client.clear();
});

it("reserves cold form and price space and pauses a pending source offline", () => {
  const client = new QueryClient();
  const app = () =>
    renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(App)));
  const cold = app();
  expect(cold).toContain("Loading procedures");
  expect(cold).toContain("placeholder-block");
  expect(cold).not.toContain("No comparable prices");
  client.setQueryData(["catalog", "", false], { data: catalog });
  const prices = app();
  expect(prices).toContain("Loading hospital prices");
  expect(prices).toContain("placeholder-block");
  const online = onlineManager.isOnline();
  try {
    onlineManager.setOnline(false);
    const source = renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client },
        createElement(ProvenancePanel, { params: { snapshot_id: "demo", mrf_id: "file" } }),
      ),
    );
    expect(source).toContain("Source details paused");
    expect(source).not.toContain("Loading source details");
  } finally {
    onlineManager.setOnline(online);
    client.clear();
  }
});

it("rejects a direct switch to a procedure without any supported price type", () => {
  expect(syncParamsForProcedure(params, inpatient, catalog)).toMatchObject({ billing_code: "001" });
  expect(deriveInitialParams({ ...catalog, procedures: [unavailable, outpatient] })).toEqual(
    params,
  );
  expect(deriveInitialParams({ ...catalog, procedures: [unavailable] })).toBeNull();
  expect(() => syncParamsForProcedure(params, unavailable, catalog)).toThrow(/unavailable/i);
  const html = controls(params);
  expect(html).toMatch(/<option [^>]*disabled=""[^>]*>[^<]*99999[^<]*unavailable/i);
});

it("does not offer the previous comparison for an unavailable helper candidate", () => {
  const html = renderToStaticMarkup(
    createElement(InterpretConfirmationPanel, {
      result: {
        mode: "ai",
        candidates: {
          procedures: [unavailable],
          setting: "outpatient",
          payer: catalog.payers[0],
          amount_basis: null,
        },
      } as QueryInterpretResponse,
      params,
      catalog,
      selectedProc: outpatient,
      onApply: vi.fn(),
      onDismiss: vi.fn(),
    }),
  );
  expect(html).toContain("No supported price type");
  expect(html).not.toContain("Apply these filters");
  expect(html).not.toContain("Care setting");
});

const billingChoices = [
  { drug_unit: "10", drug_type: "ML" },
  { drug_unit: null, drug_type: null },
];
it.each(billingChoices)(
  "retains restored $drug_unit/$drug_type after changing only the measure and refreshing",
  (pair) => {
    const saved = {
      ...params,
      code_type: "NDC",
      billing_code: "00002-0800-01",
      ...pair,
    } as CompareParams;
    const drug = {
      ...outpatient,
      code_type: saved.code_type,
      billing_code: saved.billing_code,
      available_drug_billing: billingChoices.map((choice) => ({ ...saved, ...choice })),
    } as Procedure;
    const refreshed = {
      ...catalog,
      snapshot_id: "new",
      procedures: [drug],
      measures: catalog.measures.map((measure) => ({ ...measure, measure_id: "OTHER" })),
    };
    const { snapshot_id } = catalog;
    const restored = settleChoices({ snapshot_id, params: saved }, drug, catalog);
    expect(restored?.picked).toEqual([]);
    const changed = { ...saved, measure_id: "OTHER" };
    const after = (picked: PagePick[], proc = drug) =>
      settleChoices({ snapshot_id, params: changed, picked }, proc, refreshed);
    expect(after([])).toMatchObject({ picked: [], params: { measure_id: "OTHER", ...pair } });
    expect(after(["billing"])).toMatchObject({ picked: ["billing"] });
    expect(after(["billing"])?.params.drug_unit).toBeUndefined();
    const other = { ...drug, billing_code: "00002-0800-02" };
    expect(after([], other)?.params.drug_unit).toBeUndefined();
  },
);

it("does not restore a missing unit published only for another payer", () => {
  const saved = { ...params, code_type: "NDC", billing_code: "00002-0800-01" } as CompareParams;
  const drug = {
    ...outpatient,
    code_type: saved.code_type,
    billing_code: saved.billing_code,
    available_drug_billing: [{ ...saved, payer_canonical: "another-plan" }],
  } as Procedure;
  const { snapshot_id } = catalog;
  const restored = settleChoices({ snapshot_id, params: saved }, drug, catalog);
  if (!restored) throw new Error("The saved comparison was dropped");
  expect(restored.picked).toEqual(["billing"]);
  const updated = {
    ...drug,
    available_drug_billing: billingChoices.map((choice) => ({ ...saved, ...choice })),
  } as Procedure;
  const after = settleChoices(restored, updated, { ...catalog, snapshot_id: "new" });
  expect(after?.params).toMatchObject({ drug_unit: undefined, drug_type: undefined });
});

it("hides cached results and actions belonging to another procedure", () => {
  const client = new QueryClient();
  client.setQueryData(["catalog", "", false], { data: catalog });
  client.setQueryData(compareQueryKey(params, catalog.snapshot_id), {
    data: { snapshot_id: catalog.snapshot_id },
    query: { ...params, billing_code: "99999" },
  });
  const html = renderToStaticMarkup(
    createElement(QueryClientProvider, { client }, createElement(App)),
  );
  expect(html).toContain("00100");
  expect(html).not.toContain("Comparison summary");
  expect(html).not.toContain(">Save</button>");
  client.clear();
});
