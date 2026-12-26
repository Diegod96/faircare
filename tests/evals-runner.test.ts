// Offline: the eval runner on the synthetic fixture. Provider replies come from a scripted fetch
// under the real LangChain adapters, so parsing and token counts are the app's own.
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatAnthropic } from "@langchain/anthropic";
import { ChatOpenAI } from "@langchain/openai";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { loadInterpretCases } from "../evals/cases-io.js";
import { openContext } from "../evals/context.js";
import { checkModels, loadEvalEnv } from "../evals/keys.js";
import {
  captureReplies,
  EvalAbortError,
  priceOf,
  recordCalls,
  retryDelay,
} from "../evals/record.js";
import { type Deps, type Options, parseOptions, runEvals } from "../evals/run.js";
import { type InterpretCase, type RunFile, RunFileSchema } from "../evals/types.js";
import {
  type ChatModelFactory,
  defaultChatModelFactory,
  type EnabledAiConfig,
} from "../src/server/ai-config.js";
import { CATALOG_LISTS_FILENAME } from "../src/server/catalog-lists.js";
import { QueryTermsSchema } from "../src/shared/schemas.js";
import {
  buildWorkedFixture,
  CPT_00100_QUERY,
  WORKED_SNAPSHOT_ID,
} from "./fixtures/worked-comparison/build-fixture.js";

const HAIKU = "anthropic:claude-haiku-5-5";
const LUNA = "openai:gpt-6-luna";
const KEYS = { ANTHROPIC_API_KEY: "test-key", OPENAI_API_KEY: "test-key" };
const TERMS = {
  procedure_query: "synthetic anesthesia",
  billing_code: "00100",
  payer_hint: null,
  setting: null,
  self_pay: null,
};

const makeCase = (id: string, over: Partial<InterpretCase> = {}): InterpretCase => ({
  id,
  category: "code",
  query: "how much is 00100",
  accept: ["CPT:00100"],
  expect: { billing_code: "00100", payer_hint: null, payer: null, setting: null, self_pay: false },
  oracle: TERMS,
  forbid: [],
  group: id,
  reviewed: true,
  note: "",
  ...over,
});

let dir: string;
let casesDir: string;
let out: string;

const writeCases = (...cases: unknown[]) =>
  writeFileSync(
    join(casesDir, "interpret.dev.jsonl"),
    `${cases.map((c) => (typeof c === "string" ? c : JSON.stringify(c))).join("\n")}\n`,
  );

beforeAll(async () => {
  dir = await buildWorkedFixture(mkdtempSync(join(tmpdir(), "faircare-evals-runner-")));
});
afterAll(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => {
  casesDir = mkdtempSync(join(tmpdir(), "faircare-evals-cases-"));
  out = join(casesDir, "run.json");
  writeCases(makeCase("one"), makeCase("two"));
  for (const method of ["log", "warn", "error"] as const) {
    vi.spyOn(console, method).mockImplementation(() => {});
  }
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(casesDir, { recursive: true, force: true });
});

const printed = (method: "log" | "warn" | "error") =>
  vi
    .mocked(console[method])
    .mock.calls.map((args) => args.join(" "))
    .join("\n");

type Reply = { status: number; body: unknown; headers?: Record<string, string> };
const anthropicReply = (content: unknown[], usage = { input_tokens: 900, output_tokens: 40 }) => ({
  status: 200,
  body: {
    id: "msg_test",
    type: "message",
    role: "assistant",
    model: "claude-haiku-5-5",
    content,
    stop_reason: "tool_use",
    usage,
  },
});
const answer = (input: unknown = TERMS) =>
  anthropicReply([{ type: "tool_use", id: "toolu_test", name: "query_terms", input }]);
const failure = (status: number, message = "nope"): Reply => ({
  status,
  body: { type: "error", error: { type: "api_error", message } },
});

/** Serves each reply in turn, then keeps serving the last one. */
function scripted(...replies: Reply[]) {
  let i = 0;
  const fetch = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => {
    const { status, body, headers } = replies[Math.min(i++, replies.length - 1)] as Reply;
    return new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json", ...headers },
    });
  });
  const createChatModel = (() =>
    new ChatAnthropic({
      model: "claude-haiku-5-5",
      apiKey: "test-key",
      maxRetries: 0,
      clientOptions: { fetch },
    })) as unknown as ChatModelFactory;
  return { fetch, createChatModel };
}

