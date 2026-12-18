// v0.2 server follow-ups. 100% offline: the in-process Hono app over the synthetic worked fixture.
// Covers the zero-key /api/brief shortcut and route-specific HTTP 400 validation copy.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DuckDBInstance } from "@duckdb/node-api";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { type EnabledAiConfig, hasProviderApiKey, readAiConfig } from "../src/server/ai-config.js";
import { createApp, loadFinancialAidConfig } from "../src/server/app.js";
import { createDb } from "../src/server/db.js";
import { loadManifest } from "../src/server/manifest.js";
import { type BriefResponse, BriefResponseSchema } from "../src/shared/schemas.js";
import { buildWorkedFixture, CPT_00100_QUERY } from "./fixtures/worked-comparison/build-fixture.js";

const SNAP = "synthetic-worked-v1";

let dir: string;
let db: DuckDBInstance;

beforeAll(async () => {
  dir = await buildWorkedFixture(mkdtempSync(join(tmpdir(), "faircare-v02-")));
  db = await createDb();
});
afterAll(() => {
  db?.closeSync();
  rmSync(dir, { recursive: true, force: true });
});

const makeApp = (env: NodeJS.ProcessEnv = {}) =>
  createApp({
    db,
    snapshot: loadManifest(dir),
    financialAid: loadFinancialAidConfig(
      new URL("../config/financial-aid-verified.json", import.meta.url),
    ),
    ai: { env },
  });

