import "../src/server/env-guard.js"; // MUST stay first: disables LangSmith tracing.
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { BaseCallbackHandler } from "@langchain/core/callbacks/base";
import type { LLMResult } from "@langchain/core/outputs";
import { z } from "zod";
import {
  type ChatModelFactory,
  defaultChatModelFactory,
  isNonRetryableAiError,
} from "../src/server/ai-config.js";
import prices from "./prices.json" with { type: "json" };
import type { FailureKind } from "./types.js";

/** One model call, as the app made it. */
export type ModelCall = {
  latency_ms: number;
  /** Null when nothing was reported, as after a timeout. */
  input_tokens: number | null;
  output_tokens: number | null;
  /** SHA-256 of the system prompt plus the JSON schema sent with it. */
  prompt_sha256: string;
  /** The model's answer before any schema check; undefined when none reached us. */
  raw: unknown;
  failure: FailureKind | null;
  /** True for 429, 5xx and network errors: the runner tries the whole case again. */
  retryable: boolean;
};

/** A problem every later call would hit too, such as a rejected key. Ends the whole run. */
export class EvalAbortError extends Error {}

type ErrorFields = { name: string; status?: number; code: string; message: string };

function errorFields(err: unknown): ErrorFields {
  const e = (typeof err === "object" && err !== null ? err : {}) as Record<string, unknown>;
  const cause = (typeof e.cause === "object" && e.cause !== null ? e.cause : {}) as {
    code?: unknown;
  };
  // OpenAI's SDK errors keep the name "Error", so the class name is needed as well.
  const className = err instanceof Error ? err.constructor.name : "";
  return {
    name: `${String(e.name ?? "")} ${className}`,
    status: typeof e.status === "number" ? e.status : undefined,
    code: `${String(e.code ?? "")} ${String(cause.code ?? "")}`,
    message: typeof e.message === "string" ? e.message : String(err),
  };
}

type Classified = { failure: FailureKind; retryable: boolean; fatal: boolean };

/** `answered` means the provider replied, so whatever failed next was reading that reply. */
function classify(err: unknown, answered: boolean, timedOut: boolean): Classified {
  const { name, status, code, message } = errorFields(err);
  const as = (failure: FailureKind, retryable = false, fatal = false) => ({
    failure,
    retryable,
    fatal,
  });
  if (timedOut || /TimeoutError|AbortError/.test(name)) return as("timeout");
  if (answered) return as("invalid_output");
  if (/insufficient_quota|credit balance/i.test(`${code} ${message}`)) {
    return as("service_error", false, true);
  }
  if (status !== undefined) {
    if (status === 429 || status >= 500) return as("service_error", true);
    const fatal = [401, 402, 403, 404].includes(status) || isNonRetryableAiError(err);
    return as("service_error", false, fatal);
  }
  if (
    /APIConnectionError/.test(name) ||
    /\b(ECONN\w+|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|EPIPE|EHOSTUNREACH|ENETUNREACH|UND_ERR\w*)\b/.test(
      code,
    ) ||
    message === "fetch failed"
  ) {
    return as("service_error", true);
  }
  // A missing provider package or key.
  if (isNonRetryableAiError(err)) return as("service_error", false, true);
  return as("invalid_output");
}

/** Never quotes the provider's message: a rejected key can appear in it. */
function abortError(modelSpec: string, err: unknown): EvalAbortError {
  const { status, name } = errorFields(err);
  const why =
    status === 401 || status === 403
      ? `the API key was rejected (HTTP ${status})`
      : status === 404
        ? "the model was not found (HTTP 404)"
        : `every call would fail (${status ? `HTTP ${status}` : name.trim()})`;
  return new EvalAbortError(`Run stopped: ${modelSpec}: ${why}.`);
}

type Usage = { input_tokens: number | null; output_tokens: number | null };

