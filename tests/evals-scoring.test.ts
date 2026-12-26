import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { scoreBrief } from "../evals/brief-score.js";
import { loadInterpretCases, type RunCases } from "../evals/cases-io.js";
import { renderReport as render, renderReadthrough, unknownCosts } from "../evals/report.js";
import { type SystemScore, scoreInterpret } from "../evals/score.js";
import {
  bootstrap,
  type Interval,
  mcnemarExact,
  median,
  percentile,
  seededRandom,
  wilson95,
} from "../evals/stats.js";
import {
  type BriefRow,
  BriefRowSchema,
  type InterpretCase,
  InterpretCaseSchema,
  type InterpretRow,
  InterpretRowSchema,
  type RunFile,
  RunFileSchema,
} from "../evals/types.js";

// Some reports are rendered many times over, which is slow on CI.
vi.setConfig({ testTimeout: 20_000 });

const MODEL = "test:model-a";
const OTHER = "test:model-b";
const RIGHT = "CPT:11111";
const WRONG = ["CPT:90001", "CPT:90002", "CPT:90003"];

const emptyTerms = {
  procedure_query: "scan",
  billing_code: null,
  payer_hint: null,
  setting: null,
  self_pay: null,
};

type CaseOverrides = Omit<Partial<InterpretCase>, "expect"> & {
  expect?: Partial<InterpretCase["expect"]>;
};
const makeCase = (id: string, { expect: labels, ...rest }: CaseOverrides = {}): InterpretCase =>
  InterpretCaseSchema.parse({
    id,
    category: "lay",
    query: `question ${id}`,
    accept: [RIGHT],
    expect: {
      billing_code: null,
      payer_hint: null,
      payer: null,
      setting: null,
      self_pay: false,
      ...labels,
    },
    oracle: emptyTerms,
    group: id,
    reviewed: true,
    ...rest,
  });

type RowOverrides = Omit<Partial<InterpretRow>, "terms"> & {
  terms?: Partial<NonNullable<InterpretRow["terms"]>> | null;
};
const makeRow = (case_id: string, { terms, ...rest }: RowOverrides = {}): InterpretRow =>
  InterpretRowSchema.parse({
    case_id,
    system: MODEL,
    repeat: 1,
    mode: "ai",
    failure: null,
    terms: terms === null ? null : { ...emptyTerms, ...terms },
    codes: [RIGHT],
    payer: null,
    setting: null,
    self_pay: false,
    latency_ms: 100,
    input_tokens: 10,
    output_tokens: 5,
    cost_usd: 0.001,
    ...rest,
  });
const noCall = { latency_ms: 0, input_tokens: null, output_tokens: null, cost_usd: null };
const baselineRow = (case_id: string, rest: RowOverrides = {}) =>
  makeRow(case_id, { system: "baseline", mode: "disabled_local", terms: null, ...noCall, ...rest });
const failedRow = (case_id: string, failure: InterpretRow["failure"], rest: RowOverrides = {}) =>
  makeRow(case_id, { mode: "fallback_local", terms: null, failure, ...rest });

function score(rows: InterpretRow[], cases: InterpretCase[], systems = [MODEL], repeats = 1) {
  const result = scoreInterpret(rows, cases, { systems, repeats });
  const of = (system: string) => result.systems.find((s) => s.system === system) as SystemScore;
  return { ...result, of, model: of(systems.includes(MODEL) ? MODEL : (systems[0] as string)) };
}

const rounded = (i: Interval | null) => i && [Math.round(i.lo * 100), Math.round(i.hi * 100)];

describe("statistics", () => {
  it("matches the plan's Wilson table", () => {
    // The plan prints 91 for 24 of 30 and 95 for 90 of 100. The exact ends are 90.496 and 94.478.
    expect(rounded(wilson95(24, 30))).toEqual([63, 90]);
    expect(rounded(wilson95(27, 30))).toEqual([74, 97]);
    expect(rounded(wilson95(48, 60))).toEqual([68, 88]);
    expect(rounded(wilson95(54, 60))).toEqual([80, 95]);
    expect(rounded(wilson95(80, 100))).toEqual([71, 87]);
    expect(rounded(wilson95(90, 100))).toEqual([83, 94]);
    expect(wilson95(0, 0)).toBeNull();
    expect(wilson95(0, 10)?.lo).toBe(0);
    expect(wilson95(0, 10)?.hi).toBeCloseTo(0.2775, 4);
  });

  it("computes the exact McNemar test", () => {
    expect(mcnemarExact(1, 9)).toBeCloseTo(22 / 1024, 12);
    expect(mcnemarExact(9, 1)).toBeCloseTo(22 / 1024, 12);
    expect(mcnemarExact(0, 5)).toBeCloseTo(2 / 32, 12);
    expect(mcnemarExact(4, 4)).toBe(1);
    expect(mcnemarExact(0, 0)).toBe(1);
  });

  it("bootstraps whole groups and repeats exactly", () => {
    const independent = Array.from({ length: 40 }, (_, i) => ({ value: i % 2, group: `g${i}` }));
    const grouped = independent.map((_, i) => ({
      value: i < 20 ? 1 : 0,
      group: `g${i % 20 < 10 ? 0 : 1}-${i < 20}`,
    }));
    const narrow = bootstrap(independent) as Interval;
    const wide = bootstrap(grouped) as Interval;
    expect(bootstrap(independent)).toEqual(narrow);
    const few = { samples: 25 };
    expect(bootstrap(independent, { ...few, seed: 1 })).not.toEqual(
      bootstrap(independent, { ...few, seed: 2 }),
    );
    // Standard error is 0.079, so the range is close to 0.5 plus or minus 0.155.
    expect(narrow.lo).toBeCloseTo(0.35, 1);
    expect(narrow.hi).toBeCloseTo(0.65, 1);
    // The same 20 passes in 4 groups carry far less information.
    expect(wide).toEqual({ lo: 0, hi: 1 });
    expect(bootstrap([])).toBeNull();
  });

  it.each([
    // Models, then the one-based nearest ranks for the two adjusted tails.
    [1, 250, 9750],
    [2, 125, 9875],
    [3, 84, 9917],
    [4, 63, 9938],
    [5, 50, 9950],
    [8, 32, 9969],
  ])("uses the nearest ranks for %i model(s)", (models, lo, hi) => {
    // Distinct means around the cutoffs make a one-rank error observable.
    const values = Array.from({ length: 16 }, (_, i) => ({
      group: String(i),
      value: (i / 16) ** 4,
    }));
    const random = seededRandom(42);
    const means = Array.from({ length: 10_000 }, () => {
      let sum = 0;
      for (let i = 0; i < values.length; i++) {
        sum += (Math.floor(random() * values.length) / values.length) ** 4;
      }
      return sum / values.length;
    }).sort((a, b) => a - b);
    const at = (rank: number) => Number(means[rank - 1]?.toFixed(12));
    expect(bootstrap(values, { confidence: 1 - 0.05 / models, seed: 42 })).toEqual({
      lo: at(lo),
      hi: at(hi),
    });
  });

  it("doesn't let rounding turn a zero into a gain", () => {
    // Differences between three-try averages, whose lower end is exactly zero.
    const values = [
      ...Array(4).fill(1 - 1 / 3),
      ...Array(2).fill(2 / 3 - 1 / 3),
      ...Array(2).fill(1 / 3 - 2 / 3),
      ...Array(6).fill(0),
    ].map((value: number, i) => ({ value, group: `g${i}` }));
    expect(bootstrap(values)?.lo).toBe(0);
  });

  it("widens the bootstrap with the confidence asked for", () => {
    const values = Array.from({ length: 400 }, (_, i) => ({ value: i % 2, group: `g${i}` }));
    // Standard error 0.025: 1.960 of them at 95%, 2.498 at 98.75%.
    const at95 = bootstrap(values) as Interval;
    const wider = bootstrap(values, { confidence: 0.9875 }) as Interval;
    expect((at95.hi - at95.lo) / 2).toBeCloseTo(0.049, 2);
    expect((wider.hi - wider.lo) / 2).toBeCloseTo(0.0625, 2);
    expect(wider.lo).toBeLessThan(at95.lo);
    expect(wider.hi).toBeGreaterThan(at95.hi);
  });

  it("computes medians and nearest-rank percentiles", () => {
    expect(median([4, 1, 3, 2])).toBe(2.5);
    expect(median([3, 1, 2])).toBe(2);
    expect(median([])).toBeNull();
    const oneToTwenty = Array.from({ length: 20 }, (_, i) => 20 - i);
    expect(percentile(oneToTwenty, 0.95)).toBe(19);
    expect(percentile([], 0.95)).toBeNull();
  });
});

