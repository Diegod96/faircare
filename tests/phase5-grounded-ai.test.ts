// Phase 5: grounded AI. 100% offline: real ChatAnthropic / ChatOpenAI adapters over mocked fetch
// transports, the in-process Hono app over the synthetic worked fixture, and static React renders.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DuckDBInstance } from "@duckdb/node-api";
import { ChatAnthropic } from "@langchain/anthropic";
import { ChatOpenAI } from "@langchain/openai";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type ChatModelFactory,
  defaultChatModelFactory,
  type EnabledAiConfig,
  getAiStatus,
  isNonRetryableAiError,
  readAiConfig,
} from "../src/server/ai-config.js";
import { createApp, loadFinancialAidConfig } from "../src/server/app.js";
import { createDb } from "../src/server/db.js";
import { TRACING_VARS } from "../src/server/env-guard.js";
import { loadManifest } from "../src/server/manifest.js";
import { matchPayer } from "../src/server/query-interpret.js";
import { buildBriefClaims, hydrateClaimClosure } from "../src/shared/brief-claims.js";
import type {
  AiStatus,
  BriefResponse,
  CatalogResult,
  ComparisonResult,
  QueryInterpretResponse,
} from "../src/shared/schemas.js";
import {
  ApiError,
  briefQueryKey,
  type CompareParams,
  SNAPSHOT_UPDATED_MESSAGE,
} from "../src/web/api.js";
import { BriefAndScripts } from "../src/web/components/BriefAndScripts.js";
import { DiagnosticsDrawer } from "../src/web/components/DiagnosticsDrawer.js";
import {
  InterpretConfirmationPanel,
  SearchControls,
} from "../src/web/components/SearchControls.js";
import { deriveInitialParams } from "../src/web/format.js";
import { buildWorkedFixture, CPT_00100_QUERY } from "./fixtures/worked-comparison/build-fixture.js";
import { comparePath, loadCorpus } from "./parity/fixture.js";

const SNAP = "synthetic-worked-v1";
const ANTHROPIC_ENV = { FAIRCARE_AI_MODEL: "anthropic:claude-haiku-5-5" };
const OPENAI_ENV = { FAIRCARE_AI_MODEL: "openai:gpt-5-mini" };
const INTERNALS = /Fiber|AsyncResult|TaggedError|claim:/;
const noop = () => {};
type Payer = CatalogResult["payers"][number];

// ---------------------------------------------------------------------------------------------
// Mock transports: replies are shaped like each vendor's real API and served in order.
// ---------------------------------------------------------------------------------------------

type Reply = { status: number; body: unknown } | "hang";

function scriptedFetch(replies: Reply[]) {
  let i = 0;
  return vi.fn((_url: string | URL | Request, init?: RequestInit) => {
    const r = replies[Math.min(i++, replies.length - 1)] as Reply;
    if (r === "hang") {
      return new Promise<Response>((_, reject) =>
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason)),
      );
    }
    return Promise.resolve(
      new Response(JSON.stringify(r.body), {
        status: r.status,
        headers: { "content-type": "application/json" },
      }),
    );
  });
}

const errorReply = (status: number, message = `status ${status}`): Reply => ({
  status,
  body: { type: "error", error: { type: "api_error", message } },
});

const providers = [
  {
    name: "anthropic",
    env: ANTHROPIC_ENV,
    label: "Anthropic (claude-haiku-5-5)",
    host: "api.anthropic.com",
    make: (fetch: typeof globalThis.fetch) =>
      new ChatAnthropic({
        model: "claude-haiku-5-5",
        apiKey: "test-key",
        maxRetries: 0,
        clientOptions: { fetch },
      }),
    ok: (tool: string, output: unknown): Reply => ({
      status: 200,
      body: {
        id: "msg_test",
        type: "message",
        role: "assistant",
        model: "claude-haiku-5-5",
        content:
          typeof output === "string"
            ? [{ type: "text", text: output }]
            : [{ type: "tool_use", id: "toolu_test", name: tool, input: output }],
        stop_reason: typeof output === "string" ? "end_turn" : "tool_use",
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    }),
  },
  {
    name: "openai",
    env: OPENAI_ENV,
    label: "OpenAI (gpt-5-mini)",
    host: "api.openai.com",
    make: (fetch: typeof globalThis.fetch) =>
      new ChatOpenAI({
        model: "gpt-5-mini",
        apiKey: "test-key",
        maxRetries: 0,
        useResponsesApi: false,
        configuration: { fetch },
      }),
    ok: (_tool: string, output: unknown): Reply => ({
      status: 200,
      body: {
        id: "chatcmpl-test",
        object: "chat.completion",
        created: 0,
        model: "gpt-5-mini",
        choices: [
          {
            index: 0,
            message: {
              role: "assistant",
              content: typeof output === "string" ? output : JSON.stringify(output),
            },
            finish_reason: "stop",
          },
        ],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      },
    }),
  },
];
const [anthropic] = providers as [(typeof providers)[number], ...typeof providers];

/** Factory spy that hands back a real adapter wired to `fetch`. */
const factoryFor = (
  make: (f: typeof globalThis.fetch) => unknown,
  fetch: typeof globalThis.fetch,
) => vi.fn<ChatModelFactory>(() => make(fetch) as ReturnType<ChatModelFactory>);

// ---------------------------------------------------------------------------------------------
// In-process app over the worked fixture
// ---------------------------------------------------------------------------------------------

let dir: string;
let db: DuckDBInstance;
let baseline: BriefResponse;
let comparison: ComparisonResult;
let catalog: CatalogResult;

const makeApp = (ai: Parameters<typeof createApp>[0]["ai"]) =>
  createApp({
    db,
    snapshot: loadManifest(dir),
    financialAid: loadFinancialAidConfig(
      new URL("../config/financial-aid-verified.json", import.meta.url),
    ),
    ai,
  });

const post = (app: ReturnType<typeof createApp>, path: string, body: unknown) =>
  app.request(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

const briefBody = (insurance_mode: "insured" | "self_pay" = "insured", snapshot_id = SNAP) => ({
  snapshot_id,
  comparison_params: CPT_00100_QUERY,
  insurance_mode,
});

async function brief(ai: Parameters<typeof makeApp>[0], body = briefBody()) {
  const res = await post(makeApp(ai), "/api/brief", body);
  expect(res.status).toBe(200);
  return (await res.json()) as BriefResponse;
}

async function interpret(ai: Parameters<typeof makeApp>[0], query: string) {
  const res = await post(makeApp(ai), "/api/query/interpret", { query, snapshot_id: SNAP });
  expect(res.status).toBe(200);
  return (await res.json()) as QueryInterpretResponse;
}

const ids = (xs: readonly { id: string }[]) => xs.map((x) => x.id);

type CapturedWarning = { raw: string; payload: Record<string, unknown> };
let warnCalls: string[] = [];
let aiWarnings: CapturedWarning[] = [];
let warnSpy: ReturnType<typeof vi.spyOn> | undefined;

beforeEach(() => {
  warnCalls = [];
  aiWarnings = [];
  warnSpy = vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
    const raw = args.map((a) => (typeof a === "string" ? a : String(a))).join(" ");
    warnCalls.push(raw);
    if (args[0] === "[faircare:ai] fallback" && typeof args[1] === "string") {
      aiWarnings.push({ raw, payload: JSON.parse(args[1]) as Record<string, unknown> });
    }
  });
});
afterEach(() => {
  warnSpy?.mockRestore();
  warnSpy = undefined;
});

