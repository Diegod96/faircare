import "./env-guard.js"; // MUST stay first: disables LangSmith tracing before LangChain loads.
import type { z } from "zod";
import type { AiStatus } from "../shared/schemas.js";

/** The slice of a LangChain chat model FairCare uses: one schema-bound structured call. */
export interface StructuredChatModel {
  withStructuredOutput<T extends Record<string, unknown>>(
    schema: z.ZodType<T>,
    config?: { name?: string },
  ): { invoke(input: unknown, options?: { signal?: AbortSignal }): Promise<T> };
}

export type DisabledAiConfig = {
  enabled: false;
  provider: null;
  model: null;
  modelSpec: null;
  is_local: false;
  temperature: undefined;
  timeoutMs: number;
  disclosure: null;
};
export type EnabledAiConfig = {
  enabled: true;
  provider: string;
  model: string;
  /** `provider:model` string handed to `initChatModel`. */
  modelSpec: string;
  is_local: boolean;
  temperature: number | undefined;
  timeoutMs: number;
  disclosure: string;
};
export type AiConfig = DisabledAiConfig | EnabledAiConfig;

export type ChatModelFactory = (
  config: EnabledAiConfig,
) => Promise<StructuredChatModel> | StructuredChatModel;

const DEFAULT_TIMEOUT_MS = 10_000;
const KNOWN_PROVIDERS = ["ollama", "anthropic", "openai", "google", "google-genai"];
const PROVIDER_LABEL: Record<string, string> = {
  anthropic: "Anthropic",
  openai: "OpenAI",
  google: "Google",
  "google-genai": "Google",
  ollama: "Ollama",
};

function inferProvider(model: string): string {
  if (model.startsWith("claude")) return "anthropic";
  if (/^(gpt|o1|o3|o4)/.test(model)) return "openai";
  if (model.startsWith("gemini")) return "google-genai";
  return "custom";
}

/** Reads FAIRCARE_AI_* settings. Unset FAIRCARE_AI_MODEL means AI is off (zero LLM calls). */
export function readAiConfig(env: NodeJS.ProcessEnv = process.env): AiConfig {
  const timeout = Number(env.FAIRCARE_AI_TIMEOUT_MS?.trim());
  const timeoutMs = Number.isInteger(timeout) && timeout > 0 ? timeout : DEFAULT_TIMEOUT_MS;
  const spec = env.FAIRCARE_AI_MODEL?.trim();
  if (!spec) {
    return {
      enabled: false,
      provider: null,
      model: null,
      modelSpec: null,
      is_local: false,
      temperature: undefined,
      timeoutMs,
      disclosure: null,
    };
  }
  const colon = spec.indexOf(":");
  const prefix = colon > 0 ? spec.slice(0, colon) : "";
  const known = KNOWN_PROVIDERS.includes(prefix);
  const model = known ? spec.slice(colon + 1) : spec;
  const provider = known ? prefix : inferProvider(model);
  const rawTemp = env.FAIRCARE_AI_TEMPERATURE?.trim();
  const temp = rawTemp ? Number(rawTemp) : Number.NaN;
  const is_local = provider === "ollama";
  return {
    enabled: true,
    provider,
    model,
    modelSpec: provider === "custom" ? model : `${provider}:${model}`,
    is_local,
    temperature: Number.isFinite(temp) ? temp : undefined,
    timeoutMs,
    disclosure: is_local
      ? `FairCare sends your search or comparison labels to Ollama on the FairCare server (${model}). Ollama may use cloud models. Do not enter personal medical details.`
      : `AI assistance sends your search or comparison labels to ${PROVIDER_LABEL[provider] ?? "the configured AI provider"} (${model}). Do not enter personal medical details.`,
  };
}

export function getAiStatus(env: NodeJS.ProcessEnv = process.env): AiStatus {
  const { enabled, provider, model, is_local, disclosure } = readAiConfig(env);
  return { enabled, provider, model, is_local, disclosure };
}

/** Env vars that carry each hosted provider's API key; local/custom providers are not listed. */
const PROVIDER_KEY_VARS: Record<string, readonly string[]> = {
  anthropic: ["ANTHROPIC_API_KEY"],
  openai: ["OPENAI_API_KEY"],
  google: ["GOOGLE_API_KEY", "GEMINI_API_KEY"],
  "google-genai": ["GOOGLE_API_KEY", "GEMINI_API_KEY"],
};

/** False only when a hosted provider has no non-blank API key; local/custom providers pass. */
export function hasProviderApiKey(
  config: EnabledAiConfig,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const vars = PROVIDER_KEY_VARS[config.provider];
  if (!vars) return true;
  return vars.some((name) => Boolean(env[name]?.trim()));
}

// Literal dynamic imports so Vercel's NFT tracer bundles every installed provider adapter.
const PROVIDER_ADAPTER_LOADERS: Record<string, () => Promise<unknown>> = {
  anthropic: () => import("@langchain/anthropic"),
  openai: () => import("@langchain/openai"),
  ollama: () => import("@langchain/ollama"),
};

/** Vendor-agnostic model via LangChain's `initChatModel`; one attempt per call (no SDK retries). */
export async function defaultChatModelFactory(
  config: EnabledAiConfig,
): Promise<StructuredChatModel> {
  await PROVIDER_ADAPTER_LOADERS[config.provider]?.();
  // Lazy: zero-key and AI-off requests never load LangChain's universal provider loader.
  const { initChatModel } = await import("langchain/chat_models/universal");
  const transport =
    config.provider === "ollama" ? (await import("./ollama-transport.js")).ollamaTransport : {};
  return initChatModel(config.modelSpec, {
    ...transport,
    maxRetries: 0,
    ...(config.temperature !== undefined ? { temperature: config.temperature } : {}),
  });
}

const NON_RETRYABLE =
  /Cannot find (package|module)|Please install|Unable to import|Unable to infer model provider|Unsupported \{ modelProvider|Unsupported model|Invalid model|API key|Missing credentials|authentication|Unauthorized|not configured|\b40[134]\b/i;

/** True when retrying cannot help: missing provider package, auth/key problems, or bad config. */
export function isNonRetryableAiError(err: unknown): boolean {
  const e = (typeof err === "object" && err !== null ? err : {}) as {
    name?: unknown;
    code?: unknown;
    status?: unknown;
    message?: unknown;
  };
  const name = typeof e.name === "string" ? e.name : "";
  const message = typeof e.message === "string" ? e.message : String(err);
  if (["TimeoutError", "AbortError", "SyntaxError"].includes(name)) return false;
  if (name.includes("ZodError") || name.includes("OutputParser")) return false;
  const status = typeof e.status === "number" ? e.status : null;
  if (status === 429 || (status !== null && status >= 500)) return false;
  if (status === 401 || status === 403 || status === 404) return true;
  if (status === 400 && /temperature|unsupported|not supported/i.test(message)) return true;
  if (e.code === "ERR_MODULE_NOT_FOUND") return true;
  return NON_RETRYABLE.test(message);
}
