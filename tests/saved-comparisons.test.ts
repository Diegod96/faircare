import { afterEach, describe, expect, it, vi } from "vitest";
import type { CompareParams } from "../src/web/api.js";
import type { Procedure } from "../src/web/format.js";
import {
  decodeComparison,
  describeChoices,
  encodeComparison,
  isOffered,
  parseSaved,
  readSaved,
  SAVED_KEY,
  writeSaved,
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

describe("saved comparisons", () => {
  afterEach(() => vi.unstubAllGlobals());
  const store = (raw: string | null) =>
    vi.stubGlobal("localStorage", { getItem: (key: string) => (key === SAVED_KEY ? raw : null) });

  it("keeps unreadable storage visible instead of failing or discarding it", () => {
    store(null);
    expect(readSaved()).toEqual([]);
    for (const raw of ["{oops", '{"a":1}', "null"]) {
      store(raw);
      expect(readSaved()).toEqual([raw]);
      expect(parseSaved(raw)).toBeNull();
    }
  });

  it("rejects damaged and outdated entries one at a time", () => {
    const entry = { name: "Example", saved_at: "2026-12-24T00:00:00.000Z", link };
    expect(parseSaved(entry)).toEqual({ ...entry, comparison: shared });
    for (const bad of [
      null,
      7,
      {},
      { ...entry, name: 5 },
      { ...entry, saved_at: "yesterday" },
      { ...entry, link: "javascript:alert(1)" },
      { ...entry, link: link.replace("compare=1", "compare=0") },
    ])
      expect(parseSaved(bad)).toBeNull();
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
