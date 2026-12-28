import "./env-guard.js"; // MUST stay first: disables LangSmith tracing before LangGraph loads.
import { z } from "zod";
import {
  buildApprovedScriptPrompts,
  buildBriefClaims,
  hydrateClaimClosure,
} from "../shared/brief-claims.js";
import {
  type ApprovedScriptPrompt,
  ApprovedScriptPromptSchema,
  type BriefClaim,
  BriefClaimSchema,
  type BriefResponse,
  BriefResponseSchema,
  type CompareQuery,
  createBriefSelectionSchema,
  type InsuranceMode,
  type VerifiedFinancialAidEntry,
} from "../shared/schemas.js";
import {
  type ChatModelFactory,
  defaultChatModelFactory,
  type EnabledAiConfig,
  hasProviderApiKey,
  isNonRetryableAiError,
  readAiConfig,
} from "./ai-config.js";
import { warnAiFallback } from "./ai-log.js";
import { renderComparison } from "./compare.js";
import { ReleaseUnavailableError } from "./release-format.js";
import type { Release } from "./release-reader.js";

const MAX_ATTEMPTS = 2;
const GOOD_FAITH_ESTIMATE_ID = "script:self_pay:good_faith_estimate";

/** Builds the LangGraph state schema; loaded lazily so zero-key and AI-off never import LangGraph. */
async function importGraphKit() {
  const lg = await import("@langchain/langgraph");
  const BriefState = new lg.StateSchema({
    attempts: z.number().default(0),
    raw_selection: z.unknown(),
    select_error: z.string().nullable().default(null),
    last_error: z.string().nullable().default(null),
    retryable: z.boolean().default(true),
    valid: z.boolean().default(false),
    claim_ids: z.array(z.string()).default(() => []),
    script_prompt_ids: z.array(z.string()).default(() => []),
    used_fallback: z.boolean().default(false),
    claims: z.array(BriefClaimSchema).default(() => []),
    script_prompts: z.array(ApprovedScriptPromptSchema).default(() => []),
  });
  return { lg, BriefState };
}

let graphKit: ReturnType<typeof importGraphKit> | undefined;

/** Loads LangGraph and the BriefState schema once per process, on the first AI-enabled brief. */
function loadGraphKit() {
  if (!graphKit) {
    graphKit = importGraphKit();
    graphKit.catch(() => {
      graphKit = undefined; // let a later request retry a failed import
    });
  }
  return graphKit;
}

function systemPrompt(maxClaims: number, maxPrompts: number) {
  return (
    "You help a patient read a hospital price comparison. Every fact and call-script question " +
    "below was computed by the server. You may ONLY return IDs from these lists; never write " +
    `text of your own. Pick up to ${maxClaims} claim IDs and up to ${maxPrompts} script prompt ` +
    "IDs that are most useful. Balancing facts and caveats are added automatically."
  );
}

/**
 * Stateless LangGraph that lets a model pick claim/script IDs (never prose), retries a retryable
 * failure once (2 attempts max), and otherwise falls back to the full deterministic brief.
 */
export async function runBriefSelectionGraph(opts: {
  allClaims: readonly BriefClaim[];
  allPrompts: readonly ApprovedScriptPrompt[];
  insuranceMode: InsuranceMode;
  config: EnabledAiConfig;
  createChatModel?: ChatModelFactory;
  timeoutMs?: number;
}) {
  const { allClaims, allPrompts, insuranceMode, config } = opts;
  const claimIds = allClaims.map((c) => c.id);
  const promptIds = allPrompts.map((p) => p.id);
  const maxClaims = Math.min(allClaims.length, 6);
  const maxPrompts = Math.min(allPrompts.length, 4);
  const requestSchema = createBriefSelectionSchema(
    claimIds as [string, ...string[]],
    promptIds as [string, ...string[]],
    maxClaims,
    maxPrompts,
  );
  const listing =
    `Claims:\n${allClaims.map((c) => `- ${c.id}: ${c.text}`).join("\n")}\n\n` +
    `Script prompts:\n${allPrompts.map((p) => `- ${p.id}: ${p.topic}: ${p.question}`).join("\n")}`;

  let lastFailure: { error?: unknown; reason?: string } = {};

  const { lg, BriefState } = await loadGraphKit();
  const { END, START, StateGraph } = lg;
  const graph = new StateGraph(BriefState)
    .addNode("select_ids", async (s) => {
      const attempts = s.attempts + 1;
      const retryNote =
        s.last_error === null
          ? ""
          : `\n\nYour previous answer could not be used (${s.last_error}). Return only listed IDs.`;
      try {
        const model = await (opts.createChatModel ?? defaultChatModelFactory)(config);
        const raw = await model
          .withStructuredOutput(requestSchema, { name: "brief_selection" })
          .invoke(
            [
              ["system", systemPrompt(maxClaims, maxPrompts)],
              ["human", listing + retryNote],
            ],
            { signal: AbortSignal.timeout(opts.timeoutMs ?? config.timeoutMs) },
          );
        lastFailure = {};
        return { attempts, raw_selection: raw, select_error: null, retryable: true };
      } catch (err) {
        lastFailure = { error: err };
        const retryable = !isNonRetryableAiError(err);
        const detail = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
        return {
          attempts,
          raw_selection: null,
          // Only retryable (parse/transient) reasons go back to the model, truncated.
          select_error: retryable ? detail.slice(0, 300) : "request failed",
          retryable,
        };
      }
    })
    .addNode("validate_selection", (s) => {
      if (s.select_error !== null) {
        return { valid: false, last_error: s.select_error, retryable: s.retryable };
      }
      const parsed = requestSchema.safeParse(s.raw_selection);
      if (!parsed.success) {
        lastFailure = { reason: "invalid_selection" };
        return { valid: false, last_error: z.prettifyError(parsed.error), retryable: true };
      }
      const ids = [...new Set(parsed.data.claim_ids)];
      const prompts = [...new Set(parsed.data.script_prompt_ids)];
      return { valid: true, last_error: null, claim_ids: ids, script_prompt_ids: prompts };
    })
    .addNode("deterministic_template_fallback", (s) => {
      warnAiFallback({
        route: "/api/brief",
        provider: config.provider,
        model: config.model,
        attempt: s.attempts,
        retryable: s.retryable,
        ...lastFailure,
      });
      return {
        used_fallback: true,
        claim_ids: claimIds,
        script_prompt_ids: promptIds,
      };
    })
    .addNode("hydrate_brief", (s) =>
      hydrateBrief(allClaims, allPrompts, insuranceMode, s.claim_ids, s.script_prompt_ids),
    )
    .addEdge(START, "select_ids")
    .addEdge("select_ids", "validate_selection")
    .addConditionalEdges(
      "validate_selection",
      (s) =>
        s.valid
          ? "hydrate_brief"
          : s.retryable && s.attempts < MAX_ATTEMPTS
            ? "select_ids"
            : "deterministic_template_fallback",
      ["select_ids", "deterministic_template_fallback", "hydrate_brief"],
    )
    .addEdge("deterministic_template_fallback", "hydrate_brief")
    .addEdge("hydrate_brief", END)
    .compile(); // No checkpointer: every request runs a fresh, stateless graph.

  const state = await graph.invoke({});
  return {
    attempts: state.attempts,
    used_fallback: state.used_fallback,
    claims: state.claims,
    script_prompts: state.script_prompts,
  };
}

