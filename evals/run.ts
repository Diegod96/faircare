/**
 * Live eval runner. See evals/README.md.
 *
 * Usage: pnpm eval --split dev --models baseline,oracle,anthropic:claude-haiku-5-5
 */
import "../src/server/env-guard.js"; // MUST stay first: disables LangSmith tracing.
import { execFileSync } from "node:child_process";
import {
  accessSync,
  appendFileSync,
  constants,
  existsSync,
  mkdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { constants as os } from "node:os";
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
import {
  captureReplies,
  type ModelCall,
  PRICES_AS_OF,
  RETRY_DELAYS_MS,
  spendOf,
} from "./record.js";
import { renderReadthrough, renderReport } from "./report.js";
import {
  type BriefRow,
  type InterpretCase,
  type InterpretRow,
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
  --max-cost     stop starting cases once this many US dollars are spent (default 5);
                 a call that reports no cost counts as its prompt plus 1,500 output tokens
  --limit        only the first n cases of each file
  --out          new result file (default tmp/evals/<time>.json)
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

type Spend = { usd: number; estimatedUsd: number; estimatedCalls: number };

/** Runs every system. An error or a stop ends the run but keeps the answers already paid for. */
async function runAll(
  options: Options,
  deps: Required<Deps>,
  stamp: ReturnType<typeof runStamp>,
  signal: AbortSignal,
  onRow: (row: InterpretRow | BriefRow) => void,
) {
  const { systems, splits, suite, repeats, concurrency, maxCost, limit } = options;
  const cases = loadRunCases({ splits, brief: suite !== "interpret", limit }, deps.casesDir);
  const files = splits.map(caseFileName);
  if (suite !== "interpret") files.push(caseFileName("brief"));
  const meta = {
    ...stamp,
    case_files: Object.fromEntries(files.map((f) => [f, caseFileSha256(f, deps.casesDir)])),
  };
  const spend: Spend = { usd: 0, estimatedUsd: 0, estimatedCalls: 0 };
  let retries = 0;
  let prompt_sha256: string | null = null;
  let hitCostLimit = false;
  const shouldStop = () => {
    if (spend.usd < maxCost) return false;
    hitCostLimit = true;
    return true;
  };
  const addSpend = (system: string) => (call: ModelCall) => {
    const { usd, estimated } = spendOf(system, call);
    spend.usd += usd;
    if (estimated) {
      spend.estimatedUsd += usd;
      spend.estimatedCalls++;
    }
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
          onCall: addSpend(system),
          onRow: model ? onRow : undefined,
          shouldStop: model ? shouldStop : undefined,
          signal,
          delaysMs: deps.delaysMs,
        });
        interpret.push(...done.rows);
        retries += done.retries;
        prompt_sha256 ??= done.prompt_sha256;
        if (done.error) throw done.error;
        signal.throwIfAborted();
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
          onCall: addSpend(system),
          onRow,
          shouldStop,
          signal,
          delaysMs: deps.delaysMs,
        });
        brief.push(...done.rows);
        retries += done.retries;
        if (done.error) throw done.error;
        signal.throwIfAborted();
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
  return { run, cases, spend, error };
}

function summary(run: RunFile, spend: Spend): string {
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
  const { estimatedUsd, estimatedCalls } = spend;
  lines.push(
    `Total cost: ${usd(spend.usd)}${
      estimatedUsd > 0
        ? `, of which ${usd(estimatedUsd)} is our estimate for calls that reported no cost (${estimatedCalls}, each counted as its prompt plus 1,500 output tokens)`
        : ""
    }`,
  );
  if (run.meta.stopped === "max_cost") {
    lines.push("STOPPED at --max-cost. This run is incomplete.");
  }
  return lines.join("\n");
}

const outPath = (created_at: string, file: string | undefined) =>
  resolve(file ?? join(REPO_ROOT, "tmp/evals", `${created_at.replaceAll(/[:.]/g, "-")}.json`));

const partialPath = (out: string) => `${out}.partial.jsonl`;
const reportPaths = (out: string) => {
  const base = out.replace(/\.json$/, "");
  return { report: `${base}.md`, readthrough: `${base}.readthrough.md` };
};

