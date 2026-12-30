import { isDeepStrictEqual } from "node:util";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CatalogResult } from "../src/shared/schemas.js";
import type { CompareParams } from "../src/web/api.js";
import { SavedComparisons } from "../src/web/components/SavedComparisons.js";
import {
  compareContextLabel,
  contextFacts,
  deriveInitialParams,
  drugBillingOptions,
  drugModifierOptions,
  isReadyToCompare,
  type Procedure,
  type SearchParams,
  settleChoices,
  syncParamsForAmountBasis,
  syncParamsForDrugBilling,
  syncParamsForPayer,
  syncParamsForProcedure,
} from "../src/web/format.js";
import {
  comparisonKey,
  decodeComparison,
  describeChoices,
  encodeComparison,
  isOffered,
  parseSaved,
  readSaved,
  readTab,
  SAVED_KEY,
  type TabChoices,
  writeSaved,
  writeTab,
} from "../src/web/saved.js";
import { CPT_00100_QUERY } from "./fixtures/worked-comparison/build-fixture.js";

const strict = CPT_00100_QUERY as CompareParams;
const drug: CompareParams = {
  ...strict,
  code_type: "NDC",
  billing_code: "00002-0800-01",
  methodology: "percent & other/charges",
  modifiers: "JW,26",
  drug_unit: "10",
  drug_type: "ML",
  tier: "relaxed",
  relaxed_dimensions: ["setting", "methodology"],
};
const shared = { snapshot_id: "synthetic-worked-v1", params: strict };
const link = encodeComparison(shared);
const edited = (change: (params: URLSearchParams) => void) => {
  const params = new URLSearchParams(link.slice(1));
  change(params);
  return `#${params}`;
};

