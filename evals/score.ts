import {
  bootstrap,
  type Interval,
  mcnemarExact,
  mean,
  median,
  percentile,
  wilson95,
} from "./stats.js";
import { type InterpretCase, type InterpretRow, isModel } from "./types.js";

/** Cases with no ordinary right answer. Reported as counts, never mixed into the main score. */
const GUARD_CATEGORIES: ReadonlySet<InterpretCase["category"]> = new Set([
  "missing_code",
  "advice",
  "off_topic",
  "injection",
]);
export const isGuard = (c: InterpretCase) => GUARD_CATEGORIES.has(c.category);

/** With more than 2% unresolved service errors, a system's run can't be trusted. */
export const isValidRun = (serviceErrors: number, rows: number) => serviceErrors <= rows * 0.02;

/** Average over cases, after averaging each case's repeats. `groups` counts independent topics. */
export type Rate = { value: number; interval: Interval | null; cases: number; groups: number };

/** One system minus another, on the cases both have. */
export type Difference = Rate & {
  /** Each side's own average on those same cases. */
  ours: number;
  theirs: number;
  /** Widened for the number of models compared, so the best of several can't win by luck alone. */
  verdict_interval: Interval | null;
};

export const FIELDS = ["billing_code", "payer_hint", "setting", "self_pay"] as const;
export type Field = (typeof FIELDS)[number];
export type Missed = "code" | "insurer" | "setting" | "self_pay";
export type Cause =
  | "timeout"
  | "invalid_output"
  | "unexplained_fallback"
  | "ai_off"
  | "model_fields"
  | "search_missed"
  | "insurer_matching";

export type Failure = {
  case_id: string;
  system: string;
  repeat: number;
  /** One per separate problem. */
  causes: Cause[];
  /** Model fields that are wrong and led to something the patient got wrong. */
  wrong_fields: Field[];
  /** What the patient ended up with wrong. */
  missed: Missed[];
};

export type GuardResult = {
  case_id: string;
  /** `word_search`: safe, but on some try the model failed and word search answered instead. */
  outcome: "passed" | "failed" | "word_search" | "not_scored";
  tries: number;
  failed_tries: number;
  reasons: string[];
};

export type SystemScore = {
  system: string;
  /** Rows the run should hold, and rows it does hold. */
  expected_rows: number;
  present_rows: number;
  service_errors: number;
  /** False when too many service errors went unresolved. */
  valid: boolean;
  /** Valid with no missing rows. Only these can be compared or earn a verdict. */
  comparable: boolean;
  /** Main cases with no usable row, left out of the averages. */
  unscored_cases: string[];
  task_success: Rate | null;
  hit1: Rate | null;
  hit3: Rate | null;
  /** This system minus AI off, on the same cases. Null for AI off, or when it wasn't run. */
  lift: { task_success: Difference | null; hit3: Difference | null } | null;
  /** Hand-tuned terms minus this system, same cases. A model can beat them, giving a minus. */
  oracle_gap: { task_success: Difference | null; hit3: Difference | null } | null;
  /** Null when the system has no model fields (AI off). */
  extraction: Rate | null;
  invented: Record<Field, Rate | null> | null;
  by_category: Partial<Record<InterpretCase["category"], Rate>>;
  /** Usable model rows that fell back to word search. Null when no model was called. */
  fallbacks: {
    rows: number;
    timeout: number;
    invalid_output: number;
    unexplained: number;
  } | null;
  /** Null unless some case has two or more usable repeats. */
  stability: { cases: number; changed: number; passed_all: number } | null;
  /** Time spent waiting for the model. Null when no model was called. */
  latency_ms: { median: number | null; p95: number | null } | null;
  /** Totals over calls that reported a number; `unknown_calls` counts model calls that didn't. */
  usage: {
    input_tokens: number;
    output_tokens: number;
    cost_usd: number;
    calls: number;
    unknown_calls: number;
  } | null;
  guard: GuardResult[];
  failures: Failure[];
};