/** Writes the results file, then its readable reports next to it. Never replaces a file. */
export function saveRun(
  run: RunFile,
  cases: RunCases,
  file: string | undefined,
  extraWarnings: readonly string[] = [],
): void {
  const out = outPath(run.meta.created_at, file);
  mkdirSync(dirname(out), { recursive: true });
  const { report, readthrough } = reportPaths(out);
  // Saved before the reports, so a report problem can't lose answers that were paid for.
  writeFileSync(out, `${JSON.stringify(run, null, 2)}\n`, { flag: "wx" });
  console.log(`Results: ${out}`);

  if (Object.keys(cases.interpret).length > 0 || cases.brief.length > 0) {
    writeFileSync(report, renderReport(run, cases, extraWarnings), { flag: "wx" });
    console.log(`Report: ${report}`);
  }
  if (cases.readthrough.length > 0) {
    writeFileSync(readthrough, renderReadthrough(run, cases.readthrough), { flag: "wx" });
    console.log(`Read-through: ${readthrough}`);
  }
}

/** Fails before any work, or any call is paid for, when the results could not be saved. */
export function checkOutput(out: string): void {
  const { report, readthrough } = reportPaths(out);
  const taken = [out, partialPath(out), report, readthrough].find((path) => existsSync(path));
  if (taken) {
    throw new Error(
      `${taken} already exists. Move it or choose another --out. No model was called.`,
    );
  }
  try {
    mkdirSync(dirname(out), { recursive: true });
    accessSync(dirname(out), constants.W_OK);
  } catch (err) {
    const { code } = err as NodeJS.ErrnoException;
    throw new Error(`Can't write to ${dirname(out)} (${code}). No model was called.`);
  }
}

const STOP_SIGNALS = ["SIGINT", "SIGTERM"] as const;
/** One Ctrl-C can arrive several times: from the terminal, and passed on by pnpm and tsx. */
const SAME_PRESS_MS = 500;

/** The first signal aborts `stop`, so the run ends and saves. A later one exits at once. */
function stopOnSignal(stop: AbortController, beforeExit: () => void): () => void {
  let first: number | undefined;
  const handler = (name: NodeJS.Signals) => {
    if (first === undefined) {
      first = performance.now();
      console.error(
        "\nStopping. Calls already made will finish and be saved. Press Ctrl-C again to exit now.",
      );
      stop.abort(new Error(`Run stopped by ${name === "SIGINT" ? "Ctrl-C" : name}.`));
    } else if (performance.now() - first > SAME_PRESS_MS) {
      beforeExit();
      process.exit(128 + os.signals[name]);
    }
  };
  for (const name of STOP_SIGNALS) process.on(name, handler);
  return () => {
    for (const name of STOP_SIGNALS) process.off(name, handler);
  };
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

  const stamp = runStamp();
  const out = outPath(stamp.created_at, options.out);
  // Every model answer is kept here until the results file is saved, in case the run can't finish.
  const partial = partialPath(out);
  checkOutput(out);
  const keepRow = (row: InterpretRow | BriefRow) =>
    appendFileSync(partial, `${JSON.stringify(row)}\n`);
  const reportPartial = () => {
    if (existsSync(partial)) console.error(`The answers so far are in ${partial}`);
    else console.error("No model answer was finished, so nothing was saved.");
  };

  const stop = new AbortController();
  // Without a model there is nothing paid for to save, so Ctrl-C just ends the run.
  const stopListening = options.systems.some(isModel)
    ? stopOnSignal(stop, reportPartial)
    : () => {};
  try {
    const { run, cases, spend, error } = await captureReplies(() =>
      runAll(options, deps, stamp, stop.signal, keepRow),
    );
    console.log(`\n${summary(run, spend)}\n`);
    saveRun(run, cases, out);
    rmSync(partial, { force: true });
    if (!error) return run.meta.stopped === null;
    const why = error instanceof Error ? error.message : String(error);
    console.error(`\n[ERROR] ${why}\nThe answers above were saved, but this run is incomplete.`);
    return false;
  } catch (err) {
    if (existsSync(partial)) reportPartial();
    throw err;
  } finally {
    stopListening();
  }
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