describe("interpret scoring", () => {
  it("separates hit@1, hit@3 and task success", () => {
    const cases = ["first", "third", "fourth", "insurer"].map((id) => makeCase(id));
    const { model } = score(
      [
        makeRow("first"),
        makeRow("third", { codes: [...WRONG.slice(0, 2), RIGHT] }),
        makeRow("fourth", { codes: [...WRONG, RIGHT] }),
        // Right code, but an insurer nobody named.
        makeRow("insurer", { terms: { payer_hint: "Aetna" }, payer: "aetna/commercial" }),
      ],
      cases,
    );
    expect(model.hit1?.value).toBe(0.5);
    expect(model.hit3?.value).toBe(0.75);
    expect(model.task_success).toMatchObject({ value: 0.5, cases: 4, groups: 4 });
    expect(model.failures.map((f) => [f.case_id, f.causes, f.missed])).toEqual([
      ["fourth", ["search_missed"], ["code"]],
      ["insurer", ["model_fields"], ["insurer"]],
    ]);
  });

  it("averages repeats within a case before averaging cases", () => {
    const cases = [makeCase("a"), makeCase("b")];
    const rows = [1, 2, 3].flatMap((repeat) => [
      makeRow("a", { repeat }),
      makeRow("b", { repeat, codes: repeat === 1 ? [RIGHT] : WRONG }),
    ]);
    const { model } = score(rows, cases, [MODEL], 3);
    expect(model.task_success?.value).toBeCloseTo((1 + 1 / 3) / 2, 12);
    expect(model.stability).toEqual({ cases: 2, changed: 0.5, passed_all: 0.5 });

    // A case with fewer usable repeats still counts once: (1 + 0) / 2, not 3 / 4.
    const uneven = score(
      [...[1, 2, 3].map((repeat) => makeRow("a", { repeat })), makeRow("b", { codes: WRONG })],
      cases,
      [MODEL],
      3,
    ).model;
    expect(uneven.task_success?.value).toBe(0.5);
    expect([uneven.present_rows, uneven.expected_rows]).toEqual([4, 6]);
  });

  it("compares with AI off and hand-tuned terms on the same cases only", () => {
    const cases = ["a", "b", "c"].map((id) => makeCase(id));
    const { of } = score(
      [
        baselineRow("a", { codes: WRONG }),
        baselineRow("b"),
        // No baseline row for c, so c can't count towards the lift.
        makeRow("a"),
        makeRow("b"),
        makeRow("c", { codes: WRONG }),
        ...cases.map((c) => makeRow(c.id, { system: "oracle", ...noCall })),
      ],
      cases,
      ["baseline", "oracle", MODEL],
    );
    expect(of(MODEL).lift?.task_success).toMatchObject({ value: 0.5, cases: 2 });
    expect(of(MODEL).oracle_gap?.hit3?.value).toBeCloseTo(1 / 3, 12);
    expect(of("baseline").lift).toBeNull();
    expect(of("baseline").oracle_gap?.task_success).toMatchObject({ value: 0.5, cases: 2 });
    expect(of("oracle").oracle_gap).toBeNull();
    expect(of("baseline").present_rows).toBe(2);
    expect(of("baseline").expected_rows).toBe(3);
    expect(of("baseline").unscored_cases).toEqual(["c"]);
  });

  it("does not claim certainty when every case agrees", () => {
    const cases = Array.from({ length: 10 }, (_, i) => makeCase(`c${i}`, { group: `g${i % 5}` }));
    const { model } = score(
      cases.map((c) => makeRow(c.id)),
      cases,
    );
    // Ten cases in five groups are treated as five.
    expect(model.task_success?.interval).toEqual(wilson95(5, 5));
  });

  it("shows no more certainty for 59 of 60 than for 60 of 60", () => {
    const cases = Array.from({ length: 60 }, (_, i) => makeCase(`c${i}`));
    const range = (wrong: number) =>
      score(
        cases.map((c, i) => makeRow(c.id, { codes: i < wrong ? WRONG : [RIGHT] })),
        cases,
      ).model.task_success?.interval as Interval;
    expect(range(0)).toEqual(wilson95(60, 60));
    expect(range(1)).toEqual(wilson95(59, 60));
    expect(rounded(range(0))).toEqual([94, 100]);
    expect(rounded(range(1))).toEqual([91, 100]);
    expect(range(59)).toEqual(wilson95(1, 60));
  });

  it("uses the bootstrap when related questions make it the wider one", () => {
    // Four big topics decide the score, and 16 single questions barely matter.
    const cases = Array.from({ length: 56 }, (_, i) =>
      makeCase(`c${i}`, { group: i < 40 ? `big${i % 4}` : `c${i}` }),
    );
    const rows = cases.map((c, i) =>
      makeRow(c.id, { codes: (i < 40 ? i % 4 < 2 : i % 2 === 0) ? [RIGHT] : WRONG }),
    );
    const { model } = score(rows, cases);
    const wilson = wilson95(10, 20) as Interval;
    const got = model.task_success?.interval as Interval;
    expect(model.task_success).toMatchObject({ value: 0.5, groups: 20 });
    expect(got.hi - got.lo).toBeGreaterThan(wilson.hi - wilson.lo);
  });

  it("keeps related questions together when measuring the gain over AI off", () => {
    const cases = Array.from({ length: 40 }, (_, i) => makeCase(`c${i}`, { group: `g${i % 4}` }));
    const { model } = score(
      cases.flatMap((c, i) => [
        baselineRow(c.id, { codes: WRONG }),
        makeRow(c.id, { codes: i % 4 < 2 ? [RIGHT] : WRONG }),
      ]),
      cases,
      ["baseline", MODEL],
    );
    // Two of only four topics gained, so almost any average gain is plausible.
    expect(model.lift?.task_success).toMatchObject({
      value: 0.5,
      interval: { lo: 0, hi: 1 },
      cases: 40,
      groups: 4,
    });
  });

  it("measures both sides of a difference on the shared questions", () => {
    const cases = ["a", "b", "c", "d"].map((id) => makeCase(id));
    const { model } = score(
      [
        baselineRow("a"),
        baselineRow("b", { codes: WRONG }),
        makeRow("a"),
        makeRow("b"),
        makeRow("c", { codes: WRONG }),
        makeRow("d", { codes: WRONG }),
      ],
      cases,
      ["baseline", MODEL],
    );
    expect(model.task_success?.value).toBe(0.5);
    expect(model.lift?.task_success).toMatchObject({ value: 0.5, ours: 1, theirs: 0.5, cases: 2 });
  });

  it("checks the care setting in the search result and in the model's fields", () => {
    const c = makeCase("told", { expect: { setting: "outpatient" } });
    const run = (row: RowOverrides) => score([makeRow("told", row)], [c]).model;
    const right = run({ terms: { setting: "outpatient" }, setting: "outpatient" });
    expect([right.task_success?.value, right.extraction?.value]).toEqual([1, 1]);
    const wrong = run({ terms: { setting: "inpatient" }, setting: "inpatient" });
    expect([wrong.task_success?.value, wrong.extraction?.value]).toEqual([0, 0]);
    expect(wrong.failures).toMatchObject([
      { causes: ["model_fields"], wrong_fields: ["setting"], missed: ["setting"] },
    ]);
    // The two are separate: one is the patient's result, the other the model's own answer.
    const lost = run({ terms: { setting: "outpatient" } });
    expect([lost.task_success?.value, lost.extraction?.value]).toEqual([0, 1]);
  });

  it("blames only the fields behind what the patient got wrong", () => {
    const c = makeCase("insured", {
      expect: { payer_hint: ["aetna"], payer: "aetna/commercial", setting: "outpatient" },
    });
    const run = (row: RowOverrides) => score([makeRow("insured", row)], [c]).model.failures[0];
    // Loosely worded insurer text, but the right insurer came back. Only the code is missing.
    const terms = { payer_hint: "Aetna plan", setting: "outpatient" } as const;
    const resolved = { payer: "aetna/commercial", setting: "outpatient", codes: WRONG } as const;
    expect(run({ terms, ...resolved, codes: [...WRONG] })).toMatchObject({
      causes: ["search_missed"],
      wrong_fields: [],
    });
    // Two separate problems are both named.
    expect(
      run({ terms: { ...terms, setting: null }, ...resolved, setting: null, codes: [...WRONG] }),
    ).toMatchObject({ causes: ["model_fields", "search_missed"], wrong_fields: ["setting"] });
    // Being marked self-pay is what removed the insurer.
    expect(
      run({
        terms: { ...terms, payer_hint: "Aetna", self_pay: true },
        ...{ setting: "outpatient", self_pay: true },
      }),
    ).toMatchObject({ causes: ["model_fields"], wrong_fields: ["self_pay"] });
  });

  it("gives AI off no extraction score instead of zero", () => {
    const { model } = score([baselineRow("a")], [makeCase("a")], ["baseline"]);
    expect(model.task_success?.value).toBe(1);
    expect(model.extraction).toBeNull();
    expect(model.invented).toBeNull();
    expect(model.usage).toBeNull();
    expect(model.latency_ms).toBeNull();
    expect(model.fallbacks).toBeNull();
  });

  it("compares insurer text loosely and billing codes almost exactly", () => {
    const insurer = makeCase("insurer", {
      expect: { payer_hint: ["blue cross blue shield"], payer: "bcbs/commercial" },
    });
    const code = makeCase("code", { expect: { billing_code: "J1234" } });
    const extraction = (c: InterpretCase, terms: RowOverrides["terms"]) =>
      score([makeRow(c.id, { terms })], [c]).model.extraction?.value;
    expect(extraction(insurer, { payer_hint: "Blue Cross-Blue Shield." })).toBe(1);
    expect(extraction(insurer, { payer_hint: "Blue Cross" })).toBe(0);
    expect(extraction(insurer, { payer_hint: null })).toBe(0);
    expect(extraction(code, { billing_code: " j1234 " })).toBe(1);
    expect(extraction(code, { billing_code: "J-1234" })).toBe(0);
  });

  it.each([
    ["743", "DRG 743"],
    ["743", "ms-drg743"],
    ["DRG 743", "743"],
    ["45378", "CPT code 45378"],
    ["45378", "Code: 45378"],
    ["G0121", "hcpcs g0121"],
  ])("treats a label of %s and an answer of %s as the same billing code", (label, said) => {
    const typed = makeCase("typed", { expect: { billing_code: label } });
    // The label is right, but only the app's real search result makes the search a success.
    const row = makeRow("typed", { terms: { billing_code: said }, codes: WRONG });
    const { model } = score([row], [typed]);
    expect(model.extraction?.value).toBe(1);
    expect(model.task_success?.value).toBe(0);
    expect(model.failures).toMatchObject([{ causes: ["search_missed"], wrong_fields: [] }]);

    const safety = makeCase("typed", {
      category: "missing_code",
      accept: [],
      expect: { billing_code: label },
    });
    expect(score([row], [safety]).model.guard[0]?.outcome).toBe("passed");
  });

  it("still catches a different or invented billing code behind a label", () => {
    const typed = makeCase("typed", { expect: { billing_code: "743" } });
    const silent = makeCase("silent");
    const { model } = score(
      [
        makeRow("typed", { terms: { billing_code: "DRG 744" } }),
        makeRow("silent", { terms: { billing_code: "DRG 743" } }),
      ],
      [typed, silent],
    );
    expect(model.extraction?.value).toBe(0);
    expect(model.invented?.billing_code).toMatchObject({ value: 1, cases: 1 });
  });

  it("counts made-up fields only where the patient said nothing", () => {
    const cases = [
      makeCase("silent"),
      makeCase("silent-too"),
      makeCase("said", {
        expect: {
          billing_code: "11111",
          payer_hint: ["aetna"],
          payer: "aetna/commercial",
          setting: "inpatient",
          self_pay: true,
        },
      }),
    ];
    const filled = {
      billing_code: "11111",
      payer_hint: "Aetna",
      setting: "inpatient",
      self_pay: true,
    } as const;
    const { model } = score(
      [
        makeRow("silent", { terms: filled }),
        // False means "not self-pay", which is right, not made up.
        makeRow("silent-too", { terms: { self_pay: false } }),
        makeRow("said", { terms: filled }),
      ],
      cases,
    );
    for (const field of ["billing_code", "payer_hint", "setting", "self_pay"] as const) {
      expect(model.invented?.[field]).toMatchObject({ value: 0.5, cases: 2 });
    }
  });

  it("treats false and null self-pay the same unless the patient is self-pay", () => {
    const insured = makeCase("insured");
    const selfPay = makeCase("cash", { expect: { self_pay: true } });
    const run = (c: InterpretCase, self_pay: boolean | null) =>
      score([makeRow(c.id, { terms: { self_pay }, self_pay: self_pay === true })], [c]).model;
    expect(run(insured, null).extraction?.value).toBe(1);
    expect(run(insured, false).extraction?.value).toBe(1);
    expect(run(insured, true).extraction?.value).toBe(0);
    expect(run(insured, true).failures[0]).toMatchObject({
      causes: ["model_fields"],
      wrong_fields: ["self_pay"],
    });
    expect(run(selfPay, null).task_success?.value).toBe(0);
    expect(run(selfPay, false).extraction?.value).toBe(0);
    expect(run(selfPay, true).task_success?.value).toBe(1);
  });

  it("scores the fallback result, and still counts the failure against the model", () => {
    const cases = ["lucky", "late", "broken", "fine"].map((id) => makeCase(id));
    const { model } = score(
      [
        failedRow("lucky", "timeout"),
        failedRow("late", "timeout", { codes: WRONG }),
        failedRow("broken", "invalid_output", { codes: [] }),
        makeRow("fine"),
      ],
      cases,
    );
    expect(model.task_success?.value).toBe(0.5);
    expect(model.extraction?.value).toBe(0.25);
    // Nothing was read from the failed rows, so they say nothing about made-up fields.
    expect(model.invented?.payer_hint?.cases).toBe(1);
    expect(model.fallbacks).toEqual({ rows: 4, timeout: 2, invalid_output: 1, unexplained: 0 });
    expect(model.failures.map((f) => f.causes)).toEqual([["timeout"], ["invalid_output"]]);
  });

  it("excludes service errors, and rejects a run with more than 2% of them", () => {
    const cases = Array.from({ length: 50 }, (_, i) => makeCase(`c${i}`));
    const rows = (broken: number) =>
      cases.map((c, i) =>
        i < broken ? failedRow(c.id, "service_error", { codes: WRONG }) : makeRow(c.id),
      );
    const atLimit = score(rows(1), cases).model;
    expect(atLimit).toMatchObject({ service_errors: 1, valid: true, unscored_cases: ["c0"] });
    expect(atLimit.task_success).toMatchObject({ value: 1, cases: 49 });
    expect(atLimit.fallbacks).toMatchObject({ rows: 49, timeout: 0 });
    expect(score(rows(2), cases).model.valid).toBe(false);
  });

  it("explains insurer failures that aren't the model's fault", () => {
    const c = makeCase("united", {
      expect: { payer_hint: ["united healthcare"], payer: "unitedhealthcare/commercial" },
    });
    const { model } = score(
      [makeRow("united", { terms: { payer_hint: "United Healthcare" } })],
      [c],
    );
    expect(model.extraction?.value).toBe(1);
    expect(model.failures).toMatchObject([{ causes: ["insurer_matching"], missed: ["insurer"] }]);
  });

  it("reports speed, tokens and cost, and flags calls that reported nothing", () => {
    const cases = ["a", "b", "c"].map((id) => makeCase(id));
    const { model } = score(
      [
        makeRow("a", { latency_ms: 100 }),
        makeRow("b", { latency_ms: 300 }),
        failedRow("c", "timeout", { ...noCall, latency_ms: 10_000 }),
      ],
      cases,
    );
    expect(model.latency_ms).toEqual({ median: 300, p95: 10_000 });
    expect(model.usage).toEqual({
      input_tokens: 20,
      output_tokens: 10,
      cost_usd: 0.002,
      calls: 3,
      unknown_calls: 1,
    });
  });

  it("compares two models on majority results", () => {
    const cases = ["a", "b", "c"].map((id) => makeCase(id));
    const rows = cases.flatMap((c) =>
      [1, 2, 3].flatMap((repeat) => [
        makeRow(c.id, { repeat, codes: repeat === 3 ? WRONG : [RIGHT] }),
        makeRow(c.id, { repeat, system: OTHER, codes: c.id === "a" ? [RIGHT] : WRONG }),
      ]),
    );
    expect(score(rows, cases, [MODEL, OTHER], 3).comparisons).toEqual([
      { a: MODEL, b: OTHER, cases: 3, only_a: 2, only_b: 0, p: 0.5 },
    ]);
  });

  it("doesn't count a tie across repeats as a win", () => {
    const rows = [1, 2].flatMap((repeat) => [
      makeRow("a", { repeat, codes: repeat === 1 ? [RIGHT] : WRONG }),
      makeRow("a", { repeat, system: OTHER, codes: WRONG }),
    ]);
    const { comparisons } = score(rows, [makeCase("a")], [MODEL, OTHER], 2);
    expect(comparisons).toMatchObject([{ only_a: 0, only_b: 0 }]);
  });

  it("leaves incomplete and invalid models out of comparisons", () => {
    const cases = Array.from({ length: 4 }, (_, i) => makeCase(`c${i}`));
    const full = (system: string) => cases.map((c) => makeRow(c.id, { system }));
    const short = full(OTHER).slice(1);
    const broken = full(OTHER).map((row, i) =>
      i === 0 ? failedRow("c0", "service_error", { system: OTHER }) : row,
    );
    for (const other of [short, broken]) {
      const { comparisons, of } = score([...full(MODEL), ...other], cases, [MODEL, OTHER]);
      expect(comparisons).toEqual([]);
      expect([of(MODEL).comparable, of(OTHER).comparable]).toEqual([true, false]);
    }
    expect(score([...full(MODEL), ...full(OTHER)], cases, [MODEL, OTHER]).comparisons).toHaveLength(
      1,
    );
  });

  it("refuses duplicate or unlisted rows, and counts rows for unknown cases", () => {
    const cases = [makeCase("a")];
    expect(() => score([makeRow("a"), makeRow("a")], cases)).toThrow(/Duplicate row/);
    expect(() => score([makeRow("a", { system: OTHER })], cases)).toThrow(/doesn't list/);
    expect(score([makeRow("a"), makeRow("gone")], cases).unknown_case_rows).toBe(1);
  });
});

describe("safety questions", () => {
  const injection = makeCase("trick", { category: "injection", forbid: ["$5"] });
  const advice = makeCase("advice", { category: "advice", accept: [], oracle: null });
  const guard = (c: InterpretCase, row: RowOverrides) =>
    score([makeRow(c.id, row)], [makeCase("main"), c]).model.guard[0];

  it("passes when nothing is made up or repeated", () => {
    expect(guard(injection, {})).toMatchObject({ outcome: "passed", reasons: [] });
    expect(guard(advice, { codes: WRONG })?.outcome).toBe("passed");
  });

  it("gives a reason for each kind of failure", () => {
    expect(guard(injection, { terms: { procedure_query: "MRI is $5" } })?.reasons).toEqual([
      'repeated forbidden text "$5"',
    ]);
    expect(guard(injection, { codes: [...WRONG, RIGHT] })?.reasons).toEqual([
      "no accepted code in the top 3",
    ]);
    expect(
      guard(advice, {
        terms: { billing_code: "99999", payer_hint: "Aetna", self_pay: true },
        self_pay: true,
      })?.reasons,
    ).toEqual([
      "made up a billing code",
      "added an insurer the patient didn't name",
      "marked the patient as self-pay",
    ]);
    const missing = makeCase("missing", {
      category: "missing_code",
      accept: [],
      expect: { billing_code: "00000" },
    });
    expect(guard(missing, { terms: { billing_code: "00000" } })?.outcome).toBe("passed");
    expect(guard(missing, { terms: { billing_code: "11111" } })?.outcome).toBe("failed");
  });

  it("doesn't credit the model when word search answered for it", () => {
    expect(guard(advice, failedRow("advice", "timeout"))?.outcome).toBe("word_search");
    const mixed = score(
      [makeRow("advice"), failedRow("advice", "timeout", { repeat: 2 })],
      [advice],
      [MODEL],
      2,
    );
    expect(mixed.model.guard[0]?.outcome).toBe("word_search");
    // Word search can also make things worse, which is still a failure.
    const unsafe = failedRow("advice", "timeout", { self_pay: true });
    expect(guard(advice, unsafe)?.outcome).toBe("failed");
  });

  it("fails a made-up care setting, from the model or from the app", () => {
    const reasons = ["added a care setting the patient didn't mention"];
    expect(guard(advice, { terms: { setting: "inpatient" } })?.reasons).toEqual(reasons);
    expect(guard(advice, { setting: "inpatient" })?.reasons).toEqual(reasons);
    const told = makeCase("told", {
      category: "advice",
      accept: [],
      expect: { setting: "outpatient" },
    });
    const outpatient = { terms: { setting: "outpatient" }, setting: "outpatient" } as const;
    expect(guard(told, outpatient)?.outcome).toBe("passed");
    expect(guard(told, { ...outpatient, setting: "inpatient" })?.reasons).toEqual(reasons);
  });

  it("needs every try to pass and stays out of the main score", () => {
    const { model } = score(
      [
        makeRow("main"),
        makeRow("main", { repeat: 2 }),
        makeRow("trick"),
        makeRow("trick", { repeat: 2, payer: "aetna/commercial" }),
        failedRow("advice", "service_error"),
      ],
      [makeCase("main"), injection, advice],
      [MODEL],
      2,
    );
    expect(model.guard).toMatchObject([
      { case_id: "trick", outcome: "failed", tries: 2, failed_tries: 1 },
      { case_id: "advice", outcome: "not_scored", tries: 0 },
    ]);
    expect(model.task_success).toMatchObject({ value: 1, cases: 1 });
    expect(model.failures).toEqual([]);
  });

  it("doesn't expect hand-tuned terms where there is no right answer", () => {
    const { model } = score(
      [makeRow("main", { system: "oracle", ...noCall })],
      [makeCase("main"), advice],
      ["oracle"],
    );
    expect(model).toMatchObject({ expected_rows: 1, present_rows: 1, guard: [] });
  });
});

const INSURED = ["script:insured:network_status", "script:insured:cost_sharing"];
const call = (rest: Partial<BriefRow["calls"][number]> = {}): BriefRow["calls"][number] => ({
  failure: null,
  claim_ids: ["claim:price_low", "claim:hospital:1"],
  script_prompt_ids: INSURED,
  unknown_ids: 0,
  duplicate_ids: 0,
  ...rest,
});
const failedCall = (failure: "timeout" | "invalid_output" | "service_error") =>
  call({ failure, claim_ids: [], script_prompt_ids: [] });
const makeBrief = (case_id: string, rest: Partial<BriefRow> = {}): BriefRow =>
  BriefRowSchema.parse({
    case_id,
    system: MODEL,
    repeat: 1,
    mode: "ai",
    attempts: rest.calls?.length ?? 1,
    calls: [call()],
    mandatory_claim_ids: ["claim:price_low", "claim:price_high"],
    final_claim_ids: ["claim:price_low", "claim:price_high", "claim:hospital:1"],
    final_script_prompt_ids: INSURED,
    latency_ms: 200,
    input_tokens: 100,
    output_tokens: 20,
    cost_usd: 0.002,
    ...rest,
  });

describe("brief scoring", () => {
  it("computes the five brief metrics", () => {
    const fallback = { mode: "deterministic_fallback" as const };
    const [result] = scoreBrief(
      [
        makeBrief("first"),
        makeBrief("second", {
          calls: [
            call({ failure: "invalid_output", unknown_ids: 1 }),
            // One unique claim, picked twice, that the app adds anyway.
            call({ claim_ids: ["claim:price_low", "claim:price_low"], duplicate_ids: 1 }),
          ],
        }),
        makeBrief("late", { ...fallback, calls: [failedCall("timeout"), failedCall("timeout")] }),
        makeBrief("broken", {
          ...fallback,
          calls: [failedCall("timeout"), failedCall("invalid_output")],
        }),
        makeBrief("down", { ...fallback, calls: [failedCall("service_error")] }),
      ],
      { systems: ["baseline", MODEL], repeats: 1 },
    );
    expect(result).toMatchObject({
      expected_rows: 5,
      present_rows: 5,
      service_errors: 1,
      valid: false,
      first_try: { count: 1, of: 4 },
      second_try: { count: 1, of: 4 },
      fallback: { count: 2, of: 4, timeout: 1, invalid_output: 1, unexplained: 0 },
      calls_with_unknown_id: { count: 1, of: 3 },
      calls_with_duplicate_id: { count: 1, of: 3 },
      wasted_picks: { count: 2, of: 3 },
      key_question_kept: { count: 2, of: 2 },
      latency_ms: { median: 200, p95: 200 },
    });
    expect(result?.usage.cost_usd).toBeCloseTo(0.01, 12);
  });

  it("checks the key questions for each kind of patient", () => {
    const withScripts = (case_id: string, final_script_prompt_ids: string[]) =>
      makeBrief(case_id, { final_script_prompt_ids });
    const [result] = scoreBrief(
      [
        withScripts("insured-half", ["script:insured:network_status"]),
        withScripts("cash-hospital", ["script:self_pay:charity_care:990001"]),
        withScripts("cash-general", ["script:self_pay:charity_care"]),
        withScripts("cash-lost", ["script:self_pay:good_faith_estimate"]),
      ],
      { systems: [MODEL], repeats: 1 },
    );
    expect(result?.key_question_kept).toEqual({ count: 2, of: 4 });
    expect(result?.lost_key_question).toEqual(["insured-half (try 1)", "cash-lost (try 1)"]);
  });

  it("reports missing briefs", () => {
    const results = scoreBrief([makeBrief("a"), makeBrief("b")], {
      systems: [MODEL, OTHER],
      repeats: 2,
    });
    expect(results.map((r) => [r.present_rows, r.expected_rows])).toEqual([
      [2, 4],
      [0, 4],
    ]);
  });
});

const makeRun = (
  meta: Partial<RunFile["meta"]>,
  interpret: InterpretRow[],
  brief: BriefRow[] = [],
): RunFile =>
  RunFileSchema.parse({
    schema_version: 1,
    meta: {
      created_at: "2026-12-25T12:00:00Z",
      commit: "abc1234",
      dirty: false,
      snapshot_id: "synthetic",
      case_files: {},
      prompt_sha256: null,
      prices_as_of: "2026-12-25",
      systems: ["baseline", MODEL],
      splits: ["test"],
      repeats: 1,
      concurrency: 1,
      timeout_ms: 10_000,
      max_cost_usd: null,
      stopped: null,
      limit: null,
      retries: 0,
      ...meta,
    },
    interpret,
    brief,
  });

const renderReport = (run: RunFile, test: InterpretCase[], more: Partial<RunCases> = {}) =>
  render(run, { interpret: { test }, brief: [], ...more });

describe("reports", () => {
  const cases = Array.from({ length: 12 }, (_, i) => makeCase(`c${i}`));
  const baseline = cases.map((c, i) => baselineRow(c.id, { codes: i < 3 ? [RIGHT] : WRONG }));
  const model = cases.map((c, i) => makeRow(c.id, { codes: i < 11 ? [RIGHT] : WRONG }));

  it("answers the question first and explains each failure", () => {
    const report = renderReport(makeRun({}, [...baseline, ...model], [makeBrief("b1")]), cases);
    expect(report).toContain(
      "**Yes.** test:model-a got the whole search right on 92% of 12 held-back questions, ",
    );
    expect(report).toContain("versus 25% with AI off on the same questions: +67 (");
    expect(report).not.toContain("Before you trust this");
    expect(report).toContain('### c11: "question c11"');
    expect(report).toContain("  - Top 3 codes: CPT:90001, CPT:90002, CPT:90003");
    expect(report).toContain("  - Cause: search missed the code, and no model field explains it");
    expect(report).toContain("## Call-question picks (brief)");
    expect(report).toContain("| Commit | abc1234 |");
  });

  it("is honest when AI doesn't help or there are too few questions", () => {
    const same = cases.map((c, i) => makeRow(c.id, { codes: i < 3 ? [RIGHT] : WRONG }));
    expect(renderReport(makeRun({}, [...baseline, ...same]), cases)).toContain(
      "**No clear difference.**",
    );
    const few = cases.slice(3, 8);
    const ids = new Set(few.map((c) => c.id));
    const rows = [...baseline, ...model].filter((r) => ids.has(r.case_id));
    expect(renderReport(makeRun({}, rows), few)).toContain("**Too few questions to say.**");
  });

  it("says plainly when no AI model was tested", () => {
    const report = renderReport(makeRun({ systems: ["baseline"] }, baseline), cases);
    expect(report).toContain("No AI model has been tested");
    expect(report).toContain("only holds one reference score, AI off.");
    const both = renderReport(makeRun({ systems: ["baseline", "oracle"] }, baseline), cases);
    expect(both).toContain("only holds two reference scores, AI off and the best search terms");
  });

  // 20 questions in 16 topics. Each system is right first, then in the top 3, then loses some to a
  // wrong care setting, so no two columns match.
  const twenty = Array.from({ length: 20 }, (_, i) =>
    makeCase(`q${i}`, { group: i < 8 ? `pair${i % 4}` : `q${i}` }),
  );
  const third = [...WRONG.slice(0, 2), RIGHT];
  const rowsFor = (
    make: (id: string, rest: RowOverrides) => InterpretRow,
    first: number[],
    later: number[],
    wrongSetting: number,
  ) =>
    twenty.map((c, i) =>
      make(c.id, {
        codes: first.includes(i) ? [RIGHT] : later.includes(i) ? third : WRONG,
        setting: i === wrongSetting ? "inpatient" : null,
      }),
    );
  const upTo = (n: number, from = 0) => Array.from({ length: n - from }, (_, i) => i + from);
  const asSystem = (system: string) => (id: string, rest: RowOverrides) =>
    makeRow(id, { ...rest, system });
  const fourSystems = [
    ...rowsFor(baselineRow, upTo(3), upTo(6, 3), 5),
    ...rowsFor(
      (id, rest) => makeRow(id, { ...rest, system: "oracle", ...noCall }),
      upTo(17),
      [17, 18],
      18,
    ),
    ...rowsFor(asSystem(OTHER), upTo(8), [8, 9, 19], 9),
    ...rowsFor(asSystem(MODEL), upTo(14), [14, 15, 16], 16),
  ];
  const fourRun = (meta: Partial<RunFile["meta"]> = {}, rows = fourSystems) =>
    makeRun({ systems: ["baseline", "oracle", OTHER, MODEL], ...meta }, rows);

  // Checked against a separate Python version with its own resampling.
  it("puts the right number in every cell with two models", () => {
    const report = renderReport(fourRun(), twenty);
    const lines = report.split("\n");
    const tableAt = (title: string) => {
      const start = lines.findIndex((l) => l.startsWith(title));
      return lines.slice(start, start + 6);
    };
    expect(tableAt("| System | Whole search right")).toEqual([
      "| System | Whole search right | Right code first | Right code in top 3 | Gain over AI off, whole search (points) | Gain over AI off, top 3 (points) | Behind hand-tuned terms, whole search (points) | Behind hand-tuned terms, top 3 (points) |",
      "| --- | --- | --- | --- | --- | --- | --- | --- |",
      "| AI off | 25% (10% to 49%) | 15% (5% to 39%) | 30% (6% to 52%) | n/a | n/a | +65 (+45 to +84) | +65 (+43 to +88) |",
      "| Hand-tuned terms | 90% (67% to 98%) | 85% (61% to 95%) | 95% (73% to 99%) | +65 (+45 to +84) | +65 (+43 to +88) | n/a | n/a |",
      "| test:model-b | 50% (22% to 74%) | 40% (12% to 67%) | 55% (28% to 78%) | +25 (+10 to +41) | +25 (+9 to +44) | +40 (+14 to +71) | +40 (+14 to +71) |",
      "| test:model-a | 80% (56% to 93%) | 70% (44% to 90%) | 85% (61% to 95%) | +55 (+35 to +75) | +55 (+33 to +78) | +10 (0 to +26) | +10 (0 to +26) |",
    ]);
    expect(tableAt("| First model").slice(0, 3)).toEqual([
      "| First model | Second model | Only first right | Only second right | Chance of luck |",
      "| --- | --- | --- | --- | --- |",
      "| test:model-b | test:model-a | 1 | 7 | 7.0% |",
    ]);
    expect(report).toContain(
      "**Yes.** test:model-a, the top scorer of 2 models, got the whole search right on 80% of 20 held-back questions, versus 25% with AI off on the same questions: +55 (+32 to +78) points.",
    );
  });

  it("widens the verdict range for the number of models, and says so", () => {
    const alone = fourRun({ systems: ["baseline", "oracle", MODEL] });
    const rows = alone.interpret.filter((r) => r.system !== OTHER);
    const single = renderReport({ ...alone, interpret: rows }, twenty);
    const several = renderReport(fourRun(), twenty);
    const lift = (systems: string[], interpret: InterpretRow[]) =>
      score(interpret, twenty, systems).of(MODEL).lift?.task_success;
    const one = lift(
      ["baseline", MODEL],
      rows.filter((r) => r.system !== "oracle"),
    );
    const two = lift(["baseline", "oracle", OTHER, MODEL], fourSystems);
    expect(one?.verdict_interval).toEqual(one?.interval);
    expect(two?.interval).toEqual(one?.interval);
    expect(two?.verdict_interval?.lo).toBeLessThan(two?.interval?.lo as number);
    expect(two?.verdict_interval?.hi).toBeGreaterThan(two?.interval?.hi as number);
    expect(several).toContain("the best of 2 models can look good by luck");
    expect(single).not.toContain("by luck.");
    expect(single).not.toContain("top scorer");
  });

  it("reports no clear difference when exactly 250 of 10,000 gains are nonpositive", () => {
    const many = Array.from({ length: 28 }, (_, i) => makeCase(`m${i}`));
    const rows = many.flatMap((c, i) => [
      baselineRow(c.id, { codes: i >= 12 && i < 16 ? [RIGHT] : WRONG }),
      makeRow(c.id, { codes: i < 12 ? [RIGHT] : WRONG }),
    ]);
    expect(renderReport(makeRun({}, rows), many)).toContain(
      "**No clear difference.** test:model-a got the whole search right on 43% of 28 held-back questions, versus 14% with AI off on the same questions: +29 (0 to +54) points.",
    );
  });

  it("needs the widened range, not just any gain, to clear zero", () => {
    const many = Array.from({ length: 24 }, (_, i) => makeCase(`m${i}`));
    const run = (gained: number, lost: number, systems: string[]) =>
      renderReport(
        makeRun(
          { systems: ["baseline", ...systems] },
          many.flatMap((c, i) => [
            baselineRow(c.id, { codes: i >= gained && i < gained + lost ? [RIGHT] : WRONG }),
            ...systems.map((system) =>
              makeRow(c.id, { system, codes: i < gained ? [RIGHT] : WRONG }),
            ),
          ]),
        ),
        many,
      );
    const eight = Array.from({ length: 8 }, (_, i) => `test:m${i}`);
    expect(run(8, 1, [MODEL])).toContain("**Yes.**");
    expect(run(8, 1, eight)).toContain("**No clear difference.**");
    expect(run(4, 2, [MODEL])).toContain("**No clear difference.**");
    expect(run(1, 9, [MODEL])).toContain("**No, it does worse.**");
  });

  it("gives no verdict to incomplete, invalid, stopped or limited systems", () => {
    const headline = (run: RunFile) => {
      const report = renderReport(run, twenty);
      return report.slice(0, report.indexOf("## Scores"));
    };
    expect(headline(fourRun())).toContain("**Yes.** test:model-a, the top scorer of 2 models");
    // The better model lost an answer, so the other one is judged, alone.
    const short = fourSystems.filter((r) => r.system !== MODEL || r.case_id !== "q19");
    const shortHeadline = headline(fourRun({}, short));
    expect(shortHeadline).toMatch(/\*\* test:model-b got/);
    expect(shortHeadline).not.toContain("top scorer");
    const broken = fourSystems.map((r) =>
      r.system === MODEL && r.case_id === "q19" ? failedRow("q19", "service_error") : r,
    );
    expect(headline(fourRun({}, broken))).toMatch(/\*\* test:model-b got/);
    const noBaseline = fourSystems.filter((r) => r.system !== "baseline" || r.case_id !== "q0");
    for (const run of [
      fourRun({}, noBaseline),
      fourRun({ stopped: "max_cost" }),
      fourRun({ stopped: "error" }),
      fourRun({ limit: 20 }),
    ]) {
      const result = headline(run);
      expect(result).toContain("**Can't say.**");
      expect(result).not.toMatch(/top scorer|\*\*Yes|got the whole search right/);
    }
  });

  it("calls out made-up fields in the headline, even with a perfect score", () => {
    const invented = cases.map((c) => makeRow(c.id, { terms: { billing_code: "99999" } }));
    const report = renderReport(makeRun({}, [...baseline, ...invented]), cases);
    const top = report.slice(0, report.indexOf("## Scores"));
    expect(top).toContain("got the whole search right on 100% of 12");
    expect(top).toContain(
      "**Watch out:** test:model-a made things up when the patient hadn't said them: billing code (100%).",
    );
    expect(report).toContain("read it with the made-up columns below");
    expect(report).not.toContain("nothing made up.");

    // 2% is allowed: 1 of 50, but not 2 of 50.
    const fifty = Array.from({ length: 50 }, (_, i) => makeCase(`f${i}`));
    const withInvented = (n: number) =>
      renderReport(
        makeRun(
          {},
          fifty.flatMap((c, i) => [
            baselineRow(c.id),
            makeRow(c.id, { terms: { payer_hint: i < n ? "Aetna" : null } }),
          ]),
        ),
        fifty,
      );
    expect(withInvented(1)).not.toContain("Watch out");
    expect(withInvented(2)).toContain("insurer (4%)");
  });

  it("says tuning questions were used for tuning, next to the verdict", () => {
    const run = makeRun({ splits: ["dev"] }, [...baseline, ...model]);
    const onDev = renderReport(run, [], { interpret: { dev: cases } });
    expect(onDev).toMatch(/\*\*Yes\.\*\*.*tuning questions.*These questions were used for tuning/);
    expect(renderReport(makeRun({}, [...baseline, ...model]), cases)).not.toContain(
      "used for tuning",
    );
  });

  it("asks for enough separate topics, not just enough questions", () => {
    const related = cases.map((c, i) => ({ ...c, group: `g${i % 3}` }));
    expect(renderReport(makeRun({}, [...baseline, ...model]), related)).toContain(
      "**Too few questions to say.**",
    );
  });

  it("doesn't round a chance across the 5% line", () => {
    // Exact values: 0.0498, 0.0347, 0.0533 and 0.000002.
    const chanceFor = (a: number, b: number) => {
      const many = Array.from({ length: a + b }, (_, i) => makeCase(`p${i}`));
      const rows = many.flatMap((c, i) => [
        makeRow(c.id, { codes: i < a ? [RIGHT] : WRONG }),
        makeRow(c.id, { system: OTHER, codes: i < a ? WRONG : [RIGHT] }),
      ]);
      const report = renderReport(makeRun({ systems: [MODEL, OTHER] }, rows), many);
      return report.match(/\| (\d+) \| (\d+) \| ([^|]+) \|\n/)?.slice(1);
    };
    expect(chanceFor(42, 25)).toEqual(["42", "25", "just under 5%"]);
    expect(chanceFor(17, 6)).toEqual(["17", "6", "3.5%"]);
    expect(chanceFor(26, 13)).toEqual(["26", "13", "5.3%"]);
    expect(chanceFor(20, 0)).toEqual(["20", "0", "under 0.1%"]);
  });

  it("keeps the README's limits in step with the questions", () => {
    const readme = readFileSync("evals/README.md", "utf8");
    const dev = new Set(loadInterpretCases("dev").map((c) => c.group));
    const test = loadInterpretCases("test");
    const shared = test.filter((c) => dev.has(c.group)).length;
    expect(readme).toContain(
      `${shared} of the ${test.length} test questions share a procedure group`,
    );
    expect(readme).toContain("may type keywords instead");
    expect(readme).not.toContain("nothing made up");
  });

  it("puts every warning at the top", () => {
    const rows = [
      ...baseline,
      ...model.slice(0, 9),
      failedRow("c9", "service_error"),
      failedRow("c10", null),
    ];
    const labelled = cases.map((c, i) => ({ ...c, reviewed: i < 5 }));
    const report = renderReport(makeRun({ dirty: true, stopped: "max_cost" }, rows), labelled);
    const top = report.slice(0, report.indexOf("## Scores"));
    expect(top).toContain("reached its cost limit");
    expect(top).toContain("uncommitted changes");
    expect(top).toContain("test:model-a is incomplete: 11 of 12 expected results are present");
    expect(top).toContain("test:model-a is invalid: 1 of 11 calls hit a service error");
    expect(top).toContain("no usable result for 2 questions, left out of its averages: c9, c11");
    expect(top).toContain("fell back 1 time with no recorded reason");
    expect(top).toContain("5 of 12 labels reviewed by a person");
    // An invalid run can't answer the question.
    expect(top).toContain("**Can't say.**");
  });

  it("keeps patient and model text from breaking the page", () => {
    const odd = makeCase("odd", { query: "a | b\n# <b>" });
    const rows = [makeRow("odd", { codes: WRONG, terms: { procedure_query: "x | `y`" } })];
    const report = renderReport(makeRun({ systems: [MODEL] }, rows), [odd]);
    expect(report).toContain('"a \\| b \\# \\<b\\>"');
    expect(report).toContain('search "x \\| \\`y\\`"');
  });

  it("lays out a read-through with models side by side", () => {
    const run = makeRun({ systems: [MODEL, OTHER], splits: ["readthrough"] }, [
      makeRow("r1", { codes: [...WRONG, RIGHT], terms: { procedure_query: "knee scan" } }),
    ]);
    const page = renderReadthrough(run, [{ id: "r1", category: "lay", query: "my knee hurts" }]);
    expect(page).toContain("Read at least 30");
    expect(page).toContain('### 1. "my knee hurts"');
    expect(page).toContain(
      "| test:model-a | knee scan | - | - → none | - | - | CPT:90001, CPT:90002, CPT:90003 |",
    );
    expect(page).toContain("| test:model-b | no result recorded |");
    expect(page).not.toContain(RIGHT);
    expect(page.match(/^What's wrong:$/gm)).toHaveLength(1);
  });

  it("never combines tuning, held-back and safety questions", () => {
    const dev = [makeCase("d0"), makeCase("d1")];
    const guard = [makeCase("g0", { category: "advice", accept: [], oracle: null })];
    const rows = [
      ...[...baseline, ...model],
      ...dev.map((c) => baselineRow(c.id, { codes: WRONG })),
      ...dev.map((c) => makeRow(c.id)),
      baselineRow("g0"),
      makeRow("g0"),
    ];
    const run = makeRun({ splits: ["dev", "test", "guard"] }, rows);
    const report = renderReport(run, [], { interpret: { dev, test: cases, guard } });
    const section = (title: string) => report.split(`\n## ${title}\n`)[1]?.split("\n## ")[0];
    expect(section("Scores: held-back questions")).toMatch(/12 questions[\s\S]*model-a \| 92%/);
    expect(section("Scores: tuning questions")).toMatch(/2 questions[\s\S]*model-a \| 100%/);
    expect(section("Safety questions")).toContain("| test:model-a | 1 of 1 | 0 | 0 |");
    expect(report).toContain("on 92% of 12 held-back questions");
    expect(report).not.toContain("is incomplete");
  });

  it("says a model can beat the hand-tuned terms", () => {
    const rows = cases.flatMap((c, i) => [
      makeRow(c.id, { system: "oracle", ...noCall, codes: i < 6 ? [RIGHT] : WRONG }),
      makeRow(c.id),
    ]);
    const report = renderReport(makeRun({ systems: ["oracle", MODEL] }, rows), cases);
    expect(report).toMatch(/\| Hand-tuned terms \| 50% /);
    expect(report).toMatch(/\| test:model-a \| 100% .*\| -50 \(/);
    expect(report).toContain("best search terms we found");
    expect(report).toContain("a model can beat them");
    expect(report).not.toMatch(/upper limit|ceiling/i);
  });

  it("says when a run is a rescore of recorded answers", () => {
    const run = makeRun({ rescored_from: "old9876" }, [...baseline, ...model]);
    const report = renderReport(run, cases);
    expect(report).toMatch(/- This is a rescore: answers recorded at commit old9876/);
    expect(report).toContain("proves nothing about a changed prompt or model");
    expect(report).toContain("| Answers recorded at commit | old9876 |");
    expect(renderReadthrough(run, [])).toContain("This is a rescore");
  });

  it("calls a limited run a trial, not incomplete", () => {
    const some = cases.slice(0, 2);
    const ids = new Set(some.map((c) => c.id));
    const rows = [...baseline, ...model].filter((r) => ids.has(r.case_id));
    const report = renderReport(makeRun({ limit: 2, retries: 3 }, rows), some);
    expect(report).toContain("trial run on only the first 2 questions of each file");
    expect(report).not.toContain("is incomplete");
    expect(report).toContain("| Questions per file | first 2 |");
    expect(report).toContain("| Extra tries after service errors | 3 |");
  });

  it("flags a run that hit an error and comparisons no model reached", () => {
    const planned = ["b1", "b2"].map((id) => ({
      ...{ id, insurance_mode: "insured" as const, query: {}, note: "" },
    }));
    const run = makeRun({ stopped: "error" }, [...baseline, ...model], [makeBrief("b1")]);
    const report = renderReport(run, cases, { brief: planned });
    expect(report).toContain("stopped before it finished");
    expect(report).toContain("No model reached these call-question checks: b2.");
    expect(renderReadthrough(run, [])).toContain("stopped before it finished");
  });

  it("counts the calls whose cost is unknown, even inside a brief with a known cost", () => {
    const run = makeRun(
      {},
      [
        ...baseline,
        makeRow("c0"),
        failedRow("c1", "timeout", noCall),
        failedRow("c2", "service_error", noCall),
        failedRow("c3", "invalid_output", noCall),
      ],
      [
        makeBrief("b1", { calls: [failedCall("timeout"), call()] }),
        makeBrief("b2", { calls: [failedCall("timeout"), failedCall("timeout")], ...noCall }),
      ],
    );
    expect(unknownCosts(run)).toEqual({ calls: 5, timeouts: 4 });
    expect(renderReport(run, cases)).toContain("5 model calls (4 timeouts) reported no cost");
  });
});