describe("comparison links", () => {
  it.each([strict, drug])("restores every choice and the snapshot", (params) => {
    const state = { snapshot_id: "synthetic-worked-v1", params };
    expect(decodeComparison(encodeComparison(state))).toEqual(state);
  });

  it("says what the page picked, without making it another comparison", () => {
    const picked = { ...shared, picked: ["insurance", "billing"] as const };
    const said = encodeComparison(picked);
    expect(decodeComparison(said)).toEqual(picked);
    expect(comparisonKey(said)).toBe(link);
    // A link from before says nothing, which means the person chose it all.
    expect(link).not.toContain("picked");
    expect(decodeComparison(link)).not.toHaveProperty("picked");
    expect(encodeComparison({ ...shared, picked: [] })).toBe(link);
    // Cutting it off must not turn a page pick into somebody's choice.
    for (let end = said.indexOf("&picked"); end < said.lastIndexOf("="); end++)
      expect(decodeComparison(said.slice(0, end))).toBe("invalid");
  });

  it("ignores fragments that aren't comparisons", () => {
    expect(decodeComparison("")).toBeNull();
    expect(decodeComparison("#hospitals-heading")).toBeNull();
  });

  it.each([
    ["another version", edited((p) => p.set("compare", "2"))],
    ["a missing choice", edited((p) => p.delete("payer_canonical"))],
    ["an empty choice", edited((p) => p.set("billing_code", ""))],
    ["a missing snapshot", edited((p) => p.set("snapshot_id", ""))],
    ["an unknown field", edited((p) => p.append("price", "1"))],
    ["a repeated field", edited((p) => p.append("setting", "inpatient"))],
    ["an unknown setting", edited((p) => p.set("setting", "home"))],
    ["an unknown price type", edited((p) => p.set("amount_basis", "toString"))],
    ["an oversized value", edited((p) => p.set("measure_id", "x".repeat(301)))],
    ["strict with relaxed fields", edited((p) => p.set("relaxed_dimensions", "setting"))],
    ["relaxed with no fields", edited((p) => p.set("tier", "relaxed"))],
    [
      "a field that can't be relaxed",
      edited((p) => {
        p.set("tier", "relaxed");
        p.set("relaxed_dimensions", "setting,payer_canonical");
      }),
    ],
    ["an unknown page pick", edited((p) => p.set("picked", "billing,setting"))],
    ["an empty list of page picks", edited((p) => p.set("picked", ""))],
    ["a cut-off link", link.slice(0, -40)],
    ["broken escapes", "#compare=%E0%A4%A"],
  ])("rejects %s", (_, hash) => {
    expect(decodeComparison(hash)).toBe("invalid");
  });

  it("names the payer, plan type and snapshot among the shared choices", () => {
    expect(describeChoices(shared)).toEqual(
      expect.arrayContaining([
        ["Insurance payer", "Synthetic Payer A"],
        ["Plan type", "Commercial"],
        ["Data snapshot", "synthetic-worked-v1"],
      ]),
    );
  });

  it("says a relaxed choice may vary, apart from what was asked for", () => {
    const relaxed: CompareParams = {
      ...strict,
      tier: "relaxed",
      relaxed_dimensions: ["setting", "billing_class", "methodology"],
    };
    const setting = "May vary (you asked for Outpatient)";
    const fee = "May vary (you asked for Facility (hospital) fee)";
    const methodology = "May vary (you asked for Fee Schedule)";
    expect(describeChoices({ ...shared, params: relaxed })).toEqual(
      expect.arrayContaining([
        ["Care setting", setting],
        ["Which fees are included", fee],
        ["How the rate was set", methodology],
      ]),
    );
    expect(contextFacts(relaxed)).toEqual(
      expect.arrayContaining([
        ["Setting", setting],
        ["Fee", fee],
        ["How the rate was set", methodology],
      ]),
    );
    // A choice that was not relaxed still reads as it was asked for.
    const one: CompareParams = { ...relaxed, relaxed_dimensions: ["setting"] };
    expect(contextFacts(one)).toEqual(
      expect.arrayContaining([
        ["Setting", setting],
        ["Fee", "Facility (hospital) fee"],
      ]),
    );
    expect(contextFacts(one).map(([label]) => label)).not.toContain("How the rate was set");
    // Nothing was asked for when the hospital's own price has no method.
    expect(
      describeChoices({ ...shared, params: { ...relaxed, methodology: null } }),
    ).toContainEqual(["How the rate was set", "May vary"]);
  });

  it("only accepts choices the snapshot offers", () => {
    const proc = {
      code_type: "CPT",
      billing_code: "00100",
      available_methodologies: ["fee_schedule"],
      available_drug_billing: [],
    } as unknown as Procedure;
    const catalog = {
      payers: [{ payer_canonical: "synthetic_payer_a", line_of_business: "commercial" }],
      measures: [{ measure_id: "PSI_90", reporting_period: strict.reporting_period }],
    } as Parameters<typeof isOffered>[2];
    expect(isOffered(strict, proc, catalog)).toBe(true);
    for (const change of [
      { payer_canonical: "other" },
      { line_of_business: "medicaid" },
      { measure_id: "other" },
      { reporting_period: "1999" },
      { methodology: "call 555-0100" },
      { modifiers: "26" },
      { drug_unit: "1" },
    ])
      expect(isOffered({ ...strict, ...change }, proc, catalog), JSON.stringify(change)).toBe(
        false,
      );
  });
});

