import "../src/server/env-guard.js"; // MUST stay first: disables LangSmith tracing.
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { evaluate } from "langsmith/evaluation";
import type { Example } from "langsmith/schemas";
import { AsyncLocalStorageProviderSingleton } from "langsmith/singletons/traceable";
import type { ChatModelFactory } from "../src/server/ai-config.js";
import {
  buildAllowedHostsByCcn,
  loadFinancialAidConfig,
  loadHospitalsConfig,
} from "../src/server/app.js";
import { generateBrief } from "../src/server/brief-graph.js";
import { runComparison } from "../src/server/compare.js";
import { duckDbRelease } from "../src/server/release-reader.js";
import {
  buildApprovedScriptPrompts,
  buildBriefClaims,
  hydrateClaimClosure,
} from "../src/shared/brief-claims.js";
import { CompareQuerySchema } from "../src/shared/schemas.js";
import { type EvalContext, REPO_ROOT } from "./context.js";
import { blockLangSmith, type SuiteResult, withoutOnEndNoise } from "./interpret.js";
import { type ModelCall, runRecorded, usageOf } from "./record.js";
import { type BriefCase, type BriefRow, BriefRowSchema } from "./types.js";

/** The listed strings, whatever else is wrong with the reply. */
function picksFrom(raw: unknown, key: "claim_ids" | "script_prompt_ids"): string[] {
  const list = (raw as Record<string, unknown> | null | undefined)?.[key];
  return Array.isArray(list) ? list.filter((id): id is string => typeof id === "string") : [];
}

/** Runs the real `generateBrief` for every case and repeat, one row each. */
export async function runBriefCases(opts: {
  ctx: EvalContext;
  cases: BriefCase[];
  system: string;
  repeats: number;
  concurrency: number;
  createChatModel: ChatModelFactory;
  env: NodeJS.ProcessEnv;
  onCall?: (call: ModelCall) => void;
  /** Gets each row as soon as it is finished. */
  onRow?: (row: BriefRow) => void;
  shouldStop?: () => boolean;
  /** Once aborted, no case is started or tried again. */
  signal?: AbortSignal;
  delaysMs?: readonly number[];
}): Promise<SuiteResult<BriefRow>> {
  blockLangSmith();
  const { system } = opts;
  let retries = 0;
  const { db, snapshot } = opts.ctx;
  const aid = loadFinancialAidConfig(resolve(REPO_ROOT, "config/financial-aid-verified.json"));
  const hospitals = loadHospitalsConfig(resolve(REPO_ROOT, "config/hospitals.phl.json"));
  const hosts = aid.allowed_policy_hosts;
  const hostsByCcn = buildAllowedHostsByCcn(hospitals, hosts);
  const env = { ...opts.env, FAIRCARE_AI_MODEL: system };

  /** The app's own ID lists for a case. They don't depend on the model, so build them once. */
  async function offered(c: BriefCase) {
    const query = CompareQuerySchema.parse(c.query);
    const comparison = await runComparison(db, snapshot, query, aid.entries, hosts, hostsByCcn);
    if (comparison.price_cohort_n === 0) {
      throw new Error(`Brief case ${c.id} matches no prices in ${snapshot.snapshot_id}.`);
    }
    const claims = buildBriefClaims(comparison, query);
    return {
      query,
      ids: new Set([
        ...claims.map((x) => x.id),
        ...buildApprovedScriptPrompts(comparison, c.insurance_mode).map((p) => p.id),
      ]),
      mandatory: hydrateClaimClosure(claims, []).map((x) => x.id),
    };
  }

  async function runOne(
    c: BriefCase,
    { query, ids, mandatory }: Awaited<ReturnType<typeof offered>>,
    repeat: number,
  ): Promise<BriefRow> {
    const { result, calls } = await runRecorded(
      opts.createChatModel,
      (createChatModel) =>
        generateBrief({
          release: duckDbRelease(db, snapshot),
          query,
          insuranceMode: c.insurance_mode,
          financialAidEntries: aid.entries,
          allowedPolicyHosts: hosts,
          allowedHostsByCcn: hostsByCcn,
          env,
          createChatModel,
        }),
      {
        onCall: opts.onCall,
        onRetry: () => {
          retries++;
        },
        delaysMs: opts.delaysMs,
        signal: opts.signal,
      },
    );
    return BriefRowSchema.parse({
      case_id: c.id,
      system,
      repeat,
      mode: result.mode,
      attempts: result.attempts,
      calls: calls.map(({ failure, raw }) => {
        const claim_ids = picksFrom(raw, "claim_ids");
        const script_prompt_ids = picksFrom(raw, "script_prompt_ids");
        const picks = [...claim_ids, ...script_prompt_ids];
        return {
          failure,
          claim_ids,
          script_prompt_ids,
          unknown_ids: picks.filter((id) => !ids.has(id)).length,
          duplicate_ids: picks.length - new Set(picks).size,
        };
      }),
      mandatory_claim_ids: mandatory,
      final_claim_ids: result.claims.map((x) => x.id),
      final_script_prompt_ids: result.script_prompts.map((p) => p.id),
      ...usageOf(system, calls),
    });
  }

  const jobs: (() => Promise<BriefRow>)[] = [];
  for (const c of opts.cases) {
    const lists = await offered(c);
    for (let repeat = 1; repeat <= opts.repeats; repeat++) {
      jobs.push(() => runOne(c, lists, repeat));
    }
  }
  if (jobs.length === 0) return { rows: [], retries };

  const rows: BriefRow[] = [];
  // `evaluate` logs a target's error and carries on, so keep the first one and stop here.
  let error: Error | undefined;
  const target = async (index: number) => {
    if (error || opts.signal?.aborted || opts.shouldStop?.()) return {};
    try {
      const row = await jobs[index]?.();
      if (row) {
        rows.push(row);
        opts.onRow?.(row);
      }
    } catch (err) {
      error ??= err instanceof Error ? err : new Error(String(err));
    }
    return {};
  };

  const created_at = new Date().toISOString();
  const data: Example[] = jobs.map((_, index) => ({
    id: randomUUID(),
    dataset_id: randomUUID(),
    created_at,
    inputs: { index },
    runs: [],
  }));
  const traceContext = AsyncLocalStorageProviderSingleton.getInstance();
  await withoutOnEndNoise(() =>
    evaluate(
      // Leave `evaluate`'s trace context, or LangGraph and LangChain would attach a tracer.
      ({ index }: { index: number }) =>
        new Promise<object>((done) => traceContext.run(undefined, () => done(target(index)))),
      {
        data,
        uploadRuns: false,
        experimentPrefix: "faircare-brief",
        maxConcurrency: opts.concurrency,
      },
    ),
  );
  const order = new Map(opts.cases.map((c, i) => [c.id, i]));
  rows.sort(
    (a, b) => (order.get(a.case_id) ?? 0) - (order.get(b.case_id) ?? 0) || a.repeat - b.repeat,
  );
  return { rows, retries, error };
}