/**
 * Restores every mandatory claim (required facts, pinned caveats, transitive `requires`) and keeps
 * selected scripts, all in canonical server order. Self-pay always keeps the Good Faith Estimate.
 */
export function hydrateBrief(
  allClaims: readonly BriefClaim[],
  allPrompts: readonly ApprovedScriptPrompt[],
  insuranceMode: InsuranceMode,
  claimIds: readonly string[],
  promptIds: readonly string[],
) {
  const picked = new Set(promptIds);
  if (insuranceMode === "self_pay") picked.add(GOOD_FAITH_ESTIMATE_ID);
  const selected = allPrompts.filter((p) => promptIds.includes(p.id));
  return {
    claims: hydrateClaimClosure(allClaims, claimIds),
    script_prompts:
      selected.length > 0 ? allPrompts.filter((p) => picked.has(p.id)) : [...allPrompts],
  };
}

/** Deterministic comparison + claims, optionally narrowed by the selection graph. */
export async function generateBrief(opts: {
  release: Release;
  query: CompareQuery;
  insuranceMode: InsuranceMode;
  financialAidEntries: readonly VerifiedFinancialAidEntry[];
  allowedPolicyHosts: readonly string[];
  allowedHostsByCcn?: ReadonlyMap<string, readonly string[]>;
  env?: NodeJS.ProcessEnv;
  createChatModel?: ChatModelFactory;
  timeoutMs?: number;
}): Promise<BriefResponse> {
  const { release, query, insuranceMode } = opts;
  const env = opts.env ?? process.env;
  const config = readAiConfig(env);
  const read = await release.comparison(query);
  const comparison = renderComparison(
    release.snapshot,
    query,
    read,
    opts.financialAidEntries,
    opts.allowedPolicyHosts,
    opts.allowedHostsByCcn,
  );
  // A file that reported no date is null; one the release never lists is missing data. Check the
  // rows, not the rendered hospitals: a file mapped to no hospital still counts in the cohort.
  const sourceDates = await release.sourceDates();
  for (const { mrf_id } of read.prices) {
    if (!sourceDates.has(mrf_id)) {
      throw new ReleaseUnavailableError("A price file has no source record");
    }
  }
  const allClaims = buildBriefClaims(comparison, query, sourceDates);
  const allPrompts = buildApprovedScriptPrompts(comparison, insuranceMode);
  const base = {
    snapshot_id: release.snapshot.snapshot_id,
    insurance_mode: insuranceMode,
    provider: config.provider,
    model: config.model,
    is_local: config.is_local,
    disclosure: config.disclosure,
  };

  if (!config.enabled) {
    return BriefResponseSchema.parse({
      ...base,
      mode: "deterministic_baseline",
      attempts: 0,
      claims: hydrateClaimClosure(
        allClaims,
        allClaims.map((c) => c.id),
      ),
      script_prompts: allPrompts,
    });
  }

  // Zero-key shortcut: a hosted provider with no API key cannot answer, so skip the graph (and
  // the model loader) and serve the full deterministic brief. Injected factories still run.
  if (!opts.createChatModel && !hasProviderApiKey(config, env)) {
    warnAiFallback({
      route: "/api/brief",
      provider: config.provider,
      model: config.model,
      reason: "missing_api_key",
    });
    return BriefResponseSchema.parse({
      ...base,
      mode: "deterministic_fallback",
      attempts: 0,
      ...hydrateBrief(
        allClaims,
        allPrompts,
        insuranceMode,
        allClaims.map((c) => c.id),
        allPrompts.map((p) => p.id),
      ),
    });
  }

  const result = await runBriefSelectionGraph({
    allClaims,
    allPrompts,
    insuranceMode,
    config,
    createChatModel: opts.createChatModel,
    timeoutMs: opts.timeoutMs,
  });
  return BriefResponseSchema.parse({
    ...base,
    mode: result.used_fallback ? "deterministic_fallback" : "ai",
    attempts: result.attempts,
    claims: result.claims,
    script_prompts: result.script_prompts,
  });
}