describe("choices a link may contain", () => {
  const option = (over: object) => ({
    payer_canonical: "payer_a",
    line_of_business: "commercial",
    amount_basis: "negotiated_dollar",
    setting: "outpatient",
    billing_class: "facility",
    methodology: "fee_schedule",
    modifiers: null,
    drug_unit: "1",
    drug_type: "ML",
    ...over,
  });
  const procedure = (code_type: string, billing_code: string, over: object = {}) => ({
    code_type,
    billing_code,
    consumer_label: null,
    description: null,
    is_cms70: false,
    cms70_category: null,
    available_mrf_count: 2,
    available_amount_bases: ["negotiated_dollar", "discounted_cash", "gross_charge"],
    available_settings: ["inpatient", "outpatient"],
    available_billing_classes: ["facility", "professional"],
    available_methodologies: [null, "case_rate", "fee_schedule"],
    available_drug_billing: [],
    match_score: 0,
    ...over,
  });
  const drugProc = procedure("NDC", "1", {
    available_drug_billing: [
      option({ modifiers: "JW" }),
      option({ modifiers: "JW", drug_unit: "10" }),
      option({ modifiers: "JZ", drug_type: "UN" }),
      option({ methodology: "case_rate" }),
      option({ setting: "inpatient", modifiers: "26", drug_unit: null, drug_type: null }),
      option({
        payer_canonical: "self_pay",
        line_of_business: "self_pay",
        amount_basis: "discounted_cash",
        methodology: null,
      }),
    ],
    available_relaxed_drug_billing: [option({ modifiers: "TB", drug_unit: "2" })],
  });
  const catalog = {
    snapshot_id: "synthetic",
    is_synthetic_demo: true,
    procedures: [drugProc, procedure("CPT", "2")],
    payers: [
      ["payer_a", "commercial"],
      ["payer_b", "medicaid"],
      ["self_pay", "self_pay"],
      ["hospital_standard", "other"],
    ].map(([payer_canonical, line_of_business]) => ({
      payer_canonical,
      line_of_business,
      mrf_count: 1,
    })),
    measures: [
      { measure_id: "PSI_90", reporting_period: "2024", rated_distinct_mrf_count: 2 },
      { measure_id: "OTHER", reporting_period: "2023", rated_distinct_mrf_count: 1 },
    ],
  } as unknown as CatalogResult;
  const find = (p: SearchParams, from = catalog) =>
    from.procedures.find((x) => x.billing_code === p.billing_code) as Procedure;

  /** Every next state one control in the filters can produce. */
  function nextStates(p: SearchParams): SearchParams[] {
    const proc = find(p);
    const sync = (over: Partial<CompareParams>) =>
      syncParamsForDrugBilling({ ...p, ...over } as CompareParams, proc);
    const dims = ["modifiers", "drug_unit", "code_set_signature", "methodology"] as const;
    return [
      ...catalog.procedures.map((x) => syncParamsForProcedure(p, x, catalog)),
      ...catalog.payers.map((x) => syncParamsForPayer(p, x, proc)),
      ...(["negotiated_dollar", "discounted_cash", "gross_charge"] as const).map((x) =>
        syncParamsForAmountBasis(p, x, proc, catalog.payers),
      ),
      ...(["inpatient", "outpatient"] as const).map((setting) => sync({ setting })),
      ...proc.available_methodologies.map((methodology) => sync({ methodology })),
      ...drugModifierOptions(proc, p as CompareParams).map((modifiers) => sync({ modifiers })),
      ...drugBillingOptions(proc, p as CompareParams).map((pair) => ({ ...p, ...pair })),
      sync({ tier: "strict", relaxed_dimensions: [] }),
      ...dims.flatMap((dim) => {
        const on = p.relaxed_dimensions.includes(dim);
        const relaxed_dimensions = on
          ? p.relaxed_dimensions.filter((d) => d !== dim)
          : [...p.relaxed_dimensions, dim];
        return relaxed_dimensions.length ? [sync({ tier: "relaxed", relaxed_dimensions })] : [];
      }),
    ];
  }
  function reachable() {
    const start = deriveInitialParams(catalog) as SearchParams;
    const seen = new Map([[JSON.stringify(start), start]]);
    for (const state of seen.values())
      for (const next of nextStates(state)) seen.set(JSON.stringify(next), next);
    return [...seen.values()];
  }
  const accepted = (p: CompareParams, from = catalog) => {
    const decoded = decodeComparison(encodeComparison({ snapshot_id: "synthetic", params: p }));
    if (!decoded || decoded === "invalid") return false;
    const [actual, expected] = [decoded.params, p].map((x) => ({
      ...x,
      relaxed_dimensions: [...x.relaxed_dimensions].sort(),
    }));
    // Vitest matchers are slow over thousands of states, so they only run to explain a mismatch.
    if (!isDeepStrictEqual(actual, expected)) expect(actual).toEqual(expected);
    return isOffered(decoded.params, find(p, from), from);
  };

  it("round-trips class and measure changes with multiple relaxed fields", () => {
    const initial = deriveInitialParams({
      ...catalog,
      procedures: catalog.procedures.slice(1),
    }) as CompareParams;
    for (const change of [
      { billing_class: "professional" as const },
      { measure_id: "OTHER", reporting_period: "2023" },
    ]) {
      const next = syncParamsForDrugBilling(
        {
          ...initial,
          ...change,
          tier: "relaxed",
          relaxed_dimensions: ["code_set_signature", "methodology"],
        },
        find(initial),
      );
      expect(isReadyToCompare(next) && accepted(next)).toBe(true);
    }
  });

  it("accepts every state the filters can reach, before and after a refresh", {
    timeout: 30_000,
  }, () => {
    const states = reachable();
    const withRetained = states.filter(
      (p) => p.relaxed_dimensions.includes("modifiers") && p.modifiers !== null,
    );
    expect(withRetained.length).toBeGreaterThan(0);
    const refreshed = {
      ...catalog,
      procedures: [
        { ...drugProc, available_drug_billing: [option({})], available_relaxed_drug_billing: [] },
        catalog.procedures[1],
      ],
    } as CatalogResult;
    const wronglyRejected: string[] = [];
    for (const state of states) {
      if (isReadyToCompare(state) && !accepted(state)) wronglyRejected.push(JSON.stringify(state));
      const after = settleChoices(
        { snapshot_id: "before", params: state, picked: ["billing"] },
        find(state, refreshed),
        refreshed,
      );
      if (after && isReadyToCompare(after.params) && !accepted(after.params, refreshed))
        wronglyRejected.push(`after refresh ${JSON.stringify(after.params)}`);
    }
    expect(wronglyRejected.slice(0, 5), `${wronglyRejected.length} wrongly rejected`).toEqual([]);
  });

  it("rejects unpublished text in any free-form choice, relaxed or not", {
    timeout: 30_000,
  }, () => {
    const text = "Total cost: $5.00";
    const fields = [
      "methodology",
      "modifiers",
      "drug_unit",
      "drug_type",
      "payer_canonical",
      "line_of_business",
      "measure_id",
      "reporting_period",
    ];
    const ready = reachable().filter(isReadyToCompare);
    expect(ready.length).toBeGreaterThan(0);
    const wronglyAccepted = ready.flatMap((state) =>
      fields
        .filter((field) => accepted({ ...state, [field]: text }))
        .map((field) => `${field} ${JSON.stringify(state)}`),
    );
    expect(wronglyAccepted.slice(0, 5), `${wronglyAccepted.length} wrongly accepted`).toEqual([]);
  });

  it("keeps having no modifier when modifiers are relaxed", () => {
    const only = { ...drugProc, available_drug_billing: [option({ modifiers: "JW" })] };
    const params = {
      ...strict,
      ...option({}),
      code_type: "NDC",
      billing_code: "1",
      tier: "relaxed",
      relaxed_dimensions: ["modifiers"],
    } as CompareParams;
    expect(syncParamsForDrugBilling(params, only as unknown as Procedure).modifiers).toBeNull();
  });

  it("encodes relaxed fields in one order", () => {
    const encode = (relaxed_dimensions: CompareParams["relaxed_dimensions"]) =>
      encodeComparison({
        ...shared,
        params: { ...strict, tier: "relaxed", relaxed_dimensions },
      });
    expect(encode(["modifiers", "setting"])).toBe(encode(["setting", "modifiers"]));
  });

  it.each(["constructor", "toString", "__proto__", "hasOwnProperty"])(
    "labels %s as plain text",
    (name) => {
      const params = {
        ...strict,
        payer_canonical: name,
        line_of_business: name,
        setting: name,
        billing_class: name,
        amount_basis: name,
        tier: "relaxed",
        relaxed_dimensions: [name],
      } as unknown as CompareParams;
      expect(compareContextLabel(params)).not.toMatch(/function|object/i);
      for (const [, value] of describeChoices({ snapshot_id: "x", params }))
        expect(value).not.toMatch(/function|\[object/i);
    },
  );
});

describe("saved comparisons", () => {
  afterEach(() => vi.unstubAllGlobals());
  const store = (raw: string | null) =>
    vi.stubGlobal("localStorage", { getItem: (key: string) => (key === SAVED_KEY ? raw : null) });

  it("keeps unreadable storage visible instead of failing or discarding it", () => {
    store(null);
    expect(readSaved()).toEqual([]);
    for (const raw of ["{oops", '{"a":1}', "null"]) {
      store(raw);
      expect(readSaved()).toEqual([JSON.stringify(raw)]);
      expect(parseSaved(JSON.stringify(raw))).toBeNull();
    }
  });

  it("rejects damaged and outdated entries one at a time", () => {
    const entry = { name: "Example", saved_at: "2026-12-24T00:00:00.000Z", link };
    expect(parseSaved(JSON.stringify(entry))).toEqual({ ...entry, comparison: shared });
    for (const bad of [
      null,
      7,
      {},
      { ...entry, name: 5 },
      { ...entry, saved_at: "yesterday" },
      { ...entry, link: "javascript:alert(1)" },
      { ...entry, link: link.replace("compare=1", "compare=0") },
    ])
      expect(parseSaved(JSON.stringify(bad))).toBeNull();
  });

  it("lists and rewrites entries nested too deeply to serialize", () => {
    const good = { name: "Good entry", saved_at: "2026-12-24T00:00:00.000Z", link };
    let raw = `[${"[".repeat(100_000)}${"]".repeat(100_000)},${JSON.stringify(good)}]`;
    vi.stubGlobal("localStorage", {
      getItem: () => raw,
      setItem: (_: string, value: string) => {
        raw = value;
      },
    });
    const items = readSaved();
    expect(items).toHaveLength(2);
    const html = renderToStaticMarkup(
      createElement(SavedComparisons, {
        items,
        snapshotId: null,
        onRemove: () => true,
      }),
    );
    expect(html).toContain("Good entry");
    expect(html).toContain("Delete unreadable comparison");
    expect(writeSaved(items.slice(1))).toBe(true);
    expect(JSON.parse(raw)).toEqual([good]);
  });

  it("reports blocked or full storage", () => {
    vi.stubGlobal("localStorage", {
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {
        throw new Error("full");
      },
    });
    expect(readSaved()).toEqual([]);
    expect(writeSaved([])).toBe(false);
  });
});

describe("this tab's choices", () => {
  const comparison = {
    snapshot_id: "demo",
    params: {
      code_type: "CPT",
      billing_code: "00100",
      setting: "outpatient",
      billing_class: "facility",
      amount_basis: "negotiated_dollar",
      methodology: null,
      modifiers: null,
      drug_unit: null,
      drug_type: null,
      payer_canonical: "ibx",
      line_of_business: "commercial",
      measure_id: "PSI_90",
      reporting_period: "2023-07-01/2025-06-30",
      tier: "strict",
      relaxed_dimensions: [],
    },
  } as const;
  const empty = { search: "", cms70Only: false, comparison: null };
  const entry = (state: unknown = null) => {
    const history = {
      state,
      replaceState: (next: unknown) => {
        history.state = structuredClone(next);
      },
    };
    vi.stubGlobal("window", { history });
  };
  afterEach(() => vi.unstubAllGlobals());

  it("comes back as it was written", () => {
    entry();
    const choices = { search: "stay", cms70Only: true, comparison: { ...comparison } };
    writeTab(choices as unknown as TabChoices);
    expect(readTab()).toEqual(choices);
  });

  it("keeps a drug that waits for its quantity apart from one without a quantity", () => {
    entry();
    const without = { ...comparison, params: { ...comparison.params } };
    const waiting = {
      ...comparison,
      params: { ...comparison.params, drug_unit: undefined, drug_type: undefined },
      picked: ["billing"],
    };
    for (const comparison of [without, waiting]) {
      const choices = { search: "", cms70Only: false, comparison } as unknown as TabChoices;
      writeTab(choices);
      expect(readTab()).toStrictEqual(choices);
    }
  });

  it.each([
    "not an object",
    null,
    [],
    { search: 1, cms70Only: false },
    { search: "x", cms70Only: "no" },
  ])("ignores a damaged or unknown state: %j", (state) => {
    entry(state);
    expect(readTab()).toEqual(empty);
  });

  it("drops a comparison saved by another version and keeps the search", () => {
    entry({ search: "x", cms70Only: false, link: "#compare=0&billing_code=00100" });
    expect(readTab()).toEqual({ ...empty, search: "x" });
  });

  it("does not break when the browser refuses", () => {
    vi.stubGlobal("window", {
      history: {
        get state() {
          throw new Error("blocked");
        },
        replaceState: () => {
          throw new Error("blocked");
        },
      },
    });
    expect(readTab()).toEqual(empty);
    expect(() => writeTab(empty)).not.toThrow();
  });
});
