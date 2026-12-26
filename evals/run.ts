/**
 * Live eval runner. See evals/README.md.
 *
 * Usage: pnpm eval --split dev --models baseline,oracle,anthropic:claude-haiku-5-5
 */
import "../src/server/env-guard.js"; // MUST stay first: disables LangSmith tracing.
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import {
  type ChatModelFactory,
  defaultChatModelFactory,
  readAiConfig,
} from "../src/server/ai-config.js";
import { runBriefCases } from "./brief.js";
import {
  CASES_DIR,
  caseFileName,
  caseFileSha256,
  loadInterpretCases,
  loadRunCases,
  type RunCases,
} from "./cases-io.js";
import { closeContext, openContext, REPO_ROOT } from "./context.js";
import { blockLangSmith, runInterpretCases } from "./interpret.js";
import { checkModels, loadEvalEnv, modelEnv } from "./keys.js";
import { captureReplies, PRICES_AS_OF, RETRY_DELAYS_MS, usageOf } from "./record.js";
import { renderReadthrough, renderReport, unknownCosts } from "./report.js";
import {
  type InterpretCase,
  isModel,
  type RunFile,
  RunFileSchema,
  type Split,
  SplitSchema,
} from "./types.js";

const USAGE = `Usage: pnpm eval --models <list> [options]
  --models       baseline, oracle or provider:model, separated by commas
  --split        dev, test, guard, readthrough, separated by commas (default dev)
  --suite        interpret, brief or all (default interpret)
  --repeats      times each model answers each case (default 1)
  --concurrency  cases at once (default 4)
  --max-cost     stop starting cases once this many US dollars are spent (default 5)
  --limit        only the first n cases of each file
  --out          result file (default tmp/evals/<time>.json)
  --smoke        one call per model on the first dev case, nothing saved`;

function positive(name: string, value: string, whole = true): number {
  const n = Number(value);
  if (!(n > 0) || !Number.isFinite(n) || (whole && !Number.isInteger(n))) {
    throw new Error(`--${name} must be a ${whole ? "whole " : ""}number above 0, got "${value}"`);
  }
  return n;
}

const list = (value: string) => [
  ...new Set(
    value
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  ),
];

export type Options = {
  systems: string[];
  splits: Split[];
  suite: "interpret" | "brief" | "all";
  repeats: number;
  concurrency: number;
  maxCost: number;
  limit: number | null;
  out: string | undefined;
  smoke: boolean;
};