const throwing = (error: unknown): ChatModelFactory =>
  (() => ({
    withStructuredOutput: () => ({ invoke: async () => Promise.reject(error) }),
  })) as unknown as ChatModelFactory;

const evaluateWith = async (
  createChatModel: ChatModelFactory,
  args: string[] = ["--models", HAIKU],
  deps: Deps = {},
): Promise<RunFile> => {
  const options = parseOptions([...args, "--out", out]) as Options;
  await runEvals(options, {
    env: { ...KEYS, FAIRCARE_DATA_DIR: dir },
    createChatModel,
    casesDir,
    delaysMs: [0, 0],
    ...deps,
  });
  return RunFileSchema.parse(JSON.parse(readFileSync(out, "utf8")));
};

describe("a full run", () => {
  it("scores AI off, hand-tuned terms and a model through the app's own code", async () => {
    const { fetch, createChatModel } = scripted(answer());
    const run = await evaluateWith(createChatModel, [
      ...["--models", `baseline,oracle,${HAIKU}`],
      ...["--repeats", "2", "--concurrency", "2"],
    ]);

    const count = (system: string) => run.interpret.filter((r) => r.system === system).length;
    expect([count("baseline"), count("oracle"), count(HAIKU)]).toEqual([2, 2, 4]);
    expect(fetch).toHaveBeenCalledTimes(4);
    expect(run.interpret.slice(4).map((r) => [r.case_id, r.repeat])).toEqual([
      ["one", 1],
      ["two", 1],
      ["one", 2],
      ["two", 2],
    ]);
    const [baseline, , oracle, , model] = run.interpret;
    expect(baseline).toMatchObject({ mode: "disabled_local", terms: null, cost_usd: null });
    expect(oracle).toMatchObject({ mode: "ai", terms: TERMS, input_tokens: null, cost_usd: null });
    expect(oracle?.codes[0]).toBe("CPT:00100");
    expect(model).toMatchObject({
      mode: "ai",
      failure: null,
      terms: TERMS,
      input_tokens: 900,
      output_tokens: 40,
    });
    expect(model?.codes[0]).toBe("CPT:00100");
    expect(model?.cost_usd).toBeCloseTo((900 * 0.1 + 40 * 0.5) / 1e6, 12);
    expect(run.meta).toMatchObject({
      snapshot_id: WORKED_SNAPSHOT_ID,
      timeout_ms: 10_000,
      stopped: null,
      limit: null,
      retries: 0,
    });
    expect(run.meta.prompt_sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(Object.keys(run.meta.case_files)).toEqual(["interpret.dev.jsonl"]);
    expect(readFileSync(join(casesDir, "run.md"), "utf8")).toContain("Does the AI help?");
    expect(printed("warn")).not.toContain("on_end");
  });

  it("skips cases without hand-tuned terms for the oracle", async () => {
    writeCases(makeCase("one"), makeCase("no-answer", { oracle: null }));
    const run = await evaluateWith(scripted(answer()).createChatModel, ["--models", "oracle"]);
    expect(run.interpret.map((r) => r.case_id)).toEqual(["one"]);
  });

  it("runs unlabelled read-through sentences and writes their own report", async () => {
    writeFileSync(
      join(casesDir, "readthrough.jsonl"),
      `${JSON.stringify({ id: "r1", category: "lay", query: "synthetic anesthesia" })}\n`,
    );
    const run = await evaluateWith(scripted(answer()).createChatModel, [
      ...["--models", HAIKU, "--split", "readthrough"],
    ]);
    expect(run.interpret.map((r) => r.case_id)).toEqual(["r1"]);
    expect(readFileSync(join(casesDir, "run.readthrough.md"), "utf8")).toContain("r1");
  });

  it("records --limit", async () => {
    const run = await evaluateWith(scripted(answer()).createChatModel, [
      ...["--models", "baseline", "--limit", "1"],
    ]);
    expect(run.interpret.map((r) => r.case_id)).toEqual(["one"]);
    expect(run.meta.limit).toBe(1);
    expect(readFileSync(join(casesDir, "run.md"), "utf8")).toContain("trial run");
  });

  it("runs the brief comparisons for models only", async () => {
    writeFileSync(
      join(casesDir, "brief.jsonl"),
      `${JSON.stringify({ id: "b1", insurance_mode: "insured", query: CPT_00100_QUERY })}\n`,
    );
    const picks = {
      claim_ids: ["claim:price_low"],
      script_prompt_ids: ["script:insured:network_status"],
    };
    const { fetch, createChatModel } = scripted(
      anthropicReply([
        { type: "tool_use", id: "toolu_test", name: "brief_selection", input: picks },
      ]),
    );
    const run = await evaluateWith(createChatModel, [
      ...["--models", `baseline,${HAIKU}`, "--suite", "brief"],
    ]);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(run.interpret).toEqual([]);
    expect(run.brief).toMatchObject([{ case_id: "b1", system: HAIKU, mode: "ai", attempts: 1 }]);
    expect(run.meta).toMatchObject({ splits: [], prompt_sha256: null });
    expect(Object.keys(run.meta.case_files)).toEqual(["brief.jsonl"]);
  });

  it("stops starting cases once the recorded cost passes the limit", async () => {
    writeCases(makeCase("one"), makeCase("two"), makeCase("three"));
    const { fetch, createChatModel } = scripted(answer());
    const run = await evaluateWith(createChatModel, [
      ...["--models", `${HAIKU},baseline`, "--concurrency", "1", "--max-cost", "0.00015"],
    ]);
    expect(fetch).toHaveBeenCalledTimes(2); // $0.00011 each
    expect(run.meta.stopped).toBe("max_cost");
    expect(run.interpret.filter((r) => r.system === "baseline")).toHaveLength(3);
  });
});

describe("failures", () => {
  it("scores a timeout against the model without trying again", async () => {
    const invoked = vi.fn();
    const slow = throwing(new DOMException("too slow", "TimeoutError"));
    const run = await evaluateWith((config) => {
      invoked();
      return slow(config);
    });
    expect(run.interpret[0]).toMatchObject({
      mode: "fallback_local",
      failure: "timeout",
      terms: null,
      input_tokens: null,
      cost_usd: null,
    });
    expect(invoked).toHaveBeenCalledTimes(2); // once per case
  });

  it("counts any error after the time limit passed as a timeout", async () => {
    const recorder = recordCalls((() => ({
      withStructuredOutput: () => ({
        invoke: (_input: unknown, { signal }: { signal: AbortSignal }) =>
          new Promise((_, reject) =>
            signal.addEventListener("abort", () => reject(new Error("Request was aborted."))),
          ),
      }),
    })) as unknown as ChatModelFactory);
    const model = await recorder.createChatModel({ modelSpec: HAIKU } as EnabledAiConfig);
    await expect(
      model
        .withStructuredOutput(QueryTermsSchema)
        .invoke([["human", "x"]], { signal: AbortSignal.timeout(20) }),
    ).rejects.toThrow("Request was aborted.");
    expect(recorder.calls).toMatchObject([{ failure: "timeout", retryable: false }]);
  });

  it.each([
    ["no tool call", anthropicReply([{ type: "text", text: "Sorry, I can't." }])],
    ["wrong fields", answer({ procedure_query: "" })],
  ])("keeps the tokens of invalid output: %s", async (_name, reply) => {
    const { fetch, createChatModel } = scripted(reply);
    const run = await evaluateWith(createChatModel);
    expect(run.interpret[0]).toMatchObject({
      mode: "fallback_local",
      failure: "invalid_output",
      input_tokens: 900,
      output_tokens: 40,
    });
    expect(run.interpret[0]?.cost_usd).toBeGreaterThan(0);
    expect(fetch).toHaveBeenCalledTimes(2); // once per case
  });

  it.each([429, 500, 529])("tries the case again after HTTP %i", async (status) => {
    writeCases(makeCase("one"));
    const { fetch, createChatModel } = scripted(failure(status), failure(status), answer());
    const run = await evaluateWith(createChatModel);
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(run.interpret).toMatchObject([{ mode: "ai", failure: null, input_tokens: 900 }]);
    expect(run.meta.retries).toBe(2);
  });

  it("records a service error after three tries", async () => {
    writeCases(makeCase("one"));
    const { fetch, createChatModel } = scripted(failure(429));
    const run = await evaluateWith(createChatModel);
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(run.interpret).toMatchObject([{ mode: "fallback_local", failure: "service_error" }]);
  });

  it("tries again after a network error", async () => {
    writeCases(makeCase("one"));
    const invoked = vi.fn();
    const offline = throwing(
      Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } }),
    );
    const run = await evaluateWith((config) => {
      invoked();
      return offline(config);
    });
    expect(invoked).toHaveBeenCalledTimes(3);
    expect(run.interpret).toMatchObject([{ failure: "service_error" }]);
  });

  it.each([401, 403, 404])("ends the whole run at HTTP %i", async (status) => {
    writeCases(...Array.from({ length: 6 }, (_, i) => makeCase(`case-${i}`)));
    const { fetch, createChatModel } = scripted(failure(status, "bad key sk-secret-123"));
    const error = await evaluateWith(createChatModel, [
      ...["--models", HAIKU, "--concurrency", "1"],
    ]).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(EvalAbortError);
    expect((error as Error).message).toContain(HAIKU);
    expect((error as Error).message).not.toContain("sk-secret");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("saves the answers it has when a later call is rejected", async () => {
    const { fetch, createChatModel } = scripted(answer(), failure(401));
    const options = parseOptions([
      ...["--models", `baseline,${HAIKU}`, "--concurrency", "1", "--out", out],
    ]) as Options;
    const env = { ...KEYS, FAIRCARE_DATA_DIR: dir };
    await expect(runEvals(options, { env, createChatModel, casesDir })).resolves.toBe(false);
    expect(fetch).toHaveBeenCalledTimes(2);
    const run = RunFileSchema.parse(JSON.parse(readFileSync(out, "utf8")));
    expect(run.meta.stopped).toBe("error");
    expect(run.interpret.map((r) => [r.system, r.case_id])).toEqual([
      ["baseline", "one"],
      ["baseline", "two"],
      [HAIKU, "one"],
    ]);
    expect(printed("error")).toContain("the API key was rejected (HTTP 401)");
    expect(readFileSync(join(casesDir, "run.md"), "utf8")).toContain("stopped before it finished");
  });

  /** OpenAI's real adapter over a scripted global fetch, as in a live run. */
  function openAi(...contents: string[]) {
    let i = 0;
    const sent: Response[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      const content = contents[Math.min(i++, contents.length - 1)];
      const response = new Response(
        JSON.stringify({
          id: "chatcmpl-test",
          object: "chat.completion",
          created: 0,
          model: "gpt-6-luna",
          choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
          usage: { prompt_tokens: 700 + i, completion_tokens: 30, total_tokens: 730 + i },
        }),
        { headers: { "content-type": "application/json" } },
      );
      sent.push(response);
      return response;
    });
    const createChatModel = (() =>
      new ChatOpenAI({
        model: "gpt-6-luna",
        apiKey: "test-key",
        maxRetries: 0,
      })) as unknown as ChatModelFactory;
    return { createChatModel, sent };
  }

  it("reads OpenAI token use too", async () => {
    const { createChatModel } = openAi(JSON.stringify(TERMS));
    const run = await evaluateWith(createChatModel, ["--models", LUNA, "--concurrency", "1"]);
    expect(run.interpret[0]).toMatchObject({ mode: "ai", input_tokens: 701, output_tokens: 30 });
  });

  it.each(["{ oops", '{"procedure_query":""}'])(
    "keeps the tokens and cost of a reply OpenAI's SDK rejects: %s",
    async (content) => {
      const { createChatModel } = openAi(content);
      const before = globalThis.fetch;
      const run = await evaluateWith(createChatModel, ["--models", LUNA, "--concurrency", "2"]);
      expect(globalThis.fetch).toBe(before);
      expect(run.interpret).toMatchObject([
        { mode: "fallback_local", failure: "invalid_output", output_tokens: 30 },
        { mode: "fallback_local", failure: "invalid_output", output_tokens: 30 },
      ]);
      // Parallel calls each keep their own reply.
      expect(run.interpret.map((r) => r.input_tokens).sort()).toEqual([701, 702]);
      expect(run.interpret[0]?.cost_usd).toBeGreaterThan(0);
    },
  );

  it("counts a rejected OpenAI reply toward --max-cost", async () => {
    writeCases(makeCase("one"), makeCase("two"), makeCase("three"));
    const { createChatModel, sent } = openAi("{ oops");
    const run = await evaluateWith(createChatModel, [
      ...["--models", LUNA, "--concurrency", "1", "--max-cost", "0.0001"],
    ]);
    expect(sent).toHaveLength(2); // about $0.000085 each
    expect(run.meta.stopped).toBe("max_cost");
  });

  it("hands the app the original response and the original error", async () => {
    const original = new Response("body", { status: 418, headers: { "x-test": "1" } });
    const broken = new TypeError("fetch failed");
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(original).mockRejectedValueOnce(broken);
    await captureReplies(async () => {
      const response = await fetch("https://provider.invalid");
      expect(response).toBe(original);
      expect(await response.text()).toBe("body");
      await expect(fetch("https://provider.invalid")).rejects.toBe(broken);
    });
  });

  it("records token use through the app's own model factory", async () => {
    const { fetch } = scripted(answer());
    vi.spyOn(globalThis, "fetch").mockImplementation(fetch);
    vi.stubEnv("ANTHROPIC_API_KEY", "test-key");
    const run = await evaluateWith(defaultChatModelFactory);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(run.interpret[0]).toMatchObject({ mode: "ai", input_tokens: 900, output_tokens: 40 });
  });
});

