import "../src/server/env-guard.js"; // MUST stay first: disables LangSmith tracing.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { type EnabledAiConfig, hasProviderApiKey, readAiConfig } from "../src/server/ai-config.js";
import { REPO_ROOT } from "./context.js";
import { priceOf } from "./record.js";

export const EVAL_ENV_FILE = join(REPO_ROOT, ".env.evals");

/** Node's loader never replaces a variable the shell already set. */
export function loadEvalEnv(file = EVAL_ENV_FILE): void {
  if (existsSync(file)) process.loadEnvFile(file);
}

const KEY_VARS = ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GOOGLE_API_KEY", "GEMINI_API_KEY"];
const PLACEHOLDER = /replace-me|your-key|dummy|placeholder/i;

/** The app's settings for one model: its defaults, whatever FAIRCARE_AI_* the shell has. */
export const modelEnv = (system: string): NodeJS.ProcessEnv => ({ FAIRCARE_AI_MODEL: system });

/** Refuses to start when a named model could not really be called or could not be priced. */
export function checkModels(
  systems: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  file = EVAL_ENV_FILE,
): void {
  const problems: string[] = [];
  for (const system of systems) {
    const config = readAiConfig(modelEnv(system)) as EnabledAiConfig;
    if (config.modelSpec !== system || config.provider === "custom") {
      problems.push(`${system}: write it as provider:model, like anthropic:claude-haiku-5-5`);
      continue;
    }
    if (!priceOf(system)) {
      problems.push(`${system}: no price in evals/prices.json, so --max-cost could not work`);
    }
    // The app decides which providers need a key and which variables hold it, so ask it.
    if (hasProviderApiKey(config, {})) continue;
    const vars = KEY_VARS.filter((name) => hasProviderApiKey(config, { [name]: "x" }));
    const values = vars.map((name) => env[name]?.trim() ?? "");
    if (values.some((value) => value && !PLACEHOLDER.test(value))) continue;
    const why = values.some(Boolean) ? "still a placeholder" : "missing";
    problems.push(`${system}: ${vars.join(" or ")} is ${why}`);
  }
  if (problems.length === 0) return;
  throw new Error(
    `No model was called.\n${problems.map((p) => `- ${p}`).join("\n")}\n` +
      `Keys go in ${file}. A value already set in your shell wins over that file.`,
  );
}
