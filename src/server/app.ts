import { readFileSync } from "node:fs";
import type { DuckDBInstance } from "@duckdb/node-api";
import { serveStatic } from "@hono/node-server/serve-static";
import { type Context, Hono } from "hono";
import { z } from "zod";
import { type HospitalsConfig, HospitalsConfigSchema } from "../shared/ingest-schemas.js";
import {
  CatalogQuerySchema,
  CompareQuerySchema,
  FinancialAidConfigSchema,
  ProvenanceQuerySchema,
  type ShoppableCms70Config,
  ShoppableCms70ConfigSchema,
} from "../shared/schemas.js";
import { runCatalogQuery } from "./catalog.js";
import { runComparison } from "./compare.js";
import { requireSnapshot, type Snapshot, SnapshotExpiredError } from "./manifest.js";
import { runProvenanceQuery } from "./provenance.js";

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

function validate<S extends z.ZodType>(c: Context, schema: S, input: unknown) {
  const parsed = schema.safeParse(input);
  return parsed.success
    ? ({ data: parsed.data, error: null } as const)
    : ({ data: null, error: c.json({ error: z.prettifyError(parsed.error) }, 400) } as const);
}

export function createApp(opts: {
  db: DuckDBInstance;
  snapshot: Snapshot;
  financialAid: FinancialAidConfig;
  staticRoot?: string;
  hospitals?: HospitalsConfig;
  cms70?: ShoppableCms70Config;
}) {
  const app = new Hono();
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
    }),
  );

  app.get("/api/catalog", async (c) => {
    const { data, error } = validate(c, CatalogQuerySchema, nonEmptyQuery(c));
    if (error) return error;
    return withSnapshot(c, data.snapshot_id, (s) => runCatalogQuery(opts.db, s, data, opts.cms70));
  });

  app.get("/api/compare", async (c) => {
    const { data, error } = validate(c, CompareQuerySchema, compareInput(c));
    if (error) return error;
    return withSnapshot(c, data.snapshot_id, (s) =>
      runComparison(opts.db, s, data, entries, allowed_policy_hosts, allowedHostsByCcn),
    );
  });

  app.get("/api/provenance", async (c) => {
    const { data, error } = validate(c, ProvenanceQuerySchema, nonEmptyQuery(c));
    if (error) return error;
    return withSnapshot(c, data.snapshot_id, (s) =>
      runProvenanceQuery(opts.db, s, data, entries, allowed_policy_hosts, allowedHostsByCcn),
    );
  });

  if (opts.staticRoot) app.use("/*", serveStatic({ root: opts.staticRoot }));
  return app;
}