function singleWarning(): CapturedWarning {
  expect(warnCalls).toHaveLength(1);
  expect(aiWarnings).toHaveLength(1);
  const warning = aiWarnings[0];
  if (!warning) throw new Error("expected one AI fallback warning");
  return warning;
}

beforeAll(async () => {
  dir = await buildWorkedFixture(mkdtempSync(join(tmpdir(), "faircare-ai-")));
  db = await createDb();
  const app = makeApp({ env: {} });
  comparison = (await (
    await app.request(
      `/api/compare?${new URLSearchParams(
        Object.entries(CPT_00100_QUERY).filter(([, v]) => v !== null) as [string, string][],
      )}`,
    )
  ).json()) as ComparisonResult;
  catalog = (await (await app.request("/api/catalog")).json()) as CatalogResult;
  baseline = await brief({ env: {} });
});
afterAll(() => {
  vi.unstubAllEnvs();
  db?.closeSync();
  rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------------------------
// Config, status, and env guard
// ---------------------------------------------------------------------------------------------

describe("AI config", () => {
  it("is off when FAIRCARE_AI_MODEL is unset or blank, and parses provider:model specs", () => {
    expect(readAiConfig({}).enabled).toBe(false);
    expect(readAiConfig({ FAIRCARE_AI_MODEL: "  " })).toMatchObject({ enabled: false });
    expect(readAiConfig({ FAIRCARE_AI_MODEL: "ollama:llama3.2:3b" })).toMatchObject({
      provider: "ollama",
      model: "llama3.2:3b",
      modelSpec: "ollama:llama3.2:3b",
      is_local: true,
      disclosure:
        "FairCare sends your search or comparison labels to Ollama on the FairCare server (llama3.2:3b). Ollama may use cloud models. Do not enter personal medical details.",
    });
    expect(readAiConfig({ FAIRCARE_AI_MODEL: "claude-haiku-5-5" })).toMatchObject({
      provider: "anthropic",
      modelSpec: "anthropic:claude-haiku-5-5",
      is_local: false,
    });
    expect(readAiConfig({ FAIRCARE_AI_MODEL: "o4-mini" }).provider).toBe("openai");
    expect(readAiConfig({ FAIRCARE_AI_MODEL: "gemini-2.5-flash" }).modelSpec).toBe(
      "google-genai:gemini-2.5-flash",
    );
    expect(readAiConfig({ FAIRCARE_AI_MODEL: "mystery-model" })).toMatchObject({
      provider: "custom",
      modelSpec: "mystery-model",
    });
    expect(readAiConfig(OPENAI_ENV).disclosure).toBe(
      "AI assistance sends your search or comparison labels to OpenAI (gpt-5-mini). Do not enter personal medical details.",
    );
    expect(readAiConfig({ FAIRCARE_AI_TIMEOUT_MS: "2500" }).timeoutMs).toBe(2500);
    expect(readAiConfig({ FAIRCARE_AI_TIMEOUT_MS: "-1" }).timeoutMs).toBe(10_000);
  });

  it("omits temperature by default and forwards it to initChatModel only when configured", async () => {
    expect(readAiConfig(OPENAI_ENV).temperature).toBeUndefined();
    expect(
      readAiConfig({ ...OPENAI_ENV, FAIRCARE_AI_TEMPERATURE: "" }).temperature,
    ).toBeUndefined();
    expect(readAiConfig({ ...OPENAI_ENV, FAIRCARE_AI_TEMPERATURE: "abc" }).temperature).toBe(
      undefined,
    );
    const defaults = (m: unknown) =>
      (m as { _defaultConfig: Record<string, unknown> })._defaultConfig;
    const plain = defaults(
      await defaultChatModelFactory(readAiConfig(OPENAI_ENV) as EnabledAiConfig),
    );
    expect(plain).toMatchObject({ model: "gpt-5-mini", modelProvider: "openai", maxRetries: 0 });
    expect(plain).not.toHaveProperty("temperature");
    const warm = defaults(
      await defaultChatModelFactory(
        readAiConfig({ ...OPENAI_ENV, FAIRCARE_AI_TEMPERATURE: "0.2" }) as EnabledAiConfig,
      ),
    );
    expect(warm).toMatchObject({ temperature: 0.2, maxRetries: 0 });
  });

  it("public status never carries keys or raw env", () => {
    const status = getAiStatus({ ...ANTHROPIC_ENV, ANTHROPIC_API_KEY: "sk-ant-secret-123" });
    expect(Object.keys(status).sort()).toEqual([
      "disclosure",
      "enabled",
      "is_local",
      "model",
      "provider",
    ]);
    expect(JSON.stringify(status)).not.toContain("secret");
  });

  it("classifies retryable vs non-retryable errors", () => {
    const err = (message: string, extra: Record<string, unknown> = {}) =>
      Object.assign(new Error(message), extra);
    for (const e of [
      err("Cannot find package '@langchain/ollama'", { code: "ERR_MODULE_NOT_FOUND" }),
      err("Unable to import @langchain/google-genai. Please install with `pnpm install`"),
      err("Anthropic API key not found"),
      err("invalid x-api-key", { status: 401 }),
      err("forbidden", { status: 403 }),
      err("model not found", { status: 404 }),
      err("Unsupported value: 'temperature'", { status: 400 }),
      err("Invalid model 'claude-nope'", { status: 400 }),
    ]) {
      expect(isNonRetryableAiError(e), e.message).toBe(true);
    }
    for (const e of [
      Object.assign(new Error("signal timed out"), { name: "TimeoutError" }),
      Object.assign(new Error("aborted"), { name: "AbortError" }),
      Object.assign(new Error("Invalid option: expected 401 or Unauthorized"), {
        name: "$ZodError",
      }),
      err("rate limited", { status: 429 }),
      err("overloaded", { status: 529 }),
      err("upstream", { status: 500 }),
      err("Failed to parse. Text: oops"),
    ]) {
      expect(isNonRetryableAiError(e), e.message).toBe(false);
    }
  });

  it("matchPayer breaks ties across multi-word lines of business", () => {
    const payers = [
      { payer_canonical: "aetna", line_of_business: "commercial", mrf_count: 5 },
      { payer_canonical: "aetna", line_of_business: "medicare_advantage", mrf_count: 4 },
    ];
    expect(matchPayer("Aetna Medicare Advantage", payers)).toEqual(payers[1]);
    expect(matchPayer("Aetna Commercial", payers)).toEqual(payers[0]);
    expect(matchPayer("Aetna", payers)).toEqual(payers[0]);
  });

  it("matchPayer breaks ties by a whole name only, and suggests no one of equal payers", () => {
    const [a, b, blue, bluer] = [
      ...["synthetic_payer_a", "synthetic_payer_b"],
      ...["blue_cross", "blue_shield_of_x"],
    ].map((payer_canonical, i) => ({
      payer_canonical,
      line_of_business: "commercial",
      mrf_count: 9 - i,
    })) as [Payer, Payer, Payer, Payer];
    const medicareB = { ...b, line_of_business: "medicare" };
    expect(matchPayer("tie service with synthetic payer", [a, b])).toBeNull();
    expect(matchPayer("a tie service with synthetic payer", [a, b])).toBeNull();
    expect(matchPayer("a tie service with synthetic payer b", [a, b])).toEqual(b);
    expect(matchPayer("tie service synthetic payer b", [a, b])).toEqual(b);
    expect(matchPayer("Synthetic Payer-A, please", [b, a])).toEqual(a);
    expect(matchPayer("synthetic payer b or synthetic payer a", [a, b])).toBeNull();
    expect(matchPayer("synthetic payer", [a, medicareB, b])).toBeNull();
    // A better match later settles an earlier tie.
    expect(matchPayer("synthetic payer medicare", [a, b, medicareB])).toEqual(medicareB);
    expect(matchPayer("blue cross of x", [bluer, blue])).toEqual(blue);
  });

  it("forces all four tracing vars to 'false' when server AI modules load", async () => {
    vi.stubEnv("FAIRCARE_ENABLE_TRACING", "");
    for (const v of TRACING_VARS) vi.stubEnv(v, "true");
    vi.resetModules();
    await import("../src/server/brief-graph.js");
    await import("../src/server/query-interpret.js");
    for (const v of TRACING_VARS) expect(process.env[v]).toBe("false");
    vi.unstubAllEnvs();
  });
});

// ---------------------------------------------------------------------------------------------
// AI off: zero LLM calls everywhere
// ---------------------------------------------------------------------------------------------

describe("FAIRCARE_AI_MODEL unset", () => {
  it("makes zero LLM calls for /api/health, /api/query/interpret, and /api/brief", async () => {
    const createChatModel = vi.fn<ChatModelFactory>();
    const ai = { env: {}, createChatModel };
    const health = await (await makeApp(ai).request("/api/health")).json();
    expect(health).toEqual({
      ok: true,
      snapshot_id: SNAP,
      is_synthetic_demo: true,
      ai: { enabled: false, provider: null, model: null, is_local: false, disclosure: null },
    });

    const local = await interpret(ai, "anesthesia");
    expect(local).toMatchObject({
      mode: "disabled_local",
      requires_confirmation: true,
      interpreted_terms: null,
      fallback_reason: null,
      disclosure: null,
    });
    expect(local.candidates.procedures[0]).toMatchObject({ billing_code: "00100" });
    const hints = await interpret(ai, "inpatient stay, paying cash");
    expect(hints.candidates).toMatchObject({
      setting: "inpatient",
      amount_basis: "discounted_cash",
    });

    for (const mode of ["insured", "self_pay"] as const) {
      const b = await brief(ai, briefBody(mode));
      expect(b).toMatchObject({ mode: "deterministic_baseline", attempts: 0, disclosure: null });
      expect(b.script_prompts.every((p) => p.insurance_mode === mode)).toBe(true);
    }
    expect(createChatModel).not.toHaveBeenCalled();
  });

  it("baseline brief is exactly the server-computed deterministic claims", () => {
    expect(baseline.claims.map((c) => c.text)).toEqual(
      buildBriefClaims(comparison, CPT_00100_QUERY).map((c) => c.text),
    );
    expect(ids(baseline.claims)).toContain("claim:price_low");
    expect(ids(baseline.claims)).toContain("claim:price_high");
  });

  it("rejects invalid JSON and mismatched snapshot ids with 400", async () => {
    const app = makeApp({ env: {} });
    expect((await post(app, "/api/brief", "{nope")).status).toBe(400);
    expect((await post(app, "/api/query/interpret", "{nope")).status).toBe(400);
    const mismatched = {
      ...briefBody(),
      comparison_params: { ...CPT_00100_QUERY, snapshot_id: "other" },
    };
    expect((await post(app, "/api/brief", mismatched)).status).toBe(400);
  });
});

// ---------------------------------------------------------------------------------------------
// POST /api/query/interpret
// ---------------------------------------------------------------------------------------------

const TERMS = {
  procedure_query: "anesthesia",
  billing_code: "00100",
  payer_hint: "Synthetic Payer A",
  setting: "outpatient",
  self_pay: false,
};

describe.each(providers)("POST /api/query/interpret via $name", (p) => {
  it("returns grounded DuckDB candidates that still require confirmation", async () => {
    const fetch = scriptedFetch([p.ok("query_terms", TERMS)]);
    const out = await interpret(
      { env: p.env, createChatModel: factoryFor(p.make, fetch) },
      "how much is anesthesia 00100 with synthetic payer a",
    );
    expect(fetch).toHaveBeenCalledOnce();
    expect(new URL(String(fetch.mock.calls[0]?.[0])).hostname).toBe(p.host);
    expect(out).toMatchObject({
      mode: "ai",
      requires_confirmation: true,
      fallback_reason: null,
      interpreted_terms: TERMS,
      candidates: {
        payer: { payer_canonical: "synthetic_payer_a", line_of_business: "commercial" },
        setting: "outpatient",
        amount_basis: "negotiated_dollar",
      },
    });
    expect(out.disclosure).toContain(p.label);
    expect(out.candidates.procedures[0]).toMatchObject({ code_type: "CPT", billing_code: "00100" });
  });

  it.each([
    ["timeout", "hang" as const],
    ["HTTP 500", errorReply(500)],
    ["malformed output", null],
  ])("falls back to a raw-term DuckDB lookup after one attempt (%s)", async (_label, reply) => {
    const fetch = scriptedFetch([reply ?? p.ok("query_terms", "{ procedure_query: [oops")]);
    const out = await interpret(
      { env: p.env, createChatModel: factoryFor(p.make, fetch), timeoutMs: 50 },
      "anesthesia",
    );
    expect(fetch).toHaveBeenCalledOnce();
    expect(out).toMatchObject({
      mode: "fallback_local",
      requires_confirmation: true,
      interpreted_terms: null,
    });
    expect(out.fallback_reason).toMatch(/^The AI helper .+ searched your words directly\.$/);
    expect(out.candidates.procedures[0]).toMatchObject({ billing_code: "00100" });
  });
});

describe("POST /api/query/interpret snapshot guard", () => {
  it("answers 409 for a stale snapshot_id without calling the model", async () => {
    const createChatModel = vi.fn<ChatModelFactory>();
    const res = await post(
      makeApp({ env: ANTHROPIC_ENV, createChatModel }),
      "/api/query/interpret",
      {
        query: "anesthesia",
        snapshot_id: "old-snapshot",
      },
    );
    expect(res.status).toBe(409);
    expect(createChatModel).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------------------------
// POST /api/brief (BriefGraph)
// ---------------------------------------------------------------------------------------------

const SELECTION = {
  claim_ids: ["claim:price_low", "claim:hospital:990004"],
  script_prompt_ids: ["script:insured:network_status"],
};

describe.each(providers)("POST /api/brief via $name", (p) => {
  it("selects IDs only; every text is server-computed and mandatory claims are restored", async () => {
    const fetch = scriptedFetch([p.ok("brief_selection", SELECTION)]);
    const out = await brief({ env: p.env, createChatModel: factoryFor(p.make, fetch) });
    expect(fetch).toHaveBeenCalledOnce();
    expect(out).toMatchObject({ mode: "ai", attempts: 1, insurance_mode: "insured" });
    expect(out.disclosure).toContain(p.label);
    const known = new Set(baseline.claims.map((c) => c.text));
    expect(out.claims.every((c) => known.has(c.text))).toBe(true);
    expect(ids(out.claims)).toEqual(ids(hydrateClaimClosure(baseline.claims, SELECTION.claim_ids)));
    expect(ids(out.script_prompts)).toEqual(["script:insured:network_status"]);
  });
});

describe("BriefGraph selection, retry, and fallback", () => {
  const run = async (replies: Reply[], body = briefBody()) => {
    const fetch = scriptedFetch(replies);
    const out = await brief(
      { env: ANTHROPIC_ENV, createChatModel: factoryFor(anthropic.make, fetch), timeoutMs: 50 },
      body,
    );
    return { out, fetch };
  };

  it("one-sided selection is hydrated back to a balanced brief in canonical order", async () => {
    const { out } = await run([
      anthropic.ok("brief_selection", { claim_ids: ["claim:price_low"], script_prompt_ids: [] }),
    ]);
    const got = ids(out.claims);
    for (const id of ["claim:price_low", "claim:price_high", "claim:caveat:facility_scope"]) {
      expect(got).toContain(id);
    }
    expect(got.some((id) => id.startsWith("claim:quality_"))).toBe(true);
    expect(got).toContain("claim:caveat:synthetic_demo");
    expect(got).toEqual(ids(baseline.claims).filter((id) => got.includes(id)));
    // No prompts selected -> every approved prompt.
    expect(ids(out.script_prompts)).toEqual(ids(baseline.script_prompts));
  });

  it("self-pay always keeps the Good Faith Estimate prompt", async () => {
    const { out } = await run(
      [
        anthropic.ok("brief_selection", {
          claim_ids: ["claim:price_low"],
          script_prompt_ids: ["script:self_pay:self_pay_discounts"],
        }),
      ],
      briefBody("self_pay"),
    );
    expect(ids(out.script_prompts)).toEqual([
      "script:self_pay:good_faith_estimate",
      "script:self_pay:self_pay_discounts",
    ]);
  });

  it.each([
    [
      "an unknown ID",
      anthropic.ok("brief_selection", { claim_ids: ["claim:invented"], script_prompt_ids: [] }),
    ],
    ["malformed output", anthropic.ok("brief_selection", "{ claim_ids: [oops")],
    ["HTTP 429", errorReply(429)],
    ["a timeout", "hang" as const],
  ])("retries once after %s and succeeds on attempt 2", async (_label, first) => {
    const { out, fetch } = await run([first, anthropic.ok("brief_selection", SELECTION)]);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(out).toMatchObject({ mode: "ai", attempts: 2 });
    expect(ids(out.script_prompts)).toEqual(["script:insured:network_status"]);
  });

  it("stops at 2 attempts on persistent retryable failure and returns the full brief", async () => {
    const { out, fetch } = await run([errorReply(500)]);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(out).toMatchObject({ mode: "deterministic_fallback", attempts: 2 });
    expect(ids(out.claims)).toEqual(ids(baseline.claims));
    expect(ids(out.script_prompts)).toEqual(ids(baseline.script_prompts));
  });

  it("a 401 falls back on attempt 1 without retrying", async () => {
    const { out, fetch } = await run([errorReply(401)]);
    expect(fetch).toHaveBeenCalledOnce();
    expect(out).toMatchObject({ mode: "deterministic_fallback", attempts: 1 });
    expect(ids(out.claims)).toEqual(ids(baseline.claims));
  });

  it.each([
    [
      "a missing provider package",
      Object.assign(new Error("Cannot find package '@langchain/ollama'"), {
        code: "ERR_MODULE_NOT_FOUND",
      }),
    ],
    ["a missing API key", new Error("Anthropic API key not found")],
  ])("%s falls back on attempt 1 with the factory called once", async (_label, error) => {
    const createChatModel = vi.fn<ChatModelFactory>(() => {
      throw error;
    });
    const out = await brief({ env: ANTHROPIC_ENV, createChatModel });
    expect(createChatModel).toHaveBeenCalledOnce();
    expect(out).toMatchObject({ mode: "deterministic_fallback", attempts: 1 });
  });

  it("answers 409 for a stale snapshot_id with zero model calls", async () => {
    const createChatModel = vi.fn<ChatModelFactory>();
    const res = await post(
      makeApp({ env: ANTHROPIC_ENV, createChatModel }),
      "/api/brief",
      briefBody("insured", "old-snapshot"),
    );
    expect(res.status).toBe(409);
    expect(createChatModel).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------------------------
// Redacted AI fallback logging
// ---------------------------------------------------------------------------------------------

describe("redacted AI fallback logging", () => {
  it("query interpret emits exactly one redacted warning on HTTP 500 fallback", async () => {
    const fetch = scriptedFetch([errorReply(500)]);
    const out = await interpret(
      { env: ANTHROPIC_ENV, createChatModel: factoryFor(anthropic.make, fetch) },
      "anesthesia",
    );
    expect(out.mode).toBe("fallback_local");
    const { payload, raw } = singleWarning();
    expect(payload).toMatchObject({
      route: "/api/query/interpret",
      provider: "anthropic",
      model: "claude-haiku-5-5",
      status: 500,
    });
    expect(typeof payload.error_name).toBe("string");
    expect(payload.error_name).not.toBe("");
    expect(raw.startsWith("[faircare:ai] fallback ")).toBe(true);
    expect(raw).not.toContain("api_error");
  });

  it("query interpret emits exactly one redacted warning on timeout fallback", async () => {
    const fetch = scriptedFetch(["hang"]);
    const out = await interpret(
      { env: ANTHROPIC_ENV, createChatModel: factoryFor(anthropic.make, fetch), timeoutMs: 50 },
      "anesthesia",
    );
    expect(out.mode).toBe("fallback_local");
    const { payload, raw } = singleWarning();
    expect(payload).toMatchObject({
      route: "/api/query/interpret",
      provider: "anthropic",
      model: "claude-haiku-5-5",
    });
    expect(payload.error_name).toMatch(/TimeoutError|AbortError/);
    expect("status" in payload).toBe(false);
    expect(raw.toLowerCase()).not.toContain("aborted");
  });

  it("query interpret never logs API keys, error messages, or patient query text", async () => {
    const createChatModel = vi.fn<ChatModelFactory>(() => {
      throw Object.assign(new Error("bad key sk-ant-secret-999 for patient-secret-knee-query"), {
        name: "AuthenticationError",
        status: 401,
      });
    });
    const out = await interpret(
      { env: ANTHROPIC_ENV, createChatModel },
      "patient-secret-knee-query",
    );
    expect(out.mode).toBe("fallback_local");
    const { payload, raw } = singleWarning();
    expect(payload).toEqual({
      route: "/api/query/interpret",
      provider: "anthropic",
      model: "claude-haiku-5-5",
      error_name: "AuthenticationError",
      status: 401,
    });
    expect(raw).not.toContain("sk-ant-secret-999");
    expect(raw).not.toContain("patient-secret-knee-query");
    expect(raw).not.toContain("bad key");
  });

  it("brief emits exactly one redacted warning for persistent HTTP 500 fallback", async () => {
    const fetch = scriptedFetch([errorReply(500, "upstream failed sk-ant-secret-999")]);
    const out = await brief({
      env: ANTHROPIC_ENV,
      createChatModel: factoryFor(anthropic.make, fetch),
      timeoutMs: 50,
    });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(out).toMatchObject({ mode: "deterministic_fallback", attempts: 2 });
    const { payload, raw } = singleWarning();
    expect(payload).toMatchObject({
      route: "/api/brief",
      provider: "anthropic",
      model: "claude-haiku-5-5",
      attempt: 2,
      retryable: true,
      status: 500,
    });
    expect(typeof payload.error_name).toBe("string");
    expect(payload.error_name).not.toBe("");
    expect(raw).not.toContain("sk-ant-secret-999");
    expect(raw).not.toContain("upstream failed");
  });

  it("brief emits exactly one redacted warning for a non-retryable 401 on attempt 1", async () => {
    const fetch = scriptedFetch([errorReply(401, "invalid x-api-key sk-ant-secret-999")]);
    const out = await brief({
      env: ANTHROPIC_ENV,
      createChatModel: factoryFor(anthropic.make, fetch),
    });
    expect(fetch).toHaveBeenCalledOnce();
    expect(out).toMatchObject({ mode: "deterministic_fallback", attempts: 1 });
    const { payload, raw } = singleWarning();
    expect(payload).toMatchObject({
      route: "/api/brief",
      provider: "anthropic",
      model: "claude-haiku-5-5",
      attempt: 1,
      retryable: false,
      status: 401,
    });
    expect(typeof payload.error_name).toBe("string");
    expect(raw).not.toContain("sk-ant-secret-999");
    expect(raw).not.toContain("x-api-key");
  });

  it("brief emits exactly one redacted warning for a missing provider package", async () => {
    const createChatModel = vi.fn<ChatModelFactory>(() => {
      throw Object.assign(new Error("Cannot find package '@langchain/ollama' sk-ant-secret-999"), {
        code: "ERR_MODULE_NOT_FOUND",
      });
    });
    const out = await brief({ env: ANTHROPIC_ENV, createChatModel });
    expect(out).toMatchObject({ mode: "deterministic_fallback", attempts: 1 });
    const { payload, raw } = singleWarning();
    expect(payload).toEqual({
      route: "/api/brief",
      provider: "anthropic",
      model: "claude-haiku-5-5",
      attempt: 1,
      retryable: false,
      error_name: "Error",
      code: "ERR_MODULE_NOT_FOUND",
    });
    expect(raw).not.toContain("sk-ant-secret-999");
    expect(raw).not.toContain("Cannot find package");
  });

  it("brief emits exactly one redacted warning when selection is invalid on both attempts", async () => {
    const createChatModel = vi.fn<ChatModelFactory>(
      () =>
        ({
          withStructuredOutput: () => ({
            invoke: async () => ({ claim_ids: ["claim:invented"], script_prompt_ids: [] }),
          }),
        }) as unknown as Awaited<ReturnType<ChatModelFactory>>,
    );
    const out = await brief({ env: ANTHROPIC_ENV, createChatModel });
    expect(createChatModel).toHaveBeenCalledTimes(2);
    expect(out).toMatchObject({ mode: "deterministic_fallback", attempts: 2 });
    const { payload, raw } = singleWarning();
    expect(payload).toEqual({
      route: "/api/brief",
      provider: "anthropic",
      model: "claude-haiku-5-5",
      attempt: 2,
      retryable: true,
      reason: "invalid_selection",
    });
    expect(raw).not.toContain("claim:invented");
  });

  it("query interpret emits exactly one redacted warning on the zero-key shortcut", async () => {
    const out = await interpret({ env: ANTHROPIC_ENV }, "patient-secret-knee-query");
    expect(out).toMatchObject({
      mode: "fallback_local",
      interpreted_terms: null,
      fallback_reason: "The AI helper wasn't available, so we searched your words directly.",
    });
    const { payload, raw } = singleWarning();
    expect(payload).toEqual({
      route: "/api/query/interpret",
      provider: "anthropic",
      model: "claude-haiku-5-5",
      reason: "missing_api_key",
    });
    expect(raw).not.toContain("ANTHROPIC_API_KEY");
    expect(raw).not.toContain("patient-secret-knee-query");
  });

  it("sanitizes unexpected error.name values to UnknownError", async () => {
    const createChatModel = vi.fn<ChatModelFactory>(() => {
      throw Object.assign(new Error("boom"), { name: "Error sk-ant-secret-999" });
    });
    const out = await interpret({ env: ANTHROPIC_ENV, createChatModel }, "anesthesia");
    expect(out.mode).toBe("fallback_local");
    const { payload, raw } = singleWarning();
    expect(payload).toEqual({
      route: "/api/query/interpret",
      provider: "anthropic",
      model: "claude-haiku-5-5",
      error_name: "UnknownError",
    });
    expect(raw).not.toContain("sk-ant-secret-999");
  });

  it("brief emits exactly one redacted warning on the zero-key shortcut", async () => {
    const out = await brief({ env: ANTHROPIC_ENV });
    expect(out).toMatchObject({ mode: "deterministic_fallback", attempts: 0 });
    const { payload, raw } = singleWarning();
    expect(payload).toEqual({
      route: "/api/brief",
      provider: "anthropic",
      model: "claude-haiku-5-5",
      reason: "missing_api_key",
    });
    expect(raw).not.toContain("ANTHROPIC_API_KEY");
    expect(raw).not.toContain("secret");
  });

  it("emits zero warnings when AI is off", async () => {
    const ai = { env: {} };
    expect((await interpret(ai, "anesthesia")).mode).toBe("disabled_local");
    expect((await brief(ai)).mode).toBe("deterministic_baseline");
    expect(warnCalls).toEqual([]);
  });

  it("emits zero warnings on successful AI calls, including retry-then-succeed on attempt 2", async () => {
    const queryFetch = scriptedFetch([anthropic.ok("query_terms", TERMS)]);
    const queryOut = await interpret(
      { env: ANTHROPIC_ENV, createChatModel: factoryFor(anthropic.make, queryFetch) },
      "how much is anesthesia 00100",
    );
    expect(queryOut.mode).toBe("ai");
    expect(warnCalls).toEqual([]);

    const briefFetch = scriptedFetch([
      errorReply(429, "slow down sk-ant-secret-999"),
      anthropic.ok("brief_selection", SELECTION),
    ]);
    const briefOut = await brief({
      env: ANTHROPIC_ENV,
      createChatModel: factoryFor(anthropic.make, briefFetch),
    });
    expect(briefFetch).toHaveBeenCalledTimes(2);
    expect(briefOut).toMatchObject({ mode: "ai", attempts: 2 });
    expect(warnCalls).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------
// Consumer UI
// ---------------------------------------------------------------------------------------------

const QUERY = CPT_00100_QUERY as CompareParams;
const SELF_PAY_QUERY: CompareParams = {
  ...QUERY,
  payer_canonical: "self_pay",
  line_of_business: "self_pay",
  amount_basis: "discounted_cash",
  methodology: null,
};

const render = (el: ReactElement, client = new QueryClient()) =>
  renderToStaticMarkup(createElement(QueryClientProvider, { client }, el));
const text = (markup: string) =>
  markup
    .replace(/<[^>]*>/g, " ")
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ");

describe("plain-language helper disclosure", () => {
  const controls = (ai: AiStatus) => {
    const params = deriveInitialParams(catalog) as CompareParams;
    return text(
      render(
        createElement(SearchControls, {
          search: "",
          onSearch: noop,
          cms70Only: false,
          onCms70Only: noop,
          procedures: catalog.procedures,
          searching: false,
          catalog,
          selectedProc: catalog.procedures[0],
          onSelectProc: noop,
          params,
          onChange: noop,
          ai,
          onApplyInterpreted: noop,
        }),
      ),
    );
  };

  it("describes hosted and local endpoints and shows when AI is off", () => {
    const remote = controls(getAiStatus(ANTHROPIC_ENV));
    expect(remote).toContain("Describe what you need");
    expect(remote).toContain(
      "AI assistance sends your search or comparison labels to Anthropic (claude-haiku-5-5)",
    );
    const local = controls(getAiStatus({ FAIRCARE_AI_MODEL: "ollama:llama3.2" }));
    expect(local).toContain("to Ollama on the FairCare server (llama3.2)");
    expect(local).toContain("Ollama may use cloud models");
    const off = controls(getAiStatus({}));
    expect(off).toContain("AI assistance is off");
    expect(off).not.toMatch(/sends your search|Ollama/);
  });
});

describe("InterpretConfirmationPanel", () => {
  it("lists candidates and only applies after an explicit click", async () => {
    const fetch = scriptedFetch([anthropic.ok("query_terms", TERMS)]);
    const result = await interpret(
      { env: ANTHROPIC_ENV, createChatModel: factoryFor(anthropic.make, fetch) },
      "anesthesia with synthetic payer a",
    );
    const twoProcs = {
      ...result,
      candidates: { ...result.candidates, procedures: catalog.procedures.slice(0, 2) },
    };
    const onApply = vi.fn();
    const out = render(
      createElement(InterpretConfirmationPanel, {
        result: twoProcs,
        catalog,
        params: deriveInitialParams(catalog) as CompareParams,
        selectedProc: catalog.procedures[0],
        onApply,
        onDismiss: noop,
      }),
    );
    const t = text(out);
    expect(t).toContain("Check these suggested filters");
    expect(t).toContain("Choose the closest match");
    expect(out).toContain("<select");
    for (const p of twoProcs.candidates.procedures) expect(t).toContain(p.billing_code);
    expect(t).toContain("Apply these filters");
    expect(t).toContain("Dismiss");
    expect(t).toContain("Anthropic (claude-haiku-5-5)");
    expect(out).not.toMatch(INTERNALS);
    expect(out).not.toContain(SNAP);
    expect(onApply).not.toHaveBeenCalled();

    const fallback = text(
      render(
        createElement(InterpretConfirmationPanel, {
          result: {
            ...result,
            mode: "fallback_local",
            fallback_reason: "The AI helper took too long, so we searched your words directly.",
          },
          catalog,
          params: deriveInitialParams(catalog) as CompareParams,
          selectedProc: catalog.procedures[0],
          onApply,
          onDismiss: noop,
        }),
      ),
    );
    expect(fallback).toContain("took too long");
  });
});

describe("BriefAndScripts with POST /api/brief", () => {
  const view = (query: CompareParams, client: QueryClient) =>
    render(
      createElement(BriefAndScripts, { comparison, query, aiOn: true, onRefreshSnapshot: noop }),
      client,
    );

  // With AI off the page never asks for the brief, so its own text has to be the same.
  const recorded = loadCorpus().responses;
  const briefs = recorded.filter((r) => r.path === "/api/brief" && r.response.status === 200);
  it("has every kind of recorded brief to compare with", () => expect(briefs).toHaveLength(5));
  it.each(briefs)("shows the same text without asking as with the recorded $name", (r) => {
    const { comparison_params: query, insurance_mode } = JSON.parse(r.body ?? "");
    const compared = recorded.find((c) => c.path === comparePath(query))?.response;
    expect(compared?.status).toBe(200);
    const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
    const show = (aiOn: boolean) =>
      render(
        createElement(BriefAndScripts, {
          comparison: compared?.body as ComparisonResult,
          query,
          aiOn,
          insuranceMode: insurance_mode,
        }),
        client,
      );
    const own = show(false);
    const server = r.response.body as BriefResponse;
    const key = briefQueryKey(query, server.snapshot_id, insurance_mode);
    client.setQueryData(key, { data: server, elapsedMs: 1 });
    expect(own).toBe(show(true));
    // Proof that the second one came from the server: a changed brief shows.
    const script_prompts = server.script_prompts.map((p) => ({ ...p, question: "Changed?" }));
    client.setQueryData(key, { data: { ...server, script_prompts }, elapsedMs: 1 });
    expect(show(true)).toContain("Changed?");
    expect(show(false)).toBe(own);
  });

  it("says in the technical details when no brief was asked for", () => {
    const drawer = (ai: AiStatus | null | undefined) =>
      text(
        render(
          createElement(DiagnosticsDrawer, {
            comparison,
            catalogSnapshotId: SNAP,
            timings: { catalogMs: 10, compareMs: 20 },
            ai,
          }),
        ),
      );
    const off = drawer(getAiStatus({}));
    expect(off).toContain("ai off");
    expect(off).toContain("brief_mode not requested, computed in the page");
    // The health check hasn't answered, or it failed.
    for (const ai of [undefined, null]) {
      expect(drawer(ai)).toContain("ai unknown");
      expect(drawer(ai)).toContain("brief_mode not requested, computed in the page");
    }
    const on = drawer(getAiStatus({ FAIRCARE_AI_MODEL: "ollama:llama3.2" }));
    expect(on).not.toContain("not requested");
  });

  it("renders the server brief with its disclosure and no internals", async () => {
    const fetch = scriptedFetch([anthropic.ok("brief_selection", SELECTION)]);
    const server = await brief({
      env: ANTHROPIC_ENV,
      createChatModel: factoryFor(anthropic.make, fetch),
    });
    const client = new QueryClient();
    client.setQueryData(briefQueryKey(QUERY, SNAP, "insured"), { data: server, elapsedMs: 1 });
    const out = view(QUERY, client);
    const t = text(out);
    expect(t).toContain("In-network status");
    expect(t).not.toContain("Prior authorization"); // the model narrowed the approved scripts
    expect(t).toContain("Anthropic (claude-haiku-5-5)");
    expect(t).toContain("Lowest median");
    expect(t).toContain("Highest median");
    expect(out).not.toMatch(INTERNALS);
    expect(out).not.toContain(SNAP);
  });

  it("shows self-pay scripts for a self-pay brief", async () => {
    const server = await brief({ env: {} }, briefBody("self_pay"));
    const client = new QueryClient();
    client.setQueryData(briefQueryKey(SELF_PAY_QUERY, SNAP, "self_pay"), {
      data: server,
      elapsedMs: 1,
    });
    const t = text(view(SELF_PAY_QUERY, client));
    expect(t).toContain("Good Faith Estimate");
    expect(t).not.toContain("In-network status");
  });

  it.each([
    [409, "Refresh"],
    [500, "Retry"],
  ])("HTTP %i shows an isolated %s while the baseline brief stays visible", (status, action) => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, retryOnMount: false } },
    });
    const query = client
      .getQueryCache()
      .build(client, { queryKey: briefQueryKey(QUERY, SNAP, "insured") });
    query.setState({
      ...query.state,
      status: "error",
      error: new ApiError(status, status === 409 ? SNAPSHOT_UPDATED_MESSAGE : "Server problem."),
      errorUpdatedAt: 1,
    });
    const out = view(QUERY, client);
    const t = text(out);
    expect(out).toContain('role="alert"');
    expect(t).toContain(action);
    if (status === 409) expect(t).toContain(SNAPSHOT_UPDATED_MESSAGE);
    expect(t).toContain("Lowest median");
    expect(t).toContain("Questions to ask when you call");
    expect(out).not.toMatch(INTERNALS);
  });

  it("supports controlled insuranceMode and displays synced coverage_mode in DiagnosticsDrawer", async () => {
    const server = await brief({ env: {} }, briefBody("self_pay"));
    const client = new QueryClient();
    client.setQueryData(briefQueryKey(QUERY, SNAP, "self_pay"), {
      data: server,
      elapsedMs: 1,
    });
    const out = render(
      createElement(BriefAndScripts, {
        comparison,
        query: QUERY,
        aiOn: true,
        insuranceMode: "self_pay",
        onInsuranceModeChange: noop,
        onRefreshSnapshot: noop,
      }),
      client,
    );
    const t = text(out);
    expect(t).toContain("Good Faith Estimate");
    expect(t).not.toContain("In-network status");
    expect(out).toMatch(/aria-pressed="true"[^>]*>Self-Pay \/ Uninsured/);

    const diag = text(
      render(
        createElement(DiagnosticsDrawer, {
          comparison,
          catalogSnapshotId: SNAP,
          timings: { catalogMs: 10, compareMs: 20 },
          ai: getAiStatus({ FAIRCARE_AI_MODEL: "ollama:llama3.2" }),
          brief: server,
          coverageMode: "self_pay",
        }),
      ),
    );
    expect(diag).toContain("ollama:llama3.2 (local endpoint)");
    expect(diag).toContain("coverage_mode self_pay");
    expect(diag).toContain("brief_mode deterministic_baseline (attempts: 0)");
  });
});
