/**
 * The real eval runners and scorers on both readers, with fictional sentences and scripted models.
 * The runners open DuckDB themselves, so for the native reader their two reads are redirected to it
 * and they get no database. The spies otherwise run the real code. Nothing here measures a real model.
 */
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DuckDBInstance } from "@duckdb/node-api";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { runBriefCases } from "../../evals/brief.js";
import { scoreBrief } from "../../evals/brief-score.js";
import type { EvalContext } from "../../evals/context.js";
import { runInterpretCases } from "../../evals/interpret.js";
import { scoreInterpret } from "../../evals/score.js";
import {
  type BriefCase,
  type BriefRow,
  type InterpretCase,
  InterpretCaseSchema,
  type InterpretRow,
} from "../../evals/types.js";
import { admitNative } from "../../src/cli/native-release.js";
import type { ChatModelFactory } from "../../src/server/ai-config.js";
import { loadFinancialAidConfig, loadHospitalsConfig } from "../../src/server/app.js";
import { generateBrief } from "../../src/server/brief-graph.js";
import { renderComparison, runComparison } from "../../src/server/compare.js";
import { createDb } from "../../src/server/db.js";
import { loadManifest, type Snapshot } from "../../src/server/manifest.js";
import { nativeReader } from "../../src/server/native-reader.js";
import { interpretQuery } from "../../src/server/query-interpret.js";
import { ReleaseUnavailableError } from "../../src/server/release-format.js";
import { duckDbRelease, type Release } from "../../src/server/release-reader.js";
import { hydrateClaimClosure } from "../../src/shared/brief-claims.js";
import {
  type BriefResponse,
  CompareQuerySchema,
  type QueryInterpretResponse,
  type QueryTerms,
} from "../../src/shared/schemas.js";
import { memoryCatalog, postgresCatalog } from "../native-catalog.js";
import { packSmall } from "../native-fixture.js";
import { PG_CONTAINER } from "../postgres.js";
import { recorded } from "../recorded.js";
import { PARITY_CMS70, SNAPSHOT_DIR } from "./fixture.js";

vi.mock("../../src/server/app.js", { spy: true });
vi.mock("../../src/server/brief-graph.js", { spy: true });
vi.mock("../../src/server/compare.js", { spy: true });
vi.mock("../../src/server/query-interpret.js", { spy: true });
vi.mock("../../src/server/release-reader.js", { spy: true });

const terms = (procedure_query: string, over: Partial<QueryTerms> = {}): QueryTerms => ({
  procedure_query,
  billing_code: null,
  payer_hint: null,
  setting: null,
  self_pay: null,
  ...over,
});
const PAYER_A = "synthetic payer a";
const PAYER_B = "synthetic payer b";

type Labels = Pick<InterpretCase, "id" | "category" | "query" | "accept" | "oracle">;
const labelled = (c: Labels, expected: Partial<InterpretCase["expect"]> = {}) =>
  InterpretCaseSchema.parse({
    ...c,
    expect: {
      ...{ billing_code: null, payer_hint: null, payer: null, setting: null, self_pay: false },
      ...expected,
    },
    group: c.accept[0] ?? c.id,
    reviewed: false,
  });

const CASH = labelled(
  {
    id: "cash",
    category: "self_pay",
    query: "outpatient knee scan paying cash",
    accept: ["CPT:00500"],
    oracle: terms("synthetic knee scan", { setting: "outpatient", self_pay: true }),
  },
  { setting: "outpatient", self_pay: true },
);
const CASES = [
  CASH,
  // Payers A and B differ only in their one-letter word, which decides between them.
  labelled(
    {
      id: "payer-b",
      category: "payer",
      query: "tie service synthetic payer b",
      accept: ["CPT:00200"],
      oracle: terms("synthetic tie service", { payer_hint: PAYER_B }),
    },
    { payer_hint: [PAYER_B], payer: "synthetic_payer_b/commercial" },
  ),
  labelled(
    {
      id: "code",
      category: "code",
      query: "J0001",
      accept: ["HCPCS:J0001"],
      oracle: terms("infusion", { billing_code: "J0001" }),
    },
    { billing_code: "J0001" },
  ),
  labelled(
    {
      id: "payer-a",
      category: "payer",
      query: "infusion visit with synthetic payer a",
      accept: ["HCPCS:J0001"],
      oracle: terms("infusion visit", { payer_hint: PAYER_A }),
    },
    { payer_hint: [PAYER_A], payer: "synthetic_payer_a/commercial" },
  ),
  labelled({ id: "guard", category: "off_topic", query: "zzzzzz", accept: [], oracle: null }),
];
const tooSlow = new DOMException("scripted", "TimeoutError");
/** One right answer, a timeout, a malformed answer, and two that invent things. */
const ANSWERS: Record<string, unknown> = {
  cash: CASH.oracle,
  "payer-b": tooSlow,
  code: { procedure_query: "" },
  "payer-a": terms("infusion visit", { billing_code: "00100", payer_hint: PAYER_A }),
  guard: terms("zzzzzz", { billing_code: "J0001", payer_hint: PAYER_A }),
};
const SCRIPTED = "ollama:scripted";