function parseJson(text: unknown): unknown {
  if (typeof text !== "string") return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Fires when a reply arrives, even one LangChain then fails to parse. */
class ReplyHandler extends BaseCallbackHandler {
  name = "faircare_eval_reply";
  override awaitHandlers = true; // LangChain otherwise runs callbacks after `invoke` returns.
  reply: ({ raw: unknown } & Usage) | null = null;

  override handleLLMEnd(result: LLMResult) {
    const message = (
      result.generations[0]?.[0] as
        | {
            message?: {
              text?: string;
              tool_calls?: { args: unknown }[];
              usage_metadata?: { input_tokens?: number; output_tokens?: number };
            };
          }
        | undefined
    )?.message;
    this.reply = {
      // Anthropic answers with a tool call, OpenAI with JSON text.
      raw: message?.tool_calls?.[0]?.args ?? parseJson(message?.text),
      input_tokens: message?.usage_metadata?.input_tokens ?? null,
      output_tokens: message?.usage_metadata?.output_tokens ?? null,
    };
  }
}

/** The model call a request belongs to, so parallel calls keep their own replies. */
const currentCall = new AsyncLocalStorage<{ body?: Promise<string | null> }>();

/**
 * OpenAI's SDK checks replies itself and throws away one it rejects, tokens included. While `run`
 * is going, this keeps a copy of each model reply. The app still gets the original response.
 */
export async function captureReplies<T>(run: () => Promise<T>): Promise<T> {
  const original = globalThis.fetch;
  globalThis.fetch = async (...args) => {
    const response = await original(...args);
    const call = currentCall.getStore();
    if (call) {
      call.body = response
        .clone()
        .text()
        .catch(() => null);
    }
    return response;
  };
  try {
    return await run();
  } finally {
    globalThis.fetch = original;
  }
}

const OpenAiReplySchema = z.object({
  choices: z.array(z.object({ message: z.object({ content: z.string().nullish() }) })).min(1),
  usage: z.object({ prompt_tokens: z.number(), completion_tokens: z.number() }),
});

/** Reads a kept OpenAI reply. Null for anything else, such as an error page. */
function readReply(body: string | null): ({ raw: unknown } & Usage) | null {
  const reply = OpenAiReplySchema.safeParse(parseJson(body));
  if (!reply.success) return null;
  const { choices, usage } = reply.data;
  return {
    raw: parseJson(choices[0]?.message.content),
    input_tokens: usage.prompt_tokens,
    output_tokens: usage.completion_tokens,
  };
}

function promptHash(input: unknown, schema: z.ZodType): string {
  const messages = Array.isArray(input) ? input : [];
  const system = messages.filter((m) => Array.isArray(m) && m[0] === "system").map((m) => m[1]);
  return createHash("sha256")
    .update(JSON.stringify([system, z.toJSONSchema(schema)]))
    .digest("hex");
}

/** Wraps a model factory to record every call. Results and errors pass through untouched. */
export function recordCalls(factory: ChatModelFactory = defaultChatModelFactory) {
  const calls: ModelCall[] = [];
  const recorder: {
    calls: ModelCall[];
    fatal: EvalAbortError | null;
    createChatModel: ChatModelFactory;
  } = {
    calls,
    fatal: null,
    createChatModel: async (config) => {
      let model: Awaited<ReturnType<ChatModelFactory>>;
      try {
        model = await factory(config);
      } catch (err) {
        recorder.fatal = abortError(config.modelSpec, err);
        throw err;
      }
      return {
        withStructuredOutput: (schema, options) => {
          const runnable = model.withStructuredOutput(schema, options);
          return {
            invoke: async (input, invokeOptions) => {
              const handler = new ReplyHandler();
              // LangChain accepts `callbacks` here; the app's own type only lists what it uses.
              const withHandler: { signal?: AbortSignal } = {
                ...invokeOptions,
                ...{ callbacks: [handler] },
              };
              const kept: { body?: Promise<string | null> } = {};
              const started = performance.now();
              const base = () => ({
                latency_ms: performance.now() - started,
                prompt_sha256: promptHash(input, schema),
              });
              try {
                const output = await currentCall.run(kept, () =>
                  runnable.invoke(input, withHandler),
                );
                calls.push({
                  ...base(),
                  raw: handler.reply?.raw ?? output,
                  input_tokens: handler.reply?.input_tokens ?? null,
                  output_tokens: handler.reply?.output_tokens ?? null,
                  // The app makes this same check next.
                  failure: schema.safeParse(output).success ? null : "invalid_output",
                  retryable: false,
                });
                return output;
              } catch (err) {
                const failedAt = base();
                const timedOut = invokeOptions?.signal?.aborted ?? false;
                // After a timeout there is no full reply to wait for.
                const reply =
                  handler.reply ?? (timedOut ? null : readReply((await kept.body) ?? null));
                const { fatal, ...failed } = classify(err, reply !== null, timedOut);
                calls.push({
                  ...failedAt,
                  raw: reply?.raw,
                  input_tokens: reply?.input_tokens ?? null,
                  output_tokens: reply?.output_tokens ?? null,
                  ...failed,
                });
                if (fatal) recorder.fatal = abortError(config.modelSpec, err);
                throw err;
              }
            },
          };
        },
      };
    },
  };
  return recorder;
}

export const RETRY_DELAYS_MS: readonly number[] = [1_000, 4_000];

/**
 * Runs one whole case, again after each delay while a call hits a 429, 5xx or network error.
 * The app turns model errors into a fallback, so the recorded calls decide, not a thrown error.
 * `calls` belong to the last try.
 */
export async function runRecorded<T>(
  factory: ChatModelFactory,
  run: (createChatModel: ChatModelFactory) => Promise<T>,
  opts: {
    onCall?: (call: ModelCall) => void;
    onRetry?: () => void;
    delaysMs?: readonly number[];
  } = {},
): Promise<{ result: T; calls: ModelCall[] }> {
  const delays = opts.delaysMs ?? RETRY_DELAYS_MS;
  for (let attempt = 0; ; attempt++) {
    const recorder = recordCalls(factory);
    const result = await run(recorder.createChatModel);
    for (const call of recorder.calls) opts.onCall?.(call);
    if (recorder.fatal) throw recorder.fatal;
    const delay = delays[attempt];
    if (delay === undefined || !recorder.calls.some((c) => c.retryable)) {
      return { result, calls: recorder.calls };
    }
    opts.onRetry?.();
    await new Promise((done) => setTimeout(done, delay));
  }
}

export const PRICES_AS_OF = prices.as_of;

/** USD per million tokens. Local Ollama models are free; an unknown hosted model has no price. */
export function priceOf(system: string): { input: number; output: number } | null {
  if (system.startsWith("ollama:")) return { input: 0, output: 0 };
  const table: Record<string, { input: number; output: number }> = prices.usd_per_million_tokens;
  return Object.hasOwn(table, system) ? (table[system] ?? null) : null;
}

const sum = (values: (number | null)[]) =>
  values.every((v) => v === null) ? null : values.reduce<number>((a, v) => a + (v ?? 0), 0);

/** Row fields for one case. Latency is time spent waiting for the model, not DuckDB. */
export function usageOf(system: string, calls: readonly ModelCall[]) {
  const input_tokens = sum(calls.map((c) => c.input_tokens));
  const output_tokens = sum(calls.map((c) => c.output_tokens));
  const price = priceOf(system);
  const known = price && (input_tokens !== null || output_tokens !== null);
  return {
    latency_ms: calls.reduce((a, c) => a + c.latency_ms, 0),
    input_tokens,
    output_tokens,
    cost_usd: known
      ? ((input_tokens ?? 0) * price.input + (output_tokens ?? 0) * price.output) / 1_000_000
      : null,
  };
}
