import { readFileSync } from "node:fs";
import type { DuckDBInstance } from "@duckdb/node-api";
import { serveStatic } from "@hono/node-server/serve-static";
import { type Context, Hono } from "hono";
import type { z } from "zod";
import { type HospitalsConfig, HospitalsConfigSchema } from "../shared/ingest-schemas.js";
import {
  BriefRequestSchema,
  CatalogQuerySchema,
  CompareQuerySchema,
  FinancialAidConfigSchema,
  ProvenanceQuerySchema,
  QueryInterpretRequestSchema,
  type ShoppableCms70Config,
  ShoppableCms70ConfigSchema,
} from "../shared/schemas.js";
import { type ChatModelFactory, getAiStatus } from "./ai-config.js";
import { generateBrief } from "./brief-graph.js";
import { runCatalogQuery } from "./catalog.js";
import { runComparison } from "./compare.js";
import { requireSnapshot, type Snapshot, SnapshotExpiredError } from "./manifest.js";
import { runProvenanceQuery } from "./provenance.js";
import { interpretQuery } from "./query-interpret.js";

type FinancialAidConfig = z.infer<typeof FinancialAidConfigSchema>;

const readJson = (file: string | URL): unknown => JSON.parse(readFileSync(file, "utf8"));

export const loadFinancialAidConfig = (file: string | URL): FinancialAidConfig =>
  FinancialAidConfigSchema.parse(readJson(file));

export const loadHospitalsConfig = (file: string | URL): HospitalsConfig =>
  HospitalsConfigSchema.parse(readJson(file));

export const loadShoppableCms70Config = (file: string | URL): ShoppableCms70Config =>
  ShoppableCms70ConfigSchema.parse(readJson(file));

/** Per-CCN policy hosts from the hospitals config; a CCN listed here may ONLY use its own hosts. */
export function buildAllowedHostsByCcn(
  hospitals: HospitalsConfig | undefined,
  fallbackHosts: readonly string[],
): Map<string, readonly string[]> | undefined {
  if (!hospitals) return undefined;
  return new Map(
    hospitals.hospitals.map((h) => [
      h.ccn,
      h.allowed_policy_hosts.length ? h.allowed_policy_hosts : fallbackHosts,
    ]),
  );
}

const NULLABLE_COMPARE_FIELDS = ["methodology", "modifiers", "drug_unit", "drug_type"] as const;

/** HTTP GET -> CompareQuerySchema input: "" means null, relaxed_dimensions may repeat or be comma-separated. */
function compareInput(c: Context): Record<string, unknown> {
  const raw: Record<string, unknown> = { ...c.req.query() };
  for (const f of NULLABLE_COMPARE_FIELDS) if (raw[f] === "") raw[f] = null;
  const dims = c.req.queries("relaxed_dimensions");
  if (dims) {
    raw.relaxed_dimensions = dims
      .flatMap((d) => d.split(","))
      .map((d) => d.trim())
      .filter(Boolean);
  }
  return raw;
}

/** Drops empty-string params so optional filters (e.g. `q=`) mean "not provided". */
const nonEmptyQuery = (c: Context) =>
  Object.fromEntries(Object.entries(c.req.query()).filter(([, v]) => v !== ""));

type InputKind = "query parameters" | "request body";

/** Parses `input`, or answers 400 naming the route, the input kind, and each failing field. */
function validate<S extends z.ZodType>(c: Context, schema: S, input: unknown, kind: InputKind) {
  const parsed = schema.safeParse(input);
  if (parsed.success) return { data: parsed.data, error: null } as const;
  const details = [
    ...new Set(
      parsed.error.issues.map((issue) =>
        issue.path.length > 0 ? `${issue.path.join(".")}: ${issue.message}` : issue.message,
      ),
    ),
  ].join("; ");
  const error = `Invalid ${kind} for ${c.req.method} ${c.req.path}: ${details}`;
  return { data: null, error: c.json({ error }, 400) } as const;
}

