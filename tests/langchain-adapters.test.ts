import dgram from "node:dgram";
import dns from "node:dns";
import http from "node:http";
import net from "node:net";
import { ChatAnthropic } from "@langchain/anthropic";
import { ChatOpenAI } from "@langchain/openai";
import type { ConfigurableModel } from "langchain/chat_models/universal";
import { MockAgent, Pool } from "undici";
import { assert, describe, expect, it, vi } from "vitest";
import { defaultChatModelFactory, readAiConfig } from "../src/server/ai-config.js";
import { createBriefSelectionSchema } from "../src/shared/schemas.js";

const schema = createBriefSelectionSchema(
  ["claim_price_rank", "claim_quality_overlap"],
  ["ask_gfe"],
  2,
  1,
);
const VALID = { claim_ids: ["claim_price_rank"], script_prompt_ids: ["ask_gfe"] };
const UNKNOWN_CLAIM = { claim_ids: ["claim_invented_savings"], script_prompt_ids: [] };
const MALFORMED = "{ claim_ids: [oops";

const mockFetch = (status: number, body: unknown) =>
  vi.fn(
    async (_url: string | URL | Request, _init?: RequestInit) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      }),
  );

// Each adapter gets an injected transport; replies are shaped like the vendor's real API.
const providers = [
  {
    name: "anthropic",
    make: (fetch: typeof globalThis.fetch) =>
      new ChatAnthropic({
        model: "claude-haiku-5-5",
        apiKey: "test-key",
        maxRetries: 0,
        clientOptions: { fetch },
      }),
    reply: (output: unknown) => ({
      id: "msg_test",
      type: "message",
      role: "assistant",
      model: "claude-haiku-5-5",
      content:
        typeof output === "string"
          ? [{ type: "text", text: output }]
          : [{ type: "tool_use", id: "toolu_test", name: "brief_selection", input: output }],
      stop_reason: typeof output === "string" ? "end_turn" : "tool_use",
      usage: { input_tokens: 1, output_tokens: 1 },
    }),
    host: "api.anthropic.com",
  },
  {
    name: "openai",
    make: (fetch: typeof globalThis.fetch) =>
      new ChatOpenAI({
        model: "gpt-5-mini",
        apiKey: "test-key",
        maxRetries: 0,
        useResponsesApi: false,
        configuration: { fetch },
      }),
    reply: (output: unknown) => ({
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
    }),
    host: "api.openai.com",
  },
];

describe.each(providers)("$name adapter + createBriefSelectionSchema", ({ make, reply, host }) => {
  const invoke = (fetch: typeof globalThis.fetch) =>
    make(fetch).withStructuredOutput(schema, { name: "brief_selection" }).invoke("Select claims.");

  it("parses a valid structured response", async () => {
    const fetch = mockFetch(200, reply(VALID));
    await expect(invoke(fetch)).resolves.toEqual(VALID);
    expect(fetch).toHaveBeenCalledOnce();
    expect(new URL(String(fetch.mock.calls[0]?.[0])).hostname).toBe(host);
  });

  it("rejects valid JSON that names an unknown claim_id", async () => {
    await expect(invoke(mockFetch(200, reply(UNKNOWN_CLAIM)))).rejects.toThrow(/invalid_value/);
  });

  it("rejects malformed output", async () => {
    await expect(invoke(mockFetch(200, reply(MALFORMED)))).rejects.toThrow();
  });

  it.each([429, 500])("surfaces HTTP %i without retrying", async (status) => {
    const fetch = mockFetch(status, {
      type: "error",
      error: { type: "api_error", message: `status ${status}` },
    });
    await expect(invoke(fetch)).rejects.toMatchObject({ status });
    expect(fetch).toHaveBeenCalledOnce();
  });
});

it("constructs a tagged Ollama model on loopback despite endpoint overrides", async () => {
  vi.stubEnv("OLLAMA_BASE_URL", "https://example.invalid");
  vi.stubEnv("OLLAMA_HOST", "https://example.invalid");
  try {
    const config = readAiConfig({ FAIRCARE_AI_MODEL: "ollama:faircare-test:offline" });
    assert(config.enabled);
    const model = await defaultChatModelFactory(config);
    const adapter = await (model as ConfigurableModel)._getModelInstance();
    expect(adapter).toMatchObject({
      model: "faircare-test:offline",
      baseUrl: "http://127.0.0.1:11434",
    });
    const runnable = model.withStructuredOutput(schema, { name: "brief_selection" });
    expect(runnable.invoke).toBeTypeOf("function");
  } finally {
    vi.unstubAllEnvs();
  }
});

it("uses a direct, redirect-free transport for Ollama and rejects an off-host request", async () => {
  const config = readAiConfig({ FAIRCARE_AI_MODEL: "ollama:faircare-test:offline" });
  assert(config.enabled);
  const model = await defaultChatModelFactory(config);
  const adapter = await (model as ConfigurableModel)._getModelInstance();
  const { ChatOllama } = await import("@langchain/ollama");
  assert(adapter instanceof ChatOllama);

  const mock = new MockAgent();
  mock.disableNetConnect();
  const loopback = mock.get("http://127.0.0.1:11434");
  loopback.intercept({ path: "/api/tags" }).reply(200, { models: [] });
  loopback.intercept({ path: "/api/tags" }).reply(307, "", {
    headers: { location: "https://example.invalid" },
  });
  const dispatch = vi
    .spyOn(Pool.prototype, "dispatch")
    .mockImplementation((options, handler) => mock.dispatch(options, handler));
  try {
    await expect(adapter.client.list()).resolves.toEqual({ models: [] });
    await expect(adapter.client.list()).rejects.toMatchObject({
      cause: { message: "unexpected redirect" },
    });
    await expect(adapter.client.webSearch({ query: "placeholder" })).rejects.toThrow(/loopback/);
    expect(dispatch).toHaveBeenCalledTimes(2);
    expect(mock.pendingInterceptors()).toEqual([]);
  } finally {
    dispatch.mockRestore();
    await mock.close();
  }
});

describe("offline guard", () => {
  it("blocks real fetch, http, raw sockets, UDP dgram (factory & constructor), and direct DNS", () => {
    expect(() => fetch("https://example.com")).toThrow(/offline-guard/);
    expect(() => http.get("http://example.com")).toThrow(/offline-guard/);
    expect(() => net.connect(443, "example.com")).toThrow(/offline-guard/);
    expect(() => dgram.createSocket("udp4")).toThrow(/offline-guard/);
    expect(() => Reflect.construct(dgram.Socket, ["udp4"])).toThrow(/offline-guard/);
    expect(() => dns.lookup("example.com", () => {})).toThrow(/offline-guard/);
    expect(() => dns.promises.resolve("example.com")).toThrow(/offline-guard/);
  });

  it("an adapter without an injected transport cannot reach the network", async () => {
    const model = new ChatAnthropic({
      model: "claude-haiku-5-5",
      apiKey: "test-key",
      maxRetries: 0,
    });
    await expect(model.invoke("hi")).rejects.toMatchObject({
      cause: expect.objectContaining({ message: expect.stringMatching(/offline-guard/) }),
    });
  });
});
