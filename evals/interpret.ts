import "../src/server/env-guard.js"; // MUST stay first: disables LangSmith tracing.
import { randomUUID } from "node:crypto";
import { overrideFetchImplementation } from "langsmith";
import { evaluate } from "langsmith/evaluation";
import type { Example } from "langsmith/schemas";
import { AsyncLocalStorageProviderSingleton } from "langsmith/singletons/traceable";
import type { ChatModelFactory } from "../src/server/ai-config.js";
import { enforceTracingOptIn } from "../src/server/env-guard.js";
import { interpretQuery } from "../src/server/query-interpret.js";
import { duckDbRelease } from "../src/server/release-reader.js";
import type { QueryInterpretResponse, QueryTerms } from "../src/shared/schemas.js";
import type { EvalContext } from "./context.js";
import { modelEnv } from "./keys.js";
import { type ModelCall, runRecorded, usageOf } from "./record.js";
import { type InterpretRow, InterpretRowSchema, isModel } from "./types.js";

/** Evals never talk to LangSmith, even when the shell has tracing or a key set up for it. */
export function blockLangSmith(): void {
  delete process.env.FAIRCARE_ENABLE_TRACING;
  enforceTracingOptIn();
  overrideFetchImplementation(async () => {
    throw new Error("The evals block all LangSmith network calls.");
  }, false);
}

/** A labelled case, or a read-through sentence without an oracle. */
type RunnableCase = { id: string; query: string; oracle?: QueryTerms | null };

const ORACLE_ENV = modelEnv("ollama:oracle");
const oracleModel =
  (terms: QueryTerms): ChatModelFactory =>
  () => ({
    withStructuredOutput: (schema) => ({ invoke: async () => schema.parse(terms) }),
  });

function toRow(
  base: { case_id: string; system: string; repeat: number },
  response: QueryInterpretResponse,
  calls: readonly ModelCall[],
): InterpretRow {
  const { procedures, payer, setting, amount_basis } = response.candidates;
  return InterpretRowSchema.parse({
    ...base,
    mode: response.mode,
    failure: response.mode === "fallback_local" ? (calls.at(-1)?.failure ?? null) : null,
    terms: response.interpreted_terms,
    codes: procedures.map((p) => `${p.code_type}:${p.billing_code}`),
    payer:
      payer && payer.payer_canonical !== "self_pay"
        ? `${payer.payer_canonical}/${payer.line_of_business}`
        : null,
    setting,
    self_pay: amount_basis === "discounted_cash",
    ...usageOf(base.system, calls),
  } satisfies InterpretRow);
}

const ON_END_NOISE = "Can not call 'on_end' if currentRunTree is undefined";

/** Hides one harmless line that langsmith 0.14.4 prints per row; other warnings still show. */
export async function withoutOnEndNoise<T>(run: () => Promise<T>): Promise<T> {
  const warn = console.warn;
  console.warn = (...args: unknown[]) => {
    if (args.length !== 1 || args[0] !== ON_END_NOISE) warn(...args);
  };
  try {
    return await run();
  } finally {
    console.warn = warn;
  }
}

/** `error` is what ended the run early. `rows` still holds every answer made before that. */
export type SuiteResult<Row> = { rows: Row[]; retries: number; error?: Error };

/** Runs every case through the app's own `interpretQuery` for one system. */
export async function runInterpretCases(opts: {
  ctx: EvalContext;
  cases: readonly RunnableCase[];
  system: string;
  repeats: number;
  concurrency: number;
  createChatModel: ChatModelFactory;
  onCall?: (call: ModelCall) => void;
  /** Gets each row as soon as it is finished. */
  onRow?: (row: InterpretRow) => void;
  /** Asked before each case; true skips it. */
  shouldStop?: () => boolean;
  /** Once aborted, no case is started or tried again. */
  signal?: AbortSignal;
  delaysMs?: readonly number[];
}): Promise<SuiteResult<InterpretRow> & { prompt_sha256: string | null }> {
  const { ctx, system } = opts;
  const release = duckDbRelease(ctx.db, ctx.snapshot);
  blockLangSmith();
  const model = isModel(system);
  const cases = system === "oracle" ? opts.cases.filter((c) => c.oracle) : opts.cases;
  let retries = 0;
  let prompt_sha256: string | null = null;
  if (cases.length === 0) return { rows: [], retries, prompt_sha256 };

  const interpret = (c: RunnableCase, env: NodeJS.ProcessEnv, createChatModel?: ChatModelFactory) =>
    interpretQuery({ release, cms70: ctx.cms70, query: c.query, env, createChatModel });

  // Rows are checked as they are made, so a bad one ends the run before more calls are paid for.
  const runCase = async (c: RunnableCase, repeat: number): Promise<InterpretRow> => {
    const base = { case_id: c.id, system, repeat };
    if (system === "baseline") return toRow(base, await interpret(c, {}), []);
    if (c.oracle && !model) {
      return toRow(base, await interpret(c, ORACLE_ENV, oracleModel(c.oracle)), []);
    }
    const recorded = await runRecorded(
      opts.createChatModel,
      (createChatModel) => interpret(c, modelEnv(system), createChatModel),
      {
        onCall: (call) => {
          prompt_sha256 ??= call.prompt_sha256;
          opts.onCall?.(call);
        },
        onRetry: () => {
          retries++;
        },
        delaysMs: opts.delaysMs,
        signal: opts.signal,
      },
    );
    return toRow(base, recorded.result, recorded.calls);
  };

  // `evaluate` logs a target's error and carries on, so keep the first one and stop here.
  let error: Error | undefined;
  const target = async (index: number): Promise<{ row?: InterpretRow }> => {
    if (error || opts.signal?.aborted || opts.shouldStop?.()) return {};
    let row: InterpretRow | undefined;
    try {
      const repeat = Math.floor(index / cases.length) + 1;
      row = await runCase(cases[index % cases.length] as RunnableCase, repeat);
      opts.onRow?.(row);
    } catch (err) {
      error ??= err instanceof Error ? err : new Error(String(err));
    }
    return { row };
  };

  const created_at = new Date().toISOString();
  // All cases, then all cases again for each repeat.
  const data: Example[] = Array.from({ length: cases.length * opts.repeats }, (_, index) => ({
    id: randomUUID(),
    dataset_id: randomUUID(),
    created_at,
    inputs: { index },
    runs: [],
  }));
  const traceContext = AsyncLocalStorageProviderSingleton.getInstance();
  const results = await withoutOnEndNoise(() =>
    evaluate(
      // `evaluate` traces its target even with uploads off. Leaving that context keeps LangChain
      // from attaching a tracer, so the app makes its model call exactly as it does in production.
      ({ index }: { index: number }) =>
        new Promise<{ row?: InterpretRow }>((done) =>
          traceContext.run(undefined, () => done(target(index))),
        ),
      {
        data,
        uploadRuns: false,
        experimentPrefix: "faircare-interpret",
        maxConcurrency: opts.concurrency,
      },
    ),
  );

  // Results come back in the order of `data`.
  const rows = results.results.flatMap(
    ({ run }) => ((run.outputs ?? {}) as { row?: InterpretRow }).row ?? [],
  );
  return { rows, retries, prompt_sha256, error };
}
