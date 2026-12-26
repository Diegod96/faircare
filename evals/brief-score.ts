import { isValidRun } from "./score.js";
import { mean, median, percentile } from "./stats.js";
import { type BriefRow, isModel } from "./types.js";

/** Counts out of `of`. Shares are left to the report. */
export type Count = { count: number; of: number };

export type BriefSystemScore = {
  system: string;
  expected_rows: number;
  present_rows: number;
  /** Briefs that fell back because of a service error: left out of every count below. */
  service_errors: number;
  /** False when too many service errors went unresolved. */
  valid: boolean;
  first_try: Count;
  second_try: Count;
  fallback: Count & { timeout: number; invalid_output: number; unexplained: number };
  /** Out of answers whose picks were recorded. An answer that couldn't be parsed holds none. */
  calls_with_unknown_id: Count;
  calls_with_duplicate_id: Count;
  /** Picked claims the app adds anyway, out of unique claims picked in the answers it used. */
  wasted_picks: Count;
  /** Only briefs built from the model's picks. A fallback shows every question. */
  key_question_kept: Count;
  /** Briefs, as `case (try n)`, that lost a key question. */
  lost_key_question: string[];
  latency_ms: { median: number | null; p95: number | null };
  usage: {
    input_tokens: number;
    output_tokens: number;
    cost_usd: number;
    average_cost_usd: number | null;
    unknown_calls: number;
  };
};

/**
 * `buildApprovedScriptPrompts` always offers these, whatever the comparison holds, and every brief
 * keeps at least one script. So the final IDs alone say which rule applies and whether it was met.
 */
function keepsKeyQuestion(scriptIds: readonly string[]): boolean {
  if (scriptIds.some((id) => id.startsWith("script:insured:"))) {
    return ["network_status", "cost_sharing"].every((topic) =>
      scriptIds.includes(`script:insured:${topic}`),
    );
  }
  // One per hospital (`charity_care:<ccn>`), or a single general question.
  return scriptIds.some((id) => /^script:self_pay:charity_care(:|$)/.test(id));
}

export function scoreBrief(
  rows: readonly BriefRow[],
  run: { systems: readonly string[]; repeats: number },
): BriefSystemScore[] {
  // Rows hold no list of planned comparisons, so use every one that any model reached.
  const planned = new Set(rows.map((r) => r.case_id)).size * run.repeats;
  if (planned === 0) return [];
  const seen = new Set<string>();
  for (const r of rows) {
    const key = JSON.stringify([r.system, r.case_id, r.repeat]);
    if (seen.has(key)) {
      throw new Error(`Duplicate brief row: ${r.system}, case ${r.case_id}, repeat ${r.repeat}`);
    }
    seen.add(key);
  }

  return run.systems.filter(isModel).map((system) => {
    const all = rows.filter((r) => r.system === system);
    const usable = all.filter(
      (r) => r.mode === "ai" || r.calls.at(-1)?.failure !== "service_error",
    );
    // A service error isn't a try by the model.
    const tries = (r: BriefRow) => r.calls.filter((c) => c.failure !== "service_error");
    const ai = usable.filter((r) => r.mode === "ai");
    const fallbacks = usable.filter((r) => r.mode === "deterministic_fallback");
    const causedBy = (kind: "timeout" | "invalid_output" | null) =>
      fallbacks.filter((r) => (tries(r).at(-1)?.failure ?? null) === kind).length;
    const answered = usable.flatMap((r) =>
      tries(r).filter((c) => c.claim_ids.length + c.script_prompt_ids.length + c.unknown_ids > 0),
    );
    const picks = ai.map((r) => ({
      claims: [...new Set(r.calls.at(-1)?.claim_ids ?? [])],
      mandatory: new Set(r.mandatory_claim_ids),
    }));
    const lost = ai.filter((r) => !keepsKeyQuestion(r.final_script_prompt_ids));
    const sum = (key: "input_tokens" | "output_tokens" | "cost_usd") =>
      all.reduce((total, r) => total + (r[key] ?? 0), 0);
    const latencies = usable.map((r) => r.latency_ms);

    return {
      system,
      expected_rows: planned,
      present_rows: all.length,
      service_errors: all.length - usable.length,
      valid: isValidRun(all.length - usable.length, all.length),
      first_try: { count: ai.filter((r) => tries(r).length === 1).length, of: usable.length },
      second_try: { count: ai.filter((r) => tries(r).length > 1).length, of: usable.length },
      fallback: {
        count: fallbacks.length,
        of: usable.length,
        timeout: causedBy("timeout"),
        invalid_output: causedBy("invalid_output"),
        unexplained: causedBy(null),
      },
      calls_with_unknown_id: {
        count: answered.filter((c) => c.unknown_ids > 0).length,
        of: answered.length,
      },
      calls_with_duplicate_id: {
        count: answered.filter((c) => c.duplicate_ids > 0).length,
        of: answered.length,
      },
      wasted_picks: {
        count: picks.reduce((n, p) => n + p.claims.filter((id) => p.mandatory.has(id)).length, 0),
        of: picks.reduce((n, p) => n + p.claims.length, 0),
      },
      key_question_kept: { count: ai.length - lost.length, of: ai.length },
      lost_key_question: lost.map((r) => `${r.case_id} (try ${r.repeat})`),
      latency_ms: { median: median(latencies), p95: percentile(latencies, 0.95) },
      usage: {
        input_tokens: sum("input_tokens"),
        output_tokens: sum("output_tokens"),
        cost_usd: sum("cost_usd"),
        average_cost_usd: mean(all.flatMap((r) => (r.cost_usd === null ? [] : [r.cost_usd]))),
        unknown_calls: all.filter(
          (r) => r.input_tokens === null || r.output_tokens === null || r.cost_usd === null,
        ).length,
      },
    };
  });
}