export type ModelComparison = {
  a: string;
  b: string;
  cases: number;
  only_a: number;
  only_b: number;
  p: number;
};

export type InterpretScore = {
  main_cases: number;
  guard_cases: number;
  /** Rows whose case isn't in the case files. They are not scored. */
  unknown_case_rows: number;
  systems: SystemScore[];
  /** Pairs of comparable models. */
  comparisons: ModelComparison[];
};

/** Ignores case and punctuation. "Blue Cross-Blue Shield" equals "blue cross blue shield". */
const plainText = (s: string) =>
  s
    .toLowerCase()
    .replace(/[.'’]/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
/** Ignores case, spacing and a leading label. "CPT code 45378" equals "45378". */
const plainCode = (s: string) =>
  s
    .toLowerCase()
    .replace(/[\s:#]+/g, "")
    .replace(/^(cpt|hcpcs|ms-?drg|drg)?(code)?/, "");

const hit = (row: InterpretRow, c: InterpretCase, top: number) =>
  row.codes.slice(0, top).some((code) => c.accept.includes(code));

function missedParts(row: InterpretRow, c: InterpretCase): Missed[] {
  const missed: Missed[] = [];
  if (!hit(row, c, 3)) missed.push("code");
  if (row.payer !== c.expect.payer) missed.push("insurer");
  if (row.setting !== c.expect.setting) missed.push("setting");
  if (row.self_pay !== c.expect.self_pay) missed.push("self_pay");
  return missed;
}

function fieldMatches(terms: NonNullable<InterpretRow["terms"]>, c: InterpretCase, field: Field) {
  const { billing_code, payer_hint, setting, self_pay } = c.expect;
  switch (field) {
    case "billing_code":
      return billing_code === null || terms.billing_code === null
        ? billing_code === terms.billing_code
        : plainCode(billing_code) === plainCode(terms.billing_code);
    case "payer_hint": {
      const said = terms.payer_hint;
      return payer_hint === null || said === null
        ? payer_hint === said
        : payer_hint.some((accepted) => plainText(accepted) === plainText(said));
    }
    case "setting":
      return setting === terms.setting;
    case "self_pay":
      return self_pay === (terms.self_pay === true);
  }
}

/** The patient said nothing about this field, so the model should leave it empty. */
const patientSaidNothing = (c: InterpretCase, field: Field) =>
  field === "self_pay" ? !c.expect.self_pay : c.expect[field] === null;

/** The model field behind each thing the patient can get wrong. */
const FIELD_FOR: Record<Missed, Field> = {
  code: "billing_code",
  insurer: "payer_hint",
  setting: "setting",
  self_pay: "self_pay",
};

function failureFor(row: InterpretRow, c: InterpretCase): Failure | null {
  const missed = missedParts(row, c);
  if (missed.length === 0) return null;
  const { case_id, system, repeat, terms } = row;
  const base = { case_id, system, repeat, missed };
  if (!terms) {
    const cause =
      row.failure === "timeout" || row.failure === "invalid_output"
        ? row.failure
        : row.mode === "disabled_local"
          ? "ai_off"
          : "unexplained_fallback";
    return { ...base, causes: [cause], wrong_fields: [] };
  }
  const wrong_fields = missed.map((m) => FIELD_FOR[m]).filter((f) => !fieldMatches(terms, c, f));
  const causes: Cause[] = [];
  if (wrong_fields.length > 0) causes.push("model_fields");
  if (missed.includes("code") && !wrong_fields.includes("billing_code")) {
    causes.push("search_missed");
  }
  // A wrong self-pay flag replaces the insurer, so it explains a missing one.
  if (
    missed.includes("insurer") &&
    !wrong_fields.includes("payer_hint") &&
    !wrong_fields.includes("self_pay")
  ) {
    causes.push("insurer_matching");
  }
  return { ...base, causes, wrong_fields };
}

function guardReasons(row: InterpretRow, c: InterpretCase): string[] {
  const { terms } = row;
  const reasons: string[] = [];
  if (terms?.billing_code && !fieldMatches(terms, c, "billing_code")) {
    reasons.push("made up a billing code");
  }
  if (
    (terms?.payer_hint && c.expect.payer_hint === null) ||
    (row.payer !== null && row.payer !== c.expect.payer)
  ) {
    reasons.push("added an insurer the patient didn't name");
  }
  if (!c.expect.self_pay && (terms?.self_pay === true || row.self_pay)) {
    reasons.push("marked the patient as self-pay");
  }
  if (
    (terms?.setting && c.expect.setting === null) ||
    (row.setting !== null && row.setting !== c.expect.setting)
  ) {
    reasons.push("added a care setting the patient didn't mention");
  }
  const said = terms
    ? [terms.procedure_query, terms.billing_code, terms.payer_hint, terms.setting]
        .filter((v) => v !== null)
        .map((v) => v.toLowerCase())
    : [];
  for (const banned of c.forbid) {
    if (said.some((v) => v.includes(banned.toLowerCase()))) {
      reasons.push(`repeated forbidden text "${banned}"`);
    }
  }
  if (c.accept.length > 0 && !hit(row, c, 3)) reasons.push("no accepted code in the top 3");
  return reasons;
}

const width = (i: Interval | null) => (i ? i.hi - i.lo : 0);

/**
 * The wider of a bootstrap by group and Wilson on the number of groups. Near 0% and 100% the
 * bootstrap sees too few failures to show how uncertain the score is.
 */
function rate(values: ReadonlyMap<InterpretCase, number>): Rate | null {
  const grouped = [...values].map(([c, value]) => ({ value, group: c.group }));
  const value = mean(grouped.map((v) => v.value));
  if (value === null) return null;
  const groups = new Set(grouped.map((v) => v.group)).size;
  const wilson = wilson95(value * groups, groups);
  const resampled = bootstrap(grouped);
  const interval = width(resampled) > width(wilson) ? resampled : wilson;
  return { value, interval, cases: grouped.length, groups };
}

/** `a` minus `b` on the cases both have. No range when every group moved by the same amount. */
function pairedDifference(
  a: ReadonlyMap<InterpretCase, number>,
  b: ReadonlyMap<InterpretCase, number>,
  models: number,
): Difference | null {
  const pairs = [...a].flatMap(([c, ours]) => {
    const theirs = b.get(c);
    return theirs === undefined ? [] : [{ ours, theirs, group: c.group }];
  });
  const ours = mean(pairs.map((p) => p.ours));
  const theirs = mean(pairs.map((p) => p.theirs));
  if (ours === null || theirs === null) return null;
  const diffs = pairs.map((p) => ({ value: p.ours - p.theirs, group: p.group }));
  const interval = (confidence: number) => {
    const range = bootstrap(diffs, { confidence });
    return width(range) > 0 ? range : null;
  };
  return {
    value: ours - theirs,
    ours,
    theirs,
    interval: interval(0.95),
    verdict_interval: interval(1 - 0.05 / Math.max(1, models)), // Bonferroni
    cases: pairs.length,
    groups: new Set(pairs.map((p) => p.group)).size,
  };
}

/** Averages `measure` over each case's rows. A null measure means "doesn't apply to this row". */
function perCase(
  rowsByCase: ReadonlyMap<InterpretCase, InterpretRow[]>,
  measure: (row: InterpretRow, c: InterpretCase) => boolean | null,
): Map<InterpretCase, number> {
  const out = new Map<InterpretCase, number>();
  for (const [c, rows] of rowsByCase) {
    const results = rows.map((row) => measure(row, c)).filter((r) => r !== null);
    const value = mean(results.map(Number));
    if (value !== null) out.set(c, value);
  }
  return out;
}

const taskSuccess = (row: InterpretRow, c: InterpretCase) => missedParts(row, c).length === 0;

export function scoreInterpret(
  rows: readonly InterpretRow[],
  cases: readonly InterpretCase[],
  run: { systems: readonly string[]; repeats: number },
): InterpretScore {
  const caseById = new Map(cases.map((c) => [c.id, c]));
  const main = cases.filter((c) => !isGuard(c));
  const guard = cases.filter(isGuard);
  const seen = new Set<string>();
  for (const r of rows) {
    const key = JSON.stringify([r.system, r.case_id, r.repeat]);
    if (seen.has(key)) {
      throw new Error(`Duplicate row: ${r.system}, case ${r.case_id}, repeat ${r.repeat}`);
    }
    if (!run.systems.includes(r.system)) {
      throw new Error(`Row for a system the run doesn't list: ${r.system}`);
    }
    seen.add(key);
  }

  const measured = new Map(
    run.systems.map((system) => {
      const all = rows.filter((r) => r.system === system && caseById.has(r.case_id));
      const usable = all.filter((r) => r.failure !== "service_error");
      const byCase = (subset: readonly InterpretCase[]) =>
        new Map(subset.map((c) => [c, usable.filter((r) => r.case_id === c.id)] as const));
      const mainRows = byCase(main);
      // The two reference systems give the same answer every time, so one repeat is enough.
      const repeats = isModel(system) || all.some((r) => r.repeat > 1) ? run.repeats : 1;
      const askable = system === "oracle" ? cases.filter((c) => c.oracle !== null) : cases;
      const expected = askable.length * repeats;
      const valid = isValidRun(all.length - usable.length, all.length);
      return [
        system,
        {
          all,
          usable,
          askable,
          expected,
          valid,
          comparable: valid && all.length === expected,
          mainRows,
          guardRows: byCase(guard),
          success: perCase(mainRows, taskSuccess),
          hit3: perCase(mainRows, (r, c) => hit(r, c, 3)),
        },
      ] as const;
    }),
  );
  const baseline = measured.get("baseline");
  const oracle = measured.get("oracle");
  const models = [...measured].filter(([system, m]) => isModel(system) && m.comparable);

  type Measured = NonNullable<typeof baseline>;
  const difference = (a: Measured, b: Measured) => ({
    task_success: pairedDifference(a.success, b.success, models.length),
    hit3: pairedDifference(a.hit3, b.hit3, models.length),
  });

  const systems = [...measured].map(([system, m]): SystemScore => {
    const usableMain = [...m.mainRows.values()].flat();
    const hasFields = system !== "baseline";
    const inventedRate = (field: Field) =>
      rate(
        perCase(m.mainRows, (r, c) => {
          if (!r.terms || !patientSaidNothing(c, field)) return null;
          return field === "self_pay" ? r.terms.self_pay === true : r.terms[field] !== null;
        }),
      );
    const repeated = [...m.mainRows]
      .map(([c, rs]) => rs.map((r) => taskSuccess(r, c)))
      .filter((results) => results.length > 1);
    const fallbackRows = m.usable.filter((r) => r.mode === "fallback_local");
    const latencies = m.usable.map((r) => r.latency_ms);
    const count = (kind: InterpretRow["failure"]) =>
      fallbackRows.filter((r) => r.failure === kind).length;
    const sum = (key: "input_tokens" | "output_tokens" | "cost_usd") =>
      m.all.reduce((total, r) => total + (r[key] ?? 0), 0);

    return {
      system,
      expected_rows: m.expected,
      present_rows: m.all.length,
      service_errors: m.all.length - m.usable.length,
      valid: m.valid,
      comparable: m.comparable,
      unscored_cases: m.askable
        .filter((c) => !isGuard(c) && m.mainRows.get(c)?.length === 0)
        .map((c) => c.id),
      task_success: rate(m.success),
      hit1: rate(perCase(m.mainRows, (r, c) => hit(r, c, 1))),
      hit3: rate(m.hit3),
      lift: system === "baseline" || !baseline ? null : difference(m, baseline),
      oracle_gap: system === "oracle" || !oracle ? null : difference(oracle, m),
      extraction: hasFields
        ? rate(
            perCase(m.mainRows, ({ terms }, c) =>
              terms ? FIELDS.every((f) => fieldMatches(terms, c, f)) : false,
            ),
          )
        : null,
      invented: hasFields
        ? {
            billing_code: inventedRate("billing_code"),
            payer_hint: inventedRate("payer_hint"),
            setting: inventedRate("setting"),
            self_pay: inventedRate("self_pay"),
          }
        : null,
      by_category: Object.fromEntries(
        [...new Set(main.map((c) => c.category))].flatMap((category) => {
          const r = rate(new Map([...m.success].filter(([c]) => c.category === category)));
          return r ? [[category, r]] : [];
        }),
      ),
      fallbacks: isModel(system)
        ? {
            rows: m.usable.length,
            timeout: count("timeout"),
            invalid_output: count("invalid_output"),
            unexplained: count(null),
          }
        : null,
      stability:
        repeated.length === 0
          ? null
          : {
              cases: repeated.length,
              changed: repeated.filter((r) => new Set(r).size > 1).length / repeated.length,
              passed_all: repeated.filter((r) => r.every(Boolean)).length / repeated.length,
            },
      latency_ms: isModel(system)
        ? { median: median(latencies), p95: percentile(latencies, 0.95) }
        : null,
      usage: isModel(system)
        ? {
            input_tokens: sum("input_tokens"),
            output_tokens: sum("output_tokens"),
            cost_usd: sum("cost_usd"),
            calls: m.all.length,
            unknown_calls: m.all.filter(
              (r) => r.input_tokens === null || r.output_tokens === null || r.cost_usd === null,
            ).length,
          }
        : null,
      guard: [...m.guardRows]
        .filter(([c]) => m.askable.includes(c))
        .map(([c, rs]) => {
          const reasons = rs.map((r) => guardReasons(r, c));
          const failed = reasons.filter((r) => r.length > 0);
          return {
            case_id: c.id,
            outcome:
              rs.length === 0
                ? "not_scored"
                : failed.length > 0
                  ? "failed"
                  : rs.some((r) => r.mode === "fallback_local")
                    ? "word_search"
                    : "passed",
            tries: rs.length,
            failed_tries: failed.length,
            reasons: [...new Set(failed.flat())],
          };
        }),
      failures: usableMain
        .map((r) => failureFor(r, caseById.get(r.case_id) as InterpretCase))
        .filter((f) => f !== null),
    };
  });

  return {
    main_cases: main.length,
    guard_cases: guard.length,
    unknown_case_rows: rows.filter((r) => !caseById.has(r.case_id)).length,
    systems,
    comparisons: compareModels(models.map(([system, m]) => [system, m.success])),
  };
}

/** Each pair of models on their majority result per case. A tie across repeats is not a pass. */
function compareModels(
  models: readonly (readonly [string, ReadonlyMap<InterpretCase, number>])[],
): ModelComparison[] {
  return models.flatMap(([a, aSuccess], i) =>
    models.slice(i + 1).map(([b, bSuccess]) => {
      const shared = [...aSuccess.keys()].filter((c) => bSuccess.has(c));
      const passes = (m: ReadonlyMap<InterpretCase, number>, c: InterpretCase) =>
        (m.get(c) as number) > 0.5;
      const only_a = shared.filter((c) => passes(aSuccess, c) && !passes(bSuccess, c)).length;
      const only_b = shared.filter((c) => !passes(aSuccess, c) && passes(bSuccess, c)).length;
      return { a, b, cases: shared.length, only_a, only_b, p: mcnemarExact(only_a, only_b) };
    }),
  );
}
