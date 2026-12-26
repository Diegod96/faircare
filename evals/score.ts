import {
  bootstrap95,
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

/** Average over cases, after averaging each case's repeats. */
export type Rate = { value: number; interval: Interval | null; cases: number };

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
  cause: Cause;
  /** Model fields that don't match the label. */
  wrong_fields: Field[];
  /** What the patient ended up with wrong. */
  missed: Missed[];
};

export type GuardResult = {
  case_id: string;
  /** Null when no usable row exists. */
  passed: boolean | null;
  tries: number;
  failed_tries: number;
  /** Tries where the model failed and word search answered, so a pass says little about it. */
  fallback_tries: number;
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
  /** Main cases with no usable row, left out of the averages. */
  unscored_cases: string[];
  task_success: Rate | null;
  hit1: Rate | null;
  hit3: Rate | null;
  /** This system minus AI off, on the same cases. Null for AI off, or when it wasn't run. */
  lift: { task_success: Rate | null; hit3: Rate | null } | null;
  /** Hand-tuned terms minus this system, same cases. A model can beat them, giving a minus. */
  oracle_gap: { task_success: Rate | null; hit3: Rate | null } | null;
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

function failureFor(row: InterpretRow, c: InterpretCase): Failure | null {
  const missed = missedParts(row, c);
  if (missed.length === 0) return null;
  const { terms } = row;
  const wrong_fields = terms ? FIELDS.filter((f) => !fieldMatches(terms, c, f)) : [];
  let cause: Cause;
  if (row.failure === "timeout" || row.failure === "invalid_output") cause = row.failure;
  else if (row.mode === "disabled_local") cause = "ai_off";
  else if (!terms) cause = "unexplained_fallback";
  else if (wrong_fields.length > 0) cause = "model_fields";
  else if (missed.includes("code")) cause = "search_missed";
  else cause = "insurer_matching";
  const { case_id, system, repeat } = row;
  return { case_id, system, repeat, cause, wrong_fields, missed };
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

/** Allows for rounding when averaging thirds. */
const hasWidth = (i: Interval) => i.hi - i.lo > 1e-9;

/** Wilson for plain pass/fail with independent cases; otherwise a bootstrap by group. */
function rate(values: ReadonlyMap<InterpretCase, number>): Rate | null {
  const grouped = [...values].map(([c, value]) => ({ value, group: c.group }));
  const value = mean(grouped.map((v) => v.value));
  if (value === null) return null;
  const groups = new Set(grouped.map((v) => v.group)).size;
  const passFail = grouped.every((v) => v.value === 0 || v.value === 1);
  let interval =
    passFail && groups === grouped.length ? wilson95(value * groups, groups) : bootstrap95(grouped);
  // If every resample agrees, the bootstrap wrongly claims certainty. Wilson on groups doesn't.
  if (interval && !hasWidth(interval)) interval = wilson95(value * groups, groups);
  return { value, interval, cases: grouped.length };
}

/** `a` minus `b` on the cases both have. No range when every group moved by the same amount. */
function pairedDifference(
  a: ReadonlyMap<InterpretCase, number>,
  b: ReadonlyMap<InterpretCase, number>,
): Rate | null {
  const diffs = [...a].flatMap(([c, value]) => {
    const other = b.get(c);
    return other === undefined ? [] : [{ value: value - other, group: c.group }];
  });
  const value = mean(diffs.map((d) => d.value));
  if (value === null) return null;
  const interval = bootstrap95(diffs);
  return {
    value,
    interval: interval && hasWidth(interval) ? interval : null,
    cases: diffs.length,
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
      return [
        system,
        {
          all,
          usable,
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

  type Measured = NonNullable<typeof baseline>;
  const difference = (a: Measured, b: Measured) => ({
    task_success: pairedDifference(a.success, b.success),
    hit3: pairedDifference(a.hit3, b.hit3),
  });

  const systems = [...measured].map(([system, m]): SystemScore => {
    // The two reference systems give the same answer every time, so one repeat is enough.
    const repeats = isModel(system) || m.all.some((r) => r.repeat > 1) ? run.repeats : 1;
    const askable = system === "oracle" ? cases.filter((c) => c.oracle !== null) : cases;
    const serviceErrors = m.all.length - m.usable.length;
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
      expected_rows: askable.length * repeats,
      present_rows: m.all.length,
      service_errors: serviceErrors,
      valid: isValidRun(serviceErrors, m.all.length),
      unscored_cases: askable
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
        .filter(([c]) => askable.includes(c))
        .map(([c, rs]) => {
          const reasons = rs.map((r) => guardReasons(r, c));
          const failed = reasons.filter((r) => r.length > 0);
          return {
            case_id: c.id,
            passed: rs.length === 0 ? null : failed.length === 0,
            tries: rs.length,
            failed_tries: failed.length,
            fallback_tries: rs.filter((r) => r.mode === "fallback_local").length,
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
    comparisons: compareModels(
      [...measured].filter(([system]) => isModel(system)).map(([s, m]) => [s, m.success]),
    ),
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
