import { readFileSync } from "node:fs";
import { ChatAnthropic } from "@langchain/anthropic";
import { ChatOllama } from "@langchain/ollama";
import { ChatOpenAI } from "@langchain/openai";
import type { ConfigurableModel } from "langchain/chat_models/universal";
import { assert, describe, expect, it, vi } from "vitest";
import { defaultChatModelFactory, readAiConfig } from "../src/server/ai-config.js";

describe("defaultChatModelFactory provider adapter preloading", () => {
  const providers = [
    {
      name: "anthropic",
      spec: "anthropic:claude-haiku-5-5",
      env: { ANTHROPIC_API_KEY: "dummy-test-key" },
      expectedModel: "claude-haiku-5-5",
      adapterClass: ChatAnthropic,
    },
    {
      name: "openai",
      spec: "openai:gpt-5-mini",
      env: { OPENAI_API_KEY: "dummy-test-key" },
      expectedModel: "gpt-5-mini",
      adapterClass: ChatOpenAI,
    },
    {
      name: "ollama",
      spec: "ollama:faircare-test:offline",
      env: {},
      expectedModel: "faircare-test:offline",
      adapterClass: ChatOllama,
    },
  ];

  it.each(providers)(
    "preloads and constructs the $name model offline",
    async ({ spec, env, expectedModel, adapterClass }) => {
      for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
      try {
        const config = readAiConfig({ FAIRCARE_AI_MODEL: spec });
        assert(config.enabled);
        const model = await defaultChatModelFactory(config);
        const adapter = await (model as ConfigurableModel)._getModelInstance();
        expect(adapter).toBeInstanceOf(adapterClass);
        expect(adapter).toMatchObject({ model: expectedModel });
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  it("skips the preload map for unknown providers and passes through to initChatModel", async () => {
    const config = readAiConfig({ FAIRCARE_AI_MODEL: "mystery-model" });
    assert(config.enabled);
    expect(config.provider).toBe("custom");
    await expect(defaultChatModelFactory(config)).rejects.toThrow(
      /Unable to infer model provider|Unable to import|Unsupported/,
    );
  });
});

describe("static provider adapter traceability", () => {
  const source = readFileSync("src/server/ai-config.ts", "utf8");

  it("contains literal dynamic imports for every installed provider adapter", () => {
    for (const pkg of ["@langchain/anthropic", "@langchain/openai", "@langchain/ollama"]) {
      expect(source).toContain(`import("${pkg}")`);
    }
  });

  it("has no top-level static imports from langchain or @langchain/*", () => {
    const staticLangchainImport =
      /(?:^|\n)\s*import\s+(?!\()(?:(?:type\s+)?[^'";]*?\sfrom\s+)?["'](?:langchain|@langchain\/)/;
    expect(source).not.toMatch(staticLangchainImport);
  });
});