/** Null means the caller asked for help. */
export function parseOptions(argv: string[]): Options | null {
  const { values } = parseArgs({
    args: argv,
    options: {
      models: { type: "string" },
      split: { type: "string", default: "dev" },
      suite: { type: "string", default: "interpret" },
      repeats: { type: "string", default: "1" },
      concurrency: { type: "string", default: "4" },
      "max-cost": { type: "string", default: "5" },
      limit: { type: "string" },
      out: { type: "string" },
      smoke: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  if (values.help) return null;
  const systems = list(values.models ?? "");
  if (systems.length === 0) throw new Error(`Name at least one system with --models.\n${USAGE}`);
  const { suite } = values;
  if (suite !== "interpret" && suite !== "brief" && suite !== "all") {
    throw new Error(`--suite must be interpret, brief or all, got "${suite}"`);
  }
  const splits = list(values.split).map((name) => {
    const split = SplitSchema.safeParse(name);
    if (!split.success) {
      throw new Error(`--split must be ${SplitSchema.options.join(", ")}, got "${name}"`);
    }
    return split.data;
  });
  if (splits.length === 0) throw new Error("Name at least one split with --split.");
  if ((values.smoke || suite === "brief") && !systems.some(isModel)) {
    throw new Error("Smoke and brief runs need a provider:model; baseline and oracle call none.");
  }
  return {
    systems,
    splits: suite === "brief" ? [] : splits,
    suite,
    repeats: positive("repeats", values.repeats),
    concurrency: positive("concurrency", values.concurrency),
    maxCost: positive("max-cost", values["max-cost"], false),
    limit: values.limit === undefined ? null : positive("limit", values.limit),
    out: values.out,
    smoke: values.smoke,
  };
}

export type Deps = {
  env?: NodeJS.ProcessEnv;
  createChatModel?: ChatModelFactory;
  casesDir?: string;
  delaysMs?: readonly number[];
};

const git = (...args: string[]) =>
  execFileSync("git", args, { cwd: REPO_ROOT, encoding: "utf8" }).trim();

/** When and on what code a run was made. */
export const runStamp = () => ({
  created_at: new Date().toISOString(),
  commit: git("rev-parse", "HEAD"),
  dirty: git("status", "--porcelain") !== "",
});

const usd = (n: number) => `$${n.toFixed(n < 0.1 ? 5 : 2)}`;

/** One call per model, so a bad key or model name shows up before a full run. */
async function smoke(options: Options, deps: Required<Deps>): Promise<boolean> {
  const [first] = loadInterpretCases("dev", deps.casesDir);
  const ctx = await openContext(deps.env);
  let passed = true;
  try {
    for (const system of options.systems.filter(isModel)) {
      try {
        const { rows, error } = await runInterpretCases({
          ctx,
          cases: [first as InterpretCase],
          system,
          repeats: 1,
          concurrency: 1,
          createChatModel: deps.createChatModel,
          delaysMs: [],
        });
        if (error) throw error;
        const row = rows[0];
        if (row?.mode !== "ai") passed = false;
        console.log(
          `${system}\n  mode ${row?.mode}${row?.failure ? ` (${row.failure})` : ""}\n` +
            `  terms ${JSON.stringify(row?.terms)}\n` +
            `  tokens ${row?.input_tokens ?? "?"} in, ${row?.output_tokens ?? "?"} out\n` +
            `  latency ${Math.round(row?.latency_ms ?? 0)} ms\n` +
            `  cost ${row?.cost_usd == null ? "unknown" : usd(row.cost_usd)}`,
        );
      } catch (err) {
        passed = false;
        console.error(`${system}\n  ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  } finally {
    closeContext(ctx);
  }
  return passed;
}

/** Runs every system. An error ends the run but keeps the answers already paid for. */
async function runAll(options: Options, deps: Required<Deps>) {
  const { systems, splits, suite, repeats, concurrency, maxCost, limit } = options;
  const cases = loadRunCases({ splits, brief: suite !== "interpret", limit }, deps.casesDir);
  const files = splits.map(caseFileName);
  if (suite !== "interpret") files.push(caseFileName("brief"));
  const meta = {
    ...runStamp(),
    case_files: Object.fromEntries(files.map((f) => [f, caseFileSha256(f, deps.casesDir)])),
  };
  let spent = 0;
  let retries = 0;
  let prompt_sha256: string | null = null;
  let hitCostLimit = false;
  const shouldStop = () => {
    if (spent < maxCost) return false;
    hitCostLimit = true;
    return true;
  };

  const ctx = await openContext(deps.env);
  const interpret: RunFile["interpret"] = [];
  const brief: RunFile["brief"] = [];
  let error: unknown;
  try {
    for (const system of systems) {
      const model = isModel(system);
      console.log(`Running ${system}`);
      if (suite !== "brief") {
        const done = await runInterpretCases({
          ctx,
          cases: [...Object.values(cases.interpret).flat(), ...cases.readthrough],
          system,
          repeats: model ? repeats : 1, // The other two give the same answer every time.
          concurrency,
          createChatModel: deps.createChatModel,
          onCall: (call) => {
            spent += usageOf(system, [call]).cost_usd ?? 0;
          },
          shouldStop: model ? shouldStop : undefined,
          delaysMs: deps.delaysMs,
        });
        interpret.push(...done.rows);
        retries += done.retries;
        prompt_sha256 ??= done.prompt_sha256;
        if (done.error) throw done.error;
      }
      if (cases.brief.length > 0 && model) {
        const done = await runBriefCases({
          ctx,
          cases: cases.brief,
          system,
          repeats,
          concurrency,
          createChatModel: deps.createChatModel,
          env: modelEnv(system),
          onCost: (cost) => {
            spent += cost;
          },
          shouldStop,
          delaysMs: deps.delaysMs,
        });
        brief.push(...done.rows);
        retries += done.retries;
        if (done.error) throw done.error;
      }
    }
  } catch (err) {
    if (interpret.length + brief.length === 0) throw err;
    error = err;
  } finally {
    closeContext(ctx);
  }

  const run: RunFile = RunFileSchema.parse({
    schema_version: 1,
    meta: {
      ...meta,
      snapshot_id: ctx.snapshot.snapshot_id,
      // Interpret only: every brief comparison has its own list of IDs in its schema.
      prompt_sha256,
      prices_as_of: PRICES_AS_OF,
      systems,
      splits,
      repeats,
      concurrency,
      timeout_ms: readAiConfig(modelEnv("ollama:any")).timeoutMs,
      max_cost_usd: maxCost,
      stopped: error ? "error" : hitCostLimit ? "max_cost" : null,
      limit,
      retries,
      rescored_from: null,
    },
    interpret,
    brief,
  } satisfies RunFile);
  return { run, cases, spent, error };
}

function summary(run: RunFile, spent: number): string {
  const lines = run.meta.systems.map((system) => {
    const rows = [...run.interpret, ...run.brief].filter((r) => r.system === system);
    const fellBack = rows.filter(
      (r) => r.mode === "fallback_local" || r.mode === "deterministic_fallback",
    );
    const cost = rows.reduce((total, r) => total + (r.cost_usd ?? 0), 0);
    return `${system}: ${rows.length} answers${
      isModel(system) ? `, ${fellBack.length} fell back, ${usd(cost)}` : ""
    }`;
  });
  if (run.meta.retries > 0) lines.push(`Extra tries after service errors: ${run.meta.retries}`);
  const unknown = unknownCosts(run);
  lines.push(
    `Total recorded cost: ${usd(spent)}${unknown.calls > 0 ? `, plus ${unknown.calls} calls whose cost is unknown` : ""}`,
  );
  if (run.meta.stopped === "max_cost") {
    lines.push("STOPPED at --max-cost. This run is incomplete.");
  }
  return lines.join("\n");
}

/** Writes the results file, then its readable reports next to it. */
export function saveRun(
  run: RunFile,
  cases: RunCases,
  file: string | undefined,
  extraWarnings: readonly string[] = [],
): void {
  const stamp = run.meta.created_at.replaceAll(/[:.]/g, "-");
  const out = resolve(file ?? join(REPO_ROOT, "tmp/evals", `${stamp}.json`));
  mkdirSync(dirname(out), { recursive: true });
  // Saved before the reports, so a report problem can't lose answers that were paid for.
  writeFileSync(out, `${JSON.stringify(run, null, 2)}\n`);
  console.log(`Results: ${out}`);

  const base = out.replace(/\.json$/, "");
  if (Object.keys(cases.interpret).length > 0 || cases.brief.length > 0) {
    writeFileSync(`${base}.md`, renderReport(run, cases, extraWarnings));
    console.log(`Report: ${base}.md`);
  }
  if (cases.readthrough.length > 0) {
    writeFileSync(`${base}.readthrough.md`, renderReadthrough(run, cases.readthrough));
    console.log(`Read-through: ${base}.readthrough.md`);
  }
}

/** Runs the evals and saves the results. Returns false when anything failed. */
export async function runEvals(options: Options, given: Deps = {}): Promise<boolean> {
  const deps: Required<Deps> = {
    env: given.env ?? process.env,
    createChatModel: given.createChatModel ?? defaultChatModelFactory,
    casesDir: given.casesDir ?? CASES_DIR,
    delaysMs: given.delaysMs ?? RETRY_DELAYS_MS,
  };
  blockLangSmith();
  checkModels(options.systems.filter(isModel), deps.env);
  if (options.smoke) return captureReplies(() => smoke(options, deps));

  const { run, cases, spent, error } = await captureReplies(() => runAll(options, deps));
  console.log(`\n${summary(run, spent)}\n`);
  saveRun(run, cases, options.out);
  if (!error) return true;
  const why = error instanceof Error ? error.message : String(error);
  console.error(`\n[ERROR] ${why}\nThe answers above were saved, but this run is incomplete.`);
  return false;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const options = parseOptions(process.argv.slice(2));
    if (options) {
      loadEvalEnv();
      process.exitCode = (await runEvals(options)) ? 0 : 1;
    } else {
      console.log(USAGE);
    }
  } catch (err) {
    console.error(`[ERROR] ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  }
}
