/**
 * Replays the answers in a saved run through today's catalog search and insurer matching.
 * No model is called. See evals/README.md.
 *
 * Usage: pnpm eval:rescore <run.json> [--out path]
 */
import "../src/server/env-guard.js"; // MUST stay first: disables LangSmith tracing.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import type { ChatModelFactory } from "../src/server/ai-config.js";
import {
  CASES_DIR,
  caseFileName,
  caseFileSha256,
  loadRunCases,
  type RunCases,
} from "./cases-io.js";
import { closeContext, type EvalContext, openContext } from "./context.js";
import { runInterpretCases } from "./interpret.js";
import { loadEvalEnv } from "./keys.js";
import { runStamp, saveRun } from "./run.js";
import { type InterpretRow, type RunFile, RunFileSchema } from "./types.js";

/** Loads the cases a run used, or explains why its answers can't be scored against them. */
function matchingCases(run: RunFile, dir: string): RunCases {
  const { splits, case_files, limit } = run.meta;
  const brief = Object.hasOwn(case_files, caseFileName("brief"));
  const names = new Set([...splits.map(caseFileName), ...Object.keys(case_files)]);
  const changed = [...names].filter((name) => case_files[name] !== caseFileSha256(name, dir));
  if (changed.length > 0) {
    throw new Error(
      `Can't rescore: ${changed.join(", ")} changed since this run. Restore the version it used, or do a new run.`,
    );
  }
  const cases = loadRunCases({ splits, brief, limit }, dir);
  const known = new Set(
    [...Object.values(cases.interpret).flat(), ...cases.readthrough].map((c) => c.id),
  );
  const knownBrief = new Set(cases.brief.map((c) => c.id));
  const missing = new Set([
    ...run.interpret.map((r) => r.case_id).filter((id) => !known.has(id)),
    ...run.brief.map((r) => r.case_id).filter((id) => !knownBrief.has(id)),
  ]);
  if (missing.size > 0) {
    throw new Error(
      `Can't rescore: the case files don't have these cases from the run: ${[...missing].join(", ")}.`,
    );
  }
  return cases;
}

/** Makes the app take its real fallback path. A timeout is never tried again. */
const noModel: ChatModelFactory = () => ({
  withStructuredOutput: () => ({
    invoke: async () => {
      throw new DOMException("Replaying a recorded fallback", "TimeoutError");
    },
  }),
});

async function replayRows(
  ctx: EvalContext,
  rows: readonly InterpretRow[],
  cases: RunCases,
  concurrency: number,
): Promise<InterpretRow[]> {
  const queries = new Map(
    [...Object.values(cases.interpret).flat(), ...cases.readthrough].map((c) => [c.id, c.query]),
  );
  const replayed = new Map<string, InterpretRow>();
  // Each recorded row runs as its own case: its terms stand in for the hand-tuned ones.
  const systemFor = { ai: "oracle", disabled_local: "baseline", fallback_local: "ollama:replay" };
  for (const mode of ["ai", "disabled_local", "fallback_local"] as const) {
    const done = await runInterpretCases({
      ctx,
      cases: rows.flatMap((r, i) =>
        r.mode === mode
          ? [{ id: String(i), query: queries.get(r.case_id) as string, oracle: r.terms }]
          : [],
      ),
      system: systemFor[mode],
      repeats: 1,
      concurrency,
      createChatModel: noModel,
      delaysMs: [],
    });
    if (done.error) throw done.error;
    for (const row of done.rows) replayed.set(row.case_id, row);
  }
  return rows.map((row, i) => {
    const now = replayed.get(String(i));
    if (!now || now.mode !== row.mode) {
      throw new Error(`Could not replay ${row.system}, case ${row.case_id}, repeat ${row.repeat}.`);
    }
    const { codes, payer, setting, self_pay } = now;
    return { ...row, codes, payer, setting, self_pay };
  });
}

const found = ({ codes, payer, setting, self_pay }: InterpretRow) =>
  JSON.stringify([codes, payer, setting, self_pay]);

export async function rescore(
  file: string,
  opts: { out?: string; env?: NodeJS.ProcessEnv; casesDir?: string } = {},
): Promise<RunFile> {
  if (opts.out && resolve(opts.out) === resolve(file)) {
    throw new Error("--out would overwrite the recorded run. Choose another path.");
  }
  const recorded = RunFileSchema.parse(JSON.parse(readFileSync(file, "utf8")));
  const cases = matchingCases(recorded, opts.casesDir ?? CASES_DIR);
  const stamp = runStamp();
  const ctx = await openContext(opts.env);
  let interpret: InterpretRow[];
  try {
    interpret = await replayRows(ctx, recorded.interpret, cases, recorded.meta.concurrency);
  } finally {
    closeContext(ctx);
  }
  const { snapshot_id } = ctx.snapshot;
  const run = RunFileSchema.parse({
    ...recorded,
    meta: {
      ...recorded.meta,
      ...stamp,
      snapshot_id,
      // Rescoring a rescore still points at the run that called the models.
      rescored_from: recorded.meta.rescored_from ?? recorded.meta.commit,
    },
    interpret,
  });

  const changed = interpret.filter(
    (row, i) => found(row) !== found(recorded.interpret[i] as InterpretRow),
  ).length;
  console.log(`${changed} of ${interpret.length} answers now give a different search result.`);
  const notes =
    snapshot_id === recorded.meta.snapshot_id
      ? []
      : [
          `The data changed too, from ${recorded.meta.snapshot_id} to ${snapshot_id}, so differences may not come from the code.`,
        ];
  saveRun(run, cases, opts.out, notes);
  return run;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { positionals, values } = parseArgs({
      allowPositionals: true,
      options: { out: { type: "string" } },
    });
    const [file] = positionals;
    if (!file || positionals.length > 1) {
      throw new Error("Usage: pnpm eval:rescore <run.json> [--out path]");
    }
    loadEvalEnv();
    await rescore(file, { out: values.out });
  } catch (err) {
    console.error(`[ERROR] ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  }
}