const post = (app: ReturnType<typeof createApp>, path: string, body: unknown) =>
  app.request(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

const briefBody = (insurance_mode: "insured" | "self_pay" = "insured") => ({
  snapshot_id: SNAP,
  comparison_params: CPT_00100_QUERY,
  insurance_mode,
});

async function brief(env: NodeJS.ProcessEnv, insurance_mode: "insured" | "self_pay") {
  const res = await post(makeApp(env), "/api/brief", briefBody(insurance_mode));
  expect(res.status).toBe(200);
  return BriefResponseSchema.parse(await res.json());
}

const enabled = (env: NodeJS.ProcessEnv) => readAiConfig(env) as EnabledAiConfig;

// ---------------------------------------------------------------------------------------------
// Zero-key /api/brief shortcut
// ---------------------------------------------------------------------------------------------

describe("hasProviderApiKey", () => {
  const hosted = [
    { spec: "anthropic:claude-haiku-5-5", keys: ["ANTHROPIC_API_KEY"] },
    { spec: "openai:gpt-5-mini", keys: ["OPENAI_API_KEY"] },
    { spec: "google:gemini-2.5-flash", keys: ["GOOGLE_API_KEY", "GEMINI_API_KEY"] },
    { spec: "google-genai:gemini-2.5-flash", keys: ["GOOGLE_API_KEY", "GEMINI_API_KEY"] },
  ];

  it.each(hosted)("$spec needs a non-blank key", ({ spec, keys }) => {
    const env = { FAIRCARE_AI_MODEL: spec };
    expect(hasProviderApiKey(enabled(env), env)).toBe(false);
    for (const key of keys) {
      const blank = { ...env, [key]: "   " };
      expect(hasProviderApiKey(enabled(blank), blank), `${key} blank`).toBe(false);
      const set = { ...env, [key]: "test-key" };
      expect(hasProviderApiKey(enabled(set), set), `${key} set`).toBe(true);
    }
  });

  it("does not require keys for local or custom providers", () => {
    for (const spec of ["ollama:llama3.2:3b", "mystery-model"]) {
      const env = { FAIRCARE_AI_MODEL: spec };
      expect(hasProviderApiKey(enabled(env), env), spec).toBe(true);
    }
  });

  it("ignores another provider's key", () => {
    const env = { FAIRCARE_AI_MODEL: "anthropic:claude-haiku-5-5", OPENAI_API_KEY: "test-key" };
    expect(hasProviderApiKey(enabled(env), env)).toBe(false);
  });
});

describe("POST /api/brief without a provider API key", () => {
  const ids = (xs: readonly { id: string }[]) => xs.map((x) => x.id);
  const baselines = new Map<string, BriefResponse>();
  let warnSpy: ReturnType<typeof vi.spyOn> | undefined;

  beforeAll(async () => {
    for (const mode of ["insured", "self_pay"] as const) baselines.set(mode, await brief({}, mode));
  });
  beforeEach(() => {
    warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => {
    warnSpy?.mockRestore();
    warnSpy = undefined;
  });

  it("keeps the AI-off baseline when FAIRCARE_AI_MODEL is unset", () => {
    for (const b of baselines.values()) {
      expect(b).toMatchObject({ mode: "deterministic_baseline", attempts: 0, provider: null });
    }
  });

  const cases = [
    {
      env: { FAIRCARE_AI_MODEL: "anthropic:claude-haiku-5-5" },
      provider: "anthropic",
      model: "claude-haiku-5-5",
    },
    { env: { FAIRCARE_AI_MODEL: "openai:gpt-5-mini" }, provider: "openai", model: "gpt-5-mini" },
    {
      env: { FAIRCARE_AI_MODEL: "google-genai:gemini-2.5-flash" },
      provider: "google-genai",
      model: "gemini-2.5-flash",
    },
    {
      env: { FAIRCARE_AI_MODEL: "anthropic:claude-haiku-5-5", ANTHROPIC_API_KEY: "  " },
      provider: "anthropic",
      model: "claude-haiku-5-5",
    },
  ];

  it.each(cases)(
    "$env.FAIRCARE_AI_MODEL short-circuits to the deterministic fallback",
    async ({ env, provider, model }) => {
      const config = enabled(env);
      for (const mode of ["insured", "self_pay"] as const) {
        const b = await brief(env, mode);
        const baseline = baselines.get(mode) as BriefResponse;
        // attempts: 0 is unreachable from the selection graph (it always makes >= 1 attempt).
        expect(b).toMatchObject({
          mode: "deterministic_fallback",
          attempts: 0,
          provider,
          model,
          is_local: false,
          disclosure: config.disclosure,
          snapshot_id: SNAP,
          insurance_mode: mode,
        });
        expect(ids(b.claims)).toEqual(ids(baseline.claims));
        expect(ids(b.script_prompts)).toEqual(ids(baseline.script_prompts));
        expect(b.claims).toEqual(baseline.claims);
        expect(b.script_prompts).toEqual(baseline.script_prompts);
      }
    },
  );
});

// ---------------------------------------------------------------------------------------------
// Route-specific HTTP 400 validation copy
// ---------------------------------------------------------------------------------------------

describe("HTTP 400 validation copy", () => {
  async function badRequest(res: Response | Promise<Response>) {
    const r = await res;
    expect(r.status).toBe(400);
    const body = (await r.json()) as Record<string, unknown>;
    expect(Object.keys(body)).toEqual(["error"]);
    expect(typeof body.error).toBe("string");
    return body.error as string;
  }
  const get = (path: string) => makeApp().request(path);
  const compareQuery = (extra: Record<string, string | null> = {}) => {
    const params = Object.entries({ ...CPT_00100_QUERY, ...extra }).filter(([, v]) => v !== null);
    return `/api/compare?${new URLSearchParams(params as [string, string][])}`;
  };

  it("GET /api/catalog names the route and the failing parameter", async () => {
    const limit = await badRequest(get("/api/catalog?limit=999"));
    expect(limit).toMatch(/^Invalid query parameters for GET \/api\/catalog: /);
    expect(limit).toContain("limit: ");
    const unknown = await badRequest(get("/api/catalog?bogus=1"));
    expect(unknown).toContain("GET /api/catalog");
    expect(unknown).toContain('"bogus"');
  });

  it("GET /api/compare names missing and invalid fields", async () => {
    const missing = await badRequest(get("/api/compare?code_type=CPT"));
    expect(missing).toMatch(/^Invalid query parameters for GET \/api\/compare: /);
    expect(missing).toContain("billing_code: ");
    expect(missing).toContain("; ");
    const tier = await badRequest(get(compareQuery({ tier: "relaxed" })));
    expect(tier).toContain("GET /api/compare");
    expect(tier).toContain('relaxed_dimensions: tier "relaxed" must name at least one');
  });

  it("GET /api/provenance names the missing snapshot_id", async () => {
    const err = await badRequest(get("/api/provenance"));
    expect(err).toMatch(/^Invalid query parameters for GET \/api\/provenance: /);
    expect(err).toContain("snapshot_id: ");
  });

  it("POST /api/query/interpret names invalid JSON and an empty query", async () => {
    const app = makeApp();
    const json = await badRequest(post(app, "/api/query/interpret", "{nope"));
    expect(json).toBe(
      "Invalid JSON request body for POST /api/query/interpret: request body must be valid JSON.",
    );
    const empty = await badRequest(post(app, "/api/query/interpret", { query: "  " }));
    expect(empty).toMatch(/^Invalid request body for POST \/api\/query\/interpret: /);
    expect(empty).toContain("query: ");
  });

  it("POST /api/brief names invalid JSON, snapshot mismatches, and insurance_mode", async () => {
    const app = makeApp();
    const json = await badRequest(post(app, "/api/brief", "{nope"));
    expect(json).toBe(
      "Invalid JSON request body for POST /api/brief: request body must be valid JSON.",
    );
    const mismatch = await badRequest(
      post(app, "/api/brief", {
        ...briefBody(),
        comparison_params: { ...CPT_00100_QUERY, snapshot_id: "other" },
      }),
    );
    expect(mismatch).toBe(
      "Invalid request body for POST /api/brief: comparison_params.snapshot_id: must match snapshot_id",
    );
    const insurance = await badRequest(
      post(app, "/api/brief", { ...briefBody(), insurance_mode: "medicaid" }),
    );
    expect(insurance).toMatch(/^Invalid request body for POST \/api\/brief: insurance_mode: /);
  });
});