describe("a used-up budget", () => {
  const LIMIT = "limits. You will regain access on 2027-01-01 at 00:00 UTC.";
  const openAiError = (code: string, message = "Budget."): Reply => ({
    status: 429,
    body: { error: { code, message, type: "billing_error", param: null } },
  });
  /** Either provider's real adapter over the same scripted replies. */
  const provider = (system: string, ...replies: Reply[]) => {
    const { fetch, createChatModel } = scripted(...replies);
    if (system === HAIKU) return { fetch, createChatModel };
    vi.spyOn(globalThis, "fetch").mockImplementation(fetch);
    return {
      fetch,
      createChatModel: (() =>
        new ChatOpenAI({
          model: "gpt-6-luna",
          apiKey: "test-key",
          maxRetries: 0,
        })) as unknown as ChatModelFactory,
    };
  };

  it.each<[string, string, Reply]>([
    ["an empty OpenAI balance", LUNA, openAiError("credit_balance_exhausted")],
    ["an OpenAI organization limit", LUNA, openAiError("organization_spend_limit_exceeded")],
    ["an OpenAI project limit", LUNA, openAiError("project_spend_limit_exceeded")],
    ["an OpenAI usage limit", LUNA, openAiError("organization_usage_limit_exceeded")],
    [
      "your own Anthropic limit",
      HAIKU,
      failure(400, `You have reached your specified API usage ${LIMIT}`),
    ],
    [
      "your own Anthropic workspace limit",
      HAIKU,
      failure(400, `You have reached your specified workspace API usage ${LIMIT}`),
    ],
    [
      "Anthropic's monthly cap",
      HAIKU,
      {
        status: 429,
        body: {
          type: "error",
          error: {
            type: "rate_limit_error",
            message: `You have reached your API usage ${LIMIT}`,
            details: { error_code: "enforced_spend_limit_reached" },
          },
        },
      },
    ],
  ])("ends the run without trying again: %s", async (_name, system, reply) => {
    const { fetch, createChatModel } = provider(system, reply);
    const args = ["--models", system, "--concurrency", "1"];
    const error = await evaluateWith(createChatModel, args).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(EvalAbortError);
    expect((error as Error).message).toContain("credit or spending limit is used up");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each<[string, Reply]>([
    [
      HAIKU,
      failure(429, "This request would exceed your organization's rate limit of 50 per minute."),
    ],
    [
      LUNA,
      {
        status: 429,
        body: {
          error: {
            code: "rate_limit_exceeded",
            message:
              "Rate limit reached for gpt-6-luna on tokens per min. Limit 200000, Used 199000.",
            type: "tokens",
          },
        },
      },
    ],
  ])("still tries again after an ordinary rate limit: %s", async (system, reply) => {
    writeCases(makeCase("one"));
    const { fetch, createChatModel } = provider(system, reply);
    const run = await evaluateWith(createChatModel, ["--models", system]);
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(run.interpret).toMatchObject([{ failure: "service_error" }]);
  });
});

describe("retry-after", () => {
  it("waits as long as the provider asks, up to a minute", () => {
    const wait = (ms: number | null) => retryDelay(1_000, [{ retry_after_ms: ms }]);
    expect([null, 200, 7_000, 600_000].map(wait)).toEqual([1_000, 1_000, 7_000, 60_000]);
  });

  it.each([
    ["seconds", () => "20"],
    ["a date", () => new Date(Date.now() + 20_500).toUTCString()],
  ])("reads %s", async (_name, value) => {
    const headers = new Headers({ "retry-after": value() });
    const busy = Object.assign(new Error("busy"), { status: 429, headers });
    const recorder = recordCalls(throwing(busy));
    const model = await recorder.createChatModel({ modelSpec: HAIKU } as EnabledAiConfig);
    await expect(
      model.withStructuredOutput(QueryTermsSchema).invoke([["human", "x"]]),
    ).rejects.toThrow("busy");
    const [call] = recorder.calls;
    expect(call?.retry_after_ms).toBeGreaterThan(18_000);
    expect(call?.retry_after_ms).toBeLessThanOrEqual(20_500);
  });

  it("waits before the next try of a real reply", async () => {
    writeCases(makeCase("one"));
    const busy = { ...failure(429), headers: { "retry-after": "1" } };
    const { fetch, createChatModel } = scripted(busy, answer());
    const started = performance.now();
    await evaluateWith(createChatModel);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(performance.now() - started).toBeGreaterThan(950);
  });
});

describe("calls that report no cost", () => {
  it.each([
    ["timeout", new DOMException("too slow", "TimeoutError")],
    [
      "service_error",
      Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } }),
    ],
  ])("count toward --max-cost as an estimate, but not in the row: %s", async (failed, error) => {
    writeCases(makeCase("one"), makeCase("two"), makeCase("three"));
    const run = await evaluateWith(
      throwing(error),
      ["--models", HAIKU, "--concurrency", "1", "--max-cost", "0.0007"],
      { delaysMs: [] },
    );
    // 1,500 output tokens alone cost $0.00075.
    expect(run.interpret).toMatchObject([{ case_id: "one", failure: failed, cost_usd: null }]);
    expect(run.meta.stopped).toBe("max_cost");
    expect(printed("log")).toMatch(/Total cost: \$0\.00\d+, of which \$0\.00\d+ is our estimate/);
  });

  it("are free when the provider refused the request", async () => {
    const { createChatModel } = scripted(failure(500));
    const run = await evaluateWith(createChatModel, [
      ...["--models", HAIKU, "--concurrency", "1", "--max-cost", "0.0000001"],
    ]);
    expect(run.interpret).toHaveLength(2);
    expect(run.meta.stopped).toBeNull();
    expect(printed("log")).toContain("Total cost: $0.00000");
    expect(printed("log")).not.toContain("estimate");
  });
});