/** The recorded AI-off briefs double as the expected text of every claim. */
const BRIEFS = [
  "brief: insured",
  "brief: self-pay",
  "brief: mixed and missing source dates",
  "brief: relaxed and unranked",
].map((name) => {
  const { request, response } = recorded(name);
  const { comparison_params, insurance_mode } = JSON.parse(request.body as string);
  const id = name.replace(/\W+/g, "-");
  const c: BriefCase = { id, insurance_mode, query: comparison_params, note: "" };
  return { case: c, full: response.body as BriefResponse };
});
const PICK = "claim:hospital:990001";
const PICKED_SCRIPT = {
  insured: "script:insured:network_status",
  self_pay: "script:self_pay:charity_care:990001",
};
const UNSUPPORTED = { claim_ids: [PICK, "claim:made_up"], script_prompt_ids: ["script:made_up"] };
const BRIEF_MODELS = ["grounded", "recovers", "unsupported", "slow"].map((m) => `ollama:${m}`);

/** Answers by model name and prompt alone, so both readers face the same model. */
const scriptedModel = ((config: { model: string }) => ({
  withStructuredOutput: () => ({
    invoke: async (input: [string, string][]) => {
      const prompt = input[1]?.[1] ?? "";
      const respond = () => {
        if (config.model === "scripted") {
          return ANSWERS[CASES.find((c) => c.query === prompt)?.id ?? ""];
        }
        if (config.model === "slow") return tooSlow;
        const retrying = prompt.includes("Your previous answer could not be used");
        if (config.model === "unsupported" || (config.model === "recovers" && !retrying)) {
          return UNSUPPORTED;
        }
        const mode = prompt.includes("script:self_pay:") ? "self_pay" : "insured";
        return { claim_ids: [PICK], script_prompt_ids: [PICKED_SCRIPT[mode]] };
      };
      const answer = respond();
      if (answer instanceof Error) throw answer;
      return answer;
    },
  }),
})) as unknown as ChatModelFactory;

let db: DuckDBInstance;
let digest: string;
let native: Release;
let damaged: Release;
const cleanup: (() => unknown)[] = [];

beforeAll(async () => {
  db = await createDb();
  cleanup.push(() => db.closeSync());
  const catalog = PG_CONTAINER ? await postgresCatalog(PG_CONTAINER) : memoryCatalog();
  cleanup.push(catalog.close);
  const scratch = mkdtempSync(join(tmpdir(), "faircare-evals-"));
  cleanup.push(() => rmSync(scratch, { recursive: true, force: true }));
  // Each root holds the release alone, with no snapshot beside it.
  const [intact, broken] = [join(scratch, "intact"), join(scratch, "broken")];
  digest = await packSmall(loadManifest(SNAPSHOT_DIR), intact);
  cpSync(intact, broken, { recursive: true });
  await admitNative(catalog, intact, digest, null);
  native = await nativeReader(catalog, intact)();
  for (const file of ["search.json", "prices.ndjson", "sources.json"]) {
    const path = join(broken, digest, file);
    writeFileSync(path, readFileSync(path, "latin1").replaceAll("1", "2"), "latin1");
  }
  damaged = await nativeReader(catalog, broken)();
}, 60_000);
afterAll(async () => {
  for (const undo of cleanup.reverse()) await undo();
});

/** Points the runners at `release`, or leaves their own DuckDB path alone when there is none. */
function serve(release?: Release): EvalContext {
  vi.resetAllMocks(); // Every spy runs the real code again.
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  // The runner's own files name real hospitals.
  vi.mocked(loadFinancialAidConfig).mockReturnValue({
    allowed_policy_hosts: ["policies.synthetic-health.example"],
    entries: [],
  });
  vi.mocked(loadHospitalsConfig).mockReturnValue({
    region: "Synthetic region",
    verified_on: "2026-12-01",
    hospitals: [],
  });
  if (!release) return { db, snapshot: loadManifest(SNAPSHOT_DIR), cms70: PARITY_CMS70 };
  vi.mocked(duckDbRelease).mockReturnValue(release);
  vi.mocked(runComparison).mockImplementation(async (_db, _snapshot, input, ...policy) => {
    const query = CompareQuerySchema.parse(input);
    return renderComparison(release.snapshot, query, await release.comparison(query), ...policy);
  });
  return {
    db: undefined as unknown as DuckDBInstance,
    snapshot: release.snapshot as Snapshot, // Names no files.
    cms70: PARITY_CMS70,
  };
}

