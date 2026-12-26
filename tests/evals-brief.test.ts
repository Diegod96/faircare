// Offline: the brief eval on the synthetic fixture, with scripted models and mocked transports.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatAnthropic } from "@langchain/anthropic";
import { ChatOpenAI } from "@langchain/openai";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { runBriefCases } from "../evals/brief.js";
import { loadBriefCases } from "../evals/cases-io.js";
import { type EvalContext, REPO_ROOT } from "../evals/context.js";
import { captureReplies, type ModelCall, priceOf, spendOf } from "../evals/record.js";
import type { BriefCase } from "../evals/types.js";
import type { ChatModelFactory } from "../src/server/ai-config.js";
import { loadShoppableCms70Config } from "../src/server/app.js";
import { createDb } from "../src/server/db.js";
import { loadManifest } from "../src/server/manifest.js";
import { CompareQuerySchema } from "../src/shared/schemas.js";
import { buildWorkedFixture, CPT_00100_QUERY } from "./fixtures/worked-comparison/build-fixture.js";

const SYSTEM = "anthropic:claude-haiku-5-5";
const LOW = "claim:price_low";
const HOSPITAL = "claim:hospital:990001";
const NETWORK = "script:insured:network_status";
const VALID = { claim_ids: [LOW, HOSPITAL], script_prompt_ids: [NETWORK] };
const UNKNOWN = { claim_ids: ["claim:made_up", LOW], script_prompt_ids: ["script:made_up"] };

let dir: string;
let ctx: EvalContext;

beforeAll(async () => {
  dir = await buildWorkedFixture(mkdtempSync(join(tmpdir(), "faircare-evals-brief-")));
  ctx = {
    db: await createDb(),
    snapshot: loadManifest(dir),
    cms70: loadShoppableCms70Config(join(REPO_ROOT, "config/shoppable-cms70.json")),
  };
});
afterAll(() => {
  ctx?.db.closeSync();
  if (dir) rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => {
  for (const method of ["log", "warn", "error"] as const) {
    vi.spyOn(console, method).mockImplementation(() => {});
  }
});
afterEach(() => vi.restoreAllMocks());

const briefCase = (over: Partial<BriefCase> = {}): BriefCase => ({
  id: "fixture-insured",
  insurance_mode: "insured",
  query: { ...CPT_00100_QUERY },
  note: "",
  ...over,
});

/** Returns (or throws) each answer in turn, then keeps giving the last one. */
function scripted(...answers: unknown[]) {
  let i = 0;
  const invoke = vi.fn(async () => {
    const answer = answers[Math.min(i++, answers.length - 1)];
    if (answer instanceof Error) throw answer;
    return answer;
  });
  const factory = (() => ({
    withStructuredOutput: () => ({ invoke }),
  })) as unknown as ChatModelFactory;
  return { invoke, factory };
}

const runAll = (
  createChatModel: ChatModelFactory,
  over: Partial<Parameters<typeof runBriefCases>[0]> = {},
) =>
  runBriefCases({
    ctx,
    cases: [briefCase()],
    system: SYSTEM,
    repeats: 1,
    concurrency: 1,
    createChatModel,
    env: {},
    delaysMs: [0, 0],
    ...over,
  });
const run = async (...args: Parameters<typeof runAll>) => (await runAll(...args)).rows;

const json = (body: unknown) => async () =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });

const anthropic = (input: unknown) =>
  (() =>
    new ChatAnthropic({
      model: "claude-haiku-5-5",
      apiKey: "test-key",
      maxRetries: 0,
      clientOptions: {
        fetch: json({
          id: "msg_test",
          type: "message",
          role: "assistant",
          model: "claude-haiku-5-5",
          content: [{ type: "tool_use", id: "toolu_test", name: "brief_selection", input }],
          stop_reason: "tool_use",
          usage: { input_tokens: 1000, output_tokens: 100 },
        }),
      },
    })) as unknown as ChatModelFactory;

/** Runs with OpenAI's real adapter over a scripted global fetch, as in a live run. */
function runOpenai(output: unknown) {
  vi.spyOn(globalThis, "fetch").mockImplementation(
    json({
      id: "chatcmpl-test",
      object: "chat.completion",
      created: 0,
      model: "gpt-6-luna",
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: JSON.stringify(output) },
          finish_reason: "stop",
        },
      ],
      usage: { prompt_tokens: 1000, completion_tokens: 100, total_tokens: 1100 },
    }),
  );
  const factory = (() =>
    new ChatOpenAI({
      model: "gpt-6-luna",
      apiKey: "test-key",
      maxRetries: 0,
    })) as unknown as ChatModelFactory;
  return captureReplies(() => run(factory, { system: "openai:gpt-6-luna" }));
}