/** JSON request body, or a 400 response when it is not valid JSON. */
async function jsonBody(c: Context) {
  try {
    return { body: (await c.req.json()) as unknown, error: null } as const;
  } catch {
    return {
      body: null,
      error: c.json(
        {
          error: `Invalid JSON request body for ${c.req.method} ${c.req.path}: request body must be valid JSON.`,
        },
        400,
      ),
    } as const;
  }
}

export function createApp(opts: {
  db: DuckDBInstance;
  snapshot: Snapshot;
  financialAid: FinancialAidConfig;
  staticRoot?: string;
  hospitals?: HospitalsConfig;
  cms70?: ShoppableCms70Config;
  ai?: { env?: NodeJS.ProcessEnv; createChatModel?: ChatModelFactory; timeoutMs?: number };
}) {
  const app = new Hono();
  const ai = { ...opts.ai, env: opts.ai?.env ?? process.env };
  const { entries, allowed_policy_hosts } = opts.financialAid;
  const allowedHostsByCcn = buildAllowedHostsByCcn(opts.hospitals, allowed_policy_hosts);

  /** Runs `fn` against the loaded snapshot, or answers 409 when the client pinned an older one. */
  async function withSnapshot(
    c: Context,
    snapshotId: string | undefined,
    fn: (s: Snapshot) => Promise<unknown>,
  ) {
    try {
      return c.json(await fn(requireSnapshot(opts.snapshot, snapshotId)));
    } catch (err) {
      if (err instanceof SnapshotExpiredError) return c.json({ error: err.message }, 409);
      throw err;
    }
  }

  app.get("/api/health", (c) =>
    c.json({
      ok: true,
      snapshot_id: opts.snapshot.snapshot_id,
      is_synthetic_demo: opts.snapshot.is_synthetic_demo,
      ai: getAiStatus(ai.env),
    }),
  );

  app.get("/api/catalog", async (c) => {
    const { data, error } = validate(c, CatalogQuerySchema, nonEmptyQuery(c), "query parameters");
    if (error) return error;
    return withSnapshot(c, data.snapshot_id, (s) => runCatalogQuery(opts.db, s, data, opts.cms70));
  });

  app.get("/api/compare", async (c) => {
    const { data, error } = validate(c, CompareQuerySchema, compareInput(c), "query parameters");
    if (error) return error;
    return withSnapshot(c, data.snapshot_id, (s) =>
      runComparison(opts.db, s, data, entries, allowed_policy_hosts, allowedHostsByCcn),
    );
  });

  app.get("/api/provenance", async (c) => {
    const { data, error } = validate(
      c,
      ProvenanceQuerySchema,
      nonEmptyQuery(c),
      "query parameters",
    );
    if (error) return error;
    return withSnapshot(c, data.snapshot_id, (s) =>
      runProvenanceQuery(opts.db, s, data, entries, allowed_policy_hosts, allowedHostsByCcn),
    );
  });

  app.post("/api/query/interpret", async (c) => {
    const { body, error: bodyError } = await jsonBody(c);
    if (bodyError) return bodyError;
    const { data, error } = validate(c, QueryInterpretRequestSchema, body, "request body");
    if (error) return error;
    return withSnapshot(c, data.snapshot_id, (snapshot) =>
      interpretQuery({ ...ai, db: opts.db, snapshot, query: data.query, cms70: opts.cms70 }),
    );
  });

  app.post("/api/brief", async (c) => {
    const { body, error: bodyError } = await jsonBody(c);
    if (bodyError) return bodyError;
    const { data, error } = validate(c, BriefRequestSchema, body, "request body");
    if (error) return error;
    return withSnapshot(c, data.snapshot_id, (snapshot) =>
      generateBrief({
        ...ai,
        db: opts.db,
        snapshot,
        query: data.comparison_params,
        insuranceMode: data.insurance_mode,
        financialAidEntries: entries,
        allowedPolicyHosts: allowed_policy_hosts,
        allowedHostsByCcn,
      }),
    );
  });

  if (opts.staticRoot) app.use("/*", serveStatic({ root: opts.staticRoot }));
  return app;
}