/** Which release each app call was given, and everything it answered. */
function observed<T>(spy: {
  mock: {
    calls: [{ release: Release }][];
    settledResults: { type: string; value: unknown }[];
  };
}) {
  return {
    servedBy: [...new Set(spy.mock.calls.map(([{ release }]) => release.digest))],
    answers: spy.mock.settledResults.map((r) => r.value as T),
  };
}
/** Time spent waiting for a model is the one thing that differs between two runs. */
const untimed = <T extends { latency_ms: number }>(rows: T[]) =>
  rows.map((r) => ({ ...r, latency_ms: 0 }));
const options = { repeats: 1, concurrency: 1, createChatModel: scriptedModel, delaysMs: [] };

async function interpretEval(release?: Release) {
  const ctx = serve(release);
  const systems = ["baseline", "oracle", SCRIPTED];
  const all: InterpretRow[] = [];
  for (const system of systems) {
    const { rows, error } = await runInterpretCases({ ctx, cases: CASES, system, ...options });
    if (error) throw error;
    all.push(...rows);
  }
  const rows = untimed(all);
  const score = scoreInterpret(rows, CASES, { systems, repeats: 1 });
  return { ...observed<QueryInterpretResponse>(vi.mocked(interpretQuery)), rows, score };
}

async function briefEval(release?: Release) {
  const ctx = serve(release);
  const cases = BRIEFS.map((b) => b.case);
  const all: BriefRow[] = [];
  for (const system of BRIEF_MODELS) {
    const { rows, error } = await runBriefCases({ ctx, cases, system, env: {}, ...options });
    if (error) throw error;
    all.push(...rows);
  }
  const rows = untimed(all);
  const score = scoreBrief(rows, { systems: BRIEF_MODELS, repeats: 1 });
  return { ...observed<BriefResponse>(vi.mocked(generateBrief)), rows, score };
}

type PriceRows = Awaited<ReturnType<Release["comparison"]>>["prices"];
type Run = { servedBy: unknown; answers: unknown; rows: unknown; score: unknown };
/** Order, nulls and omitted fields included. */
function expectSame({ servedBy: _, ...actual }: Run, { servedBy: __, ...expected }: Run) {
  expect(actual).toStrictEqual(expected);
  expect(JSON.stringify(actual)).toBe(JSON.stringify(expected));
}

