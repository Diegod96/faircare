/**
 * Import this module FIRST at process entry, before anything that loads LangChain/LangSmith.
 * langsmith reads LANGSMITH_ / LANGCHAIN_ prefixed TRACING and TRACING_V2; force all four off
 * unless FAIRCARE_ENABLE_TRACING is exactly "true".
 */
export const TRACING_VARS = [
  "LANGSMITH_TRACING",
  "LANGSMITH_TRACING_V2",
  "LANGCHAIN_TRACING",
  "LANGCHAIN_TRACING_V2",
] as const;

export function enforceTracingOptIn(env: NodeJS.ProcessEnv = process.env): void {
  if (env.FAIRCARE_ENABLE_TRACING === "true") return;
  for (const name of TRACING_VARS) env[name] = "false";
}

enforceTracingOptIn();
