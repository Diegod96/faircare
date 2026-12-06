import { describe, expect, it } from "vitest";
import { enforceTracingOptIn, TRACING_VARS } from "../src/server/env-guard.js";

const allTrue = () => Object.fromEntries(TRACING_VARS.map((v) => [v, "true"]));

describe("enforceTracingOptIn", () => {
  it.each(TRACING_VARS)("neutralizes a stray %s=true when opt-in is unset", (name) => {
    const env: NodeJS.ProcessEnv = { [name]: "true" };
    enforceTracingOptIn(env);
    expect(env[name]).toBe("false");
  });

  it.each([undefined, "false", "TRUE", "1"])(
    "forces all four off when FAIRCARE_ENABLE_TRACING=%s",
    (flag) => {
      const env: NodeJS.ProcessEnv = { ...allTrue(), FAIRCARE_ENABLE_TRACING: flag };
      enforceTracingOptIn(env);
      for (const name of TRACING_VARS) expect(env[name]).toBe("false");
    },
  );

  it("preserves tracing vars only when FAIRCARE_ENABLE_TRACING is exactly 'true'", () => {
    const env: NodeJS.ProcessEnv = { ...allTrue(), FAIRCARE_ENABLE_TRACING: "true" };
    enforceTracingOptIn(env);
    for (const name of TRACING_VARS) expect(env[name]).toBe("true");
  });
});