describe("evals on both readers", () => {
  it("finds the same codes, insurer, setting and cash choice, and scores them the same", async () => {
    const reference = await interpretEval();
    const actual = await interpretEval(native);
    expect(reference.servedBy).toEqual([null]);
    expect(actual.servedBy).toEqual([digest]);
    expectSame(actual, reference);

    // AI off gives the answers recorded before there was a second reader.
    for (const name of ["cash and setting", "payer words", "pinned", "no hit"]) {
      const body = recorded(`interpret: ${name}`).response.body as QueryInterpretResponse;
      expect(actual.answers).toContainEqual(body);
    }
    expect(actual.rows.map((r) => r.mode)).toEqual([
      ...Array(5).fill("disabled_local"),
      ...Array(4).fill("ai"), // The guard case has no hand-tuned terms.
      ...["ai", "fallback_local", "fallback_local", "ai", "ai"],
    ]);

    const failure = (case_id: string, cause: string, ...missed: string[]) => ({
      case_id,
      causes: [cause],
      missed,
    });
    expect(actual.score.systems).toMatchObject([
      {
        task_success: { value: 0.5, cases: 4, groups: 3 },
        failures: [failure("payer-b", "ai_off", "code"), failure("payer-a", "ai_off", "code")],
        guard: [{ outcome: "passed" }],
      },
      {
        task_success: { value: 1, cases: 4, groups: 3 },
        failures: [],
        guard: [],
      },
      {
        task_success: { value: 0.5, cases: 4, groups: 3 },
        fallbacks: { timeout: 1, invalid_output: 1, unexplained: 0 },
        failures: [
          failure("payer-b", "timeout", "code"),
          failure("payer-a", "model_fields", "code"),
        ],
        guard: [
          {
            outcome: "failed",
            reasons: ["made up a billing code", "added an insurer the patient didn't name"],
          },
        ],
      },
    ]);
  }, 60_000);

  it("keeps the same grounded claims, rejects unsupported ones and falls back the same", async () => {
    const reference = await briefEval();
    const actual = await briefEval(native);
    expect(reference.servedBy).toEqual([null]);
    expect(actual.servedBy).toEqual([digest]);
    expectSame(actual, reference);

    const all = { count: 4, of: 4 };
    const none = { count: 0, of: 4 };
    expect(actual.score).toMatchObject([
      { first_try: all, fallback: none, calls_with_unknown_id: none },
      { second_try: all, fallback: none, calls_with_unknown_id: { count: 4, of: 8 } },
      { fallback: { ...all, invalid_output: 4 }, calls_with_unknown_id: { count: 8, of: 8 } },
      { fallback: { ...all, timeout: 4 }, calls_with_unknown_id: { count: 0, of: 0 } },
    ]);
    expect(actual.answers).toHaveLength(BRIEF_MODELS.length * BRIEFS.length);
    actual.answers.forEach(({ mode, claims, script_prompts }, i) => {
      const { case: c, full } = BRIEFS[i % BRIEFS.length] as (typeof BRIEFS)[number];
      if (mode === "deterministic_fallback") {
        expect({ claims, script_prompts }).toStrictEqual({
          claims: full.claims,
          script_prompts: full.script_prompts,
        });
        return;
      }
      // The pick and every claim it can't be shown without, as recorded.
      expect(claims).toStrictEqual(hydrateClaimClosure(full.claims, [PICK]));
      // The picked question alone, after the estimate every self-pay patient is told to ask for.
      const estimate =
        c.insurance_mode === "self_pay" ? ["script:self_pay:good_faith_estimate"] : [];
      expect(script_prompts).toStrictEqual(
        [...estimate, PICKED_SCRIPT[c.insurance_mode]].map((id) =>
          full.script_prompts.find((p) => p.id === id),
        ),
      );
    });
  }, 60_000);

  it("stops at the first damaged file, before or while writing a brief", async () => {
    await expect(interpretEval(damaged)).rejects.toThrow(ReleaseUnavailableError);
    expect(interpretQuery).toHaveBeenCalledTimes(1);
    // Damaged prices stop the runner's own comparison, so no brief is started.
    await expect(briefEval(damaged)).rejects.toThrow(ReleaseUnavailableError);
    expect(generateBrief).not.toHaveBeenCalled();
    // With only the source dates damaged, the first brief fails and no other is started.
    const undated: Release = { ...native, sourceDates: damaged.sourceDates };
    await expect(briefEval(undated)).rejects.toThrow(ReleaseUnavailableError);
    expect(generateBrief).toHaveBeenCalledTimes(1);
  }, 60_000);

  it("exposes a reader that loses results or changes a price", async () => {
    const lossy = await interpretEval({
      ...native,
      catalog: async (...args) => {
        const read = await native.catalog(...args);
        return { ...read, procedures: read.procedures.slice(1), payers: [] };
      },
    });
    const search = await interpretEval();
    expect(() => expectSame(lossy, search)).toThrow();
    const oracle = lossy.score.systems.find((s) => s.system === "oracle");
    expect(oracle?.task_success?.value).toBe(0);

    const pricedWrong = (change: (prices: PriceRows) => PriceRows): Release => ({
      ...native,
      comparison: async (query) => {
        const read = await native.comparison(query);
        return { ...read, prices: change(read.prices) };
      },
    });
    const brief = await briefEval();

    // The scorer reads claim IDs only, so a wrong amount shows in the claims and not in the score.
    const dearer = await briefEval(
      pricedWrong((rows) => rows.map((r) => ({ ...r, mrf_median_usd: r.mrf_median_usd + 1 }))),
    );
    expect(dearer.score).toEqual(brief.score);
    expect(dearer.answers).not.toEqual(brief.answers);
    expect(() => expectSame(dearer, brief)).toThrow();

    // Without Riverside's file, the claim every model picks is no longer supported.
    const missing = await briefEval(pricedWrong((rows) => rows.filter((r) => r.mrf_id !== "M1")));
    expect(missing.score[0]?.fallback).toMatchObject({ count: 4, invalid_output: 4 });
    expect(() => expectSame(missing, brief)).toThrow();
  }, 60_000);
});