describe("runBriefCases", () => {
  it("records a valid first answer, and enough to work out wasted picks", async () => {
    const [row] = await run(scripted(VALID).factory);
    expect(row).toMatchObject({ case_id: "fixture-insured", system: SYSTEM, repeat: 1 });
    expect(row).toMatchObject({ mode: "ai", attempts: 1 });
    expect(row?.calls).toEqual([{ failure: null, ...VALID, unknown_ids: 0, duplicate_ids: 0 }]);
    expect(row?.final_script_prompt_ids).toEqual([NETWORK]);
    expect(row?.final_claim_ids).toEqual(
      expect.arrayContaining([...(row?.mandatory_claim_ids ?? []), HOSPITAL]),
    );
    const wasted = VALID.claim_ids.filter((id) => row?.mandatory_claim_ids.includes(id));
    expect(wasted).toEqual([LOW]);
  });

  it("records an invalid answer and the valid retry", async () => {
    const [row] = await run(scripted(UNKNOWN, VALID).factory);
    expect(row).toMatchObject({ mode: "ai", attempts: 2 });
    expect(row?.calls).toEqual([
      { failure: "invalid_output", ...UNKNOWN, unknown_ids: 2, duplicate_ids: 0 },
      { failure: null, ...VALID, unknown_ids: 0, duplicate_ids: 0 },
    ]);
  });

  it("records a fallback after two bad answers", async () => {
    const [row] = await run(scripted(UNKNOWN).factory);
    expect(row).toMatchObject({ mode: "deterministic_fallback", attempts: 2 });
    expect(row?.calls.map((c) => c.failure)).toEqual(["invalid_output", "invalid_output"]);
    expect(row?.final_script_prompt_ids).toHaveLength(4);
  });

  it("counts duplicate IDs, which the app accepts", async () => {
    const [row] = await run(
      scripted({ claim_ids: [LOW, LOW, HOSPITAL], script_prompt_ids: [NETWORK, NETWORK] }).factory,
    );
    expect(row).toMatchObject({ mode: "ai", attempts: 1 });
    expect(row?.calls[0]).toMatchObject({ failure: null, unknown_ids: 0, duplicate_ids: 2 });
  });

  it("keeps Anthropic picks that LangChain rejects", async () => {
    const calls: ModelCall[] = [];
    const [row] = await run(anthropic(UNKNOWN), { onCall: (call) => calls.push(call) });
    expect(row?.calls[0]).toEqual({
      failure: "invalid_output",
      ...UNKNOWN,
      unknown_ids: 2,
      duplicate_ids: 0,
    });
    expect(row).toMatchObject({ input_tokens: 2000, output_tokens: 200 });
    expect(calls).toHaveLength(2);
    expect(spendOf(SYSTEM, calls[0] as ModelCall)).toEqual({ usd: 0.00015, estimated: false });
    // With no tokens reported, the prompt estimate and 1,500 output tokens both count.
    const silent = { ...(calls[0] as ModelCall), input_tokens: null, output_tokens: null };
    expect(spendOf(SYSTEM, { ...silent, estimated_input_tokens: 1_000 }).usd).toBeCloseTo(
      spendOf(SYSTEM, { ...silent, estimated_input_tokens: 0 }).usd +
        (1_000 * (priceOf(SYSTEM)?.input ?? 0)) / 1_000_000,
      10,
    );
  });

  it("reads OpenAI picks from its JSON text", async () => {
    const [row] = await runOpenai(VALID);
    expect(row?.calls).toEqual([{ failure: null, ...VALID, unknown_ids: 0, duplicate_ids: 0 }]);
  });

  it("keeps the picks, tokens and cost of a reply OpenAI's SDK rejects", async () => {
    const [row] = await runOpenai(UNKNOWN);
    expect(row?.calls[0]).toEqual({
      failure: "invalid_output",
      ...UNKNOWN,
      unknown_ids: 2,
      duplicate_ids: 0,
    });
    expect(row).toMatchObject({ attempts: 2, input_tokens: 2000, output_tokens: 200 });
    expect(row?.cost_usd).toBeCloseTo(0.0003);
  });

  it("runs every case and repeat, in order", async () => {
    const rows = await run(scripted(VALID).factory, {
      cases: [briefCase({ id: "b" }), briefCase({ id: "a" })],
      repeats: 2,
      concurrency: 3,
    });
    expect(rows.map((r) => `${r.case_id}${r.repeat}`)).toEqual(["b1", "b2", "a1", "a2"]);
  });

  it("stops between cases when asked", async () => {
    let stop = false;
    const { factory, invoke } = scripted(VALID);
    invoke.mockImplementationOnce(async () => {
      stop = true;
      return VALID;
    });
    const rows = await run(factory, { repeats: 3, shouldStop: () => stop });
    expect(rows).toHaveLength(1);
    expect(invoke).toHaveBeenCalledOnce();
  });

  const busy = Object.assign(new Error("busy"), { status: 503 });
  const tooSlow = new DOMException("too slow", "TimeoutError");

  it.each([
    ["a bad answer, then a service error", [UNKNOWN, busy, VALID], "invalid_output"],
    ["a service error, then a bad answer", [busy, UNKNOWN, VALID], "invalid_output"],
    ["a timeout, then a service error", [tooSlow, busy, VALID], "timeout"],
  ])(
    "still counts the model's failure when it tries again: %s",
    async (_name, answers, failure) => {
      const { factory, invoke } = scripted(...answers);
      const seen: ModelCall[] = [];
      const { rows, retries } = await runAll(factory, { onCall: (call) => seen.push(call) });
      // The failed answer is replayed, not asked for or paid for again.
      expect(invoke).toHaveBeenCalledTimes(3);
      expect(seen).toHaveLength(3);
      expect(retries).toBe(1);
      expect(rows[0]).toMatchObject({ mode: "ai", attempts: 2 });
      expect(rows[0]?.calls.map((c) => c.failure)).toEqual([failure, null]);
    },
  );

  it("falls back after two bad answers with a service error between them", async () => {
    const { factory, invoke } = scripted(UNKNOWN, busy, UNKNOWN, VALID);
    const [row] = await run(factory);
    expect(invoke).toHaveBeenCalledTimes(3);
    expect(row).toMatchObject({ mode: "deterministic_fallback", attempts: 2 });
    expect(row?.calls.map((c) => c.failure)).toEqual(["invalid_output", "invalid_output"]);
  });

  it("doesn't count a service error as one of the app's two tries", async () => {
    const { factory, invoke } = scripted(busy, VALID);
    const [row] = await run(factory);
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(row).toMatchObject({ mode: "ai", attempts: 1 });
    expect(row?.calls).toEqual([{ failure: null, ...VALID, unknown_ids: 0, duplicate_ids: 0 }]);
  });

  it("hands over each row as it finishes, and starts none after an abort", async () => {
    const stop = new AbortController();
    const seen: string[] = [];
    const { rows } = await runAll(scripted(VALID).factory, {
      repeats: 3,
      signal: stop.signal,
      onRow: (row) => {
        seen.push(`${row.case_id}${row.repeat}`);
        stop.abort();
      },
    });
    expect(seen).toEqual(["fixture-insured1"]);
    expect(rows).toHaveLength(1);
  });

  it("ends the run on a rejected key, keeping earlier answers", async () => {
    const rejected = Object.assign(new Error("bad key"), { status: 401 });
    const { factory, invoke } = scripted(VALID, rejected);
    const { rows, error } = await runAll(factory, { repeats: 3 });
    expect(rows).toHaveLength(1);
    expect(error?.message).toMatch(/API key was rejected/);
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it("refuses a comparison with no prices", async () => {
    const empty = briefCase({ query: { ...CPT_00100_QUERY, billing_code: "99999" } });
    const { factory, invoke } = scripted(VALID);
    await expect(run(factory, { cases: [empty] })).rejects.toThrow(/matches no prices/);
    expect(invoke).not.toHaveBeenCalled();
  });
});

describe("evals/cases/brief.jsonl", () => {
  const cases = loadBriefCases();

  it("holds 12 distinct comparisons: 8 insured and 4 self-pay", () => {
    expect(new Set(cases.map((c) => c.id)).size).toBe(12);
    expect(cases.filter((c) => c.insurance_mode === "insured")).toHaveLength(8);
    expect(cases.filter((c) => c.insurance_mode === "self_pay")).toHaveLength(4);
  });

  it.each(cases)("$id is a query the app accepts", (c) => {
    const query = CompareQuerySchema.parse(c.query);
    expect(query.snapshot_id).toBeUndefined();
    expect(query.payer_canonical === "self_pay").toBe(c.insurance_mode === "self_pay");
  });
});