describe("keeping paid answers", () => {
  const partial = () => `${out}.partial.jsonl`;
  const partialIds = () =>
    readFileSync(partial(), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line).case_id);
  const three = () => writeCases(makeCase("one"), makeCase("two"), makeCase("three"));
  const oneAtATime = ["--models", HAIKU, "--concurrency", "1"];

  /** Answers every call, running `during` while the second one is waiting. */
  function duringSecondCall(during: () => unknown) {
    const { fetch, createChatModel } = scripted(answer());
    const reply = fetch.getMockImplementation() as typeof fetch;
    fetch.mockImplementation(async (...args) => {
      if (fetch.mock.calls.length === 2) await during();
      return reply(...args);
    });
    return { fetch, createChatModel };
  }

  it("writes each answer as it finishes, and tidies up after saving", async () => {
    let seen: string[] = [];
    const { createChatModel } = duringSecondCall(() => {
      seen = partialIds();
    });
    await evaluateWith(createChatModel, oneAtATime);
    expect(seen).toEqual(["one"]);
    expect(existsSync(partial())).toBe(false);
  });

  it("keeps the partial file, and says where it is, when saving fails", async () => {
    const { createChatModel } = duringSecondCall(() => mkdirSync(out));
    await expect(evaluateWith(createChatModel, oneAtATime)).rejects.toThrow("EEXIST");
    expect(partialIds()).toEqual(["one", "two"]);
    expect(printed("error")).toContain(partial());
  });

  it.each(["SIGINT", "SIGTERM"] as const)("stops and saves after %s", async (name) => {
    three();
    const exit = vi.spyOn(process, "exit").mockImplementation((() => {}) as never);
    const before = process.listenerCount(name);
    const { fetch, createChatModel } = duringSecondCall(() => {
      process.emit(name, name);
      process.emit(name, name); // pnpm and tsx can pass the same Ctrl-C on again.
    });
    const run = await evaluateWith(createChatModel, [
      ...["--models", `${HAIKU},baseline`, "--concurrency", "1"],
    ]);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(run.interpret.map((r) => [r.system, r.case_id])).toEqual([
      [HAIKU, "one"],
      [HAIKU, "two"],
    ]);
    expect(run.meta.stopped).toBe("error");
    expect(printed("error")).toContain(name === "SIGINT" ? "stopped by Ctrl-C" : "by SIGTERM");
    expect(existsSync(partial())).toBe(false);
    expect(process.listenerCount(name)).toBe(before);
    expect(exit).not.toHaveBeenCalled();
  });

  it("exits at once on a second Ctrl-C, naming the partial file", async () => {
    three();
    const exit = vi.spyOn(process, "exit").mockImplementation((() => {}) as never);
    let said = "";
    const { createChatModel } = duringSecondCall(async () => {
      process.emit("SIGINT", "SIGINT");
      await new Promise((done) => setTimeout(done, 600));
      expect(exit).not.toHaveBeenCalled();
      process.emit("SIGINT", "SIGINT");
      said = printed("error");
    });
    await evaluateWith(createChatModel, oneAtATime);
    expect(exit).toHaveBeenCalledExactlyOnceWith(130);
    expect(said).toContain(partial());
  });

  it("doesn't sit out a retry wait after Ctrl-C", async () => {
    const busy = { ...failure(429), headers: { "retry-after": "30" } };
    const { fetch, createChatModel } = scripted(busy);
    setTimeout(() => process.emit("SIGINT", "SIGINT"), 300);
    const run = await evaluateWith(createChatModel, oneAtATime);
    expect(run.interpret).toMatchObject([{ case_id: "one", failure: "service_error" }]);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("leaves Ctrl-C alone and writes no partial file without a model", async () => {
    const listen = vi.spyOn(process, "on");
    await evaluateWith(scripted(answer()).createChatModel, ["--models", "baseline,oracle"]);
    expect(listen.mock.calls.filter(([name]) => name === "SIGINT")).toEqual([]);
    expect(existsSync(partial())).toBe(false);
  });

  it("never overwrites earlier results", async () => {
    writeFileSync(out, "earlier");
    const { fetch, createChatModel } = scripted(answer());
    await expect(evaluateWith(createChatModel)).rejects.toThrow(/run\.json already exists/);
    expect(fetch).not.toHaveBeenCalled();
    expect(readFileSync(out, "utf8")).toBe("earlier");
  });

  it("never overwrites an earlier report", async () => {
    const report = out.replace(/\.json$/, ".md");
    writeFileSync(report, "earlier");
    const { fetch, createChatModel } = scripted(answer());
    await expect(evaluateWith(createChatModel)).rejects.toThrow(/run\.md already exists/);
    expect(fetch).not.toHaveBeenCalled();
    expect(readFileSync(report, "utf8")).toBe("earlier");
  });

  it.each<[string, () => void, RegExp]>([
    ["a directory", () => mkdirSync(out), /run\.json already exists/],
    ["an earlier partial file", () => writeFileSync(partial(), "{}"), /partial\.jsonl already/],
    ["a read-only folder", () => chmodSync(casesDir, 0o555), /Can't write to .*EACCES/],
  ])("refuses to start with %s as --out", async (_name, prepare, message) => {
    prepare();
    try {
      const { fetch, createChatModel } = scripted(answer());
      await expect(evaluateWith(createChatModel)).rejects.toThrow(message);
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      chmodSync(casesDir, 0o755);
    }
  });
});

describe("before any call", () => {
  it.each([undefined, "", "  "])("refuses a missing key (%j)", async (key) => {
    const { fetch, createChatModel } = scripted(answer());
    await expect(
      evaluateWith(createChatModel, ["--models", HAIKU], {
        env: { ANTHROPIC_API_KEY: key, FAIRCARE_DATA_DIR: dir },
      }),
    ).rejects.toThrow(/ANTHROPIC_API_KEY is missing[\s\S]*\.env\.evals/);
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(["sk-REPLACE-ME", "your-key-here", "Dummy", "a-placeholder-1"])(
    "refuses the placeholder %s without repeating it",
    (key) => {
      const check = () => checkModels([LUNA], { OPENAI_API_KEY: key });
      expect(check).toThrow(/OPENAI_API_KEY is still a placeholder/);
      expect(check).not.toThrow(key);
    },
  );

  it("needs a price and a provider:model name, but no key for Ollama", () => {
    expect(() => checkModels(["openai:gpt-unknown"], KEYS)).toThrow("no price");
    expect(() => checkModels(["claude-haiku-5-5"], KEYS)).toThrow("provider:model");
    expect(() => checkModels(["ollama:llama3.2"], {})).not.toThrow();
    expect(priceOf("ollama:llama3.2")).toEqual({ input: 0, output: 0 });
  });

  it("loads .env.evals without replacing what the shell set", () => {
    const file = join(casesDir, ".env.evals");
    writeFileSync(file, "EVALS_TEST_SET=file\nEVALS_TEST_UNSET=file\n");
    vi.stubEnv("EVALS_TEST_SET", "shell");
    vi.stubEnv("EVALS_TEST_UNSET", undefined);
    loadEvalEnv(file);
    expect([process.env.EVALS_TEST_SET, process.env.EVALS_TEST_UNSET]).toEqual(["shell", "file"]);
    expect(() => loadEvalEnv(join(casesDir, "none"))).not.toThrow();
  });

  it("explains data without catalog lists", async () => {
    const bare = await buildWorkedFixture(mkdtempSync(join(tmpdir(), "faircare-evals-bare-")));
    try {
      rmSync(join(bare, "snapshots", WORKED_SNAPSHOT_ID, CATALOG_LISTS_FILENAME));
      await expect(openContext({ FAIRCARE_DATA_DIR: bare })).rejects.toThrow(
        /Cannot run evals on FAIRCARE_DATA_DIR .*are missing.*pnpm catalog:lists/,
      );
    } finally {
      rmSync(bare, { recursive: true, force: true });
    }
    await expect(openContext({})).rejects.toThrow("Set FAIRCARE_DATA_DIR");
  });

  it("reports the file and line of a bad or repeated case", () => {
    writeCases(makeCase("one"), "{oops");
    expect(() => loadInterpretCases("dev", casesDir)).toThrow(
      "interpret.dev.jsonl:2: not valid JSON",
    );
    writeCases(makeCase("one"), { ...makeCase("two"), accept: ["47562"] });
    expect(() => loadInterpretCases("dev", casesDir)).toThrow(/interpret\.dev\.jsonl:2: .*accept/s);
    writeCases(makeCase("one"), makeCase("two"), makeCase("one"));
    expect(() => loadInterpretCases("dev", casesDir)).toThrow(
      'interpret.dev.jsonl:3: id "one" is already on line 1',
    );
  });

  it("rejects bad options", () => {
    expect(() => parseOptions([])).toThrow("--models");
    expect(() => parseOptions(["--models", "baseline", "--split", "train"])).toThrow("--split");
    expect(() => parseOptions(["--models", "baseline", "--repeats", "0"])).toThrow("--repeats");
    expect(() => parseOptions(["--models", "baseline", "--smoke"])).toThrow("provider:model");
  });
});

describe("smoke", () => {
  const smoke = (createChatModel: ChatModelFactory) =>
    runEvals(parseOptions(["--models", `baseline,${HAIKU}`, "--smoke"]) as Options, {
      env: { ...KEYS, FAIRCARE_DATA_DIR: dir },
      createChatModel,
      casesDir,
    });

  it("makes one call per model and prints what came back", async () => {
    const { fetch, createChatModel } = scripted(answer());
    await expect(smoke(createChatModel)).resolves.toBe(true);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(printed("log")).toMatch(/mode ai[\s\S]*synthetic anesthesia[\s\S]*900 in, 40 out/);
  });

  it("does not try again, and fails, after a service error", async () => {
    const { fetch, createChatModel } = scripted(failure(429));
    await expect(smoke(createChatModel)).resolves.toBe(false);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

describe("LangSmith", () => {
  it("is never contacted, whatever the shell has set", async () => {
    const network = vi.fn(async () => new Response("{}"));
    vi.spyOn(globalThis, "fetch").mockImplementation(network);
    // The runner blocks LangSmith's own fetch as a backstop. Catch attempts before that block.
    const key = Symbol.for("ls:fetch_implementation");
    const before = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, get: () => network, set() {} });
    for (const name of ["TRACING", "TRACING_V2"]) {
      vi.stubEnv(`LANGSMITH_${name}`, "true");
      vi.stubEnv(`LANGCHAIN_${name}`, "true");
    }
    vi.stubEnv("FAIRCARE_ENABLE_TRACING", "true");
    vi.stubEnv("LANGSMITH_API_KEY", "test-key");
    vi.stubEnv("LANGSMITH_ENDPOINT", "https://langsmith.invalid");
    try {
      const { fetch, createChatModel } = scripted(answer());
      await evaluateWith(createChatModel, ["--models", `baseline,oracle,${HAIKU}`]);
      expect(fetch).toHaveBeenCalledTimes(2);
      await new Promise((done) => setTimeout(done, 500)); // longer than LangSmith's upload delay
      expect(network).not.toHaveBeenCalled();
    } finally {
      if (before) Object.defineProperty(globalThis, key, before);
      else Reflect.deleteProperty(globalThis, key);
    }
  });
});
